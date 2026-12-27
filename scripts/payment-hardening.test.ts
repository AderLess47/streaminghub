/**
 * Dauerhafte Regressionstests für Zahlungsereignisse, Outbox-Atomarität,
 * Dedupe, Stale-Schutz und Store-Pfade (WP-01 F04/F05/F07).
 *
 * Migration und Rückfall werden zusätzlich über
 * `scripts/payment-migration-cases.ts` in eigenen Prozessen geprüft.
 */
import assert from "node:assert/strict";

process.env.EMAIL_API_KEY = "";
delete process.env.RESEND_API_KEY;
process.env.APP_URL = "http://localhost:3000";

const { all, get, nowIso, run, transaction } = await import("@/lib/db");
const { applyStripeEvent, queueStoreSubscriptionEndedTx } = await import("@/lib/payments");
const { enqueueMailSync } = await import("@/lib/mail");
const { applyCanceledReceipt, applyVerifiedReceipt } = await import("@/lib/amazon-subscriptions");
const { receiptState } = await import("@/lib/amazon-iap");

const results: { name: string; ok: boolean; detail?: string }[] = [];

async function check(name: string, body: () => Promise<void> | void) {
  resetDb();
  try {
    await body();
    results.push({ name, ok: true });
    console.log(`  \u2713 ${name}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail });
    console.log(`  \u2717 ${name}\n      ${detail.split("\n")[0]}`);
  }
}

const DAY = 86_400_000;

function resetDb() {
  for (const table of [
    "outbox_emails",
    "subscription_events",
    "iap_receipts",
    "subscriptions",
    "devices",
    "email_suppressions",
    "users",
  ]) {
    run(`DELETE FROM ${table}`);
  }
  run(`DROP TRIGGER IF EXISTS fail_outbox`);
}

function seedUser(id: string) {
  const at = nowIso();
  run(
    `INSERT INTO users (id, email, password_hash, display_name, locale, created_at, updated_at)
     VALUES (?, ?, 'x', 'Testkonto', 'de', ?, ?)`,
    id,
    `${id}@example.test`,
    at,
    at,
  );
}

function outboxCount() {
  return all<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)[0].c;
}

function eventRow(providerEventId: string) {
  return get<{
    processing_state: string;
    processed_at: string | null;
    claim_owner: string | null;
    claim_expires_at: string | null;
    user_id: string | null;
  }>(
    `SELECT processing_state, processed_at, claim_owner, claim_expires_at, user_id
     FROM subscription_events WHERE provider_event_id = ?`,
    providerEventId,
  );
}

function unpaidEvent(id: string, userId: string, periodEnd: number, created?: number) {
  return {
    id,
    type: "customer.subscription.updated",
    ...(created === undefined ? {} : { created }),
    data: {
      object: {
        id: `sub_${userId}`,
        customer: `cus_${userId}`,
        status: "unpaid",
        current_period_end: periodEnd,
        metadata: { userId },
      },
    },
  };
}

await check("F04/F05: drei parallele Zustellungen erzeugen genau einen Auftrag", async () => {
  seedUser("parallel-user");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
    return new Response(
      JSON.stringify({
        id: "sub_parallel",
        status: "active",
        customer: "cus_parallel",
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
        cancel_at_period_end: false,
        items: { data: [{ price: { id: "price_x", unit_amount: 349 } }] },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    const event = {
      id: "evt_parallel",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_parallel",
          subscription: "sub_parallel",
          customer: "cus_parallel",
          metadata: { userId: "parallel-user" },
        },
      },
    };
    const outcomes = await Promise.all([
      applyStripeEvent(event, { owner: "worker-1" }),
      applyStripeEvent(event, { owner: "worker-2" }),
      applyStripeEvent(event, { owner: "worker-3" }),
    ]);
    assert.equal(outcomes.filter((o) => o.duplicate === false).length, 1);
    assert.equal(outcomes.filter((o) => o.duplicate === true).length, 2);
    assert.equal(outboxCount(), 1, "genau ein Outbox-Auftrag");
    const row = eventRow("evt_parallel")!;
    assert.equal(row.processing_state, "done");
    assert.ok(row.processed_at);
    assert.equal(row.claim_owner, null);
    assert.equal(
      get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'parallel-user'`)!.status,
      "active",
    );
    const outbox = get<{ dedupe_key: string; correlation_id: string; status: string }>(
      `SELECT dedupe_key, correlation_id, status FROM outbox_emails`,
    )!;
    assert.match(outbox.dedupe_key, /^mail:purchase-confirmation:sub_parallel$/);
    assert.equal(outbox.correlation_id, "evt_parallel");
    assert.equal(outbox.status, "queued", "ohne Mailanbieter bleibt der Auftrag queued");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await check("F04: Abbruch nach Claim wartet auf Lease und verarbeitet genau einmal", async () => {
  seedUser("crash-user");
  const now = Date.UTC(2026, 5, 1, 12, 0, 0);
  const event = unpaidEvent("evt_crash", "crash-user", Math.floor(now / 1000) - 86400, Math.floor(now / 1000));
  await assert.rejects(
    () =>
      applyStripeEvent(event, {
        now,
        owner: "owner-a",
        leaseMs: 5_000,
        simulateCrash: true,
        hooks: {
          afterClaim: () => {
            throw new Error("simulierter Prozessabbruch");
          },
        },
      }),
    /simulierter Prozessabbruch/,
  );
  const crashed = eventRow("evt_crash")!;
  assert.equal(crashed.processing_state, "processing");
  assert.equal(crashed.claim_owner, "owner-a");
  assert.ok(crashed.claim_expires_at);
  assert.equal(outboxCount(), 0);

  // Innerhalb der Lease ist das Ereignis für weitere Zusteller gesperrt.
  const blocked = await applyStripeEvent(event, { now: now + 1_000, owner: "owner-b" });
  assert.equal(blocked.duplicate, true);
  assert.equal(outboxCount(), 0);

  // Nach Ablauf der Lease übernimmt der Retry und schließt sauber ab.
  const recovered = await applyStripeEvent(event, { now: now + 5_001, owner: "owner-c" });
  assert.equal(recovered.duplicate, false);
  assert.equal(recovered.handled, true);
  assert.equal(outboxCount(), 1);
  const done = eventRow("evt_crash")!;
  assert.equal(done.processing_state, "done");
  assert.ok(done.processed_at);
  assert.equal(done.claim_owner, null);
});

await check("F05: Fehler nach Effekten/Outbox rollt alles zurück; Retry erzeugt genau eine Mail", async () => {
  seedUser("rollback-user");
  const now = Date.UTC(2026, 5, 2, 12, 0, 0);
  const event = unpaidEvent(
    "evt_rollback_tx",
    "rollback-user",
    Math.floor(now / 1000) - 86400,
    Math.floor(now / 1000),
  );
  await assert.rejects(
    () =>
      applyStripeEvent(event, {
        now,
        owner: "owner-a",
        hooks: {
          beforeCommit: () => {
            throw new Error("Fehler vor Abschlussmarkierung");
          },
        },
      }),
    /Fehler vor Abschlussmarkierung/,
  );
  // Transaktion komplett zurückgerollt, Claim wieder freigegeben.
  assert.equal(outboxCount(), 0);
  assert.equal(
    all<{ c: number }>(`SELECT COUNT(*) AS c FROM subscription_events WHERE event_type = 'mail.sent'`)[0].c,
    0,
  );
  const afterError = eventRow("evt_rollback_tx")!;
  assert.equal(afterError.processing_state, "pending");
  assert.equal(afterError.claim_owner, null);
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'rollback-user'`)?.status ?? "none",
    "none",
    "keine fachliche Änderung darf übrig bleiben",
  );

  const retry = await applyStripeEvent(event, { now, owner: "owner-b" });
  assert.equal(retry.duplicate, false);
  assert.equal(outboxCount(), 1);
  assert.equal(
    all<{ c: number }>(`SELECT COUNT(*) AS c FROM subscription_events WHERE event_type = 'mail.sent'`)[0].c,
    1,
  );
});

await check("F05: Fehler vor Outbox-Persistierung lässt keinen halben Zustand zurück", async () => {
  seedUser("trigger-user");
  const now = Date.UTC(2026, 5, 3, 12, 0, 0);
  run(
    `CREATE TRIGGER fail_outbox BEFORE INSERT ON outbox_emails
     WHEN NEW.dedupe_key LIKE 'mail:subscription-ended:sub_trigger-user:%'
     BEGIN SELECT RAISE(ABORT, 'outbox failure'); END`,
  );
  const event = unpaidEvent(
    "evt_trigger",
    "trigger-user",
    Math.floor(now / 1000) - 86400,
    Math.floor(now / 1000),
  );
  await assert.rejects(() => applyStripeEvent(event, { now, owner: "owner-a" }), /outbox failure/);
  assert.equal(outboxCount(), 0);
  assert.equal(eventRow("evt_trigger")!.processing_state, "pending");
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'trigger-user'`)?.status ?? "none",
    "none",
  );

  run(`DROP TRIGGER fail_outbox`);
  const retry = await applyStripeEvent(event, { now, owner: "owner-b" });
  assert.equal(retry.duplicate, false);
  assert.equal(outboxCount(), 1);
});

