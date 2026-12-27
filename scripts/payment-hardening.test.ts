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
// Nur synthetische Stripe-Testwerte; alle Aufrufe werden per fetch-Stub beantwortet.
process.env.STRIPE_SECRET_KEY = "sk_test_local_r2";
process.env.STRIPE_PRICE_ID = "price_test_local_r2";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_local_r2";

const { all, get, nowIso, run, transaction } = await import("@/lib/db");
const {
  applyStripeEvent,
  cancelSubscription,
  queueStoreSubscriptionEndedTx,
  reconcileCheckoutSession,
  runPaymentRecovery,
} = await import("@/lib/payments");
const { enqueueMailSync } = await import("@/lib/mail");
const paymentsModule = await import("@/lib/payments");
const mailModule = await import("@/lib/mail");
const { env } = await import("@/lib/env");
const { hasPremiumAccess } = await import("@/lib/entitlements");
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
    "subscription_invoice_states",
    "subscription_events",
    "iap_receipts",
    "subscriptions",
    "devices",
    "email_suppressions",
    "users",
  ]) {
    const exists = get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      table,
    );
    if (exists) run(`DELETE FROM ${table}`);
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

/* ------------------------- R2: R1-03 Nebenläufigkeit --------------------- */

function seedStripeSub(userId: string, subscriptionId = `sub_${userId}`) {
  seedUser(userId);
  const at = nowIso();
  run(
    `INSERT INTO subscriptions
       (id, user_id, plan, status, channel, provider, provider_subscription_id,
        current_period_end, updated_at, created_at)
     VALUES (?, ?, 'premium', 'active', 'web', 'stripe', ?, ?, ?, ?)`,
    `sub-${userId}`,
    userId,
    subscriptionId,
    new Date(Date.now() + DAY).toISOString(),
    at,
    at,
  );
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function withFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
  body: () => Promise<void>,
) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init)) as typeof fetch;
  try {
    await body();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function checkoutSessionResponse(subscriptionId: string, createdAt: number, userId: string) {
  return jsonResponse({
    id: "cs_r2_delay",
    created: createdAt,
    status: "complete",
    payment_status: "paid",
    customer: "cus_r2",
    metadata: { userId },
    subscription: {
      id: subscriptionId,
      status: "active",
      customer: "cus_r2",
      current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
      cancel_at_period_end: false,
    },
  });
}

await check("R1-03: verspätete Checkout-Antwort nach neuerem Webhook reaktiviert kein Abo", async () => {
  seedStripeSub("recon-webhook", "sub_recon_webhook");
  const gate = deferred<Response>();
  const started = deferred<void>();
  await withFetch(
    async (url) => {
      if (url.includes("/checkout/sessions/")) {
        started.resolve();
        return gate.promise;
      }
      throw new Error(`unerwarteter externer Aufruf: ${url}`);
    },
    async () => {
      const result = reconcileCheckoutSession("cs_r2_delay", "recon-webhook");
      await started.promise;
      const canceled = await applyStripeEvent({
        id: "evt_recon_cancel",
        type: "customer.subscription.deleted",
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: "sub_recon_webhook",
            customer: "cus_r2",
            status: "canceled",
            metadata: { userId: "recon-webhook" },
          },
        },
      });
      assert.equal(canceled.handled, true);
      const watermarkAfterCancel = get<{ event_watermark: string; state_version: number }>(
        `SELECT event_watermark, state_version FROM subscriptions WHERE user_id = 'recon-webhook'`,
      )!;
      gate.resolve(
        checkoutSessionResponse(
          "sub_recon_webhook",
          Math.floor(Date.parse(watermarkAfterCancel.event_watermark) / 1000),
          "recon-webhook",
        ),
      );
      const outcome = await result;
      assert.equal(outcome.ok, false, "verspätete Antwort muss verworfen werden");
      assert.equal(!outcome.ok && outcome.code, "stale");
      const row = get<{ status: string; event_watermark: string; state_version: number }>(
        `SELECT status, event_watermark, state_version FROM subscriptions WHERE user_id = 'recon-webhook'`,
      )!;
      assert.equal(row.status, "canceled", "Kündigung bleibt erhalten");
      assert.equal(row.event_watermark, watermarkAfterCancel.event_watermark);
      assert.equal(row.state_version, watermarkAfterCancel.state_version, "veraltete Antwort ändert die Revision nicht");
      assert.equal(outboxCount(), 0, "keine verspätete Bestätigungsmail");
    },
  );
});

