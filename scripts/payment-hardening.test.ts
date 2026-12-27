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
const { applyStripeEvent, cancelSubscription, queueStoreSubscriptionEndedTx, reconcileCheckoutSession } =
  await import("@/lib/payments");
const { enqueueMailSync } = await import("@/lib/mail");
const paymentsModule = await import("@/lib/payments");
const mailModule = await import("@/lib/mail");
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

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} Prüfungen bestanden.`);
if (failed.length > 0) {
  for (const result of failed) console.error(result.detail);
  process.exitCode = 1;
}