await check("F05: eindeutige Deduplizierung der Mailaufträge je Zeitraum", async () => {
  seedUser("dedupe-user");
  const now = Date.UTC(2026, 5, 4, 12, 0, 0);
  const period = Math.floor(now / 1000) - 86400;
  const first = await applyStripeEvent(
    unpaidEvent("evt_dedupe_1", "dedupe-user", period, Math.floor(now / 1000)),
    { now, owner: "w1" },
  );
  assert.equal(first.duplicate, false);
  assert.equal(outboxCount(), 1);
  // Zweites, anderes Ereignis für denselben Zeitraum: Zustand wird verarbeitet,
  // aber kein zweiter Mailauftrag erzeugt.
  const second = await applyStripeEvent(
    unpaidEvent("evt_dedupe_2", "dedupe-user", period, Math.floor(now / 1000) + 1),
    { now, owner: "w2" },
  );
  assert.equal(second.duplicate, false);
  assert.equal(outboxCount(), 1);

  const directKey = "mail:test-direct-dedupe";
  const one = enqueueMailSync(
    { to: "a@example.test", subject: "A", text: "A", kind: "system" },
    { dedupeKey: directKey },
  );
  const two = enqueueMailSync(
    { to: "a@example.test", subject: "B", text: "B", kind: "system" },
    { dedupeKey: directKey },
  );
  assert.equal(one.inserted, true);
  assert.equal(two.inserted, false);
  assert.equal(two.id, one.id);
  assert.equal(
    all<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails WHERE dedupe_key = ?`, directKey)[0].c,
    1,
  );
});

await check("F04: verspätetes älteres Ereignis setzt neueren Zustand nicht zurück", async () => {
  seedUser("stale-user");
  const newer = {
    id: "evt_newer",
    type: "customer.subscription.updated",
    created: 1_800_000_200,
    data: {
      object: {
        id: "sub_stale-user",
        customer: "cus_stale-user",
        status: "active",
        current_period_end: 1_900_000_000,
        metadata: { userId: "stale-user" },
      },
    },
  };
  const newerResult = await applyStripeEvent(newer);
  assert.equal(newerResult.duplicate, false);
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'stale-user'`)!.status,
    "active",
  );

  const older = unpaidEvent("evt_older", "stale-user", 1_700_000_000, 1_800_000_100);
  const olderOutcome = (await applyStripeEvent(older)) as {
    handled: boolean;
    duplicate: boolean;
    ignoredStale?: boolean;
  };
  assert.equal(olderOutcome.ignoredStale, true);
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'stale-user'`)!.status,
    "active",
    "älteres Ereignis darf Status nicht zurücksetzen",
  );
  assert.equal(eventRow("evt_older")!.processing_state, "ignored");
  assert.equal(outboxCount(), 0);
  const watermark = get<{ event_watermark: string }>(
    `SELECT event_watermark FROM subscriptions WHERE user_id = 'stale-user'`,
  )!.event_watermark;
  assert.equal(watermark, new Date(1_800_000_200_000).toISOString());

  // Ein noch neueres Ereignis wird wieder angewendet.
  const newest = unpaidEvent("evt_newest", "stale-user", 1_700_000_000, 1_800_000_300);
  const newestOutcome = await applyStripeEvent(newest);
  assert.equal(newestOutcome.duplicate, false);
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'stale-user'`)!.status,
    "past_due",
  );
  assert.ok(outboxCount() >= 1);
});