await check("R1-03: verspätete Antwort nach manueller Admin-Änderung und Anbieterwechsel", async () => {
  seedStripeSub("recon-admin", "sub_recon_admin");
  const adminGate = deferred<Response>();
  const adminStarted = deferred<void>();
  await withFetch(
    async (url) => {
      if (url.includes("/checkout/sessions/")) {
        adminStarted.resolve();
        return adminGate.promise;
      }
      throw new Error(`unerwarteter externer Aufruf: ${url}`);
    },
    async () => {
      const pending = reconcileCheckoutSession("cs_r2_delay", "recon-admin");
      await adminStarted.promise;
      run(
        `UPDATE subscriptions SET status = 'canceled', state_version = state_version + 1, updated_at = ?
         WHERE user_id = 'recon-admin'`,
        nowIso(),
      );
      adminGate.resolve(
        checkoutSessionResponse("sub_recon_admin", Math.floor(Date.now() / 1000), "recon-admin"),
      );
      const outcome = await pending;
      assert.equal(outcome.ok, false);
      assert.equal(!outcome.ok && outcome.code, "stale");
      assert.equal(
        get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'recon-admin'`)!.status,
        "canceled",
      );
      assert.equal(outboxCount(), 0);
    },
  );

  seedStripeSub("recon-provider", "sub_recon_provider");
  const providerGate = deferred<Response>();
  const providerStarted = deferred<void>();
  await withFetch(
    async (url) => {
      if (url.includes("/checkout/sessions/")) {
        providerStarted.resolve();
        return providerGate.promise;
      }
      throw new Error(`unerwarteter externer Aufruf: ${url}`);
    },
    async () => {
      const pending = reconcileCheckoutSession("cs_r2_delay", "recon-provider");
      await providerStarted.promise;
      run(
        `UPDATE subscriptions SET provider = 'apple', channel = 'apple', provider_subscription_id = 'apple_r2',
           state_version = state_version + 1, updated_at = ? WHERE user_id = 'recon-provider'`,
        nowIso(),
      );
      providerGate.resolve(
        checkoutSessionResponse("sub_recon_provider", Math.floor(Date.now() / 1000), "recon-provider"),
      );
      const outcome = await pending;
      assert.equal(outcome.ok, false);
      assert.equal(!outcome.ok && outcome.code, "stale");
      const row = get<{ provider: string; channel: string; provider_subscription_id: string }>(
        `SELECT provider, channel, provider_subscription_id FROM subscriptions WHERE user_id = 'recon-provider'`,
      )!;
      assert.equal(row.provider, "apple", "Anbieterwechsel bleibt erhalten");
      assert.equal(row.channel, "apple");
      assert.equal(row.provider_subscription_id, "apple_r2");
      assert.equal(outboxCount(), 0);
    },
  );
});

await check("R1-03: verspätete Kündigungsantwort überschreibt keine zwischenzeitliche Änderung", async () => {
  seedStripeSub("cancel-race", "sub_cancel_race");
  const gate = deferred<Response>();
  const started = deferred<void>();
  await withFetch(
    async (url) => {
      if (url.includes("/subscriptions/sub_cancel_race")) {
        started.resolve();
        return gate.promise;
      }
      throw new Error(`unerwarteter externer Aufruf: ${url}`);
    },
    async () => {
      const pending = cancelSubscription("cancel-race");
      await started.promise;
      run(
        `UPDATE subscriptions SET status = 'canceled', state_version = state_version + 1, updated_at = ?
         WHERE user_id = 'cancel-race'`,
        nowIso(),
      );
      gate.resolve(
        jsonResponse({
          id: "sub_cancel_race",
          status: "active",
          current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
          cancel_at_period_end: true,
        }),
      );
      const outcome = await pending;
      assert.equal(outcome.ok, false, "veraltete Kündigungsantwort wird verworfen");
      const row = get<{ status: string; cancel_at_period_end: number }>(
        `SELECT status, cancel_at_period_end FROM subscriptions WHERE user_id = 'cancel-race'`,
      )!;
      assert.equal(row.status, "canceled");
      assert.equal(row.cancel_at_period_end, 0);
    },
  );
});

await check("R1-03: zwei parallele Checkout-Bestätigungen erzeugen nur eine Mail", async () => {
  seedUser("recon-parallel");
  let sessionCalls = 0;
  await withFetch(
    async (url) => {
      if (url.includes("/checkout/sessions/")) {
        sessionCalls++;
        return checkoutSessionResponse(
          "sub_recon_parallel",
          Math.floor(Date.now() / 1000),
          "recon-parallel",
        );
      }
      throw new Error(`unerwarteter externer Aufruf: ${url}`);
    },
    async () => {
      const [a, b] = await Promise.all([
        reconcileCheckoutSession("cs_r2_delay", "recon-parallel"),
        reconcileCheckoutSession("cs_r2_delay", "recon-parallel"),
      ]);
      assert.equal(a.ok, true);
      assert.equal(b.ok, true, "identische parallele Bestätigung bleibt erfolgreich");
      assert.equal(sessionCalls, 2);
      const row = get<{ status: string; state_version: number }>(
        `SELECT status, state_version FROM subscriptions WHERE user_id = 'recon-parallel'`,
      )!;
      assert.equal(row.status, "active");
      assert.ok(row.state_version > 0, "erfolgreiche Bestätigung erhöht die Revision");
      assert.equal(outboxCount(), 1, "genau eine Bestätigungsmail");
    },
  );
});

/* ------------------------ R2: R1-04 Rechnungsregeln --------------------- */

function invoiceEvent(
  id: string,
  type: "invoice.paid" | "invoice.payment_failed",
  userId: string,
  invoiceId: string,
  created: number,
  attempt = 1,
) {
  return {
    id,
    type,
    created,
    data: {
      object: {
        id: invoiceId,
        object: "invoice",
        subscription: `sub_${userId}`,
        customer: `cus_${userId}`,
        attempt_count: attempt,
        metadata: { userId },
        lines: { data: [{ period: { end: created + 30 * 86400 } }] },
      },
    },
  };
}

await check("R1-04: invoice.paid → invoice.payment_failed, gleiche Rechnung und Sekunde", async () => {
  seedUser("inv-paid-first");
  const created = 1_800_100_000;
  await applyStripeEvent(invoiceEvent("evt_inv_paid_1", "invoice.paid", "inv-paid-first", "in_same_1", created));
  const blocked = await applyStripeEvent(
    invoiceEvent("evt_inv_fail_1", "invoice.payment_failed", "inv-paid-first", "in_same_1", created),
  );
  assert.equal(blocked.handled, true);
  assert.equal(blocked.duplicate, false);
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'inv-paid-first'`)!.status,
    "active",
    "bezahlte Rechnung darf durch verspäteten Fehlversuch nicht auf past_due fallen",
  );
  assert.equal(eventRow("evt_inv_fail_1")!.processing_state, "ignored");
  assert.equal(outboxCount(), 0, "keine Zahlungsfehlermail");
  const fact = get<{ state: string; paid_event_id: string; paid_created: string }>(
    `SELECT state, paid_event_id, paid_created FROM subscription_invoice_states WHERE invoice_id = 'in_same_1'`,
  )!;
  assert.equal(fact.state, "paid");
  assert.equal(fact.paid_event_id, "evt_inv_paid_1");
});

await check("R1-04: invoice.payment_failed → invoice.paid, gleiche Rechnung und Sekunde", async () => {
  seedUser("inv-fail-first");
  const created = 1_800_100_100;
  await applyStripeEvent(
    invoiceEvent("evt_inv_fail_2", "invoice.payment_failed", "inv-fail-first", "in_same_2", created),
  );
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'inv-fail-first'`)!.status,
    "past_due",
  );
  assert.equal(outboxCount(), 1, "Fehlermail zunächst erzeugt");
  assert.equal(get<{ status: string }>(`SELECT status FROM outbox_emails`)!.status, "queued");

  await applyStripeEvent(invoiceEvent("evt_inv_paid_2", "invoice.paid", "inv-fail-first", "in_same_2", created));
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'inv-fail-first'`)!.status,
    "active",
    "Zahlungserfolg gewinnt bei identischem Zeitstempel",
  );
  assert.equal(
    get<{ status: string }>(`SELECT status FROM outbox_emails`)!.status,
    "canceled",
    "überholte Fehlermail wird ungültig",
  );
  assert.equal(outboxCount(), 1, "keine irrtümliche zusätzliche Recovery-Mail");
  assert.ok(
    all<{ c: number }>(`SELECT COUNT(*) AS c FROM subscription_events WHERE event_type = 'mail.sent'`)[0].c >= 1,
    "Fehlermarker bleibt dokumentiert",
  );
  const fact = get<{ state: string; failed_event_id: string; paid_event_id: string }>(
    `SELECT state, failed_event_id, paid_event_id FROM subscription_invoice_states WHERE invoice_id = 'in_same_2'`,
  )!;
  assert.equal(fact.state, "paid");
  assert.equal(fact.failed_event_id, "evt_inv_fail_2");
  assert.equal(fact.paid_event_id, "evt_inv_paid_2");
});

await check("R1-04: unterschiedliche Rechnungen derselben Sekunde bleiben unabhängig", async () => {
  seedUser("inv-different");
  const created = 1_800_100_200;
  await applyStripeEvent(invoiceEvent("evt_inv_a", "invoice.paid", "inv-different", "in_a", created));
  await applyStripeEvent(
    invoiceEvent("evt_inv_b", "invoice.payment_failed", "inv-different", "in_b", created),
  );
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'inv-different'`)!.status,
    "past_due",
    "Fehlversuch einer anderen Rechnung darf wirken",
  );
  const states = all<{ invoice_id: string; state: string }>(
    `SELECT invoice_id, state FROM subscription_invoice_states WHERE user_id = 'inv-different' ORDER BY invoice_id`,
  ).map((row) => ({ invoice_id: row.invoice_id, state: row.state }));
  assert.deepEqual(states, [
    { invoice_id: "in_a", state: "paid" },
    { invoice_id: "in_b", state: "failed" },
  ]);
  assert.equal(outboxCount(), 1, "Fehlermail nur für die fehlgeschlagene Rechnung");
});

await check("R1-04: mehrere Versuche, gleiche Wirkung, Wiederholung und spätere Kündigung", async () => {
  seedUser("inv-attempts");
  const created = 1_800_100_300;
  await applyStripeEvent(
    invoiceEvent("evt_att_1", "invoice.payment_failed", "inv-attempts", "in_att", created, 1),
  );
  await applyStripeEvent(
    invoiceEvent("evt_att_2", "invoice.payment_failed", "inv-attempts", "in_att", created, 2),
  );
  assert.equal(outboxCount(), 2, "erster Fehlversuch und Support-Hinweis bei Versuch 2");
  // Unterschiedliche Event-ID mit gleicher fachlicher Wirkung (erneutes paid).
  await applyStripeEvent(invoiceEvent("evt_att_paid_1", "invoice.paid", "inv-attempts", "in_att", created + 1));
  const secondPaid = await applyStripeEvent(
    invoiceEvent("evt_att_paid_2", "invoice.paid", "inv-attempts", "in_att", created + 1),
  );
  assert.equal(secondPaid.handled, true);
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'inv-attempts'`)!.status,
    "active",
  );
  // Wiederholte Zustellung desselben Events ist ein Duplikat ohne neue Wirkung.
  const replay = await applyStripeEvent(
    invoiceEvent("evt_att_paid_2", "invoice.paid", "inv-attempts", "in_att", created + 1),
  );
  assert.equal(replay.duplicate, true);
  // Spätere berechtigte Kündigung wird nicht durch die Rechnungsregel unterdrückt.
  await applyStripeEvent({
    id: "evt_att_cancel",
    type: "customer.subscription.deleted",
    created: created + 2,
    data: {
      object: {
        id: "sub_inv-attempts",
        customer: "cus_inv-attempts",
        status: "canceled",
        metadata: { userId: "inv-attempts" },
      },
    },
  });
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'inv-attempts'`)!.status,
    "canceled",
  );
  // Ein angeblich neuerer Fehlversuch derselben bezahlten Rechnung bleibt ein
  // sichtbarer Konflikt und wird nicht automatisch angewendet.
  await applyStripeEvent({
    id: "evt_att_conflict",
    type: "invoice.payment_failed",
    created: created + 3,
    data: {
      object: {
        id: "in_att",
        object: "invoice",
        subscription: "sub_inv-attempts",
        customer: "cus_inv-attempts",
        attempt_count: 1,
        metadata: { userId: "inv-attempts" },
      },
    },
  });
  const conflict = eventRow("evt_att_conflict")!;
  assert.equal(conflict.processing_state, "ambiguous");
  assert.equal(conflict.processed_at, null);
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'inv-attempts'`)!.status,
    "canceled",
    "unklarer Konflikt verändert den Status nicht",
  );
});

/* --------------------- R2: 8.2 Wiederanlauf / Lease ---------------------- */