await check("F05/F07: Store-Statuswechsel, Marker und Outbox sind atomar", async () => {
  seedUser("store-atomic");
  const receipt = {
    receiptId: "receipt-atomic",
    productId: "premium_monthly",
    termSku: "premium_monthly.term.1month",
    productType: "SUBSCRIPTION",
    autoRenewing: true,
    purchaseDate: Date.now() - 30 * DAY,
    renewalDate: Date.now() + 30 * DAY,
    cancelDate: null,
    gracePeriodEndDate: null,
    freeTrialEndDate: null,
    testTransaction: false,
    betaProduct: false,
  };
  const initialOutbox = applyVerifiedReceipt({
    userId: "store-atomic",
    appUserId: "amz-user",
    receipt,
    state: receiptState(receipt),
    rawResponse: null,
  });
  assert.equal(initialOutbox, null);

  // Fehler nach dem Statuswechsel rollt Status, Receipt, Marker und Outbox zurück.
  assert.throws(() => {
    transaction(() => {
      applyCanceledReceipt({ userId: "store-atomic", receiptId: receipt.receiptId });
      throw new Error("Abbruch nach Statuswechsel");
    });
  }, /Abbruch nach Statuswechsel/);
  assert.equal(
    get<{ status: string }>(`SELECT status FROM iap_receipts WHERE receipt_id = ?`, receipt.receiptId)!.status,
    "active",
  );
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'store-atomic'`)!.status,
    "active",
  );
  assert.equal(outboxCount(), 0);
  assert.equal(
    all<{ c: number }>(`SELECT COUNT(*) AS c FROM subscription_events WHERE event_type = 'mail.sent'`)[0].c,
    0,
  );

  // Der erfolgreiche Lauf schreibt Status, Marker und Outbox gemeinsam.
  const outboxId = applyCanceledReceipt({ userId: "store-atomic", receiptId: receipt.receiptId });
  assert.ok(outboxId);
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'store-atomic'`)!.status,
    "canceled",
  );
  assert.equal(outboxCount(), 1);
  const marker = get<{ processing_state: string; processed_at: string | null }>(
    `SELECT processing_state, processed_at FROM subscription_events WHERE event_type = 'mail.sent'`,
  )!;
  assert.equal(marker.processing_state, "done");
  assert.ok(marker.processed_at);
  const queued = get<{ dedupe_key: string; correlation_id: string }>(
    `SELECT dedupe_key, correlation_id FROM outbox_emails WHERE id = ?`,
    outboxId!,
  )!;
  assert.match(queued.dedupe_key, /^mail:store-subscription-ended:amazon:receipt-atomic:/);
  assert.equal(queued.correlation_id, "amazon:receipt:receipt-atomic");

  // Direkter Store-Aufruf (bisherige Schnittstelle) bleibt dedupliziert.
  const storedPeriod = get<{ renewal_date: string | null }>(
    `SELECT renewal_date FROM iap_receipts WHERE receipt_id = ?`,
    receipt.receiptId,
  )!.renewal_date;
  const duplicateQueue = transaction(() =>
    queueStoreSubscriptionEndedTx({
      userId: "store-atomic",
      store: "amazon",
      subscriptionKey: "amazon:receipt-atomic",
      periodEnd: storedPeriod,
    }),
  );
  assert.equal(duplicateQueue.claimed, false);
  assert.equal(outboxCount(), 1);
});

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} Prüfungen bestanden.`);
if (failed.length > 0) {
  for (const result of failed) console.error(result.detail);
  process.exitCode = 1;
}