await check("8.2: paralleler Worker quittiert, Worker A stürzt ab, Recovery liefert zu", async () => {
  seedUser("recover-user");
  const now = Date.UTC(2026, 6, 1, 12, 0, 0);
  const event = {
    id: "evt_recover_checkout",
    type: "checkout.session.completed",
    created: Math.floor(now / 1000),
    data: {
      object: {
        id: "cs_recover",
        subscription: "sub_recover",
        customer: "cus_recover",
        metadata: { userId: "recover-user" },
      },
    },
  };
  let fetchCalls = 0;
  await withFetch(
    async () => {
      fetchCalls++;
      return jsonResponse({
        id: "sub_recover",
        status: "active",
        customer: "cus_recover",
        current_period_end: Math.floor(now / 1000) + 30 * 86400,
        cancel_at_period_end: false,
        items: { data: [{ price: { id: "price_r2", unit_amount: 349 } }] },
      });
    },
    async () => {
      await assert.rejects(
        () =>
          applyStripeEvent(event, {
            now,
            owner: "worker-a",
            leaseMs: 5_000,
            simulateCrash: true,
            hooks: {
              afterClaim: () => {
                throw new Error("Worker A ausgefallen");
              },
            },
          }),
        /Worker A ausgefallen/,
      );
      // Worker B bekommt das Ereignis parallel, quittiert als Duplikat mit 200.
      const workerB = await applyStripeEvent(event, { now: now + 500, owner: "worker-b" });
      assert.equal(workerB.duplicate, true);
      assert.equal(fetchCalls, 0, "Worker A/B haben noch keine externe Abfrage abgeschlossen");
      assert.equal(eventRow("evt_recover_checkout")!.processing_state, "processing");

      // Nach Lease-Ablauf übernimmt der ausführbare Recovery-Lauf.
      const recover = (paymentsModule as Record<string, unknown>).runPaymentRecovery as
        | ((options: { now: number; ownerPrefix: string }) => Promise<Record<string, number>>)
        | undefined;
      assert.equal(typeof recover, "function", "Wiederanlauf-Funktion muss vorhanden sein");
      const summary = await recover!({ now: now + 6_000, ownerPrefix: "recover-test" });
      assert.ok(summary.expiredClaimsReleased >= 1);
      assert.ok(summary.processedDone >= 1);
      assert.equal(fetchCalls, 1, "genau eine externe Abfrage durch Recovery");
      const row = eventRow("evt_recover_checkout")!;
      assert.equal(row.processing_state, "done");
      assert.ok(row.processed_at);
      assert.equal(
        get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'recover-user'`)!.status,
        "active",
      );
      assert.equal(outboxCount(), 1);
    },
  );
});

await check("8.2: wiederholte Fehler sind begrenzt und enden sichtbar als ambiguous", async () => {
  seedUser("exhaust-user");
  const base = Date.UTC(2026, 6, 2, 12, 0, 0);
  const event = unpaidEvent("evt_exhaust", "exhaust-user", Math.floor(base / 1000) - 86400, Math.floor(base / 1000));
  const recover = (paymentsModule as Record<string, unknown>).runPaymentRecovery as
    | ((options: { now: number; ownerPrefix: string }) => Promise<Record<string, number>>)
    | undefined;
  assert.equal(typeof recover, "function", "Wiederanlauf-Funktion muss vorhanden sein");
  for (let attempt = 0; attempt < 5; attempt++) {
    await assert.rejects(
      () =>
        applyStripeEvent(event, {
          now: base + attempt * 10_000,
          owner: `crash-${attempt}`,
          leaseMs: 1_000,
          simulateCrash: true,
          hooks: {
            afterClaim: () => {
              throw new Error("Absturz");
            },
          },
        }),
      /Absturz/,
    );
  }
  const exhausted = await applyStripeEvent(event, { now: base + 100_000, owner: "too-late" });
  assert.equal(exhausted.handled, false);
  assert.equal((exhausted as { reason?: string }).reason, "retry_exhausted");
  const row = eventRow("evt_exhaust")!;
  assert.equal(row.processing_state, "ambiguous");
  assert.equal(row.processed_at, null);
  assert.equal(
    get<{ reconciliation_note: string }>(`SELECT reconciliation_note FROM subscription_events WHERE provider_event_id = 'evt_exhaust'`)!
      .reconciliation_note,
    "retry_exhausted",
  );
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'exhaust-user'`)?.status ?? "none",
    "none",
    "kein unbegrenzter oder doppelter Effekt",
  );
  const summary = await recover!({ now: base + 200_000, ownerPrefix: "exhaust" });
  assert.equal(summary.ambiguous, 1);
  assert.equal(summary.processed, 0);
});

await check("8.2/Outbox: abgelaufene Delivery-Lease wird übernommen, keine unbegrenzten Versuche", async () => {
  assert.equal(
    typeof (mailModule as Record<string, unknown>).cancelOutboxMailByDedupeKey,
    "function",
    "Abbruch überholter Fehlermails muss vorhanden sein",
  );
  seedUser("outbox-lease");
  const queued = enqueueMailSync(
    { to: "outbox-lease@example.test", subject: "Test", text: "Test", kind: "subscription" },
    { dedupeKey: "mail:payment-failed:outbox-lease:in_x:1", correlationId: "evt_x" },
  );
  // Simulierter abgestürzter Zusteller mit abgelaufener Lease und Versuch 1.
  run(
    `UPDATE outbox_emails SET status = 'failed', attempts = 1, delivery_owner = 'dead-worker',
       delivery_expires_at = ? WHERE id = ?`,
    new Date(Date.now() - 1_000).toISOString(),
    queued.id,
  );
  const recover = (paymentsModule as Record<string, unknown>).runPaymentRecovery as
    | ((options: { now: number; ownerPrefix: string }) => Promise<Record<string, number>>)
    | undefined;
  assert.equal(typeof recover, "function");
  // Ohne Mailanbieter bleibt die Mail offen; der Recovery-Lauf zählt sie und
  // setzt die abgelaufene Lease nicht künstlich auf sent.
  const summary = await recover!({ now: Date.now(), ownerPrefix: "outbox-recover" });
  assert.ok(summary.openMailsRemaining >= 1);
  assert.equal(get<{ status: string }>(`SELECT status FROM outbox_emails WHERE id = ?`, queued.id)!.status, "failed");
  // Harte Obergrenze: bei erreichten Versuchen wird kein weiterer Versuch gestartet.
  run(`UPDATE outbox_emails SET attempts = 6, delivery_owner = NULL, delivery_expires_at = NULL WHERE id = ?`, queued.id);
  const capped = await recover!({ now: Date.now() + 1000, ownerPrefix: "outbox-capped" });
  assert.equal(capped.mailsAttempted, 0);
  assert.equal(get<{ attempts: number }>(`SELECT attempts FROM outbox_emails WHERE id = ?`, queued.id)!.attempts, 6);
  // Explizite Supersede-Funktion storniert queued/failed, aber keine sent-Mail.
  const cancel = (mailModule as Record<string, unknown>).cancelOutboxMailByDedupeKey as
    | ((key: string, reason: string) => number)
    | undefined;
  assert.equal(cancel!("mail:payment-failed:outbox-lease:in_x:1", "superseded test"), 1);
  assert.equal(get<{ status: string }>(`SELECT status FROM outbox_emails WHERE id = ?`, queued.id)!.status, "canceled");
});

/* --------------------- R3: R2-01 bis R2-04 Regressionen ------------------ */

async function withEmailKey(body: () => Promise<void>) {
  const email = (env as unknown as { email: { apiKey: string } }).email;
  const original = email.apiKey;
  email.apiKey = "re_test_local_r3";
  try {
    await body();
  } finally {
    email.apiKey = original;
  }
}

await check("R2-01: verspätete 503 nach Stornierung bleibt canceled, keine zweite Zustellung", async () => {
  seedUser("r2-01-late503");
  await withEmailKey(async () => {
    const created = 1_800_200_000;
    let requests = 0;
    let release!: (response: Response) => void;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    await withFetch(
      async () => {
        requests++;
        if (requests === 1) {
          startedResolve();
          return gate;
        }
        return jsonResponse({ id: "resend_should_not_happen" });
      },
      async () => {
        const pending = applyStripeEvent(
          invoiceEvent("evt_r2_01_fail", "invoice.payment_failed", "r2-01-late503", "in_r2_01", created, 1),
        );
        await started;
        const paid = await applyStripeEvent(
          invoiceEvent("evt_r2_01_paid", "invoice.paid", "r2-01-late503", "in_r2_01", created),
        );
        assert.equal(paid.duplicate, false);
        let row = get<{ status: string; attempts: number }>(
          `SELECT status, attempts FROM outbox_emails ORDER BY created_at, id LIMIT 1`,
        )!;
        assert.equal(row.status, "canceled");
        assert.equal(row.attempts, 1);
        release(jsonResponse({ message: "temporär" }, 503));
        await pending;
        row = get<{ status: string; attempts: number }>(
          `SELECT status, attempts FROM outbox_emails ORDER BY created_at, id LIMIT 1`,
        )!;
        assert.equal(row.status, "canceled", "späte 503 darf stornierten Auftrag nicht auf failed setzen");
        assert.equal(row.attempts, 1);
        assert.equal(requests, 1);
      },
    );
    const summary = await runPaymentRecovery({ batchLimit: 10 });
    assert.equal(requests, 1, "Recovery darf stornierten Auftrag nicht erneut senden");
    assert.equal(summary.mailsAttempted, 0);
    const row = get<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM outbox_emails ORDER BY created_at, id LIMIT 1`,
    )!;
    assert.equal(row.status, "canceled");
    assert.equal(row.attempts, 1);
  });
});

await check("R2-01: verspäteter Erfolg überschreibt eine Stornierung nicht", async () => {
  seedUser("r2-01-late200");
  await withEmailKey(async () => {
    const created = 1_800_200_100;
    let requests = 0;
    let release!: (response: Response) => void;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    await withFetch(
      async () => {
        requests++;
        startedResolve();
        return gate;
      },
      async () => {
        const pending = applyStripeEvent(
          invoiceEvent("evt_r2_01_ok_fail", "invoice.payment_failed", "r2-01-late200", "in_r2_01_ok", created, 1),
        );
        await started;
        await applyStripeEvent(
          invoiceEvent("evt_r2_01_ok_paid", "invoice.paid", "r2-01-late200", "in_r2_01_ok", created),
        );
        release(jsonResponse({ id: "resend_late_success" }));
        await pending;
      },
    );
    assert.equal(requests, 1);
    const row = get<{ status: string; attempts: number; provider_id: string | null; sent_at: string | null }>(
      `SELECT status, attempts, provider_id, sent_at FROM outbox_emails ORDER BY created_at, id LIMIT 1`,
    )!;
    assert.equal(row.status, "canceled", "verspäteter Erfolg darf Stornierung nicht auf sent setzen");
    assert.equal(row.attempts, 1);
    assert.equal(row.provider_id, null);
    assert.equal(row.sent_at, null);
    const summary = await runPaymentRecovery({ batchLimit: 10 });
    assert.equal(requests, 1);
    assert.equal(summary.mailsAttempted, 0);
  });
});

await check("R2-01: alter Besitzer überschreibt nach Besitzerwechsel keine Lease oder Zustand", async () => {
  seedUser("r2-01-owner");
  await withEmailKey(async () => {
    const created = 1_800_200_200;
    let requests = 0;
    let release!: (response: Response) => void;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let mailId = "";
    const expires = new Date(Date.now() + 120_000).toISOString();
    await withFetch(
      async () => {
        requests++;
        startedResolve();
        return gate;
      },
      async () => {
        const pending = applyStripeEvent(
          invoiceEvent("evt_r2_01_owner_fail", "invoice.payment_failed", "r2-01-owner", "in_r2_01_owner", created, 1),
        );
        await started;
        mailId = get<{ id: string }>(`SELECT id FROM outbox_emails ORDER BY created_at, id LIMIT 1`)!.id;
        run(
          `UPDATE outbox_emails SET delivery_owner = 'new-owner', delivery_expires_at = ?, status = 'queued'
           WHERE id = ?`,
          expires,
          mailId,
        );
        release(jsonResponse({ message: "temporär" }, 503));
        await pending;
      },
    );
    assert.equal(requests, 1);
    const row = get<{ status: string; attempts: number; delivery_owner: string | null; delivery_expires_at: string | null }>(
      `SELECT status, attempts, delivery_owner, delivery_expires_at FROM outbox_emails WHERE id = ?`,
      mailId,
    )!;
    assert.equal(row.status, "queued", "Status des neuen Besitzers bleibt erhalten");
    assert.equal(row.attempts, 1, "alter Besitzer erhöht keine Versuche mehr");
    assert.equal(row.delivery_owner, "new-owner");
    assert.equal(row.delivery_expires_at, expires);
    const summary = await runPaymentRecovery({ batchLimit: 10 });
    assert.equal(summary.mailsAttempted, 0, "aktive neue Lease wird nicht übernommen");
    assert.equal(
      get<{ delivery_owner: string | null }>(`SELECT delivery_owner FROM outbox_emails WHERE id = ?`, mailId)!
        .delivery_owner,
      "new-owner",
    );
  });
});

await check("R2-02: alte bezahlte und fehlgeschlagene Rechnungen ändern neues Abo nicht und mailen nicht", async () => {
  seedUser("r2-02-old");
  const created = 1_800_300_000;
  await applyStripeEvent({
    id: "evt_r2_02_new",
    type: "customer.subscription.created",
    created,
    data: {
      object: {
        id: "sub_new",
        customer: "cus_new",
        status: "active",
        current_period_end: 1_900_000_000,
        metadata: { userId: "r2-02-old" },
      },
    },
  });
  const failed = await applyStripeEvent({
    id: "evt_r2_02_fail_old",
    type: "invoice.payment_failed",
    created: created + 1,
    data: {
      object: {
        id: "in_old_fail",
        subscription: "sub_old",
        customer: "cus_old",
        attempt_count: 1,
        metadata: { userId: "r2-02-old" },
      },
    },
  });
  assert.equal(failed.handled, false);
  let sub = get<{ status: string; provider_subscription_id: string; provider: string }>(
    `SELECT status, provider_subscription_id, provider FROM subscriptions WHERE user_id = 'r2-02-old'`,
  )!;
  assert.equal(sub.status, "active", "Fehlversuch eines alten Abos darf neues Abo nicht auf past_due setzen");
  assert.equal(sub.provider_subscription_id, "sub_new");
  assert.equal(sub.provider, "stripe");
  assert.equal(outboxCount(), 0, "alte Rechnung darf keine Zahlungsfehlermail auslösen");
  assert.equal(eventRow("evt_r2_02_fail_old")!.processing_state, "ambiguous");

  const paid = await applyStripeEvent({
    id: "evt_r2_02_paid_old",
    type: "invoice.paid",
    created: created + 2,
    data: {
      object: {
        id: "in_old_paid",
        subscription: "sub_old",
        customer: "cus_old",
        metadata: { userId: "r2-02-old" },
        lines: { data: [{ period: { end: 1_900_000_000 } }] },
      },
    },
  });
  assert.equal(paid.handled, false);
  sub = get<{ status: string; provider_subscription_id: string; provider: string }>(
    `SELECT status, provider_subscription_id, provider FROM subscriptions WHERE user_id = 'r2-02-old'`,
  )!;
  assert.equal(sub.status, "active");
  assert.equal(sub.provider_subscription_id, "sub_new", "alte bezahlte Rechnung darf Abo-ID nicht umschreiben");
  assert.equal(sub.provider, "stripe");
  assert.equal(outboxCount(), 0);
  assert.equal(eventRow("evt_r2_02_paid_old")!.processing_state, "ambiguous");
});

await check("R2-02: Store-Anbieteridentität wird nicht von Stripe überschrieben", async () => {
  const created = 1_800_300_100;
  for (const [provider, subId] of [
    ["apple", "apple_tx_1"],
    ["amazon", "amazon_tx_1"],
  ] as const) {
    const userId = `r2-02-provider-${provider}`;
    seedUser(userId);
    const at = nowIso();
    run(
      `INSERT INTO subscriptions
         (id, user_id, plan, status, channel, provider, provider_customer_id, provider_subscription_id,
          current_period_end, updated_at, created_at)
       VALUES (?, ?, 'premium', 'active', ?, ?, ?, ?, ?, ?, ?)`,
      `sub-${userId}`,
      userId,
      provider,
      provider,
      provider,
      subId,
      new Date(1_900_000_000_000).toISOString(),
      at,
      at,
    );
    const outcome = await applyStripeEvent({
      id: `evt_r2_02_provider_${provider}`,
      type: "customer.subscription.created",
      created,
      data: {
        object: {
          id: `sub_stripe_${provider}`,
          customer: `cus_stripe_${provider}`,
          status: "active",
          current_period_end: 1_900_000_000,
          metadata: { userId },
        },
      },
    });
    assert.equal(outcome.handled, false);
    const row = get<{ provider: string; channel: string; status: string; provider_subscription_id: string }>(
      `SELECT provider, channel, status, provider_subscription_id FROM subscriptions WHERE user_id = ?`,
      userId,
    )!;
    assert.equal(row.provider, provider, "Anbieter bleibt erhalten");
    assert.equal(row.channel, provider);
    assert.equal(row.status, "active");
    assert.equal(row.provider_subscription_id, subId);
    assert.equal(eventRow(`evt_r2_02_provider_${provider}`)!.processing_state, "ambiguous");
  }
});

await check("R2-02: legitimer Wechsel auf neue Abo-ID bleibt zulässig", async () => {
  seedUser("r2-02-switch");
  const created = 1_800_300_200;
  await applyStripeEvent({
    id: "evt_r2_02_switch_old",
    type: "customer.subscription.created",
    created,
    data: {
      object: {
        id: "sub_switch_old",
        customer: "cus_switch",
        status: "active",
        current_period_end: 1_900_000_000,
        metadata: { userId: "r2-02-switch" },
      },
    },
  });
  await applyStripeEvent({
    id: "evt_r2_02_switch_deleted",
    type: "customer.subscription.deleted",
    created: created + 1,
    data: {
      object: {
        id: "sub_switch_old",
        customer: "cus_switch",
        status: "canceled",
        metadata: { userId: "r2-02-switch" },
      },
    },
  });
  const switched = await applyStripeEvent({
    id: "evt_r2_02_switch_new",
    type: "customer.subscription.created",
    created: created + 2,
    data: {
      object: {
        id: "sub_switch_new",
        customer: "cus_switch",
        status: "active",
        current_period_end: 1_900_000_000,
        metadata: { userId: "r2-02-switch" },
      },
    },
  });
  assert.equal(switched.handled, true);
  let sub = get<{ status: string; provider_subscription_id: string }>(
    `SELECT status, provider_subscription_id FROM subscriptions WHERE user_id = 'r2-02-switch'`,
  )!;
  assert.equal(sub.status, "active");
  assert.equal(sub.provider_subscription_id, "sub_switch_new");
  const failed = await applyStripeEvent({
    id: "evt_r2_02_switch_new_fail",
    type: "invoice.payment_failed",
    created: created + 3,
    data: {
      object: {
        id: "in_switch_new",
        subscription: "sub_switch_new",
        customer: "cus_switch",
        attempt_count: 1,
        metadata: { userId: "r2-02-switch" },
      },
    },
  });
  assert.equal(failed.handled, true);
  sub = get<{ status: string; provider_subscription_id: string }>(
    `SELECT status, provider_subscription_id FROM subscriptions WHERE user_id = 'r2-02-switch'`,
  )!;
  assert.equal(sub.status, "past_due");
  assert.equal(sub.provider_subscription_id, "sub_switch_new");
  assert.equal(outboxCount(), 1, "Fehlermail des aktuellen neuen Abos bleibt zulässig");
});

await check("R2-03: verspätete Erstellung derselben Abo-ID hebt Kündigung nicht auf", async () => {
  seedUser("r2-03-same-second");
  const created = 1_800_400_000;
  await applyStripeEvent({
    id: "evt_r2_03_delete_first",
    type: "customer.subscription.deleted",
    created,
    data: {
      object: {
        id: "sub_terminal",
        customer: "cus_terminal",
        status: "canceled",
        metadata: { userId: "r2-03-same-second" },
      },
    },
  });
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'r2-03-same-second'`)!.status,
    "canceled",
  );
  await applyStripeEvent({
    id: "evt_r2_03_late_created",
    type: "customer.subscription.created",
    created,
    data: {
      object: {
        id: "sub_terminal",
        customer: "cus_terminal",
        status: "active",
        current_period_end: 1_900_000_000,
        metadata: { userId: "r2-03-same-second" },
      },
    },
  });
  const row = get<{ status: string; provider_subscription_id: string }>(
    `SELECT status, provider_subscription_id FROM subscriptions WHERE user_id = 'r2-03-same-second'`,
  )!;
  assert.equal(row.status, "canceled", "Endzustand derselben Abo-ID bleibt geschützt");
  assert.equal(row.provider_subscription_id, "sub_terminal");
  assert.equal(hasPremiumAccess("r2-03-same-second"), false, "keine tatsächlichen Premiumrechte");
  assert.equal(outboxCount(), 0);
});

await check("R2-03: auch spätere Erstellung derselben Abo-ID bleibt Konflikt", async () => {
  seedUser("r2-03-later-same");
  const created = 1_800_400_100;
  await applyStripeEvent({
    id: "evt_r2_03_later_delete",
    type: "customer.subscription.deleted",
    created,
    data: {
      object: {
        id: "sub_terminal_later",
        customer: "cus_terminal_later",
        status: "canceled",
        metadata: { userId: "r2-03-later-same" },
      },
    },
  });
  const late = await applyStripeEvent({
    id: "evt_r2_03_later_created",
    type: "customer.subscription.created",
    created: created + 30,
    data: {
      object: {
        id: "sub_terminal_later",
        customer: "cus_terminal_later",
        status: "active",
        current_period_end: 1_900_000_000,
        metadata: { userId: "r2-03-later-same" },
      },
    },
  });
  assert.equal(late.handled, false);
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'r2-03-later-same'`)!.status,
    "canceled",
  );
  assert.equal(hasPremiumAccess("r2-03-later-same"), false);
  assert.equal(eventRow("evt_r2_03_later_created")!.processing_state, "ambiguous");
});

await check("R2-03: Erstellung vor Löschung endet canceled; neue Abo-ID wird aktiv", async () => {
  seedUser("r2-03-reverse");
  const created = 1_800_400_200;
  await applyStripeEvent({
    id: "evt_r2_03_reverse_created",
    type: "customer.subscription.created",
    created,
    data: {
      object: {
        id: "sub_reverse",
        customer: "cus_reverse",
        status: "active",
        current_period_end: 1_900_000_000,
        metadata: { userId: "r2-03-reverse" },
      },
    },
  });
  await applyStripeEvent({
    id: "evt_r2_03_reverse_deleted",
    type: "customer.subscription.deleted",
    created,
    data: {
      object: {
        id: "sub_reverse",
        customer: "cus_reverse",
        status: "canceled",
        metadata: { userId: "r2-03-reverse" },
      },
    },
  });
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'r2-03-reverse'`)!.status,
    "canceled",
  );
  assert.equal(hasPremiumAccess("r2-03-reverse"), false);

  seedUser("r2-03-new-id");
  await applyStripeEvent({
    id: "evt_r2_03_newid_deleted",
    type: "customer.subscription.deleted",
    created,
    data: {
      object: {
        id: "sub_newid_old",
        customer: "cus_newid",
        status: "canceled",
        metadata: { userId: "r2-03-new-id" },
      },
    },
  });
  const newSub = await applyStripeEvent({
    id: "evt_r2_03_newid_created",
    type: "customer.subscription.created",
    created,
    data: {
      object: {
        id: "sub_newid_fresh",
        customer: "cus_newid",
        status: "active",
        current_period_end: 1_900_000_000,
        metadata: { userId: "r2-03-new-id" },
      },
    },
  });
  assert.equal(newSub.handled, true);
  const row = get<{ status: string; provider_subscription_id: string }>(
    `SELECT status, provider_subscription_id FROM subscriptions WHERE user_id = 'r2-03-new-id'`,
  )!;
  assert.equal(row.status, "active");
  assert.equal(row.provider_subscription_id, "sub_newid_fresh");
  assert.equal(hasPremiumAccess("r2-03-new-id"), true);
});

await check("R2-04: ein Recovery-Lauf verarbeitet dieselbe Ereignis-ID höchstens einmal und staffelt", async () => {
  seedUser("r2-04-retry-user");
  const baseSec = 1_800_500_000;
  const baseMs = baseSec * 1000;
  await applyStripeEvent(
    {
      id: "r2-04-unmapped",
      type: "invoice.paid",
      created: baseSec,
      data: { object: { id: "in_r2_04", customer: "cus_unmapped_r2_04" } },
    },
    { now: baseMs },
  );
  let row = get<{
    processing_state: string;
    processing_attempts: number;
    processed_at: string | null;
  }>(
    `SELECT processing_state, processing_attempts, processed_at FROM subscription_events
     WHERE provider_event_id = 'r2-04-unmapped'`,
  )!;
  assert.equal(row.processing_state, "pending");
  assert.equal(row.processing_attempts, 1);

  const first = await runPaymentRecovery({ now: baseMs + 60_000, batchLimit: 10 });
  assert.equal(first.processed, 1, "ein Lauf darf dieselbe ID nur einmal verarbeiten");
  row = get<{
    processing_state: string;
    processing_attempts: number;
    processed_at: string | null;
  }>(
    `SELECT processing_state, processing_attempts, processed_at FROM subscription_events
     WHERE provider_event_id = 'r2-04-unmapped'`,
  )!;
  assert.equal(row.processing_state, "pending");
  assert.equal(row.processing_attempts, 2);
  assert.equal(row.processed_at, null);
  const retryAt = get<{ next_attempt_at: string | null }>(
    `SELECT next_attempt_at FROM subscription_events WHERE provider_event_id = 'r2-04-unmapped'`,
  )!.next_attempt_at;
  assert.ok(retryAt && retryAt > new Date(baseMs + 60_000).toISOString(), "nächster Versuch liegt in der Zukunft");

  const immediate = await runPaymentRecovery({ now: baseMs + 60_000, batchLimit: 10 });
  assert.equal(immediate.processed, 0, "gestaffelter nächster Versuch läuft nicht sofort");

  const at = nowIso();
  run(
    `INSERT INTO subscriptions
       (id, user_id, plan, status, channel, provider, provider_customer_id, updated_at, created_at)
     VALUES ('sub-r2-04', 'r2-04-retry-user', 'premium', 'none', 'web', 'stripe', 'cus_unmapped_r2_04', ?, ?)`,
    at,
    at,
  );
  const mapped = await runPaymentRecovery({ now: baseMs + 240_000, batchLimit: 10 });
  assert.equal(mapped.processed, 1, "nach Ergänzung der Zuordnung genau eine Verarbeitung");
  row = get<{
    processing_state: string;
    processing_attempts: number;
    processed_at: string | null;
  }>(
    `SELECT processing_state, processing_attempts, processed_at FROM subscription_events
     WHERE provider_event_id = 'r2-04-unmapped'`,
  )!;
  assert.equal(row.processing_state, "done");
  assert.ok(row.processed_at);
  assert.equal(row.processing_attempts, 3);
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'r2-04-retry-user'`)!.status,
    "active",
  );
  const versionAfter = get<{ state_version: number }>(
    `SELECT state_version FROM subscriptions WHERE user_id = 'r2-04-retry-user'`,
  )!.state_version;
  const again = await runPaymentRecovery({ now: baseMs + 300_000, batchLimit: 10 });
  assert.equal(again.processed, 0, "abgeschlossene ID wird nicht erneut verarbeitet");
  assert.equal(
    get<{ state_version: number }>(`SELECT state_version FROM subscriptions WHERE user_id = 'r2-04-retry-user'`)!
      .state_version,
    versionAfter,
    "keine zweite Fachwirkung",
  );
});

await check("R2-04: mehrere offene Ereignisse kommen mit kleinem Batch fair voran", async () => {
  const baseSec = 1_800_500_500;
  const baseMs = baseSec * 1000;
  for (const [id, invoice, customer] of [
    ["r2-04-fair-a", "in_fair_a", "cus_fair_a"],
    ["r2-04-fair-b", "in_fair_b", "cus_fair_b"],
  ] as const) {
    await applyStripeEvent(
      {
        id,
        type: "invoice.paid",
        created: baseSec,
        data: { object: { id: invoice, customer } },
      },
      { now: baseMs },
    );
  }
  run(
    `UPDATE subscription_events SET created_at = ? WHERE provider_event_id = 'r2-04-fair-a'`,
    new Date(baseMs - 2000).toISOString(),
  );
  run(
    `UPDATE subscription_events SET created_at = ? WHERE provider_event_id = 'r2-04-fair-b'`,
    new Date(baseMs - 1000).toISOString(),
  );
  const first = await runPaymentRecovery({ now: baseMs + 60_000, batchLimit: 1 });
  assert.equal(first.processed, 1);
  const second = await runPaymentRecovery({ now: baseMs + 60_000, batchLimit: 1 });
  assert.equal(second.processed, 1);
  const rows = all<{ id: string; processing_state: string; processing_attempts: number }>(
    `SELECT provider_event_id AS id, processing_state, processing_attempts
     FROM subscription_events WHERE provider_event_id IN ('r2-04-fair-a', 'r2-04-fair-b')
     ORDER BY provider_event_id`,
  );
  for (const row of rows) {
    assert.equal(row.processing_state, "pending");
    assert.equal(row.processing_attempts, 2, `Ereignis ${row.id} muss im zweiten Lauf drankommen`);
  }
});

await check("R2-04/Outbox: Mailwiederholung je Lauf einmal, gestaffelt und fair", async () => {
  const now = 1_800_600_000_000;
  const first = enqueueMailSync(
    { to: "r2-04-a@example.test", subject: "A", text: "A", kind: "subscription" },
    { dedupeKey: "mail:r2-04-a", correlationId: "evt_r2_04_mail_a" },
  );
  const second = enqueueMailSync(
    { to: "r2-04-b@example.test", subject: "B", text: "B", kind: "subscription" },
    { dedupeKey: "mail:r2-04-b", correlationId: "evt_r2_04_mail_b" },
  );
  run(`UPDATE outbox_emails SET created_at = ? WHERE id = ?`, new Date(now - 2000).toISOString(), first.id);
  run(`UPDATE outbox_emails SET created_at = ? WHERE id = ?`, new Date(now - 1000).toISOString(), second.id);
  await withEmailKey(async () => {
    let requests = 0;
    await withFetch(
      async () => {
        requests++;
        return jsonResponse({ message: "temporär" }, 503);
      },
      async () => {
        const run1 = await runPaymentRecovery({ now, batchLimit: 1 });
        assert.equal(run1.mailsAttempted, 1);
        const run2 = await runPaymentRecovery({ now, batchLimit: 1 });
        assert.equal(run2.mailsAttempted, 1);
        const rows = all<{ id: string; attempts: number }>(
          `SELECT id, attempts FROM outbox_emails WHERE id IN (?, ?) ORDER BY id`,
          first.id,
          second.id,
        );
        assert.equal(requests, 2, "jede Mail einmal je Lauf");
        for (const row of rows) {
          assert.equal(row.attempts, 1, `Mail ${row.id} darf im zweiten Lauf nicht doppelt versucht werden`);
        }
        for (const row of rows) {
          const scheduled = get<{ next_attempt_at: string | null }>(
            `SELECT next_attempt_at FROM outbox_emails WHERE id = ?`,
            row.id,
          )!;
          assert.ok(
            scheduled.next_attempt_at && scheduled.next_attempt_at > new Date(now).toISOString(),
            "nächster Mailversuch liegt in der Zukunft",
          );
        }
        const immediate = await runPaymentRecovery({ now, batchLimit: 10 });
        assert.equal(immediate.mailsAttempted, 0, "gestaffelte Mails laufen nicht sofort erneut");
        const later = await runPaymentRecovery({ now: now + 7_200_000, batchLimit: 1 });
        assert.equal(later.mailsAttempted, 1);
        assert.equal(requests, 3);
      },
    );
  });
});

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} Prüfungen bestanden.`);
if (failed.length > 0) {
  for (const result of failed) console.error(result.detail);
  process.exitCode = 1;
}
