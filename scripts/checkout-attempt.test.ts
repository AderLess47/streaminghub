/**
 * WP-01 R5: Dauerhafte, atomare Checkout-Vorgänge (R4-01).
 *
 * Prüft die Bibliothek `createWebCheckout`/`cancelCheckoutAttempt`, Webhook-
 * und Recovery-Pfade sowie die echte HTTP-Route
 * `POST /api/subscription/checkout` (nur Session/API-Helfer sind Test-Doubles).
 * Der Anbieter wird durch einen zustandsbehafteten Fake mit genau einer
 * Checkout-Sitzung pro Idempotenzschlüssel und gezählten Ablaufaufrufen ersetzt.
 */
import assert from "node:assert/strict";

process.env.EMAIL_API_KEY = "";
delete process.env.RESEND_API_KEY;
process.env.APP_URL = "http://localhost:3000";
// Nur synthetische Stripe-Testwerte; alle Aufrufe werden per fetch-Stub beantwortet.
process.env.STRIPE_SECRET_KEY = "sk_test_local_r5";
process.env.STRIPE_PRICE_ID = "price_month_r5";
process.env.STRIPE_PRICE_ID_ANNUAL = "price_year_r5";
process.env.STRIPE_CONVERSION_COUPON_ID = "coupon_conv_r5";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_local_r5";

const { all, get, nowIso, run } = await import("@/lib/db");
const {
  CHECKOUT_ATTEMPT_TTL_MS,
  CHECKOUT_EXPIRY_CLAIM_LEASE_MS,
  CHECKOUT_PROVIDER_KEY_WINDOW_MS,
  CHECKOUT_RECOVERY_BASE_DELAY_MS,
  MAX_CHECKOUT_EXPIRY_ATTEMPTS,
  applyStripeEvent,
  cancelCheckoutAttempt,
  createWebCheckout,
  reconcileCheckoutSession,
  runPaymentRecovery,
} = await import("@/lib/payments");
const { POST: checkoutPOST } = await import("@/app/api/subscription/checkout/route");
const { __setSessionUser } = await import("./fakes/api");

const results: { name: string; ok: boolean; detail?: string }[] = [];

async function check(name: string, body: () => Promise<void> | void) {
  resetDb();
  __setSessionUser(null);
  try {
    await body();
    results.push({ name, ok: true });
    console.log(`  \u2713 ${name}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail });
    console.log(`  \u2717 ${name}\n      ${detail.split("\n").join("\n      ")}`);
  } finally {
    __setSessionUser(null);
  }
}

function resetDb() {
  for (const table of [
    "checkout_attempts",
    "outbox_emails",
    "subscription_invoice_states",
    "subscription_events",
    "iap_receipts",
    "subscriptions",
    "devices",
    "email_suppressions",
    "audit_log",
    "rate_limits",
    "settings",
    "users",
  ]) {
    const exists = get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      table,
    );
    if (exists) run(`DELETE FROM ${table}`);
  }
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

function seedSubscriptionRow(
  userId: string,
  options: {
    status?: string;
    provider?: string;
    subscriptionId?: string | null;
    customerId?: string | null;
    trialUsedAt?: string | null;
    stateVersion?: number;
  } = {},
) {
  const at = nowIso();
  run(
    `INSERT INTO subscriptions
       (id, user_id, plan, status, channel, provider, provider_customer_id,
        provider_subscription_id, trial_used_at, state_version, updated_at, created_at)
     VALUES (?, ?, 'premium', ?, 'web', ?, ?, ?, ?, ?, ?, ?)`,
    `sub-row-${userId}`,
    userId,
    options.status ?? "none",
    options.provider ?? "none",
    options.customerId ?? null,
    options.subscriptionId ?? null,
    options.trialUsedAt ?? null,
    options.stateVersion ?? 0,
    at,
    at,
  );
}

function setSetting(key: string, value: string) {
  run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    value,
    nowIso(),
  );
}

function attemptRows(userId: string) {
  return all<{
    id: string;
    status: string;
    interval: string;
    price_id: string;
    coupon_id: string | null;
    email: string;
    locale: string;
    consent_accepted_at: string | null;
    consent_version: string | null;
    idempotency_key: string;
    provider_session_id: string | null;
    provider_session_url: string | null;
    claim_owner: string | null;
    claim_expires_at: string | null;
    subscription_state_version: number;
    expires_at: string;
    closed_at: string | null;
    close_reason: string | null;
    expiry_attempts: number;
    last_error: string | null;
    provider_result_unknown: number;
    provider_attempts: number;
    expiry_claim_owner: string | null;
    expiry_claim_expires_at: string | null;
    next_attempt_at: string | null;
    auto_retry_exhausted: number;
    attempt_origin: string | null;
  }>(
    `SELECT id, status, interval, price_id, coupon_id, email, locale,
            consent_accepted_at, consent_version, idempotency_key,
            provider_session_id, provider_session_url, claim_owner, claim_expires_at,
            subscription_state_version, expires_at, closed_at, close_reason,
            expiry_attempts, last_error, provider_result_unknown, provider_attempts,
            expiry_claim_owner, expiry_claim_expires_at, next_attempt_at,
            auto_retry_exhausted, attempt_origin
     FROM checkout_attempts WHERE user_id = ? ORDER BY created_at ASC, id ASC`,
    userId,
  );
}

/** Simuliert einen echten Prozessneustart: Verbindung schließen und DB-Init
 *  erneut durchlaufen (inklusive reconcileCheckoutAttemptsLocked). */
function simulateRestart() {
  const cache = globalThis as typeof globalThis & {
    __streaminghubDb?: { close?: () => void };
    __streaminghubStatements?: Map<string, unknown>;
  };
  try {
    cache.__streaminghubDb?.close?.();
  } catch {
    // Verbindung bereits geschlossen.
  }
  delete cache.__streaminghubDb;
  delete cache.__streaminghubStatements;
}

function subscriptionRow(userId: string) {
  return get<{
    status: string;
    provider: string;
    channel: string;
    provider_customer_id: string | null;
    provider_subscription_id: string | null;
    state_version: number;
    coupon_id: string | null;
    event_watermark: string | null;
  }>(
    `SELECT status, provider, channel, provider_customer_id, provider_subscription_id,
            state_version, coupon_id, event_watermark
     FROM subscriptions WHERE user_id = ?`,
    userId,
  );
}

function outboxCount() {
  return all<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)[0].c;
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

type FakeSession = {
  id: string;
  url: string;
  key: string;
  body: string;
  expired: boolean;
  completed: boolean;
  paymentStatus: string;
};

type ProviderHookContext = { key: string; body: URLSearchParams; bodyText: string };

function createProvider() {
  const sessionsByKey = new Map<string, FakeSession>();
  const sessionsById = new Map<string, FakeSession>();
  const createKeys: string[] = [];
  const createBodies: URLSearchParams[] = [];
  const expireCalls: string[] = [];
  let successfulExpires = 0;
  let failExpire = false;
  const failExpireIds = new Set<string>();
  let networkFailNextCreate = 0;
  let failNextCreateStatus = 0;
  let onCreate:
    | ((ctx: ProviderHookContext) => Promise<Response | null> | Response | null)
    | null = null;
  let onExpire:
    | ((sessionId: string) => Promise<Response | null> | Response | null)
    | null = null;
  let onSessionGet: ((sessionId: string) => Promise<Response | null> | Response | null) | null =
    null;
  let onSubscriptionGet:
    | ((subscriptionId: string) => Promise<Response | null> | Response | null)
    | null = null;

  function defaultSession(key: string, bodyText: string): FakeSession {
    const existing = sessionsByKey.get(key);
    if (existing) return existing;
    const id = `cs_${sessionsByKey.size + 1}`;
    const session: FakeSession = {
      id,
      url: `https://checkout.test/${id}`,
      key,
      body: bodyText,
      expired: false,
      completed: false,
      paymentStatus: "paid",
    };
    sessionsByKey.set(key, session);
    sessionsById.set(id, session);
    return session;
  }

  async function fetchHandler(url: string, init?: RequestInit) {
    if (url.endsWith("/v1/checkout/sessions") && init?.method === "POST") {
      const key = new Headers(init.headers).get("idempotency-key") ?? "";
      const bodyText = String(init.body ?? "");
      const body = new URLSearchParams(bodyText);
      createKeys.push(key);
      createBodies.push(body);
      if (onCreate) {
        const custom = await onCreate({ key, body, bodyText });
        if (custom) return custom;
      }
      if (networkFailNextCreate > 0) {
        networkFailNextCreate -= 1;
        throw new Error("simulierter Netzwerkabbruch vor Antwort");
      }
      if (failNextCreateStatus > 0) {
        const status = failNextCreateStatus;
        failNextCreateStatus = 0;
        return jsonResponse(
          {
            error: {
              type: status >= 500 ? "api_error" : "invalid_request_error",
              code: status === 409 ? "idempotency_error" : "simulated_error",
              message: "simulierter Anbieterfehler",
            },
          },
          status,
        );
      }
      const session = defaultSession(key, bodyText);
      return jsonResponse({ id: session.id, url: session.url });
    }
    if (url.includes("/v1/checkout/sessions/") && url.endsWith("/expire")) {
      const id = decodeURIComponent(
        url.split("/v1/checkout/sessions/")[1].split("/expire")[0],
      );
      expireCalls.push(id);
      if (onExpire) {
        const custom = await onExpire(id);
        if (custom) return custom;
      }
      if (failExpire || failExpireIds.has(id)) {
        return jsonResponse({ error: { code: "api_error", message: "expire nicht bestätigt" } }, 500);
      }
      const session = sessionsById.get(id);
      if (!session) return jsonResponse({ error: { message: "not found" } }, 404);
      if (session.completed) {
        return jsonResponse(
          { error: { code: "invalid_request", message: "Session is complete" } },
          400,
        );
      }
      if (session.expired) {
        return jsonResponse(
          { error: { code: "invalid_request", message: "Session already expired" } },
          400,
        );
      }
      session.expired = true;
      successfulExpires += 1;
      return jsonResponse({ id, status: "expired" });
    }
    if (url.includes("/v1/checkout/sessions/")) {
      const id = decodeURIComponent(url.split("/v1/checkout/sessions/")[1].split("?")[0]);
      if (onSessionGet) {
        const custom = await onSessionGet(id);
        if (custom) return custom;
      }
      const session = sessionsById.get(id);
      if (!session) return jsonResponse({ error: { message: "not found" } }, 404);
      const original = new URLSearchParams(session.body);
      const owner = original.get("metadata[userId]") ?? original.get("client_reference_id");
      return jsonResponse({
        id: session.id,
        object: "checkout.session",
        status: session.completed ? "complete" : session.expired ? "expired" : "open",
        payment_status: session.expired ? "unpaid" : session.paymentStatus,
        metadata: owner ? { userId: owner } : {},
        client_reference_id: owner,
      });
    }
    if (url.includes("/v1/subscriptions/")) {
      const id = decodeURIComponent(url.split("/v1/subscriptions/")[1].split("?")[0]);
      if (onSubscriptionGet) {
        const custom = await onSubscriptionGet(id);
        if (custom) return custom;
      }
      throw new Error(`unerwarteter Aboabruf: ${url}`);
    }
    throw new Error(`unerwarteter externer Aufruf: ${url}`);
  }

  async function withProvider(body: () => Promise<void>) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      fetchHandler(String(input), init)) as typeof fetch;
    try {
      await body();
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  return {
    withProvider,
    createKeys,
    createBodies,
    expireCalls,
    effectiveSessions: () =>
      [...sessionsById.values()].filter((s) => !s.expired && !s.completed).length,
    uniqueSessions: () => sessionsById.size,
    successfulExpires: () => successfulExpires,
    session: (id: string) => sessionsById.get(id),
    markCompleted(id: string, paymentStatus = "paid") {
      const session = sessionsById.get(id);
      if (session) {
        session.completed = true;
        session.paymentStatus = paymentStatus;
      }
    },
    setFailExpire(value: boolean) {
      failExpire = value;
    },
    setNetworkFailNextCreate(count: number) {
      networkFailNextCreate = count;
    },
    setFailNextCreateStatus(status: number) {
      failNextCreateStatus = status;
    },
    persistSession(key: string, bodyText: string) {
      return defaultSession(key, bodyText);
    },
    dropProviderKey(key: string) {
      // Simuliert den Ablauf des Anbieter-Idempotenzschlüssels: die alte
      // Sitzung bleibt wirksam, eine neue Anfrage mit demselben Schlüssel
      // würde jedoch eine neue Sitzung erzeugen.
      sessionsByKey.delete(key);
    },
    setFailExpireFor(ids: string[]) {
      failExpireIds.clear();
      for (const id of ids) failExpireIds.add(id);
    },
    distinctKeys: () => new Set(createKeys).size,
    setOnExpire(hook: ((sessionId: string) => Promise<Response | null> | Response | null) | null) {
      onExpire = hook;
    },
    setOnCreate(
      hook: ((ctx: ProviderHookContext) => Promise<Response | null> | Response | null) | null,
    ) {
      onCreate = hook;
    },
    setOnSessionGet(hook: ((sessionId: string) => Promise<Response | null> | Response | null) | null) {
      onSessionGet = hook;
    },
    setOnSubscriptionGet(
      hook: ((subscriptionId: string) => Promise<Response | null> | Response | null) | null,
    ) {
      onSubscriptionGet = hook;
    },
  };
}

function activeSubscriptionObject(subscriptionId: string, customerId: string, userId?: string) {
  return {
    id: subscriptionId,
    customer: customerId,
    status: "active",
    current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400,
    cancel_at_period_end: false,
    ...(userId ? { metadata: { userId } } : {}),
  };
}

async function postCheckout(
  userId: string,
  options: { interval?: "month" | "year"; email?: string; locale?: string } = {},
) {
  __setSessionUser({
    id: userId,
    email: options.email ?? `${userId}@example.test`,
    locale: options.locale ?? "de",
  } as never);
  const response = await checkoutPOST(
    new Request("http://localhost:3000/api/subscription/checkout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
        host: "localhost:3000",
        "x-forwarded-for": "127.0.0.1",
      },
      body: JSON.stringify({
        acceptTerms: true,
        acceptWithdrawalLoss: true,
        ...(options.interval ? { interval: options.interval } : {}),
      }),
    }),
  );
  const body = (await response.json()) as {
    ok?: boolean;
    url?: string;
    sessionId?: string;
    error?: { code?: string; message?: string };
  };
  return { status: response.status, body };
}

/* ------------------------------ Bibliothek ------------------------------- */

await check("R5-01: zwei Tabs seriell und Minutenwechsel setzen denselben Vorgang fort", async () => {
  seedUser("r5-serial");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 6, 1, 10, 0, 0);
  await provider.withProvider(async () => {
    const first = await createWebCheckout({
      userId: "r5-serial",
      email: "r5-serial@example.test",
      locale: "de",
      consentAcceptedAt: "2026-07-01T10:00:00.000Z",
      consentVersion: "2026-01",
      now: t0,
    });
    assert.equal(first.ok, true);
    assert.equal(first.ok && first.sessionId, "cs_1");
    assert.equal(first.ok && first.resumed, false);

    // Zweiter Tab, 60+ Sekunden später (Minutenwechsel), weiterhin innerhalb der TTL.
    const second = await createWebCheckout({
      userId: "r5-serial",
      email: "r5-serial@example.test",
      locale: "de",
      consentAcceptedAt: "2026-07-01T10:01:05.000Z",
      consentVersion: "2026-01",
      now: t0 + 65_000,
    });
    assert.equal(second.ok, true);
    assert.equal(second.ok && second.sessionId, "cs_1", "kein neuer Minutenschlüssel");
    assert.equal(second.ok && second.url, "https://checkout.test/cs_1");
    assert.equal(second.ok && second.resumed, true);
    assert.equal(second.ok && second.attemptId, first.ok ? first.attemptId : "missing");
    assert.equal(
      second.ok && second.consentAcceptedAt,
      "2026-07-01T10:00:00.000Z",
      "gespeicherter Zustimmungsnachweis bleibt gültig",
    );
    assert.equal(provider.createKeys.length, 1, "genau ein Anbieteraufruf");
    assert.match(provider.createKeys[0], /^checkout-attempt-/);
    assert.equal(provider.uniqueSessions(), 1, "genau eine wirksame Sitzung");
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.expireCalls.length, 0, "kein Ablaufaufruf");
    assert.equal(provider.createBodies[0].get("metadata[consentAcceptedAt]"), "2026-07-01T10:00:00.000Z");
    const attempts = attemptRows("r5-serial");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "ready");
    assert.equal(attempts[0].interval, "month");
    assert.equal(attempts[0].price_id, "price_month_r5");
    assert.equal(attempts[0].consent_accepted_at, "2026-07-01T10:00:00.000Z");
    const sub = subscriptionRow("r5-serial")!;
    assert.equal(sub.status, "pending");
    assert.equal(sub.provider, "stripe");
    assert.equal(sub.state_version, 1, "genau eine lokale Bindung");
    console.log(
      `MESSUNG r5-serial: sitzungen_erzeugt=1 wirksame_sitzungen=${provider.effectiveSessions()} ablaufaufrufe=${provider.expireCalls.length} versuche=${attempts.length}`,
    );
  });
});

await check("R5-01: TTL-Ablauf beendet die alte Sitzung vor einem neuen legitimen Versuch", async () => {
  seedUser("r5-ttl");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 6, 1, 11, 0, 0);
  await provider.withProvider(async () => {
    const first = await createWebCheckout({
      userId: "r5-ttl",
      email: "r5-ttl@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(first.ok, true);
    assert.equal(first.ok && first.sessionId, "cs_1");
    assert.equal(first.ok && first.expiresAt, new Date(t0 + CHECKOUT_ATTEMPT_TTL_MS).toISOString());

    const second = await createWebCheckout({
      userId: "r5-ttl",
      email: "r5-ttl@example.test",
      locale: "de",
      now: t0 + CHECKOUT_ATTEMPT_TTL_MS + 1,
    });
    assert.equal(second.ok, true);
    assert.equal(second.ok && second.sessionId, "cs_2", "neuer Versuch nach Ablauf");
    assert.notEqual(second.ok && second.attemptId, first.ok && first.attemptId);
    assert.equal(second.ok && second.resumed, false);
    assert.equal(provider.createKeys.length, 2);
    assert.notEqual(provider.createKeys[0], provider.createKeys[1], "neuer Schlüssel je neuem Vorgang");
    assert.deepEqual(provider.expireCalls, ["cs_1"], "alte Sitzung vor neuem Versuch bestätigt beendet");
    assert.equal(provider.successfulExpires(), 1);
    assert.equal(provider.effectiveSessions(), 1, "je Kauf höchstens eine wirksame Sitzung");
    const attempts = attemptRows("r5-ttl");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, "expired");
    assert.equal(attempts[0].close_reason, "ttl_elapsed");
    assert.ok(attempts[0].closed_at);
    assert.equal(attempts[0].expiry_attempts, 0, "Ablauf war vor dem ersten Neustart noch nicht versucht");
    assert.equal(attempts[1].status, "ready");
    assert.equal(attempts[1].provider_session_id, "cs_2");
    assert.equal(attempts[1].subscription_state_version, 2, "saubere Bindung nach vorherigem Vorgang");
    console.log(
      `MESSUNG r5-ttl: sitzungen_erzeugt=2 wirksame_sitzungen=${provider.effectiveSessions()} ablaufaufrufe=${provider.expireCalls.length}`,
    );
  });
});

await check("R5-01: verlorene Antwort ruft dieselbe Sitzung über denselben Idempotenzschlüssel ab", async () => {
  seedUser("r5-lost");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 6, 1, 12, 0, 0);
  await provider.withProvider(async () => {
    provider.setNetworkFailNextCreate(1);
    const failed = await createWebCheckout({
      userId: "r5-lost",
      email: "r5-lost@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(failed.ok, false);
    assert.equal(!failed.ok && failed.code, "provider_error");
    const pendingAttempt = attemptRows("r5-lost");
    assert.equal(pendingAttempt.length, 1);
    assert.equal(pendingAttempt[0].status, "creating");
    assert.equal(pendingAttempt[0].provider_session_id, null);
    assert.equal(pendingAttempt[0].claim_owner, null, "Lease nach Antwortverlust freigegeben");
    assert.ok(pendingAttempt[0].last_error);
    assert.equal(provider.uniqueSessions(), 0, "Anbieter hat die Sitzung noch nicht geliefert");

    const retry = await createWebCheckout({
      userId: "r5-lost",
      email: "r5-lost@example.test",
      locale: "de",
      now: t0 + 1_000,
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.ok && retry.sessionId, "cs_1");
    assert.equal(retry.ok && retry.resumed, false);
    assert.equal(provider.createKeys.length, 2);
    assert.equal(provider.createKeys[0], provider.createKeys[1], "identischer Idempotenzschlüssel");
    assert.equal(provider.uniqueSessions(), 1, "genau eine Sitzung je Schlüssel");
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.expireCalls.length, 0);
    const attempts = attemptRows("r5-lost");
    assert.equal(attempts.length, 1, "kein zweiter Vorgang");
    assert.equal(attempts[0].status, "ready");
    assert.equal(attempts[0].provider_session_id, "cs_1");
    assert.equal(attempts[0].last_error, null);
  });
});

await check("R5-01: Absturz nach Anbietererfolg vor lokaler Bestätigung setzt denselben Vorgang fort", async () => {
  seedUser("r5-crash");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 6, 1, 13, 0, 0);
  await provider.withProvider(async () => {
    let createdSession = "";
    await assert.rejects(
      () =>
        createWebCheckout({
          userId: "r5-crash",
          email: "r5-crash@example.test",
          locale: "de",
          now: t0,
          hooks: {
            afterProviderCreate: ({ sessionId }) => {
              createdSession = sessionId;
              throw new Error("simulierter Prozessabbruch vor lokaler Bestätigung");
            },
          },
        }),
      /simulierter Prozessabbruch/,
    );
    assert.equal(createdSession, "cs_1");
    const crashed = attemptRows("r5-crash");
    assert.equal(crashed.length, 1);
    assert.equal(crashed[0].status, "creating");
    assert.equal(crashed[0].provider_session_id, null, "lokale Bindung fehlt nach Absturz");
    assert.ok(crashed[0].claim_owner, "aktive Lease des abgestürzten Prozesses");
    assert.equal(subscriptionRow("r5-crash")!.state_version, 0);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);

    const blocked = await createWebCheckout({
      userId: "r5-crash",
      email: "r5-crash@example.test",
      locale: "de",
      now: t0 + 5_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(!blocked.ok && blocked.code, "in_progress");
    assert.equal(provider.createKeys.length, 1, "laufende Lease wird nicht übernommen");

    const resumed = await createWebCheckout({
      userId: "r5-crash",
      email: "r5-crash@example.test",
      locale: "de",
      now: t0 + 16_000,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.ok && resumed.sessionId, "cs_1");
    assert.equal(provider.createKeys.length, 2);
    assert.equal(provider.createKeys[0], provider.createKeys[1]);
    assert.equal(provider.uniqueSessions(), 1, "keine zweite Sitzung nach Absturz");
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.expireCalls.length, 0, "gültige Sitzung wird nicht storniert");
    const attempts = attemptRows("r5-crash");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "ready");
    assert.equal(attempts[0].provider_session_id, "cs_1");
    assert.equal(subscriptionRow("r5-crash")!.state_version, 1);
  });
});

await check("R5-01: Lease-Übernahme schützt die gültig gebundene Sitzung vor dem verspäteten alten Inhaber", async () => {
  seedUser("r5-lease");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 6, 1, 14, 0, 0);
  const started = deferred<void>();
  const releaseFirst = deferred<void>();
  let holdFirst = true;
  provider.setOnCreate(async ({ key, body, bodyText }) => {
    if (holdFirst) {
      holdFirst = false;
      started.resolve();
      await releaseFirst.promise;
      const session = provider.session("cs_1");
      assert.ok(session, "zweiter Inhaber hat die Sitzung gebunden");
      assert.equal(key, session.key);
      assert.ok(bodyText.length > 0);
      body.get("metadata[userId]");
      return jsonResponse({ id: session.id, url: session.url });
    }
    return null;
  });
  await provider.withProvider(async () => {
    const oldOwner = createWebCheckout({
      userId: "r5-lease",
      email: "r5-lease@example.test",
      locale: "de",
      now: t0,
    });
    await started.promise;
    const newOwner = await createWebCheckout({
      userId: "r5-lease",
      email: "r5-lease@example.test",
      locale: "de",
      now: t0 + 16_000,
    });
    assert.equal(newOwner.ok, true);
    assert.equal(newOwner.ok && newOwner.sessionId, "cs_1");
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.expireCalls.length, 0);

    releaseFirst.resolve();
    const late = await oldOwner;
    assert.equal(late.ok, true, "verspäteter gleicher Schlüssel liefert dieselbe gültige Sitzung");
    assert.equal(late.ok && late.sessionId, "cs_1");
    assert.equal(late.ok && late.resumed, true, "keine neue Bindung, keine Stornierung");
    assert.equal(late.ok && late.url, "https://checkout.test/cs_1");
    assert.equal(provider.expireCalls.length, 0, "gültige Sitzung wird nicht durch Verlierer beendet");
    assert.equal(provider.effectiveSessions(), 1);
    const attempts = attemptRows("r5-lease");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "ready");
    assert.equal(attempts[0].provider_session_id, "cs_1");
    assert.equal(subscriptionRow("r5-lease")!.state_version, 1);
  });
});

await check("R5-01: fehlgeschlagene Ablaufbestätigung blockiert sichtbar und wird bei Wiederholung bestätigt", async () => {
  seedUser("r5-expiry-fail");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 6, 1, 15, 0, 0);
  await provider.withProvider(async () => {
    const first = await createWebCheckout({
      userId: "r5-expiry-fail",
      email: "r5-expiry-fail@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(first.ok, true);
    provider.setFailExpire(true);
    const blocked = await createWebCheckout({
      userId: "r5-expiry-fail",
      email: "r5-expiry-fail@example.test",
      locale: "de",
      now: t0 + CHECKOUT_ATTEMPT_TTL_MS + 1,
    });
    assert.equal(blocked.ok, false);
    assert.equal(!blocked.ok && blocked.code, "expiry_failed");
    let attempts = attemptRows("r5-expiry-fail");
    assert.equal(attempts.length, 1, "kein neuer Vorgang vor Ablaufbestätigung");
    assert.equal(attempts[0].status, "expiring");
    assert.equal(attempts[0].close_reason, "ttl_elapsed");
    assert.equal(attempts[0].expiry_attempts, 1);
    assert.equal(attempts[0].last_error, "expire_failed");
    assert.equal(provider.createKeys.length, 1, "kein neuer Anbieteraufruf");
    assert.equal(provider.expireCalls.length, 1);
    assert.equal(provider.effectiveSessions(), 1, "alte Sitzung bleibt bis Bestätigung sichtbar");
    const blockedRouteState = subscriptionRow("r5-expiry-fail")!;
    assert.equal(blockedRouteState.status, "pending");

    provider.setFailExpire(false);
    const retried = await createWebCheckout({
      userId: "r5-expiry-fail",
      email: "r5-expiry-fail@example.test",
      locale: "de",
      now: t0 + CHECKOUT_ATTEMPT_TTL_MS + 2_000,
    });
    assert.equal(retried.ok, true);
    assert.equal(retried.ok && retried.sessionId, "cs_2");
    attempts = attemptRows("r5-expiry-fail");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, "expired");
    assert.equal(attempts[0].close_reason, "ttl_elapsed");
    assert.equal(attempts[0].expiry_attempts, 1);
    assert.equal(attempts[0].last_error, null);
    assert.equal(attempts[1].status, "ready");
    assert.deepEqual(provider.expireCalls, ["cs_1", "cs_1"]);
    assert.equal(provider.successfulExpires(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    console.log(
      `MESSUNG r5-expiry-fail: sitzungen_erzeugt=2 wirksame_sitzungen=${provider.effectiveSessions()} ablaufaufrufe=${provider.expireCalls.length} erfolgreich=${provider.successfulExpires()}`,
    );
  });
});

await check("R5-01: Abbruch gibt frei, Recovery schließt abgelaufene Vorgänge", async () => {
  seedUser("r5-abort");
  seedUser("r5-recovery");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 6, 1, 16, 0, 0);
  await provider.withProvider(async () => {
    const first = await createWebCheckout({
      userId: "r5-abort",
      email: "r5-abort@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(first.ok, true);
    const aborted = await cancelCheckoutAttempt("r5-abort", { now: t0 + 100 });
    assert.equal(aborted.ok, true);
    let attempts = attemptRows("r5-abort");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "aborted");
    assert.equal(attempts[0].close_reason, "aborted");
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
    assert.equal(provider.effectiveSessions(), 0);

    // Zweiter Vorgang läuft länger als die TTL des ersten; er bleibt gültig.
    const second = await createWebCheckout({
      userId: "r5-abort",
      email: "r5-abort@example.test",
      locale: "de",
      now: t0 + 60_000,
    });
    assert.equal(second.ok, true);
    assert.equal(second.ok && second.sessionId, "cs_2");
    assert.notEqual(second.ok && second.attemptId, first.ok && first.attemptId);
    attempts = attemptRows("r5-abort");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].status, "ready");

    // Recovery beendet einen abgelaufenen Vorgang eines anderen Kontos.
    const recovering = await createWebCheckout({
      userId: "r5-recovery",
      email: "r5-recovery@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(recovering.ok, true);
    assert.equal(recovering.ok && recovering.sessionId, "cs_3");
    provider.expireCalls.length = 0;
    const summary = await runPaymentRecovery({ now: t0 + CHECKOUT_ATTEMPT_TTL_MS + 1_000 });
    assert.equal(summary.checkoutAttemptsClosed, 1);
    assert.equal(summary.checkoutAttemptsExpiryFailed, 0);
    assert.equal(summary.openCheckoutAttempts, 1, "nur der gültige Vorgang von r5-abort bleibt offen");
    assert.deepEqual(provider.expireCalls, ["cs_3"]);
    const recovered = attemptRows("r5-recovery");
    assert.equal(recovered[0].status, "expired");
    assert.equal(recovered[0].close_reason, "ttl_elapsed");
    assert.equal(attemptRows("r5-abort")[1].status, "ready", "gültiger Vorgang bleibt unangetastet");
    assert.equal(provider.effectiveSessions(), 1, "wirksam bleibt nur cs_2");
  });
});

await check("R5-01: Aktivierung während des Aufrufs beendet nur die Verlierer-Sitzung", async () => {
  seedUser("r5-activate");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 6, 1, 17, 0, 0);
  const started = deferred<void>();
  const release = deferred<void>();
  provider.setOnCreate(async () => {
    started.resolve();
    await release.promise;
    return null;
  });
  await provider.withProvider(async () => {
    const creating = createWebCheckout({
      userId: "r5-activate",
      email: "r5-activate@example.test",
      locale: "de",
      now: t0,
    });
    await started.promise;
    const activated = await applyStripeEvent({
      id: "evt_r5_activate_during",
      type: "customer.subscription.updated",
      created: Math.floor(Date.now() / 1000) + 100,
      data: {
        object: activeSubscriptionObject("sub_activated", "cus_activated", "r5-activate"),
      },
    });
    assert.equal(activated.handled, true);
    assert.equal(activated.duplicate, false);
    const activeBefore = subscriptionRow("r5-activate")!;
    assert.equal(activeBefore.status, "active");
    assert.equal(activeBefore.provider_subscription_id, "sub_activated");
    assert.equal(attemptRows("r5-activate")[0].status, "expiring", "offener Vorgang sichtbar zur Ablaufbestätigung");

    release.resolve();
    const late = await creating;
    assert.equal(late.ok, false);
    assert.equal(!late.ok && late.code, "stale");
    assert.deepEqual(provider.expireCalls, ["cs_1"], "nur die verspätete Sitzung wird beendet");
    assert.equal(provider.effectiveSessions(), 0);
    const activeAfter = subscriptionRow("r5-activate")!;
    assert.deepEqual(activeAfter, activeBefore, "aktiviertes Abo wird nicht zurückgestuft oder überschrieben");
    assert.equal(attemptRows("r5-activate")[0].status, "superseded");
    assert.equal(attemptRows("r5-activate")[0].close_reason, "subscription_changed");
    assert.equal(outboxCount(), 0, "keine doppelte oder zusätzliche Mail");
  });
});

await check("R5-01: Kündigung während des Aufrufs bleibt erhalten; verspätete Sitzung wird beendet", async () => {
  seedUser("r5-cancel-during");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 6, 1, 18, 0, 0);
  const started = deferred<void>();
  const release = deferred<void>();
  provider.setOnCreate(async () => {
    started.resolve();
    await release.promise;
    return null;
  });
  await provider.withProvider(async () => {
    const creating = createWebCheckout({
      userId: "r5-cancel-during",
      email: "r5-cancel-during@example.test",
      locale: "de",
      now: t0,
    });
    await started.promise;
    const canceled = await applyStripeEvent({
      id: "evt_r5_cancel_during",
      type: "customer.subscription.updated",
      created: Math.floor(Date.now() / 1000) + 100,
      data: {
        object: {
          id: "sub_canceled",
          customer: "cus_canceled",
          status: "canceled",
          current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400,
          metadata: { userId: "r5-cancel-during" },
        },
      },
    });
    assert.equal(canceled.handled, true);
    const canceledBefore = subscriptionRow("r5-cancel-during")!;
    assert.equal(canceledBefore.status, "canceled");
    assert.equal(canceledBefore.provider_subscription_id, "sub_canceled");

    release.resolve();
    const late = await creating;
    assert.equal(late.ok, false);
    assert.equal(!late.ok && late.code, "stale");
    assert.equal(provider.expireCalls.length, 1);
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
    const canceledAfter = subscriptionRow("r5-cancel-during")!;
    assert.equal(canceledAfter.status, "canceled", "Kündigung bleibt erhalten");
    assert.equal(canceledAfter.provider_subscription_id, "sub_canceled");
    assert.deepEqual(canceledAfter, canceledBefore);
    assert.equal(provider.effectiveSessions(), 0);
    assert.equal(outboxCount(), 0);
  });
});

await check("R5-01: doppelte Zustellung und zweite Abo-ID erzeugen keine Doppelmail oder stille Übernahme", async () => {
  seedUser("r5-events");
  const provider = createProvider();
  provider.setOnSubscriptionGet((id) =>
    id === "sub_first"
      ? jsonResponse(activeSubscriptionObject("sub_first", "cus_first", "r5-events"))
      : null,
  );
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r5-events",
      email: "r5-events@example.test",
      locale: "de",
      now: Date.now(),
    });
    assert.equal(created.ok, true);
    assert.equal(created.ok && created.sessionId, "cs_1");

    const completed = {
      id: "evt_r5_checkout_once",
      type: "checkout.session.completed",
      created: Math.floor(Date.now() / 1000) + 100,
      data: {
        object: {
          id: "cs_1",
          subscription: "sub_first",
          customer: "cus_first",
          metadata: { userId: "r5-events" },
        },
      },
    };
    const first = await applyStripeEvent(completed);
    assert.equal(first.handled, true);
    assert.equal(first.duplicate, false);
    assert.equal(subscriptionRow("r5-events")!.status, "active");
    assert.equal(subscriptionRow("r5-events")!.provider_subscription_id, "sub_first");
    assert.equal(attemptRows("r5-events")[0].status, "completed");
    assert.equal(attemptRows("r5-events")[0].close_reason, "checkout_completed");
    assert.equal(outboxCount(), 1, "genau eine Bestätigungsmail");

    const duplicate = await applyStripeEvent(completed);
    assert.equal(duplicate.duplicate, true);
    assert.equal(outboxCount(), 1, "doppelte Zustellung erzeugt keine zweite Mail");
    assert.equal(subscriptionRow("r5-events")!.status, "active");

    // Zweite Abo-ID desselben Kunden: sichtbarer Konflikt, kein Überschreiben.
    const secondSub = await applyStripeEvent({
      id: "evt_r5_second_sub",
      type: "customer.subscription.created",
      created: Math.floor(Date.now() / 1000) + 200,
      data: {
        object: activeSubscriptionObject("sub_second", "cus_second", "r5-events"),
      },
    });
    assert.equal(secondSub.handled, false);
    assert.equal(secondSub.duplicate, false);
    assert.equal((secondSub as { reason?: string }).reason, "subscription_identity_mismatch");
    const conflict = get<{ processing_state: string; reconciliation_note: string | null; processed_at: string | null }>(
      `SELECT processing_state, reconciliation_note, processed_at FROM subscription_events
       WHERE provider_event_id = 'evt_r5_second_sub'`,
    )!;
    assert.equal(conflict.processing_state, "ambiguous");
    assert.equal(conflict.reconciliation_note, "subscription_identity_mismatch");
    assert.equal(conflict.processed_at, null, "Konflikt bleibt zur Abstimmung offen");
    const afterSecond = subscriptionRow("r5-events")!;
    assert.equal(afterSecond.status, "active");
    assert.equal(afterSecond.provider_subscription_id, "sub_first", "erste Bindung bleibt erhalten");
    assert.equal(outboxCount(), 1, "keine doppelte Mail durch zweite Abo-ID");

    // Fremde Kundenidentität darf das eigene Konto nicht still übernehmen.
    seedUser("r5-foreign-owner");
    seedSubscriptionRow("r5-foreign-owner", {
      status: "active",
      provider: "stripe",
      subscriptionId: "sub_foreign",
      customerId: "cus_foreign",
    });
    const foreign = await applyStripeEvent({
      id: "evt_r5_foreign_customer",
      type: "customer.subscription.updated",
      created: Math.floor(Date.now() / 1000) + 300,
      data: {
        object: activeSubscriptionObject("sub_foreign", "cus_foreign", "r5-events"),
      },
    });
    assert.equal(foreign.handled, false);
    assert.equal((foreign as { reason?: string }).reason, "customer_identity_mismatch");
    assert.equal(subscriptionRow("r5-events")!.provider_subscription_id, "sub_first");
    assert.equal(subscriptionRow("r5-foreign-owner")!.provider_subscription_id, "sub_foreign");
    assert.equal(outboxCount(), 1);
  });
});

/* --------------------------- Echte HTTP-Route --------------------------- */

await check("R5-Route: wechselndes consentAcceptedAt; Retry setzt Vorgang und Nachweis fort", async () => {
  seedUser("route-consent");
  const provider = createProvider();
  await provider.withProvider(async () => {
    const first = await postCheckout("route-consent");
    assert.equal(first.status, 200);
    assert.equal(first.body.ok, true);
    assert.equal(first.body.sessionId, "cs_1");
    const stored = attemptRows("route-consent")[0];
    assert.ok(stored.consent_accepted_at);
    const firstConsent = stored.consent_accepted_at;

    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = await postCheckout("route-consent");
    assert.equal(second.status, 200);
    assert.equal(second.body.ok, true);
    assert.equal(second.body.sessionId, "cs_1");
    assert.equal(second.body.url, first.body.url);
    assert.equal(provider.createKeys.length, 1, "Retry erzeugt keine zweite Sitzung");
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.expireCalls.length, 0);
    assert.equal(provider.createBodies[0].get("metadata[consentAcceptedAt]"), firstConsent);

    const audits = all<{ meta: string }>(
      `SELECT meta FROM audit_log WHERE action = 'subscription.checkout_attempt'
       AND actor_id = 'route-consent' ORDER BY rowid ASC`,
    );
    assert.equal(audits.length, 2);
    const parsed = audits.map(
      (row) =>
        JSON.parse(row.meta) as {
          ok: boolean;
          attemptId: string | null;
          consent: { acceptedAt: string; version: string; terms: boolean; withdrawalLoss: boolean };
        },
    );
    assert.equal(parsed[0].ok, true);
    assert.equal(parsed[1].ok, true);
    assert.equal(parsed[0].attemptId, stored.id);
    assert.equal(parsed[1].attemptId, stored.id);
    assert.equal(parsed[0].consent.acceptedAt, firstConsent);
    assert.equal(parsed[1].consent.acceptedAt, firstConsent, "Audit nutzt den gespeicherten Nachweis");
    assert.equal(parsed[1].consent.version, stored.consent_version);
    assert.equal(parsed[1].consent.terms, true);
    assert.equal(parsed[1].consent.withdrawalLoss, true);
  });
});

await check("R5-Route: zwei parallele Tabs erhalten höchstens einen Link und keine Stornierung", async () => {
  seedUser("route-parallel");
  const provider = createProvider();
  const started = deferred<void>();
  const release = deferred<void>();
  provider.setOnCreate(async () => {
    started.resolve();
    await release.promise;
    return null;
  });
  await provider.withProvider(async () => {
    const first = postCheckout("route-parallel");
    await started.promise;
    const second = await postCheckout("route-parallel");
    assert.equal(second.status, 409);
    assert.equal(second.body.error?.code, "conflict");
    assert.equal(second.body.ok, undefined);
    release.resolve();
    const firstResult = await first;
    assert.equal(firstResult.status, 200);
    assert.equal(firstResult.body.ok, true);
    assert.equal(firstResult.body.sessionId, "cs_1");
    assert.equal(provider.createKeys.length, 1, "nur ein Anbieteraufruf");
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.expireCalls.length, 0, "gültige Sitzung wird nicht beendet");
    const attempts = attemptRows("route-parallel");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "ready");

    const third = await postCheckout("route-parallel");
    assert.equal(third.status, 200);
    assert.equal(third.body.sessionId, "cs_1");
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.expireCalls.length, 0);
    assert.equal(provider.effectiveSessions(), 1);
  });
});

await check("R5-Route: Tarifwechsel und Coupon beenden den alten Vorgang vor dem neuen", async () => {
  seedUser("route-tariff");
  seedSubscriptionRow("route-tariff", { status: "none", trialUsedAt: "2026-06-01T00:00:00.000Z" });
  setSetting("annual_enabled", "1");
  setSetting("conversion_coupon_enabled", "1");
  const provider = createProvider();
  await provider.withProvider(async () => {
    const month = await postCheckout("route-tariff", { interval: "month" });
    assert.equal(month.status, 200);
    assert.equal(month.body.sessionId, "cs_1");
    assert.equal(provider.createBodies[0].get("line_items[0][price]"), "price_month_r5");
    assert.equal(provider.createBodies[0].get("discounts[0][coupon]"), "coupon_conv_r5");
    assert.equal(attemptRows("route-tariff")[0].coupon_id, "coupon_conv_r5");
    assert.equal(attemptRows("route-tariff")[0].interval, "month");

    const year = await postCheckout("route-tariff", { interval: "year" });
    assert.equal(year.status, 200);
    assert.equal(year.body.sessionId, "cs_2");
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
    assert.equal(provider.createBodies[1].get("line_items[0][price]"), "price_year_r5");
    assert.equal(provider.createBodies[1].get("discounts[0][coupon]"), "coupon_conv_r5");
    let attempts = attemptRows("route-tariff");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, "superseded");
    assert.equal(attempts[0].close_reason, "parameters_changed");
    assert.equal(attempts[1].status, "ready");
    assert.equal(attempts[1].interval, "year");
    assert.equal(attempts[1].price_id, "price_year_r5");
    assert.equal(attempts[1].coupon_id, "coupon_conv_r5");

    // Coupon entfällt: neuer Vorgang mit Monatspreis und ohne Rabatt, alter beendet.
    run(`UPDATE subscriptions SET trial_used_at = NULL WHERE user_id = 'route-tariff'`);
    const monthNoCoupon = await postCheckout("route-tariff", { interval: "month" });
    assert.equal(monthNoCoupon.status, 200);
    assert.equal(monthNoCoupon.body.sessionId, "cs_3");
    assert.deepEqual(provider.expireCalls, ["cs_1", "cs_2"]);
    assert.equal(provider.createBodies[2].get("line_items[0][price]"), "price_month_r5");
    assert.equal(provider.createBodies[2].get("discounts[0][coupon]"), null);
    assert.equal(provider.createBodies[2].get("metadata[coupon]"), null);
    assert.equal(provider.createBodies[2].get("metadata[userId]"), "route-tariff");
    attempts = attemptRows("route-tariff");
    assert.equal(attempts.length, 3);
    assert.equal(attempts[0].status, "superseded");
    assert.equal(attempts[1].status, "superseded");
    assert.equal(attempts[1].close_reason, "parameters_changed");
    assert.equal(attempts[2].status, "ready");
    assert.equal(attempts[2].coupon_id, null);
    assert.equal(provider.uniqueSessions(), 3);
    assert.equal(provider.effectiveSessions(), 1, "genau eine wirksame Sitzung nach mehreren Wechseln");
    console.log(
      `MESSUNG route-tariff: sitzungen_erzeugt=3 wirksame_sitzungen=${provider.effectiveSessions()} ablaufaufrufe=${provider.expireCalls.length}`,
    );
  });
});

await check("R5-Route: Ablauf, fehlgeschlagene Ablaufbestätigung und neues legitimes Abo", async () => {
  seedUser("route-complete");
  const provider = createProvider();
  await provider.withProvider(async () => {
    const first = await postCheckout("route-complete");
    assert.equal(first.status, 200);
    assert.equal(first.body.sessionId, "cs_1");

    // Ablauf vortäuschen: die Route muss vor jedem neuen Versuch bestätigen.
    run(
      `UPDATE checkout_attempts SET expires_at = '2000-01-01T00:00:00.000Z' WHERE user_id = 'route-complete'`,
    );
    provider.setFailExpire(true);
    const failed = await postCheckout("route-complete");
    assert.equal(failed.status, 409);
    assert.equal(failed.body.error?.code, "conflict");
    let attempts = attemptRows("route-complete");
    assert.equal(attempts.length, 1, "kein neuer Vorgang bei fehlgeschlagener Bestätigung");
    assert.equal(attempts[0].status, "expiring");
    assert.equal(attempts[0].close_reason, "ttl_elapsed");
    assert.equal(attempts[0].expiry_attempts, 1);
    assert.equal(attempts[0].last_error, "expire_failed");
    assert.equal(provider.createKeys.length, 1, "kein neuer Anbieteraufruf");
    assert.deepEqual(provider.expireCalls, ["cs_1"]);

    provider.setFailExpire(false);
    const retried = await postCheckout("route-complete");
    assert.equal(retried.status, 200);
    assert.equal(retried.body.sessionId, "cs_2");
    assert.deepEqual(provider.expireCalls, ["cs_1", "cs_1"]);
    attempts = attemptRows("route-complete");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, "expired");
    assert.equal(attempts[0].close_reason, "ttl_elapsed");
    assert.equal(attempts[0].last_error, null);
    assert.equal(attempts[1].status, "ready");
    assert.equal(provider.createKeys.length, 2);
    assert.notEqual(provider.createKeys[0], provider.createKeys[1]);
    assert.equal(provider.effectiveSessions(), 1);

    // Abschluss der zweiten Sitzung setzt den Vorgang auf completed und mailt einmal.
    provider.setOnSessionGet((id) =>
      id === "cs_2"
        ? jsonResponse({
            id: "cs_2",
            created: Math.floor(Date.now() / 1000),
            status: "complete",
            payment_status: "paid",
            customer: "cus_route-complete",
            metadata: { userId: "route-complete" },
            subscription: activeSubscriptionObject("sub_route_complete", "cus_route-complete"),
          })
        : null,
    );
    const confirmed = await reconcileCheckoutSession("cs_2", "route-complete");
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.ok && confirmed.status, "active");
    provider.markCompleted("cs_2");
    attempts = attemptRows("route-complete");
    assert.equal(attempts[1].status, "completed");
    assert.equal(attempts[1].close_reason, "checkout_completed");
    assert.equal(outboxCount(), 1);
    assert.equal(subscriptionRow("route-complete")!.status, "active");

    // Kündigung, danach ist ein neues legitimes Abo möglich (neuer Vorgang).
    const deleted = await applyStripeEvent({
      id: "evt_route_complete_deleted",
      type: "customer.subscription.deleted",
      created: Math.floor(Date.now() / 1000) + 10,
      data: {
        object: {
          ...activeSubscriptionObject("sub_route_complete", "cus_route-complete"),
          status: "canceled",
        },
      },
    });
    assert.equal(deleted.handled, true);
    assert.equal(subscriptionRow("route-complete")!.status, "canceled");
    assert.equal(provider.effectiveSessions(), 0);

    const newSubscription = await postCheckout("route-complete");
    assert.equal(newSubscription.status, 200);
    assert.equal(newSubscription.body.sessionId, "cs_3");
    attempts = attemptRows("route-complete");
    assert.equal(attempts.length, 3);
    assert.equal(attempts[0].status, "expired");
    assert.equal(attempts[1].status, "completed");
    assert.equal(attempts[2].status, "ready");
    assert.notEqual(attempts[2].id, attempts[1].id);
    assert.notEqual(attempts[2].idempotency_key, attempts[1].idempotency_key);
    assert.equal(provider.createKeys.length, 3);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(outboxCount(), 1, "kein neuer Checkout ohne Zahlung erzeugt keine Mail");
  });
});

await check("R5-Route: Abbruch beendet die Sitzung; ein neuer Versuch ist sofort legitim", async () => {
  seedUser("route-abort");
  const provider = createProvider();
  await provider.withProvider(async () => {
    const first = await postCheckout("route-abort");
    assert.equal(first.status, 200);
    assert.equal(first.body.sessionId, "cs_1");
    const cancel = await cancelCheckoutAttempt("route-abort");
    assert.equal(cancel.ok, true);
    let attempts = attemptRows("route-abort");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "aborted");
    assert.equal(attempts[0].close_reason, "aborted");
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
    assert.equal(provider.effectiveSessions(), 0);

    const second = await postCheckout("route-abort");
    assert.equal(second.status, 200);
    assert.equal(second.body.sessionId, "cs_2");
    assert.notEqual(second.body.sessionId, first.body.sessionId);
    attempts = attemptRows("route-abort");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].status, "ready");
    assert.equal(provider.createKeys.length, 2);
    assert.notEqual(provider.createKeys[0], provider.createKeys[1]);
    assert.equal(provider.effectiveSessions(), 1);
  });
});

await check("R5-Route: Konten, Verträge und Zustimmungen bleiben getrennt", async () => {
  seedUser("route-account-a");
  seedUser("route-account-b");
  const provider = createProvider();
  await provider.withProvider(async () => {
    const a = await postCheckout("route-account-a");
    assert.equal(a.status, 200);
    assert.equal(a.body.sessionId, "cs_1");
    await new Promise((resolve) => setTimeout(resolve, 15));
    const b = await postCheckout("route-account-b");
    assert.equal(b.status, 200);
    assert.equal(b.body.sessionId, "cs_2");
    assert.notEqual(a.body.url, b.body.url);

    await new Promise((resolve) => setTimeout(resolve, 15));
    const aRetry = await postCheckout("route-account-a");
    assert.equal(aRetry.status, 200);
    assert.equal(aRetry.body.sessionId, "cs_1", "Retry von Konto A erhält nicht die Sitzung von B");
    assert.equal(aRetry.body.url, a.body.url);
    assert.equal(provider.createKeys.length, 2, "je Konto genau ein Anbieteraufruf");
    assert.equal(provider.effectiveSessions(), 2);
    assert.equal(provider.expireCalls.length, 0);

    const attemptA = attemptRows("route-account-a")[0];
    const attemptB = attemptRows("route-account-b")[0];
    assert.ok(attemptA.consent_accepted_at);
    assert.ok(attemptB.consent_accepted_at);
    assert.notEqual(attemptA.consent_accepted_at, attemptB.consent_accepted_at);
    assert.equal(provider.createBodies[0].get("metadata[userId]"), "route-account-a");
    assert.equal(provider.createBodies[0].get("customer_email"), "route-account-a@example.test");
    assert.equal(provider.createBodies[1].get("metadata[userId]"), "route-account-b");
    assert.equal(provider.createBodies[1].get("customer_email"), "route-account-b@example.test");
    assert.equal(provider.createBodies[0].get("metadata[consentAcceptedAt]"), attemptA.consent_accepted_at);
    assert.equal(provider.createBodies[1].get("metadata[consentAcceptedAt]"), attemptB.consent_accepted_at);

    const audits = all<{ actor_id: string; meta: string }>(
      `SELECT actor_id, meta FROM audit_log WHERE action = 'subscription.checkout_attempt'
       ORDER BY rowid ASC`,
    );
    assert.equal(audits.length, 3);
    const auditA = audits
      .filter((row) => row.actor_id === "route-account-a")
      .map((row) => JSON.parse(row.meta) as { attemptId: string; consent: { acceptedAt: string } });
    const auditB = audits
      .filter((row) => row.actor_id === "route-account-b")
      .map((row) => JSON.parse(row.meta) as { attemptId: string; consent: { acceptedAt: string } });
    assert.equal(auditA.length, 2);
    assert.equal(auditB.length, 1);
    for (const entry of auditA) {
      assert.equal(entry.attemptId, attemptA.id);
      assert.equal(entry.consent.acceptedAt, attemptA.consent_accepted_at);
    }
    assert.equal(auditB[0].attemptId, attemptB.id);
    assert.equal(auditB[0].consent.acceptedAt, attemptB.consent_accepted_at);
    assert.notEqual(auditA[0].consent.acceptedAt, auditB[0].consent.acceptedAt);

    // Fremde Sitzung darf nicht für ein anderes Konto bestätigt werden.
    provider.setOnSessionGet((id) =>
      id === "cs_1"
        ? jsonResponse({
            id: "cs_1",
            created: Math.floor(Date.now() / 1000),
            status: "complete",
            payment_status: "paid",
            customer: "cus_route_a",
            metadata: { userId: "route-account-a" },
            subscription: activeSubscriptionObject("sub_route_a", "cus_route_a"),
          })
        : null,
    );
    const forbidden = await reconcileCheckoutSession("cs_1", "route-account-b");
    assert.equal(forbidden.ok, false);
    assert.equal(!forbidden.ok && forbidden.code, "forbidden");
    assert.equal(subscriptionRow("route-account-b")!.status, "pending");
    assert.equal(subscriptionRow("route-account-b")!.provider_subscription_id, null);
    assert.equal(outboxCount(), 0);

    const confirmedA = await reconcileCheckoutSession("cs_1", "route-account-a");
    assert.equal(confirmedA.ok, true);
    assert.equal(subscriptionRow("route-account-a")!.status, "active");
    assert.equal(subscriptionRow("route-account-a")!.provider_subscription_id, "sub_route_a");
    assert.equal(subscriptionRow("route-account-b")!.status, "pending", "Konto B bleibt unberührt");
    assert.equal(subscriptionRow("route-account-b")!.provider_subscription_id, null);
    assert.equal(attemptRows("route-account-a")[0].status, "completed");
    assert.equal(attemptRows("route-account-b")[0].status, "ready");
    assert.equal(outboxCount(), 1);
  });
});

/* ------------------- WP-01 R6: R5-01-Regressionstests ------------------ */

async function loseProviderResponse(
  provider: ReturnType<typeof createProvider>,
  userId: string,
  now: number,
  extra: { couponId?: string | null; interval?: "month" | "year" } = {},
) {
  provider.setOnCreate(async ({ key, bodyText }) => {
    // Anbieter erstellt die Sitzung erfolgreich; die Antwort geht verloren.
    // Die Sitzung bleibt beim Anbieter bestehen und wird nicht entfernt.
    provider.persistSession(key, bodyText);
    throw new Error("Antwortverlust nach Anbietererfolg");
  });
  const lost = await createWebCheckout({
    userId,
    email: `${userId}@example.test`,
    locale: "de",
    now,
    ...extra,
  });
  assert.equal(lost.ok, false);
  assert.equal(!lost.ok && lost.code, "provider_error");
  provider.setOnCreate(null);
  return lost;
}

async function lostResponseThenErrorCase(status: number, userId: string) {
  seedUser(userId);
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 1, 10, 0, 0);
  await provider.withProvider(async () => {
    await loseProviderResponse(provider, userId, t0);
    const afterLoss = attemptRows(userId);
    assert.equal(afterLoss.length, 1);
    assert.equal(afterLoss[0].status, "creating");
    assert.equal(afterLoss[0].provider_result_unknown, 1);
    assert.equal(afterLoss[0].provider_session_id, null);
    assert.equal(afterLoss[0].claim_owner, null);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);

    // Wiederholung erhält einen Fehler, bevor der Anbieter die bestehende
    // Sitzung zurückliefert. Das frühere unbekannte Ergebnis bleibt bestehen.
    provider.setFailNextCreateStatus(status);
    const retry = await createWebCheckout({
      userId,
      email: `${userId}@example.test`,
      locale: "de",
      now: t0 + 1_000,
    });
    assert.equal(retry.ok, false);
    assert.equal(!retry.ok && retry.code, "provider_error");
    const afterFailure = attemptRows(userId);
    assert.equal(afterFailure.length, 1, "kein neuer Vorgang und kein neuer Schlüssel");
    assert.equal(afterFailure[0].status, "creating", "nicht als failed freigegeben");
    assert.equal(afterFailure[0].provider_result_unknown, 1);
    assert.equal(afterFailure[0].idempotency_key, afterLoss[0].idempotency_key);
    assert.equal(afterFailure[0].claim_owner, null);
    assert.equal(provider.distinctKeys(), 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.expireCalls.length, 0);

    // Erst der erfolgreiche idempotente Abruf klärt das Ergebnis.
    const resolved = await createWebCheckout({
      userId,
      email: `${userId}@example.test`,
      locale: "de",
      now: t0 + 2_000,
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.ok && resolved.sessionId, "cs_1");
    const final = attemptRows(userId);
    assert.equal(final.length, 1);
    assert.equal(final[0].status, "ready");
    assert.equal(final[0].provider_result_unknown, 0);
    assert.equal(final[0].provider_session_id, "cs_1");
    assert.equal(provider.distinctKeys(), 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    console.log(
      `MESSUNG r6-lost-http-${status}: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length}`,
    );
  });
}

await check("R6/R5-01-A: Erfolg → Antwortverlust → HTTP 503 → Retry hält Schlüssel und Sitzung stabil", () =>
  lostResponseThenErrorCase(503, "r6-lost-503"));
await check("R6/R5-01-B: Erfolg → Antwortverlust → HTTP 500 → Retry hält Schlüssel und Sitzung stabil", () =>
  lostResponseThenErrorCase(500, "r6-lost-500"));
await check("R6/R5-01-C: Erfolg → Antwortverlust → HTTP 429 → Retry hält Schlüssel und Sitzung stabil", () =>
  lostResponseThenErrorCase(429, "r6-lost-429"));

await check("R6/R5-01-D: Erfolg → Antwortverlust → Couponwechsel beendet alte Sitzung vor neuem Vorgang", async () => {
  seedUser("r6-coupon");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 1, 11, 0, 0);
  await provider.withProvider(async () => {
    await loseProviderResponse(provider, "r6-coupon", t0, { couponId: null });
    const changed = await createWebCheckout({
      userId: "r6-coupon",
      email: "r6-coupon@example.test",
      locale: "de",
      couponId: "coupon_conv_r5",
      now: t0 + 1_000,
    });
    assert.equal(changed.ok, true);
    assert.equal(changed.ok && changed.sessionId, "cs_2");
    const attempts = attemptRows("r6-coupon");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, "superseded");
    assert.equal(attempts[0].close_reason, "parameters_changed");
    assert.equal(attempts[0].provider_session_id, "cs_1");
    assert.equal(attempts[1].status, "ready");
    assert.equal(attempts[1].coupon_id, "coupon_conv_r5");
    assert.notEqual(attempts[0].idempotency_key, attempts[1].idempotency_key);
    assert.equal(provider.distinctKeys(), 2);
    assert.equal(provider.uniqueSessions(), 2);
    assert.equal(provider.effectiveSessions(), 1);
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
    assert.equal(provider.createKeys[1], attempts[0].idempotency_key, "alter Schlüssel nur zur Klärung der alten Sitzung");
    assert.equal(provider.createBodies[1].get("discounts[0][coupon]"), null, "Originalparameter bleiben erhalten");
    assert.equal(provider.createBodies[2].get("discounts[0][coupon]"), "coupon_conv_r5");
    console.log(
      `MESSUNG r6-coupon: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length}`,
    );
  });
});

await check("R6/R5-01-E: Erfolg → Antwortverlust → Tarifwechsel beendet alte Sitzung vor neuem Vorgang", async () => {
  seedUser("r6-interval");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 1, 12, 0, 0);
  await provider.withProvider(async () => {
    await loseProviderResponse(provider, "r6-interval", t0, { interval: "month" });
    const changed = await createWebCheckout({
      userId: "r6-interval",
      email: "r6-interval@example.test",
      locale: "de",
      interval: "year",
      now: t0 + 1_000,
    });
    assert.equal(changed.ok, true);
    assert.equal(changed.ok && changed.sessionId, "cs_2");
    const attempts = attemptRows("r6-interval");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, "superseded");
    assert.equal(attempts[0].close_reason, "parameters_changed");
    assert.equal(attempts[1].status, "ready");
    assert.equal(attempts[1].interval, "year");
    assert.equal(attempts[1].price_id, "price_year_r5");
    assert.equal(provider.distinctKeys(), 2);
    assert.equal(provider.uniqueSessions(), 2);
    assert.equal(provider.effectiveSessions(), 1);
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
    assert.equal(provider.createBodies[1].get("line_items[0][price]"), "price_month_r5", "alte Originalparameter");
    assert.equal(provider.createBodies[2].get("line_items[0][price]"), "price_year_r5");
    console.log(
      `MESSUNG r6-interval: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length}`,
    );
  });
});

await check("R6/R5-01-F: Erfolg → Antwortverlust → Abbruchfunktion klärt alte Sitzung vor Freigabe", async () => {
  seedUser("r6-abort-lost");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 1, 13, 0, 0);
  await provider.withProvider(async () => {
    await loseProviderResponse(provider, "r6-abort-lost", t0);
    const canceled = await cancelCheckoutAttempt("r6-abort-lost", { now: t0 + 1_000 });
    assert.equal(canceled.ok, true);
    const attempts = attemptRows("r6-abort-lost");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "aborted");
    assert.equal(attempts[0].provider_session_id, "cs_1");
    assert.equal(attempts[0].provider_result_unknown, 0);
    assert.equal(provider.distinctKeys(), 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 0);
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
    console.log(
      `MESSUNG r6-abort-lost: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length}`,
    );
  });
});

await check("R6/R5-01-G: Erfolg → Antwortverlust → Prozessneustart setzt denselben Vorgang fort", async () => {
  seedUser("r6-restart-lost");
  const provider = createProvider();
  const t0 = Date.now();
  await provider.withProvider(async () => {
    await loseProviderResponse(provider, "r6-restart-lost", t0);
    simulateRestart();
    const afterRestart = attemptRows("r6-restart-lost");
    assert.equal(afterRestart.length, 1);
    assert.equal(afterRestart[0].status, "creating");
    assert.equal(afterRestart[0].provider_result_unknown, 1);
    const resumed = await createWebCheckout({
      userId: "r6-restart-lost",
      email: "r6-restart-lost@example.test",
      locale: "de",
      now: Date.now() + 1_000,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.ok && resumed.sessionId, "cs_1");
    const final = attemptRows("r6-restart-lost");
    assert.equal(final.length, 1);
    assert.equal(final[0].status, "ready");
    assert.equal(final[0].idempotency_key, afterRestart[0].idempotency_key);
    assert.equal(provider.distinctKeys(), 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.expireCalls.length, 0);
    console.log(
      `MESSUNG r6-restart-lost: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length}`,
    );
  });
});

await check("R6/R5-01-H: Erfolg → Antwortverlust → TTL-Ablauf löst über Anbieterklärung ab", async () => {
  seedUser("r6-ttl-lost");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 1, 14, 0, 0);
  await provider.withProvider(async () => {
    await loseProviderResponse(provider, "r6-ttl-lost", t0);
    const afterTtl = await createWebCheckout({
      userId: "r6-ttl-lost",
      email: "r6-ttl-lost@example.test",
      locale: "de",
      now: t0 + CHECKOUT_ATTEMPT_TTL_MS + 1,
    });
    assert.equal(afterTtl.ok, true);
    assert.equal(afterTtl.ok && afterTtl.sessionId, "cs_2");
    const attempts = attemptRows("r6-ttl-lost");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, "expired");
    assert.equal(attempts[0].close_reason, "ttl_elapsed");
    assert.equal(attempts[0].provider_session_id, "cs_1");
    assert.equal(attempts[1].status, "ready");
    assert.notEqual(attempts[0].idempotency_key, attempts[1].idempotency_key);
    assert.equal(provider.distinctKeys(), 2);
    assert.equal(provider.uniqueSessions(), 2);
    assert.equal(provider.effectiveSessions(), 1);
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
    console.log(
      `MESSUNG r6-ttl-lost: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length}`,
    );
  });
});

await check("R6/R5-01-I: Erfolg → Antwortverlust → Recovery-Fehler bleibt sichtbar und wird nach Backoff geklärt", async () => {
  seedUser("r6-recovery-lost");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 1, 15, 0, 0);
  await provider.withProvider(async () => {
    await loseProviderResponse(provider, "r6-recovery-lost", t0);
    const recoveryAt = t0 + CHECKOUT_ATTEMPT_TTL_MS + 1_000;
    provider.setFailNextCreateStatus(503);
    const first = await runPaymentRecovery({ now: recoveryAt, batchLimit: 1 });
    assert.equal(first.checkoutAttemptsClosed, 0);
    assert.equal(first.checkoutAttemptsExpiryFailed, 1);
    let attempts = attemptRows("r6-recovery-lost");
    assert.equal(attempts[0].status, "expiring");
    assert.equal(attempts[0].provider_result_unknown, 1);
    assert.equal(attempts[0].expiry_attempts, 1);
    assert.equal(attempts[0].provider_session_id, null);
    assert.equal(
      attempts[0].next_attempt_at,
      new Date(recoveryAt + CHECKOUT_RECOVERY_BASE_DELAY_MS).toISOString(),
    );
    assert.equal(provider.expireCalls.length, 0);

    const secondAt = recoveryAt + CHECKOUT_RECOVERY_BASE_DELAY_MS + 1;
    provider.setFailExpire(true);
    const second = await runPaymentRecovery({ now: secondAt, batchLimit: 1 });
    assert.equal(second.checkoutAttemptsClosed, 0);
    assert.equal(second.checkoutAttemptsExpiryFailed, 1);
    attempts = attemptRows("r6-recovery-lost");
    assert.equal(attempts[0].status, "expiring");
    assert.equal(attempts[0].provider_session_id, "cs_1");
    assert.equal(attempts[0].provider_result_unknown, 0);
    assert.equal(attempts[0].expiry_attempts, 2);
    assert.equal(attempts[0].last_error, "expire_failed");
    assert.equal(
      attempts[0].next_attempt_at,
      new Date(secondAt + CHECKOUT_RECOVERY_BASE_DELAY_MS * 2).toISOString(),
    );
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
    const stillBlocked = await createWebCheckout({
      userId: "r6-recovery-lost",
      email: "r6-recovery-lost@example.test",
      locale: "de",
      now: secondAt + 1,
    });
    assert.equal(stillBlocked.ok, false);
    assert.equal(!stillBlocked.ok && stillBlocked.code, "expiry_failed");
    assert.equal(provider.distinctKeys(), 1, "kein neuer Schlüssel während ungeklärtem Ablauf");
    assert.equal(provider.effectiveSessions(), 1);
    attempts = attemptRows("r6-recovery-lost");
    assert.equal(attempts[0].status, "expiring");
    assert.equal(attempts[0].expiry_attempts, 3);
    assert.ok(attempts[0].next_attempt_at);

    const finalAt = Date.parse(attempts[0].next_attempt_at!) + 1;
    provider.setFailExpire(false);
    const third = await runPaymentRecovery({ now: finalAt, batchLimit: 1 });
    assert.equal(third.checkoutAttemptsClosed, 1);
    assert.equal(third.checkoutAttemptsExpiryFailed, 0);
    attempts = attemptRows("r6-recovery-lost");
    assert.equal(attempts[0].status, "expired");
    assert.equal(attempts[0].close_reason, "ttl_elapsed");
    assert.equal(attempts[0].last_error, null);
    assert.equal(attempts[0].next_attempt_at, null);
    assert.equal(provider.effectiveSessions(), 0);
    assert.equal(provider.successfulExpires(), 1);

    const fresh = await createWebCheckout({
      userId: "r6-recovery-lost",
      email: "r6-recovery-lost@example.test",
      locale: "de",
      now: finalAt + 1,
    });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.ok && fresh.sessionId, "cs_2");
    assert.equal(attemptRows("r6-recovery-lost").length, 2);
    assert.equal(provider.distinctKeys(), 2);
    assert.equal(provider.effectiveSessions(), 1);
    console.log(
      `MESSUNG r6-recovery-lost: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length}`,
    );
  });
});

await check("R6/R5-01-J: mehrere parallele Wiederholungen eines ungeklärten Vorgangs erzeugen keine zweite Sitzung", async () => {
  seedUser("r6-parallel-lost");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 1, 16, 0, 0);
  const started = deferred<void>();
  const release = deferred<void>();
  await provider.withProvider(async () => {
    await loseProviderResponse(provider, "r6-parallel-lost", t0);
    const key = attemptRows("r6-parallel-lost")[0].idempotency_key;
    let hold = true;
    provider.setOnCreate(async ({ key: callKey }) => {
      if (hold && callKey === key) {
        hold = false;
        started.resolve();
        await release.promise;
      }
      return null;
    });
    const first = createWebCheckout({
      userId: "r6-parallel-lost",
      email: "r6-parallel-lost@example.test",
      locale: "de",
      now: t0 + 1_000,
    });
    await started.promise;
    const second = await createWebCheckout({
      userId: "r6-parallel-lost",
      email: "r6-parallel-lost@example.test",
      locale: "de",
      now: t0 + 1_001,
    });
    assert.equal(second.ok, false);
    assert.equal(!second.ok && second.code, "in_progress");
    release.resolve();
    const firstResult = await first;
    assert.equal(firstResult.ok, true);
    assert.equal(firstResult.ok && firstResult.sessionId, "cs_1");
    const third = await createWebCheckout({
      userId: "r6-parallel-lost",
      email: "r6-parallel-lost@example.test",
      locale: "de",
      now: t0 + 2_000,
    });
    assert.equal(third.ok, true);
    assert.equal(third.ok && third.sessionId, "cs_1");
    assert.equal(third.ok && third.resumed, true);
    assert.equal(provider.distinctKeys(), 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.expireCalls.length, 0);
    assert.equal(attemptRows("r6-parallel-lost").length, 1);
    assert.equal(attemptRows("r6-parallel-lost")[0].status, "ready");
    console.log(
      `MESSUNG r6-parallel-lost: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length}`,
    );
  });
});

await check("R6/R5-01-K: eindeutige Nichterstellung gibt Vorgang frei und erlaubt legitimen neuen Checkout", async () => {
  seedUser("r6-definitive-fail");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 1, 17, 0, 0);
  await provider.withProvider(async () => {
    provider.setFailNextCreateStatus(400);
    const failed = await createWebCheckout({
      userId: "r6-definitive-fail",
      email: "r6-definitive-fail@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(failed.ok, false);
    assert.equal(!failed.ok && failed.code, "provider_error");
    let attempts = attemptRows("r6-definitive-fail");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "failed");
    assert.equal(attempts[0].close_reason, "provider_error");
    assert.equal(attempts[0].provider_result_unknown, 0);
    assert.equal(provider.uniqueSessions(), 0);

    const legitimate = await createWebCheckout({
      userId: "r6-definitive-fail",
      email: "r6-definitive-fail@example.test",
      locale: "de",
      now: t0 + 1_000,
    });
    assert.equal(legitimate.ok, true);
    assert.equal(legitimate.ok && legitimate.sessionId, "cs_1");
    attempts = attemptRows("r6-definitive-fail");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, "failed");
    assert.equal(attempts[1].status, "ready");
    assert.notEqual(attempts[0].idempotency_key, attempts[1].idempotency_key);
    assert.equal(provider.distinctKeys(), 2);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.expireCalls.length, 0);
    console.log(
      `MESSUNG r6-definitive-fail: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length}`,
    );
  });
});

await check("R6/R5-01-L: bestätigter Ablauf erlaubt legitimen neuen Checkout ohne zweite wirksame Sitzung", async () => {
  seedUser("r6-confirmed-expiry");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 1, 18, 0, 0);
  await provider.withProvider(async () => {
    const first = await createWebCheckout({
      userId: "r6-confirmed-expiry",
      email: "r6-confirmed-expiry@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(first.ok, true);
    assert.equal(first.ok && first.sessionId, "cs_1");
    const next = await createWebCheckout({
      userId: "r6-confirmed-expiry",
      email: "r6-confirmed-expiry@example.test",
      locale: "de",
      now: t0 + CHECKOUT_ATTEMPT_TTL_MS + 1,
    });
    assert.equal(next.ok, true);
    assert.equal(next.ok && next.sessionId, "cs_2");
    const attempts = attemptRows("r6-confirmed-expiry");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, "expired");
    assert.equal(attempts[0].close_reason, "ttl_elapsed");
    assert.equal(attempts[1].status, "ready");
    assert.notEqual(attempts[0].idempotency_key, attempts[1].idempotency_key);
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
    assert.equal(provider.distinctKeys(), 2);
    assert.equal(provider.uniqueSessions(), 2);
    assert.equal(provider.effectiveSessions(), 1);
    console.log(
      `MESSUNG r6-confirmed-expiry: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length}`,
    );
  });
});

await check("R6/R5-01-M: unklarer Vorgang bleibt bei Aktivierung und Kündigung des Abonnements kontrolliert", async () => {
  seedUser("r6-m-activate");
  seedUser("r6-m-cancel");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 1, 19, 0, 0);
  await provider.withProvider(async () => {
    // Teil 1: Aktivierung zwischen Antwortverlust und Klärung.
    await loseProviderResponse(provider, "r6-m-activate", t0);
    const activated = await applyStripeEvent({
      id: "evt_r6_m_activate",
      type: "customer.subscription.updated",
      created: Math.floor(Date.now() / 1000) + 100,
      data: {
        object: {
          id: "sub_r6_activated",
          customer: "cus_r6_activated",
          status: "active",
          current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400,
          metadata: { userId: "r6-m-activate" },
        },
      },
    });
    assert.equal(activated.handled, true);
    let attempts = attemptRows("r6-m-activate");
    assert.equal(attempts[0].status, "expiring");
    assert.equal(attempts[0].provider_result_unknown, 1);
    assert.equal(subscriptionRow("r6-m-activate")!.status, "active");
    const activeBlocked = await createWebCheckout({
      userId: "r6-m-activate",
      email: "r6-m-activate@example.test",
      locale: "de",
      now: t0 + 1_000,
    });
    assert.equal(activeBlocked.ok, false);
    assert.equal(!activeBlocked.ok && activeBlocked.code, "already_active");
    assert.equal(provider.distinctKeys(), 1);
    const recovered = await runPaymentRecovery({ now: t0 + 2_000, batchLimit: 1 });
    assert.equal(recovered.checkoutAttemptsClosed, 1);
    attempts = attemptRows("r6-m-activate");
    assert.equal(attempts[0].status, "superseded");
    assert.equal(attempts[0].close_reason, "subscription_changed");
    assert.equal(provider.effectiveSessions(), 0);
    assert.equal(subscriptionRow("r6-m-activate")!.status, "active");
    assert.equal(subscriptionRow("r6-m-activate")!.provider_subscription_id, "sub_r6_activated");

    // Teil 2: Kündigung zwischen Antwortverlust und Klärung; fehlgeschlagene
    // Ablaufbestätigung blockiert neue Sitzung, Erfolg gibt kontrolliert frei.
    await loseProviderResponse(provider, "r6-m-cancel", t0);
    const canceled = await applyStripeEvent({
      id: "evt_r6_m_cancel",
      type: "customer.subscription.updated",
      created: Math.floor(Date.now() / 1000) + 200,
      data: {
        object: {
          id: "sub_r6_canceled",
          customer: "cus_r6_canceled",
          status: "canceled",
          current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400,
          metadata: { userId: "r6-m-cancel" },
        },
      },
    });
    assert.equal(canceled.handled, true);
    assert.equal(subscriptionRow("r6-m-cancel")!.status, "canceled");
    provider.setFailExpire(true);
    const blocked = await createWebCheckout({
      userId: "r6-m-cancel",
      email: "r6-m-cancel@example.test",
      locale: "de",
      now: t0 + 1_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(!blocked.ok && blocked.code, "expiry_failed");
    attempts = attemptRows("r6-m-cancel");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "expiring");
    assert.equal(attempts[0].expiry_attempts, 1);
    assert.equal(subscriptionRow("r6-m-cancel")!.status, "canceled");
    assert.equal(provider.distinctKeys(), 2);
    assert.equal(provider.effectiveSessions(), 1);

    provider.setFailExpire(false);
    const freed = await createWebCheckout({
      userId: "r6-m-cancel",
      email: "r6-m-cancel@example.test",
      locale: "de",
      now: t0 + 2_000,
    });
    assert.equal(freed.ok, true);
    assert.equal(freed.ok && freed.sessionId, "cs_3");
    attempts = attemptRows("r6-m-cancel");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, "superseded");
    assert.equal(attempts[1].status, "ready");
    assert.notEqual(attempts[0].idempotency_key, attempts[1].idempotency_key);
    assert.equal(provider.distinctKeys(), 3);
    assert.equal(provider.effectiveSessions(), 1);
    console.log(
      `MESSUNG r6-m-activate-cancel: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length}`,
    );
  });
});

await check("R6/R5-01-N: überschrittenes Schlüssel-Zeitfenster erzeugt keine neue Sitzung und bleibt sichtbar ungeklärt", async () => {
  seedUser("r6-key-window");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 1, 20, 0, 0);
  await provider.withProvider(async () => {
    await loseProviderResponse(provider, "r6-key-window", t0);
    const attempt = attemptRows("r6-key-window")[0];
    // Anbieter kennt den alten Idempotenzschlüssel nach seinem Ablauf nicht
    // mehr; eine erneute POST-Anfrage würde eine zweite Sitzung erzeugen.
    provider.dropProviderKey(attempt.idempotency_key);
    const beyond = t0 + CHECKOUT_PROVIDER_KEY_WINDOW_MS + 1;
    const blocked = await createWebCheckout({
      userId: "r6-key-window",
      email: "r6-key-window@example.test",
      locale: "de",
      now: beyond,
    });
    assert.equal(blocked.ok, false);
    assert.equal(!blocked.ok && blocked.code, "expiry_failed");
    const rows = attemptRows("r6-key-window");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "expiring");
    assert.equal(rows[0].close_reason, "provider_unresolved");
    assert.equal(rows[0].provider_result_unknown, 1);
    assert.equal(rows[0].auto_retry_exhausted, 1);
    assert.equal(rows[0].next_attempt_at, null);
    assert.equal(rows[0].last_error, "idempotency_key_window_exceeded");
    assert.equal(rows[0].provider_attempts, 1);
    assert.equal(provider.createKeys.length, 1, "kein POST mit abgelaufenem Schlüssel");
    assert.equal(provider.expireCalls.length, 0);
    assert.equal(provider.distinctKeys(), 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1, "alte Sitzung bleibt bis externer Klärung sichtbar");

    const recovery = await runPaymentRecovery({ now: beyond + 1_000, batchLimit: 10 });
    assert.equal(recovery.checkoutAttemptsClosed, 0);
    assert.equal(recovery.checkoutAttemptsExpiryFailed, 0);
    assert.equal(recovery.checkoutAttemptsUnresolved, 1);
    assert.equal(recovery.openCheckoutAttempts, 1);
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.expireCalls.length, 0);

    const again = await createWebCheckout({
      userId: "r6-key-window",
      email: "r6-key-window@example.test",
      locale: "de",
      now: beyond + 2_000,
    });
    assert.equal(again.ok, false);
    assert.equal(!again.ok && again.code, "expiry_failed");
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(attemptRows("r6-key-window").length, 1);
    console.log(
      `MESSUNG r6-key-window: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length} ungeklaert=${recovery.checkoutAttemptsUnresolved}`,
    );
  });
});

/* ------------------- WP-01 R7: R6-01/02/03-Regressionstests ------------ */

function insertLegacyAttempt(input: {
  id: string;
  userId: string;
  status?: string;
  sessionId?: string | null;
  expiresAt: string;
  createdAt: string;
  lastError?: string | null;
  closedAt?: string | null;
  closeReason?: string | null;
}) {
  const sessionId = input.sessionId ?? null;
  run(
    `INSERT INTO checkout_attempts
       (id, user_id, provider, interval, price_id, coupon_id, email, locale,
        consent_accepted_at, consent_version, idempotency_key, status,
        provider_session_id, provider_session_url, claim_owner, claim_expires_at,
        subscription_state_version, expires_at, created_at, updated_at, closed_at,
        close_reason, expiry_attempts, last_error)
     VALUES (?, ?, 'stripe', 'month', 'price_month_r5', NULL, ?, 'de',
             '2026-07-01T00:00:00.000Z', '2026-01', ?, ?, ?, ?, NULL, NULL,
             0, ?, ?, ?, ?, ?, 0, ?)`,
    input.id,
    input.userId,
    `${input.userId}@example.test`,
    `checkout-attempt-${input.id}`,
    input.status ?? "creating",
    sessionId,
    sessionId ? `https://checkout.test/${sessionId}` : null,
    input.expiresAt,
    input.createdAt,
    input.createdAt,
    input.closedAt ?? null,
    input.closeReason ?? null,
    input.lastError ?? null,
  );
}

async function firstTransientFailureCase(
  kind: "429" | "503" | "timeout",
  userId: string,
) {
  seedUser(userId);
  const provider = createProvider();
  const t0 = Date.UTC(2026, 8, 1, 10, 0, 0);
  await provider.withProvider(async () => {
    if (kind === "timeout") provider.setNetworkFailNextCreate(1);
    else provider.setFailNextCreateStatus(Number(kind));
    const first = await createWebCheckout({
      userId,
      email: `${userId}@example.test`,
      locale: "de",
      now: t0,
    });
    assert.equal(first.ok, false);
    assert.equal(!first.ok && first.code, "provider_error");
    let rows = attemptRows(userId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "creating");
    assert.equal(rows[0].provider_attempts, 1);
    assert.equal(rows[0].provider_result_unknown, 1);
    assert.equal(rows[0].provider_session_id, null);
    assert.equal(rows[0].claim_owner, null);
    assert.equal(rows[0].attempt_origin, "r7");
    const firstKey = rows[0].idempotency_key;
    assert.equal(provider.distinctKeys(), 1);

    const retry = await createWebCheckout({
      userId,
      email: `${userId}@example.test`,
      locale: "de",
      now: t0 + 1_000,
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.ok && retry.sessionId, "cs_1");
    rows = attemptRows(userId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "ready");
    assert.equal(rows[0].idempotency_key, firstKey);
    assert.equal(rows[0].provider_result_unknown, 0);
    assert.equal(rows[0].provider_attempts, 2);
    assert.equal(provider.createKeys.length, 2);
    assert.equal(provider.createKeys[0], firstKey);
    assert.equal(provider.createKeys[1], firstKey);
    assert.equal(provider.distinctKeys(), 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.expireCalls.length, 0);
    console.log(
      `MESSUNG r7-first-${kind}: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} versuche=${rows[0].provider_attempts}`,
    );
  });
}

await check("R7/R6-01-A: erstmalige eindeutige Ablehnung 403 gibt den Vorgang für einen legitimen Neustart frei", async () => {
  seedUser("r7-first-403");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 8, 1, 9, 0, 0);
  await provider.withProvider(async () => {
    provider.setFailNextCreateStatus(403);
    const failed = await createWebCheckout({
      userId: "r7-first-403",
      email: "r7-first-403@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(failed.ok, false);
    assert.equal(!failed.ok && failed.code, "provider_error");
    let rows = attemptRows("r7-first-403");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[0].close_reason, "provider_error");
    assert.equal(rows[0].provider_attempts, 1);
    assert.equal(rows[0].provider_result_unknown, 0, "nachweislich erster abgelehnter Versuch");
    assert.equal(provider.uniqueSessions(), 0);
    const fresh = await createWebCheckout({
      userId: "r7-first-403",
      email: "r7-first-403@example.test",
      locale: "de",
      now: t0 + 1_000,
    });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.ok && fresh.sessionId, "cs_1");
    rows = attemptRows("r7-first-403");
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[1].status, "ready");
    assert.notEqual(rows[0].idempotency_key, rows[1].idempotency_key);
    assert.equal(provider.distinctKeys(), 2);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.expireCalls.length, 0);
  });
});

await check("R7/R6-01-B: erstmalige 429-Antwort bleibt unbekannt und setzt denselben Schlüssel fort", () =>
  firstTransientFailureCase("429", "r7-first-429"));
await check("R7/R6-01-C: erstmalige 503-Antwort bleibt unbekannt und setzt denselben Schlüssel fort", () =>
  firstTransientFailureCase("503", "r7-first-503"));
await check("R7/R6-01-D: Timeout/Netzabbruch bleibt unbekannt und setzt denselben Schlüssel fort", () =>
  firstTransientFailureCase("timeout", "r7-first-timeout"));

await check("R7/R6-01-E: Erfolg → Antwortverlust → HTTP 401 → Retry hält Schlüssel und Sitzung stabil", () =>
  lostResponseThenErrorCase(401, "r7-lost-401"));
await check("R7/R6-01-F: Erfolg → Antwortverlust → HTTP 400 → Retry hält Schlüssel und Sitzung stabil", () =>
  lostResponseThenErrorCase(400, "r7-lost-400"));
await check("R7/R6-01-G: Erfolg → Antwortverlust → HTTP 403 → Retry hält Schlüssel und Sitzung stabil", () =>
  lostResponseThenErrorCase(403, "r7-lost-403"));

await check("R7/R6-01-H: Prozessabbruch nach Anbietererfolg, Neustart, HTTP 401 vor Schlüsselabgleich erzeugt keine zweite Sitzung", async () => {
  seedUser("r7-crash-401");
  const provider = createProvider();
  const t0 = Date.now();
  await provider.withProvider(async () => {
    await assert.rejects(
      () =>
        createWebCheckout({
          userId: "r7-crash-401",
          email: "r7-crash-401@example.test",
          locale: "de",
          now: t0,
          hooks: {
            afterProviderCreate: () => {
              throw new Error("simulierter Abbruch nach Anbietererfolg");
            },
          },
        }),
      /simulierter Abbruch nach Anbietererfolg/,
    );
    let rows = attemptRows("r7-crash-401");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "creating");
    assert.equal(rows[0].provider_attempts, 1);
    assert.equal(rows[0].provider_result_unknown, 1, "vor dem externen Aufruf atomar gesetzt");
    assert.equal(rows[0].provider_session_id, null);
    assert.ok(rows[0].claim_owner);
    const originalKey = rows[0].idempotency_key;
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);

    simulateRestart();
    provider.setFailNextCreateStatus(401);
    const retry = await createWebCheckout({
      userId: "r7-crash-401",
      email: "r7-crash-401@example.test",
      locale: "de",
      now: t0 + 16_000,
    });
    assert.equal(retry.ok, false);
    assert.equal(!retry.ok && retry.code, "provider_error");
    rows = attemptRows("r7-crash-401");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "creating", "spätere 401 schließt früheren Erfolg nicht aus");
    assert.equal(rows[0].provider_result_unknown, 1);
    assert.equal(rows[0].provider_attempts, 2);
    assert.equal(rows[0].idempotency_key, originalKey);
    assert.equal(provider.distinctKeys(), 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.expireCalls.length, 0);

    const resolved = await createWebCheckout({
      userId: "r7-crash-401",
      email: "r7-crash-401@example.test",
      locale: "de",
      now: t0 + 17_000,
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.ok && resolved.sessionId, "cs_1");
    rows = attemptRows("r7-crash-401");
    assert.equal(rows[0].status, "ready");
    assert.equal(rows[0].provider_result_unknown, 0);
    assert.equal(rows[0].idempotency_key, originalKey);
    assert.equal(provider.distinctKeys(), 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    console.log(
      `MESSUNG r7-crash-401: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} versuche=${rows[0].provider_attempts}`,
    );
  });
});

await check("R7/R6-01-I: Abbruch nach Antwortverlust und Neustart klärt die alte Sitzung und gibt frei", async () => {
  seedUser("r7-abort-lost");
  const provider = createProvider();
  const t0 = Date.now();
  await provider.withProvider(async () => {
    await loseProviderResponse(provider, "r7-abort-lost", t0);
    simulateRestart();
    const canceled = await cancelCheckoutAttempt("r7-abort-lost", { now: t0 + 1_000 });
    assert.equal(canceled.ok, true);
    const rows = attemptRows("r7-abort-lost");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "aborted");
    assert.equal(rows[0].provider_session_id, "cs_1");
    assert.equal(rows[0].provider_result_unknown, 0);
    assert.equal(provider.distinctKeys(), 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 0);
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
  });
});

await check("R7/R6-02-A: R6 → R5 → R7 ohne Schemaabbau erkennt offene Altcode-Zeile trotz Marker und klärt vor Couponwechsel", async () => {
  seedUser("r7-r6-r5-r7");
  const provider = createProvider();
  const t0 = Date.now();
  const key = "checkout-attempt-att-r7-legacy-a";
  const originalBody = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": "price_month_r5",
    "line_items[0][quantity]": "1",
    customer_email: "r7-r6-r5-r7@example.test",
    client_reference_id: "r7-r6-r5-r7",
    "metadata[userId]": "r7-r6-r5-r7",
  }).toString();
  const existing = provider.persistSession(key, originalBody);
  insertLegacyAttempt({
    id: "att-r7-legacy-a",
    userId: "r7-r6-r5-r7",
    expiresAt: new Date(t0 + CHECKOUT_ATTEMPT_TTL_MS).toISOString(),
    createdAt: new Date(t0 - 5_000).toISOString(),
  });
  let rows = attemptRows("r7-r6-r5-r7");
  assert.equal(rows[0].provider_attempts, 0, "Altcode-Spaltendefault");
  assert.equal(rows[0].provider_result_unknown, 0);
  assert.equal(rows[0].attempt_origin, "legacy");

  await provider.withProvider(async () => {
    simulateRestart();
    rows = attemptRows("r7-r6-r5-r7");
    assert.equal(rows[0].status, "creating");
    assert.equal(rows[0].provider_attempts, 1, "Null aus Default beweist keinen unterbliebenen Aufruf");
    assert.equal(rows[0].provider_result_unknown, 1);
    assert.equal(rows[0].attempt_origin, "legacy");

    const changed = await createWebCheckout({
      userId: "r7-r6-r5-r7",
      email: "r7-r6-r5-r7@example.test",
      locale: "de",
      couponId: "coupon_conv_r5",
      now: t0 + 1_000,
    });
    assert.equal(changed.ok, true);
    assert.equal(changed.ok && changed.sessionId, "cs_2");
    rows = attemptRows("r7-r6-r5-r7");
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, "superseded");
    assert.equal(rows[0].close_reason, "parameters_changed");
    assert.equal(rows[0].provider_session_id, existing.id);
    assert.equal(rows[0].provider_result_unknown, 0);
    assert.equal(rows[1].status, "ready");
    assert.equal(rows[1].coupon_id, "coupon_conv_r5");
    assert.equal(rows[1].attempt_origin, "r7");
    assert.deepEqual(provider.expireCalls, [existing.id]);
    assert.equal(provider.distinctKeys(), 2);
    assert.equal(provider.uniqueSessions(), 2);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(provider.createBodies[0].get("discounts[0][coupon]"), null, "alte Parameter zur Klärung");
    assert.equal(provider.createBodies[1].get("discounts[0][coupon]"), "coupon_conv_r5");
    console.log(
      `MESSUNG r7-r6-r5-r7: schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} wirksam=${provider.effectiveSessions()} ablauf=${provider.expireCalls.length}`,
    );
  });
});

await check("R7/R6-02-B: Altcode-Zeile mit Null-Defaults wird auch ohne Neustart nicht als nie gesendet freigegeben", async () => {
  seedUser("r7-legacy-live");
  const provider = createProvider();
  const t0 = Date.now();
  const key = "checkout-attempt-att-r7-legacy-b";
  const existing = provider.persistSession(
    key,
    new URLSearchParams({
      "line_items[0][price]": "price_month_r5",
      customer_email: "r7-legacy-live@example.test",
      client_reference_id: "r7-legacy-live",
      "metadata[userId]": "r7-legacy-live",
    }).toString(),
  );
  insertLegacyAttempt({
    id: "att-r7-legacy-b",
    userId: "r7-legacy-live",
    expiresAt: new Date(t0 + CHECKOUT_ATTEMPT_TTL_MS).toISOString(),
    createdAt: new Date(t0 - 5_000).toISOString(),
  });
  await provider.withProvider(async () => {
    const changed = await createWebCheckout({
      userId: "r7-legacy-live",
      email: "r7-legacy-live@example.test",
      locale: "de",
      couponId: "coupon_conv_r5",
      now: t0 + 1_000,
    });
    assert.equal(changed.ok, true);
    assert.equal(changed.ok && changed.sessionId, "cs_2");
    assert.deepEqual(provider.expireCalls, [existing.id]);
    const rows = attemptRows("r7-legacy-live");
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, "superseded");
    assert.equal(rows[0].provider_session_id, existing.id);
    assert.equal(rows[0].provider_attempts, 1);
    assert.equal(provider.uniqueSessions(), 2);
    assert.equal(provider.effectiveSessions(), 1);
  });
});

await check("R7/R6-02-C: R7 → R5 → R7 schützt gültige Sitzung und laufenden R7-Claim und erkennt neue Altcode-Zeile", async () => {
  for (const userId of ["r7-protect-ready", "r7-protect-claim", "r7-protect-legacy"]) seedUser(userId);
  const provider = createProvider();
  const t0 = Date.now();
  await provider.withProvider(async () => {
    const ready = await createWebCheckout({
      userId: "r7-protect-ready",
      email: "r7-protect-ready@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(ready.ok, true);
    const claimExpires = new Date(t0 + 60_000).toISOString();
    run(
      `INSERT INTO checkout_attempts
         (id, user_id, provider, interval, price_id, coupon_id, email, locale,
          consent_accepted_at, consent_version, idempotency_key, status,
          claim_owner, claim_expires_at, subscription_state_version, expires_at,
          created_at, updated_at, expiry_attempts, provider_attempts,
          provider_result_unknown, attempt_origin)
       VALUES ('att-r7-live-claim', 'r7-protect-claim', 'stripe', 'month', 'price_month_r5', NULL,
               'r7-protect-claim@example.test', 'de', '2026-07-01T00:00:00.000Z', '2026-01',
               'checkout-attempt-att-r7-live-claim', 'creating', 'live-r7-owner', ?, 0, ?,
               ?, ?, 0, 0, 0, 'r7')`,
      claimExpires,
      new Date(t0 + CHECKOUT_ATTEMPT_TTL_MS).toISOString(),
      new Date(t0).toISOString(),
      new Date(t0).toISOString(),
    );
    insertLegacyAttempt({
      id: "att-r7-new-legacy",
      userId: "r7-protect-legacy",
      expiresAt: new Date(t0 + CHECKOUT_ATTEMPT_TTL_MS).toISOString(),
      createdAt: new Date(t0 - 1_000).toISOString(),
    });

    simulateRestart();
    const assertProtected = () => {
      const readyRow = attemptRows("r7-protect-ready")[0];
      assert.equal(readyRow.status, "ready");
      assert.equal(readyRow.provider_session_id, "cs_1");
      assert.equal(readyRow.provider_result_unknown, 0);
      assert.equal(readyRow.attempt_origin, "r7");
      const claimRow = attemptRows("r7-protect-claim")[0];
      assert.equal(claimRow.status, "creating");
      assert.equal(claimRow.claim_owner, "live-r7-owner");
      assert.equal(claimRow.claim_expires_at, claimExpires);
      assert.equal(claimRow.provider_attempts, 0);
      assert.equal(claimRow.provider_result_unknown, 0);
      assert.equal(claimRow.attempt_origin, "r7");
      const legacyRow = attemptRows("r7-protect-legacy")[0];
      assert.equal(legacyRow.provider_attempts, 1);
      assert.equal(legacyRow.provider_result_unknown, 1);
      assert.equal(legacyRow.attempt_origin, "legacy");
    };
    assertProtected();
    simulateRestart();
    assertProtected();
    console.log("MESSUNG r7-protect: ready=ready claim=live legacy=unknown idempotent=true");
  });
});

await check("R7/R6-02-D: Tarifwechsel nach Altcode-Rückfall klärt alte Sitzung und beendet sie vor neuem Vorgang", async () => {
  seedUser("r7-legacy-tariff");
  const provider = createProvider();
  const t0 = Date.now();
  const key = "checkout-attempt-att-r7-legacy-d";
  const existing = provider.persistSession(
    key,
    new URLSearchParams({
      "line_items[0][price]": "price_month_r5",
      customer_email: "r7-legacy-tariff@example.test",
      client_reference_id: "r7-legacy-tariff",
      "metadata[userId]": "r7-legacy-tariff",
    }).toString(),
  );
  insertLegacyAttempt({
    id: "att-r7-legacy-d",
    userId: "r7-legacy-tariff",
    expiresAt: new Date(t0 + CHECKOUT_ATTEMPT_TTL_MS).toISOString(),
    createdAt: new Date(t0 - 5_000).toISOString(),
  });
  await provider.withProvider(async () => {
    simulateRestart();
    const changed = await createWebCheckout({
      userId: "r7-legacy-tariff",
      email: "r7-legacy-tariff@example.test",
      locale: "de",
      interval: "year",
      now: t0 + 1_000,
    });
    assert.equal(changed.ok, true);
    assert.equal(changed.ok && changed.sessionId, "cs_2");
    const rows = attemptRows("r7-legacy-tariff");
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, "superseded");
    assert.equal(rows[0].close_reason, "parameters_changed");
    assert.equal(rows[0].provider_session_id, existing.id);
    assert.equal(rows[1].status, "ready");
    assert.equal(rows[1].interval, "year");
    assert.equal(rows[1].price_id, "price_year_r5");
    assert.deepEqual(provider.expireCalls, [existing.id]);
    assert.equal(provider.distinctKeys(), 2);
    assert.equal(provider.effectiveSessions(), 1);
  });
});

await check("R7/R6-02-E: historische failed-Zeile bleibt getrennt und blockiert keinen legitimen Neustart", async () => {
  seedUser("r7-historical-failed");
  const provider = createProvider();
  const t0 = Date.now();
  insertLegacyAttempt({
    id: "att-r7-failed-old",
    userId: "r7-historical-failed",
    status: "failed",
    expiresAt: new Date(t0 - 3_600_000).toISOString(),
    createdAt: new Date(t0 - 7_200_000).toISOString(),
    closedAt: new Date(t0 - 3_500_000).toISOString(),
    closeReason: "provider_error",
    lastError: "HTTP 503 historical",
  });
  await provider.withProvider(async () => {
    simulateRestart();
    let failed = attemptRows("r7-historical-failed")[0];
    assert.equal(failed.status, "failed");
    assert.equal(failed.provider_attempts, 0);
    assert.equal(failed.provider_result_unknown, 0);
    assert.equal(failed.close_reason, "provider_error");
    const fresh = await createWebCheckout({
      userId: "r7-historical-failed",
      email: "r7-historical-failed@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.ok && fresh.sessionId, "cs_1");
    failed = attemptRows("r7-historical-failed")[0];
    assert.equal(failed.status, "failed");
    assert.equal(failed.provider_result_unknown, 0);
    assert.equal(attemptRows("r7-historical-failed").length, 2);
  });
});

await check("R7/R6-03-A: alle bisherigen Abschluss- und Ablaufmeldungen werden per Status und Identität geprüft", async () => {
  const t0 = Date.UTC(2026, 8, 3, 10, 0, 0);
  const completeMessages = ["already complete", "already been completed", "session is complete"];
  for (const [index, message] of completeMessages.entries()) {
    const userId = `r7-expire-complete-${index}`;
    resetDb();
    seedUser(userId);
    const provider = createProvider();
    await provider.withProvider(async () => {
      const created = await createWebCheckout({
        userId,
        email: `${userId}@example.test`,
        locale: "de",
        now: t0,
      });
      assert.equal(created.ok, true);
      provider.markCompleted("cs_1", "paid");
      provider.setOnExpire((id) =>
        id === "cs_1"
          ? jsonResponse({ error: { code: "invalid_request", message } }, 400)
          : null,
      );
      const blocked = await createWebCheckout({
        userId,
        email: `${userId}@example.test`,
        locale: "de",
        couponId: "coupon_conv_r5",
        now: t0 + 1_000,
      });
      assert.equal(blocked.ok, false, `Abschlussmeldung ${message} darf nicht freigeben`);
      assert.equal(!blocked.ok && blocked.code, "expiry_failed");
      const rows = attemptRows(userId);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, "expiring");
      assert.equal(rows[0].close_reason, "provider_completed");
      assert.equal(rows[0].last_error, "session_completed_reconciliation_required");
      assert.equal(rows[0].provider_result_unknown, 0);
      assert.equal(provider.createKeys.length, 1);
      assert.equal(provider.distinctKeys(), 1);
      assert.equal(provider.uniqueSessions(), 1);
      assert.equal(provider.expireCalls.length, 1);
      assert.equal(subscriptionRow(userId)!.status, "pending");
      assert.equal(subscriptionRow(userId)!.provider_subscription_id, null);
      assert.equal(outboxCount(), 0);
    });
  }
  const expiredMessages = ["already expired", "session is expired"];
  for (const [index, message] of expiredMessages.entries()) {
    const userId = `r7-expire-expired-${index}`;
    resetDb();
    seedUser(userId);
    const provider = createProvider();
    await provider.withProvider(async () => {
      const created = await createWebCheckout({
        userId,
        email: `${userId}@example.test`,
        locale: "de",
        now: t0,
      });
      assert.equal(created.ok, true);
      provider.session("cs_1")!.expired = true;
      provider.setOnExpire((id) =>
        id === "cs_1"
          ? jsonResponse({ error: { code: "invalid_request", message } }, 400)
          : null,
      );
      const changed = await createWebCheckout({
        userId,
        email: `${userId}@example.test`,
        locale: "de",
        couponId: "coupon_conv_r5",
        now: t0 + 1_000,
      });
      assert.equal(changed.ok, true, `bestätigter Ablauf ${message} muss freigeben`);
      assert.equal(changed.ok && changed.sessionId, "cs_2");
      const rows = attemptRows(userId);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].status, "superseded");
      assert.equal(rows[0].close_reason, "parameters_changed");
      assert.equal(rows[0].provider_result_unknown, 0);
      assert.equal(rows[1].status, "ready");
      assert.equal(provider.effectiveSessions(), 1);
      assert.equal(outboxCount(), 0);
    });
  }
});

await check("R7/R6-03-B: Textmuster allein gibt weder frei noch aktiviert es ein Abo", async () => {
  seedUser("r7-text-only");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 8, 3, 11, 0, 0);
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r7-text-only",
      email: "r7-text-only@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(created.ok, true);
    provider.setOnExpire((id) =>
      id === "cs_1"
        ? jsonResponse({ error: { code: "invalid_request", message: "Session is complete" } }, 400)
        : null,
    );
    const blocked = await createWebCheckout({
      userId: "r7-text-only",
      email: "r7-text-only@example.test",
      locale: "de",
      couponId: "coupon_conv_r5",
      now: t0 + 1_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(!blocked.ok && blocked.code, "expiry_failed");
    const rows = attemptRows("r7-text-only");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "expiring");
    assert.equal(rows[0].close_reason, "parameters_changed");
    assert.equal(rows[0].last_error, "session_status_open");
    assert.equal(rows[0].provider_result_unknown, 1);
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.distinctKeys(), 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(subscriptionRow("r7-text-only")!.status, "pending");
    assert.equal(subscriptionRow("r7-text-only")!.provider_subscription_id, null);
    assert.equal(outboxCount(), 0);
  });
});

await check("R7/R6-03-C: abgeschlossene Sitzung mit ausstehender Zahlung blockiert ohne Abo- oder Mailwirkung", async () => {
  seedUser("r7-payment-pending");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 8, 3, 12, 0, 0);
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r7-payment-pending",
      email: "r7-payment-pending@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(created.ok, true);
    provider.markCompleted("cs_1", "unpaid");
    provider.setOnExpire((id) =>
      id === "cs_1"
        ? jsonResponse({ error: { code: "invalid_request", message: "Session is complete" } }, 400)
        : null,
    );
    const blocked = await createWebCheckout({
      userId: "r7-payment-pending",
      email: "r7-payment-pending@example.test",
      locale: "de",
      couponId: "coupon_conv_r5",
      now: t0 + 1_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(!blocked.ok && blocked.code, "expiry_failed");
    const rows = attemptRows("r7-payment-pending");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "expiring");
    assert.equal(rows[0].close_reason, "provider_completed");
    assert.equal(rows[0].last_error, "session_completed_payment_pending");
    assert.equal(rows[0].provider_result_unknown, 0);
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(subscriptionRow("r7-payment-pending")!.status, "pending");
    assert.equal(subscriptionRow("r7-payment-pending")!.provider_subscription_id, null);
    assert.equal(outboxCount(), 0);
  });
});

await check("R7/R6-03-D: Fremdzuordnung einer abgeschlossenen Sitzung wird weder aktiviert noch freigegeben", async () => {
  seedUser("r7-foreign-session");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 8, 3, 13, 0, 0);
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r7-foreign-session",
      email: "r7-foreign-session@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(created.ok, true);
    provider.markCompleted("cs_1", "paid");
    provider.setOnSessionGet((id) =>
      id === "cs_1"
        ? jsonResponse({
            id: "cs_1",
            status: "complete",
            payment_status: "paid",
            metadata: { userId: "fremdes-konto" },
            client_reference_id: "fremdes-konto",
          })
        : null,
    );
    provider.setOnExpire((id) =>
      id === "cs_1"
        ? jsonResponse({ error: { code: "invalid_request", message: "Session is complete" } }, 400)
        : null,
    );
    const blocked = await createWebCheckout({
      userId: "r7-foreign-session",
      email: "r7-foreign-session@example.test",
      locale: "de",
      couponId: "coupon_conv_r5",
      now: t0 + 1_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(!blocked.ok && blocked.code, "expiry_failed");
    const rows = attemptRows("r7-foreign-session");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "expiring");
    assert.equal(rows[0].close_reason, "parameters_changed");
    assert.equal(rows[0].last_error, "session_identity_mismatch");
    assert.equal(rows[0].provider_result_unknown, 1);
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(subscriptionRow("r7-foreign-session")!.status, "pending");
    assert.equal(subscriptionRow("r7-foreign-session")!.provider_subscription_id, null);
    assert.equal(outboxCount(), 0);
  });
});

await check("R7/R6-03-E: parallele Recovery und verspätete/doppelte Webhooks erzeugen keine Doppelwirkung", async () => {
  seedUser("r7-webhook-once");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 8, 3, 14, 0, 0);
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r7-webhook-once",
      email: "r7-webhook-once@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(created.ok, true);
    provider.markCompleted("cs_1", "paid");
    const started = deferred<void>();
    const release = deferred<void>();
    let hold = true;
    provider.setOnExpire(async (id) => {
      if (id !== "cs_1") return null;
      if (hold) {
        hold = false;
        started.resolve();
        await release.promise;
      }
      return jsonResponse({ error: { code: "invalid_request", message: "Session is complete" } }, 400);
    });
    const recoveryA = runPaymentRecovery({
      now: t0 + CHECKOUT_ATTEMPT_TTL_MS + 1_000,
      batchLimit: 1,
      ownerPrefix: "r7-rec-a",
    });
    await started.promise;
    assert.ok(attemptRows("r7-webhook-once")[0].expiry_claim_owner);
    const recoveryB = await runPaymentRecovery({
      now: t0 + CHECKOUT_ATTEMPT_TTL_MS + 1_000,
      batchLimit: 1,
      ownerPrefix: "r7-rec-b",
    });
    assert.equal(recoveryB.checkoutAttemptsClosed, 0);
    assert.equal(recoveryB.checkoutAttemptsExpiryFailed, 0);
    assert.equal(provider.expireCalls.length, 1, "zweite Recovery wartet auf Lease");
    release.resolve();
    const resultA = await recoveryA;
    assert.equal(resultA.checkoutAttemptsClosed, 0);
    assert.equal(resultA.checkoutAttemptsExpiryFailed, 1);
    assert.equal(provider.expireCalls.length, 1);
    let rows = attemptRows("r7-webhook-once");
    assert.equal(rows[0].status, "expiring");
    assert.equal(rows[0].close_reason, "provider_completed");
    assert.equal(rows[0].last_error, "session_completed_reconciliation_required");
    assert.equal(rows[0].expiry_attempts, 1);
    assert.equal(rows[0].expiry_claim_owner, null);
    assert.ok(rows[0].next_attempt_at);
    assert.equal(subscriptionRow("r7-webhook-once")!.status, "pending");
    assert.equal(outboxCount(), 0);
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.uniqueSessions(), 1);

    provider.setOnSessionGet((id) =>
      id === "cs_1"
        ? jsonResponse({
            id: "cs_1",
            status: "complete",
            payment_status: "paid",
            customer: "cus_r7_webhook",
            metadata: { userId: "r7-webhook-once" },
            subscription: "sub_r7_webhook",
          })
        : null,
    );
    provider.setOnSubscriptionGet((id) =>
      id === "sub_r7_webhook"
        ? jsonResponse(activeSubscriptionObject("sub_r7_webhook", "cus_r7_webhook", "r7-webhook-once"))
        : null,
    );
    const completionEvent = {
      id: "evt_r7_checkout_complete",
      type: "checkout.session.completed",
      created: Math.floor(t0 / 1000) + 100,
      data: {
        object: {
          id: "cs_1",
          subscription: "sub_r7_webhook",
          customer: "cus_r7_webhook",
          metadata: { userId: "r7-webhook-once" },
          payment_status: "paid",
        },
      },
    };
    const first = await applyStripeEvent(completionEvent);
    assert.equal(first.handled, true);
    assert.equal(first.duplicate, false);
    assert.equal(subscriptionRow("r7-webhook-once")!.status, "active");
    assert.equal(subscriptionRow("r7-webhook-once")!.provider_subscription_id, "sub_r7_webhook");
    rows = attemptRows("r7-webhook-once");
    assert.equal(rows[0].status, "completed");
    assert.equal(rows[0].close_reason, "checkout_completed");
    assert.equal(outboxCount(), 1);
    const versionAfterFirst = subscriptionRow("r7-webhook-once")!.state_version;

    const duplicate = await applyStripeEvent(completionEvent);
    assert.equal(duplicate.duplicate, true);
    assert.equal(outboxCount(), 1, "doppelte Zustellung erzeugt keine zweite Mail");
    assert.equal(subscriptionRow("r7-webhook-once")!.state_version, versionAfterFirst);
    assert.equal(attemptRows("r7-webhook-once")[0].status, "completed");

    const lateEvent = await applyStripeEvent({
      ...completionEvent,
      id: "evt_r7_checkout_complete_late",
      created: completionEvent.created - 10,
    });
    assert.equal(lateEvent.duplicate, false);
    assert.equal(outboxCount(), 1, "verspäteter Webhook erzeugt keine weitere Mail");
    assert.equal(subscriptionRow("r7-webhook-once")!.status, "active");
    assert.equal(subscriptionRow("r7-webhook-once")!.state_version, versionAfterFirst);
    assert.equal(attemptRows("r7-webhook-once")[0].status, "completed");
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 0);
    console.log(
      `MESSUNG r7-webhook-once: abo=${subscriptionRow("r7-webhook-once")!.status} vorgang=${attemptRows("r7-webhook-once")[0].status} mails=${outboxCount()} ablauf=${provider.expireCalls.length}`,
    );
  });
});

await check("R7/R6-03-F: Abschluss-Webhook mit ausstehender Zahlung aktiviert kein Abo und gibt nicht frei", async () => {
  seedUser("r7-unpaid-webhook");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 8, 3, 15, 0, 0);
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r7-unpaid-webhook",
      email: "r7-unpaid-webhook@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(created.ok, true);
    provider.markCompleted("cs_1", "unpaid");
    provider.setOnSubscriptionGet((id) =>
      id === "sub_r7_unpaid"
        ? jsonResponse({
            id: "sub_r7_unpaid",
            customer: "cus_r7_unpaid",
            status: "incomplete",
            current_period_end: Math.floor(t0 / 1000) + 30 * 86_400,
            cancel_at_period_end: false,
            metadata: { userId: "r7-unpaid-webhook" },
          })
        : null,
    );
    const event = await applyStripeEvent({
      id: "evt_r7_unpaid_complete",
      type: "checkout.session.completed",
      created: Math.floor(t0 / 1000) + 100,
      data: {
        object: {
          id: "cs_1",
          subscription: "sub_r7_unpaid",
          customer: "cus_r7_unpaid",
          metadata: { userId: "r7-unpaid-webhook" },
          payment_status: "unpaid",
        },
      },
    });
    assert.equal(event.handled, true);
    assert.notEqual(subscriptionRow("r7-unpaid-webhook")!.status, "active");
    assert.equal(outboxCount(), 0);
    let rows = attemptRows("r7-unpaid-webhook");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "expiring", "ausstehende Zahlung gibt nicht frei");
    assert.equal(rows[0].close_reason, "payment_pending");

    provider.setOnExpire((id) =>
      id === "cs_1"
        ? jsonResponse({ error: { code: "invalid_request", message: "Session is complete" } }, 400)
        : null,
    );
    const blocked = await createWebCheckout({
      userId: "r7-unpaid-webhook",
      email: "r7-unpaid-webhook@example.test",
      locale: "de",
      couponId: "coupon_conv_r5",
      now: t0 + 1_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(!blocked.ok && blocked.code, "expiry_failed");
    rows = attemptRows("r7-unpaid-webhook");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].close_reason, "provider_completed");
    assert.equal(rows[0].last_error, "session_completed_payment_pending");
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.notEqual(subscriptionRow("r7-unpaid-webhook")!.status, "active");
    assert.equal(outboxCount(), 0);
  });
});

await check("R7/R6-03-G: unbekannte Anbieterantwort blockiert sichtbar ohne neuen Schlüssel", async () => {
  seedUser("r7-unknown-expire");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 8, 3, 16, 0, 0);
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r7-unknown-expire",
      email: "r7-unknown-expire@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(created.ok, true);
    provider.setFailExpire(true);
    const blocked = await createWebCheckout({
      userId: "r7-unknown-expire",
      email: "r7-unknown-expire@example.test",
      locale: "de",
      couponId: "coupon_conv_r5",
      now: t0 + 1_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(!blocked.ok && blocked.code, "expiry_failed");
    const rows = attemptRows("r7-unknown-expire");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "expiring");
    assert.equal(rows[0].close_reason, "parameters_changed");
    assert.equal(rows[0].last_error, "expire_failed");
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(subscriptionRow("r7-unknown-expire")!.status, "pending");
    assert.equal(outboxCount(), 0);
  });
});

await check("R7/R6-03-H: echter bestätigter Ablauf im Stub erlaubt einen legitimen Neuversuch", async () => {
  seedUser("r7-confirmed-expiry");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 8, 3, 17, 0, 0);
  await provider.withProvider(async () => {
    const first = await createWebCheckout({
      userId: "r7-confirmed-expiry",
      email: "r7-confirmed-expiry@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(first.ok, true);
    const next = await createWebCheckout({
      userId: "r7-confirmed-expiry",
      email: "r7-confirmed-expiry@example.test",
      locale: "de",
      now: t0 + CHECKOUT_ATTEMPT_TTL_MS + 1,
    });
    assert.equal(next.ok, true);
    assert.equal(next.ok && next.sessionId, "cs_2");
    const rows = attemptRows("r7-confirmed-expiry");
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, "expired");
    assert.equal(rows[0].close_reason, "ttl_elapsed");
    assert.equal(rows[0].last_error, null);
    assert.equal(rows[0].provider_result_unknown, 0);
    assert.equal(rows[1].status, "ready");
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
    assert.equal(provider.successfulExpires(), 1);
    assert.equal(provider.distinctKeys(), 2);
    assert.equal(provider.uniqueSessions(), 2);
    assert.equal(provider.effectiveSessions(), 1);
    assert.equal(outboxCount(), 0);
  });
});

/* ------------------- WP-01 R6: R5-02-Regressionstests ------------------ */

function seedExpiringAttempt(input: {
  userId: string;
  id: string;
  sessionId: string;
  createdAt: string;
  expiresAt: string;
  closeReason?: string;
  expiryAttempts?: number;
  nextAttemptAt?: string | null;
  expiryClaimOwner?: string | null;
  expiryClaimExpiresAt?: string | null;
  autoRetryExhausted?: number;
  providerResultUnknown?: number;
  providerAttempts?: number;
}) {
  seedUser(input.userId);
  const createdAt = input.createdAt;
  run(
    `INSERT INTO checkout_attempts
       (id, user_id, provider, interval, price_id, coupon_id, email, locale,
        consent_accepted_at, consent_version, idempotency_key, status,
        provider_session_id, provider_session_url, claim_owner, claim_expires_at,
        subscription_state_version, expires_at, created_at, updated_at, closed_at,
        close_reason, expiry_attempts, last_error, provider_result_unknown,
        provider_attempts, expiry_claim_owner, expiry_claim_expires_at,
        next_attempt_at, auto_retry_exhausted)
     VALUES (?, ?, 'stripe', 'month', 'price_month_r5', NULL, ?, 'de',
             '2026-07-01T00:00:00.000Z', '2026-01', ?, ?, ?, ?, NULL, NULL,
             0, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    input.id,
    input.userId,
    `${input.userId}@example.test`,
    `checkout-attempt-${input.id}`,
    "expiring",
    input.sessionId,
    `https://checkout.test/${input.sessionId}`,
    input.expiresAt,
    createdAt,
    createdAt,
    input.closeReason ?? "ttl_elapsed",
    input.expiryAttempts ?? 0,
    input.providerResultUnknown ?? 0,
    input.providerAttempts ?? 1,
    input.expiryClaimOwner ?? null,
    input.expiryClaimExpiresAt ?? null,
    input.nextAttemptAt ?? null,
    input.autoRetryExhausted ?? 0,
  );
}

await check("R6/R5-02-A: batchLimit=1; dauerhaft fehlerhaftes älteres Konto verdrängt jüngeres erfolgreiches Konto nicht", async () => {
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 2, 10, 0, 0);
  const sB = provider.persistSession("seed-a-b", "x");
  const sC = provider.persistSession("seed-a-c", "x");
  seedExpiringAttempt({
    userId: "r6-fair-a-b",
    id: "att-fair-a-b",
    sessionId: sB.id,
    createdAt: new Date(t0 - 2_000).toISOString(),
    expiresAt: new Date(t0 - 1_500).toISOString(),
  });
  seedExpiringAttempt({
    userId: "r6-fair-a-c",
    id: "att-fair-a-c",
    sessionId: sC.id,
    createdAt: new Date(t0 - 1_000).toISOString(),
    expiresAt: new Date(t0 - 500).toISOString(),
  });
  await provider.withProvider(async () => {
    provider.setFailExpireFor([sB.id]);
    const first = await runPaymentRecovery({ now: t0, batchLimit: 1, ownerPrefix: "fair-a-1" });
    assert.equal(first.checkoutAttemptsClosed, 0);
    assert.equal(first.checkoutAttemptsExpiryFailed, 1);
    assert.deepEqual(provider.expireCalls, [sB.id]);
    let b = attemptRows("r6-fair-a-b")[0];
    const cBefore = attemptRows("r6-fair-a-c")[0];
    assert.equal(b.status, "expiring");
    assert.equal(b.expiry_attempts, 1);
    assert.equal(b.next_attempt_at, new Date(t0 + CHECKOUT_RECOVERY_BASE_DELAY_MS).toISOString());
    assert.equal(b.auto_retry_exhausted, 0);
    assert.equal(cBefore.status, "expiring");
    assert.equal(cBefore.expiry_attempts, 0);
    assert.equal(cBefore.next_attempt_at, null);

    const second = await runPaymentRecovery({ now: t0, batchLimit: 1, ownerPrefix: "fair-a-2" });
    assert.equal(second.checkoutAttemptsClosed, 1);
    assert.equal(second.checkoutAttemptsExpiryFailed, 0);
    assert.deepEqual(provider.expireCalls, [sB.id, sC.id]);
    b = attemptRows("r6-fair-a-b")[0];
    const c = attemptRows("r6-fair-a-c")[0];
    assert.equal(b.status, "expiring");
    assert.equal(b.expiry_attempts, 1);
    assert.equal(c.status, "expired");
    assert.equal(c.last_error, null);
    assert.equal(provider.uniqueSessions(), 2);
    assert.equal(provider.effectiveSessions(), 1, "nur die noch ungeklärte Sitzung von B ist wirksam");
    console.log(
      `MESSUNG r6-fair-a: auswahl=${provider.expireCalls.join(",")} b_versuche=${b.expiry_attempts} c_status=${c.status} wirksam=${provider.effectiveSessions()}`,
    );
  });
});

await check("R6/R5-02-B: mehrere ältere fehlerhafte Konten blockieren jüngeres erfolgreiches Konto nicht", async () => {
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 2, 11, 0, 0);
  const s1 = provider.persistSession("seed-b-1", "x");
  const s2 = provider.persistSession("seed-b-2", "x");
  const s3 = provider.persistSession("seed-b-3", "x");
  const sC = provider.persistSession("seed-b-c", "x");
  seedExpiringAttempt({ userId: "r6-fair-b1", id: "att-fair-b1", sessionId: s1.id, createdAt: new Date(t0 - 4_000).toISOString(), expiresAt: new Date(t0 - 3_000).toISOString() });
  seedExpiringAttempt({ userId: "r6-fair-b2", id: "att-fair-b2", sessionId: s2.id, createdAt: new Date(t0 - 3_000).toISOString(), expiresAt: new Date(t0 - 2_000).toISOString() });
  seedExpiringAttempt({ userId: "r6-fair-b3", id: "att-fair-b3", sessionId: s3.id, createdAt: new Date(t0 - 2_000).toISOString(), expiresAt: new Date(t0 - 1_000).toISOString() });
  seedExpiringAttempt({ userId: "r6-fair-bc", id: "att-fair-bc", sessionId: sC.id, createdAt: new Date(t0 - 1_000).toISOString(), expiresAt: new Date(t0 - 500).toISOString() });
  await provider.withProvider(async () => {
    provider.setFailExpireFor([s1.id, s2.id, s3.id]);
    for (let run = 1; run <= 3; run++) {
      const summary = await runPaymentRecovery({ now: t0, batchLimit: 1, ownerPrefix: `fair-b-${run}` });
      assert.equal(summary.checkoutAttemptsClosed, 0);
      assert.equal(summary.checkoutAttemptsExpiryFailed, 1);
    }
    assert.deepEqual(provider.expireCalls, [s1.id, s2.id, s3.id]);
    assert.equal(attemptRows("r6-fair-bc")[0].expiry_attempts, 0, "C blieb bis zu seinem fairen Zug unberührt");
    const cRun = await runPaymentRecovery({ now: t0, batchLimit: 1, ownerPrefix: "fair-b-4" });
    assert.equal(cRun.checkoutAttemptsClosed, 1);
    assert.equal(cRun.checkoutAttemptsExpiryFailed, 0);
    assert.deepEqual(provider.expireCalls, [s1.id, s2.id, s3.id, sC.id]);
    assert.equal(attemptRows("r6-fair-bc")[0].status, "expired");
    for (const userId of ["r6-fair-b1", "r6-fair-b2", "r6-fair-b3"]) {
      const row = attemptRows(userId)[0];
      assert.equal(row.status, "expiring");
      assert.equal(row.expiry_attempts, 1);
      assert.equal(row.auto_retry_exhausted, 0);
      assert.ok(row.next_attempt_at);
    }
    console.log(
      `MESSUNG r6-fair-b: auswahl=${provider.expireCalls.join(",")} c_status=${attemptRows("r6-fair-bc")[0].status}`,
    );
  });
});

await check("R6/R5-02-C: mehr offene Vorgänge als Batch-Plätze werden über mehrere Läufe vollständig und ohne Doppelarbeit bearbeitet", async () => {
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 2, 12, 0, 0);
  const sessions = [1, 2, 3, 4].map((n) => provider.persistSession(`seed-c-${n}`, "x"));
  sessions.forEach((session, index) => {
    seedExpiringAttempt({
      userId: `r6-fair-c${index + 1}`,
      id: `att-fair-c${index + 1}`,
      sessionId: session.id,
      createdAt: new Date(t0 - 10_000 + index * 1_000).toISOString(),
      expiresAt: new Date(t0 - 5_000 + index * 1_000).toISOString(),
    });
  });
  await provider.withProvider(async () => {
    const first = await runPaymentRecovery({ now: t0, batchLimit: 2, ownerPrefix: "fair-c-1" });
    assert.equal(first.checkoutAttemptsClosed, 2);
    assert.equal(first.openCheckoutAttempts, 2);
    const second = await runPaymentRecovery({ now: t0, batchLimit: 2, ownerPrefix: "fair-c-2" });
    assert.equal(second.checkoutAttemptsClosed, 2);
    assert.equal(second.openCheckoutAttempts, 0);
    assert.deepEqual(provider.expireCalls, sessions.map((session) => session.id));
    const third = await runPaymentRecovery({ now: t0, batchLimit: 2, ownerPrefix: "fair-c-3" });
    assert.equal(third.checkoutAttemptsClosed, 0);
    assert.equal(third.checkoutAttemptsExpiryFailed, 0);
    assert.equal(provider.expireCalls.length, 4, "keine Sitzung wird doppelt beendet");
    for (let index = 1; index <= 4; index++) {
      const row = attemptRows(`r6-fair-c${index}`)[0];
      assert.equal(row.status, "expired");
      assert.equal(row.last_error, null);
      assert.equal(row.next_attempt_at, null);
    }
    console.log(
      `MESSUNG r6-fair-c: auswahl=${provider.expireCalls.join(",")} offen=${second.openCheckoutAttempts}`,
    );
  });
});

await check("R6/R5-02-D: mehrere unmittelbar aufeinanderfolgende Recovery-Läufe respektieren Fälligkeit und holen Fehler nach", async () => {
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 2, 13, 0, 0);
  const sB = provider.persistSession("seed-d-b", "x");
  const sC = provider.persistSession("seed-d-c", "x");
  seedExpiringAttempt({ userId: "r6-fair-d-b", id: "att-fair-d-b", sessionId: sB.id, createdAt: new Date(t0 - 2_000).toISOString(), expiresAt: new Date(t0 - 1_000).toISOString() });
  seedExpiringAttempt({ userId: "r6-fair-d-c", id: "att-fair-d-c", sessionId: sC.id, createdAt: new Date(t0 - 1_000).toISOString(), expiresAt: new Date(t0 - 500).toISOString() });
  await provider.withProvider(async () => {
    provider.setFailExpireFor([sB.id]);
    const run1 = await runPaymentRecovery({ now: t0, batchLimit: 1, ownerPrefix: "fair-d-1" });
    assert.equal(run1.checkoutAttemptsExpiryFailed, 1);
    const run2 = await runPaymentRecovery({ now: t0, batchLimit: 1, ownerPrefix: "fair-d-2" });
    assert.equal(run2.checkoutAttemptsClosed, 1);
    const run3 = await runPaymentRecovery({ now: t0, batchLimit: 1, ownerPrefix: "fair-d-3" });
    assert.equal(run3.checkoutAttemptsClosed, 0);
    assert.equal(run3.checkoutAttemptsExpiryFailed, 0);
    assert.deepEqual(provider.expireCalls, [sB.id, sC.id]);
    const dueRow = attemptRows("r6-fair-d-b")[0];
    assert.equal(dueRow.status, "expiring");
    assert.equal(dueRow.next_attempt_at, new Date(t0 + CHECKOUT_RECOVERY_BASE_DELAY_MS).toISOString());
    provider.setFailExpireFor([]);
    const run4 = await runPaymentRecovery({
      now: t0 + CHECKOUT_RECOVERY_BASE_DELAY_MS + 1,
      batchLimit: 1,
      ownerPrefix: "fair-d-4",
    });
    assert.equal(run4.checkoutAttemptsClosed, 1);
    assert.deepEqual(provider.expireCalls, [sB.id, sC.id, sB.id]);
    const finalB = attemptRows("r6-fair-d-b")[0];
    assert.equal(finalB.status, "expired");
    assert.equal(finalB.expiry_attempts, 1);
    assert.equal(provider.successfulExpires(), 2);
    console.log(
      `MESSUNG r6-fair-d: auswahl=${provider.expireCalls.join(",")} b_status=${finalB.status}`,
    );
  });
});

await check("R6/R5-02-E: zwei überlappende Recovery-Prozesse verarbeiten denselben Vorgang nicht doppelt", async () => {
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 2, 14, 0, 0);
  const session = provider.persistSession("seed-e", "x");
  seedExpiringAttempt({ userId: "r6-fair-e", id: "att-fair-e", sessionId: session.id, createdAt: new Date(t0 - 1_000).toISOString(), expiresAt: new Date(t0 - 500).toISOString() });
  await provider.withProvider(async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    let hold = true;
    provider.setOnExpire(async (id) => {
      if (hold && id === session.id) {
        hold = false;
        started.resolve();
        await release.promise;
      }
      return null;
    });
    const processA = runPaymentRecovery({ now: t0, batchLimit: 1, ownerPrefix: "fair-e-a" });
    await started.promise;
    const claimed = attemptRows("r6-fair-e")[0];
    assert.ok(claimed.expiry_claim_owner, "Prozess A hält eine Expiry-Lease");
    assert.equal(claimed.expiry_claim_expires_at, new Date(t0 + CHECKOUT_EXPIRY_CLAIM_LEASE_MS).toISOString());
    const processB = await runPaymentRecovery({ now: t0, batchLimit: 1, ownerPrefix: "fair-e-b" });
    assert.equal(processB.checkoutAttemptsClosed, 0);
    assert.equal(processB.checkoutAttemptsExpiryFailed, 0);
    assert.equal(provider.expireCalls.length, 1, "Prozess B startet keinen zweiten Ablaufaufruf");
    release.resolve();
    const resultA = await processA;
    assert.equal(resultA.checkoutAttemptsClosed, 1);
    assert.equal(provider.expireCalls.length, 1);
    assert.equal(provider.successfulExpires(), 1);
    const final = attemptRows("r6-fair-e")[0];
    assert.equal(final.status, "expired");
    assert.equal(final.expiry_claim_owner, null);
    console.log(
      `MESSUNG r6-fair-e: ablaufaufrufe=${provider.expireCalls.length} erfolgreich=${provider.successfulExpires()} status=${final.status}`,
    );
  });
});

await check("R6/R5-02-F: Prozessabbruch nach Claim wird nach Lease-Ablauf sicher wiederaufgenommen", async () => {
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 2, 15, 0, 0);
  const session = provider.persistSession("seed-f", "x");
  seedExpiringAttempt({ userId: "r6-fair-f", id: "att-fair-f", sessionId: session.id, createdAt: new Date(t0 - 1_000).toISOString(), expiresAt: new Date(t0 - 500).toISOString() });
  await provider.withProvider(async () => {
    await assert.rejects(
      () =>
        runPaymentRecovery({
          now: t0,
          batchLimit: 1,
          ownerPrefix: "fair-f-crash",
          hooks: {
            afterCheckoutExpiryClaim: () => {
              throw new Error("simulierter Recovery-Prozessabbruch");
            },
          },
        }),
      /simulierter Recovery-Prozessabbruch/,
    );
    assert.equal(provider.expireCalls.length, 0);
    const crashed = attemptRows("r6-fair-f")[0];
    assert.ok(crashed.expiry_claim_owner);
    assert.equal(crashed.expiry_claim_expires_at, new Date(t0 + CHECKOUT_EXPIRY_CLAIM_LEASE_MS).toISOString());
    assert.equal(crashed.status, "expiring");

    const whileLeased = await runPaymentRecovery({ now: t0 + 1_000, batchLimit: 1, ownerPrefix: "fair-f-live" });
    assert.equal(whileLeased.checkoutAttemptsClosed, 0);
    assert.equal(whileLeased.checkoutAttemptsExpiryFailed, 0);
    assert.equal(provider.expireCalls.length, 0);

    const resumed = await runPaymentRecovery({
      now: t0 + CHECKOUT_EXPIRY_CLAIM_LEASE_MS + 1,
      batchLimit: 1,
      ownerPrefix: "fair-f-resume",
    });
    assert.equal(resumed.checkoutAttemptsClosed, 1);
    assert.deepEqual(provider.expireCalls, [session.id]);
    const final = attemptRows("r6-fair-f")[0];
    assert.equal(final.status, "expired");
    assert.equal(final.expiry_claim_owner, null);
    console.log(
      `MESSUNG r6-fair-f: ablaufaufrufe=${provider.expireCalls.length} status=${final.status} claim_frei=${final.expiry_claim_owner}`,
    );
  });
});

await check("R6/R5-02-G: Neustart mit gespeicherter Fälligkeit setzt die Recovery-Logik fort", async () => {
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 2, 16, 0, 0);
  const session = provider.persistSession("seed-g", "x");
  seedExpiringAttempt({ userId: "r6-fair-g", id: "att-fair-g", sessionId: session.id, createdAt: new Date(t0 - 1_000).toISOString(), expiresAt: new Date(t0 - 500).toISOString() });
  await provider.withProvider(async () => {
    provider.setFailExpireFor([session.id]);
    const first = await runPaymentRecovery({ now: t0, batchLimit: 1, ownerPrefix: "fair-g-1" });
    assert.equal(first.checkoutAttemptsExpiryFailed, 1);
    const before = attemptRows("r6-fair-g")[0];
    const due = before.next_attempt_at!;
    assert.equal(due, new Date(t0 + CHECKOUT_RECOVERY_BASE_DELAY_MS).toISOString());
    simulateRestart();
    const after = attemptRows("r6-fair-g")[0];
    assert.equal(after.status, "expiring");
    assert.equal(after.next_attempt_at, due, "Fälligkeit überlebt Prozessneustart");
    assert.equal(after.expiry_attempts, 1);
    assert.equal(after.expiry_claim_owner, null);
    provider.setFailExpireFor([]);
    const tooEarly = await runPaymentRecovery({ now: Date.parse(due) - 1, batchLimit: 1, ownerPrefix: "fair-g-2" });
    assert.equal(tooEarly.checkoutAttemptsClosed, 0);
    assert.equal(provider.expireCalls.length, 1);
    const dueRun = await runPaymentRecovery({ now: Date.parse(due) + 1, batchLimit: 1, ownerPrefix: "fair-g-3" });
    assert.equal(dueRun.checkoutAttemptsClosed, 1);
    assert.deepEqual(provider.expireCalls, [session.id, session.id]);
    assert.equal(attemptRows("r6-fair-g")[0].status, "expired");
    console.log(
      `MESSUNG r6-fair-g: faelligkeit=${due} status=${attemptRows("r6-fair-g")[0].status}`,
    );
  });
});

await check("R6/R5-02-H: noch nicht fällige Vorgänge werden übersprungen", async () => {
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 2, 17, 0, 0);
  const session = provider.persistSession("seed-h", "x");
  const due = new Date(t0 + 60_000).toISOString();
  seedExpiringAttempt({ userId: "r6-fair-h", id: "att-fair-h", sessionId: session.id, createdAt: new Date(t0 - 1_000).toISOString(), expiresAt: new Date(t0 - 500).toISOString(), nextAttemptAt: due });
  await provider.withProvider(async () => {
    const skipped = await runPaymentRecovery({ now: t0, batchLimit: 5, ownerPrefix: "fair-h-1" });
    assert.equal(skipped.checkoutAttemptsClosed, 0);
    assert.equal(skipped.checkoutAttemptsExpiryFailed, 0);
    assert.equal(provider.expireCalls.length, 0);
    const row = attemptRows("r6-fair-h")[0];
    assert.equal(row.status, "expiring");
    assert.equal(row.expiry_attempts, 0);
    assert.equal(row.next_attempt_at, due);
    const dueRun = await runPaymentRecovery({ now: Date.parse(due) + 1, batchLimit: 1, ownerPrefix: "fair-h-2" });
    assert.equal(dueRun.checkoutAttemptsClosed, 1);
    assert.deepEqual(provider.expireCalls, [session.id]);
    console.log(
      `MESSUNG r6-fair-h: faellig=${due} auswahl=${provider.expireCalls.join(",")}`,
    );
  });
});

await check("R6/R5-02-I: Backoff staffelt erneute Fälligkeit nach Fehlversuchen", async () => {
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 2, 18, 0, 0);
  const session = provider.persistSession("seed-i", "x");
  seedExpiringAttempt({ userId: "r6-fair-i", id: "att-fair-i", sessionId: session.id, createdAt: new Date(t0 - 1_000).toISOString(), expiresAt: new Date(t0 - 500).toISOString() });
  await provider.withProvider(async () => {
    provider.setFailExpireFor([session.id]);
    const run1 = await runPaymentRecovery({ now: t0, batchLimit: 1, ownerPrefix: "fair-i-1" });
    assert.equal(run1.checkoutAttemptsExpiryFailed, 1);
    let row = attemptRows("r6-fair-i")[0];
    assert.equal(row.expiry_attempts, 1);
    assert.equal(row.next_attempt_at, new Date(t0 + CHECKOUT_RECOVERY_BASE_DELAY_MS).toISOString());
    const firstDue = Date.parse(row.next_attempt_at!);

    const early = await runPaymentRecovery({ now: firstDue - 1, batchLimit: 1, ownerPrefix: "fair-i-2" });
    assert.equal(early.checkoutAttemptsClosed, 0);
    assert.equal(early.checkoutAttemptsExpiryFailed, 0);
    assert.equal(provider.expireCalls.length, 1);

    const run2 = await runPaymentRecovery({ now: firstDue, batchLimit: 1, ownerPrefix: "fair-i-3" });
    assert.equal(run2.checkoutAttemptsExpiryFailed, 1);
    row = attemptRows("r6-fair-i")[0];
    assert.equal(row.expiry_attempts, 2);
    assert.equal(
      row.next_attempt_at,
      new Date(firstDue + CHECKOUT_RECOVERY_BASE_DELAY_MS * 2).toISOString(),
    );
    const secondDue = Date.parse(row.next_attempt_at!);
    provider.setFailExpireFor([]);
    const waitMore = await runPaymentRecovery({ now: secondDue - 1, batchLimit: 1, ownerPrefix: "fair-i-4" });
    assert.equal(waitMore.checkoutAttemptsClosed, 0);
    assert.equal(provider.expireCalls.length, 2);
    const success = await runPaymentRecovery({ now: secondDue, batchLimit: 1, ownerPrefix: "fair-i-5" });
    assert.equal(success.checkoutAttemptsClosed, 1);
    assert.equal(provider.expireCalls.length, 3);
    row = attemptRows("r6-fair-i")[0];
    assert.equal(row.status, "expired");
    assert.equal(row.expiry_attempts, 2);
    assert.equal(row.last_error, null);
    console.log(
      `MESSUNG r6-fair-i: versuche=${row.expiry_attempts} faelligkeiten=${new Date(t0 + CHECKOUT_RECOVERY_BASE_DELAY_MS).toISOString()},${new Date(secondDue).toISOString()} status=${row.status}`,
    );
  });
});

await check("R6/R5-02-J: dauerhaft fehlschlagender Anbieter endet sichtbar ungeklärt und ohne Endlosschleife", async () => {
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 2, 19, 0, 0);
  const session = provider.persistSession("seed-j", "x");
  seedExpiringAttempt({ userId: "r6-fair-j", id: "att-fair-j", sessionId: session.id, createdAt: new Date(t0 - 1_000).toISOString(), expiresAt: new Date(t0 - 500).toISOString() });
  await provider.withProvider(async () => {
    provider.setFailExpireFor([session.id]);
    let now = t0;
    for (let attempt = 0; attempt < MAX_CHECKOUT_EXPIRY_ATTEMPTS; attempt++) {
      const summary = await runPaymentRecovery({ now, batchLimit: 1, ownerPrefix: `fair-j-${attempt}` });
      assert.equal(summary.checkoutAttemptsClosed, 0);
      assert.equal(summary.checkoutAttemptsExpiryFailed, 1);
      assert.equal(summary.checkoutAttemptsUnresolved, 1);
      const row = attemptRows("r6-fair-j")[0];
      assert.equal(row.status, "expiring");
      assert.equal(row.expiry_attempts, attempt + 1);
      assert.equal(row.last_error, "expire_failed");
      if (attempt < MAX_CHECKOUT_EXPIRY_ATTEMPTS - 1) {
        assert.equal(row.auto_retry_exhausted, 0);
        assert.ok(row.next_attempt_at);
        now = Date.parse(row.next_attempt_at!);
      } else {
        assert.equal(row.auto_retry_exhausted, 1);
        assert.equal(row.next_attempt_at, null);
      }
    }
    assert.equal(provider.expireCalls.length, MAX_CHECKOUT_EXPIRY_ATTEMPTS);
    const after = await runPaymentRecovery({ now: now + 86_400_000, batchLimit: 10 });
    assert.equal(after.checkoutAttemptsClosed, 0);
    assert.equal(after.checkoutAttemptsExpiryFailed, 0);
    assert.equal(after.checkoutAttemptsUnresolved, 1);
    assert.equal(after.openCheckoutAttempts, 1);
    assert.equal(provider.expireCalls.length, MAX_CHECKOUT_EXPIRY_ATTEMPTS, "keine unbegrenzte Wiederholungsschleife");
    const final = attemptRows("r6-fair-j")[0];
    assert.equal(final.status, "expiring");
    assert.equal(final.auto_retry_exhausted, 1);
    assert.equal(provider.effectiveSessions(), 1, "ungeklärte Sitzung bleibt sichtbar");
    console.log(
      `MESSUNG r6-fair-j: versuche=${final.expiry_attempts} erschoepft=${final.auto_retry_exhausted} ungeklaert=${after.checkoutAttemptsUnresolved}`,
    );
  });
});

await check("R6/R5-02-K: erfolgreicher Ablauf nach mehreren Fehlversuchen", async () => {
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 2, 20, 0, 0);
  const session = provider.persistSession("seed-k", "x");
  seedExpiringAttempt({ userId: "r6-fair-k", id: "att-fair-k", sessionId: session.id, createdAt: new Date(t0 - 1_000).toISOString(), expiresAt: new Date(t0 - 500).toISOString() });
  await provider.withProvider(async () => {
    provider.setFailExpireFor([session.id]);
    const run1 = await runPaymentRecovery({ now: t0, batchLimit: 1, ownerPrefix: "fair-k-1" });
    assert.equal(run1.checkoutAttemptsExpiryFailed, 1);
    const due1 = Date.parse(attemptRows("r6-fair-k")[0].next_attempt_at!);
    const run2 = await runPaymentRecovery({ now: due1, batchLimit: 1, ownerPrefix: "fair-k-2" });
    assert.equal(run2.checkoutAttemptsExpiryFailed, 1);
    const rowBefore = attemptRows("r6-fair-k")[0];
    assert.equal(rowBefore.expiry_attempts, 2);
    assert.equal(rowBefore.status, "expiring");
    provider.setFailExpireFor([]);
    const due2 = Date.parse(rowBefore.next_attempt_at!);
    const run3 = await runPaymentRecovery({ now: due2, batchLimit: 1, ownerPrefix: "fair-k-3" });
    assert.equal(run3.checkoutAttemptsClosed, 1);
    assert.equal(run3.checkoutAttemptsExpiryFailed, 0);
    assert.equal(run3.checkoutAttemptsUnresolved, 0);
    const final = attemptRows("r6-fair-k")[0];
    assert.equal(final.status, "expired");
    assert.equal(final.expiry_attempts, 2);
    assert.equal(final.last_error, null);
    assert.equal(final.next_attempt_at, null);
    assert.equal(final.auto_retry_exhausted, 0);
    assert.equal(provider.expireCalls.length, 3);
    assert.equal(provider.successfulExpires(), 1);
    assert.equal(provider.effectiveSessions(), 0);
    console.log(
      `MESSUNG r6-fair-k: versuche=${final.expiry_attempts} ablaufaufrufe=${provider.expireCalls.length} status=${final.status}`,
    );
  });
});

await check("R6/R5-02-L: gleichzeitige Webhook-Verarbeitung und Recovery erhalten den Fachzustand", async () => {
  seedUser("r6-fair-l");
  const provider = createProvider();
  const t0 = Date.UTC(2026, 7, 2, 21, 0, 0);
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r6-fair-l",
      email: "r6-fair-l@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(created.ok, true);
    assert.equal(created.ok && created.sessionId, "cs_1");
    const started = deferred<void>();
    const release = deferred<void>();
    let hold = true;
    provider.setOnExpire(async (id) => {
      if (hold && id === "cs_1") {
        hold = false;
        started.resolve();
        await release.promise;
      }
      return null;
    });
    const recoveryPromise = runPaymentRecovery({
      now: t0 + CHECKOUT_ATTEMPT_TTL_MS + 1_000,
      batchLimit: 1,
      ownerPrefix: "fair-l-recovery",
    });
    await started.promise;
    const webhook = await applyStripeEvent({
      id: "evt_r6_fair_l",
      type: "customer.subscription.updated",
      created: Math.floor(t0 / 1000) + 100,
      data: {
        object: {
          id: "sub_r6_fair_l",
          customer: "cus_r6_fair_l",
          status: "active",
          current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400,
          metadata: { userId: "r6-fair-l" },
        },
      },
    });
    assert.equal(webhook.handled, true);
    assert.equal(subscriptionRow("r6-fair-l")!.status, "active");
    const during = attemptRows("r6-fair-l")[0];
    assert.ok(during.expiry_claim_owner, "Recovery-Lease bleibt während des Webhooks erhalten");
    release.resolve();
    const recovery = await recoveryPromise;
    assert.equal(recovery.checkoutAttemptsClosed, 1);
    assert.deepEqual(provider.expireCalls, ["cs_1"]);
    const final = attemptRows("r6-fair-l")[0];
    assert.equal(final.status, "expired");
    assert.equal(final.expiry_claim_owner, null);
    assert.equal(provider.effectiveSessions(), 0);
    const sub = subscriptionRow("r6-fair-l")!;
    assert.equal(sub.status, "active");
    assert.equal(sub.provider_subscription_id, "sub_r6_fair_l");
    assert.equal(outboxCount(), 0, "keine doppelte oder zusätzliche Mailwirkung");
    console.log(
      `MESSUNG r6-fair-l: ablaufaufrufe=${provider.expireCalls.length} abo=${sub.status} vorgang=${final.status} mails=${outboxCount()}`,
    );
  });
});

/* ------------------- WP-01 R8: R7-01/02/03-Regressionstests ------------ */

await check("R8/R7-01-A: Webhook-Kontokonflikt zwischen lokalem Vorgang und metadata.userId bleibt ohne Wirkung", async () => {
  seedUser("r8-webhook-b");
  seedUser("r8-webhook-c");
  const provider = createProvider();
  const t0 = Date.UTC(2027, 0, 1, 9, 0, 0);
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r8-webhook-b",
      email: "r8-webhook-b@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(created.ok, true);
    assert.equal(created.ok && created.sessionId, "cs_1");
    provider.markCompleted("cs_1", "paid");
    let subscriptionFetches = 0;
    provider.setOnSubscriptionGet((id) => {
      subscriptionFetches++;
      return id === "sub_r8_webhook"
        ? jsonResponse({
            id: "sub_r8_webhook",
            customer: "cus_r8_webhook",
            status: "active",
            current_period_end: Math.floor(t0 / 1000) + 30 * 86_400,
            cancel_at_period_end: false,
          })
        : null;
    });
    const beforeB = subscriptionRow("r8-webhook-b")!;
    const beforeC = subscriptionRow("r8-webhook-c");
    const event = await applyStripeEvent({
      id: "evt_r8_webhook_conflict",
      type: "checkout.session.completed",
      created: Math.floor(t0 / 1000) + 100,
      data: {
        object: {
          id: "cs_1",
          subscription: "sub_r8_webhook",
          customer: "cus_r8_webhook",
          metadata: { userId: "r8-webhook-c" },
          payment_status: "paid",
        },
      },
    });
    assert.equal(event.handled, false);
    assert.equal(event.reason, "account_identity_conflict");
    assert.equal(subscriptionFetches, 0, "Konflikt wird vor externer Abfrage erkannt");
    const afterB = subscriptionRow("r8-webhook-b")!;
    assert.deepEqual(afterB, beforeB, "lokales Konto bleibt unverändert");
    const afterC = subscriptionRow("r8-webhook-c");
    if (beforeC) {
      assert.deepEqual(afterC, beforeC, "fremdes Konto bleibt unverändert");
    } else {
      assert.equal(afterC, undefined, "fremdes Konto erhält kein Abo");
    }
    assert.notEqual(afterC?.status, "active");
    const rows = attemptRows("r8-webhook-b");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "ready", "fremder Vorgang wird nicht abgeschlossen");
    assert.equal(rows[0].close_reason, null);
    assert.equal(outboxCount(), 0, "keine Bestätigungsmail");
    const eventRow = get<{ processing_state: string; reconciliation_note: string }>(
      `SELECT processing_state, reconciliation_note FROM subscription_events WHERE provider_event_id = ?`,
      "evt_r8_webhook_conflict",
    );
    assert.equal(eventRow?.processing_state, "ambiguous");
    assert.equal(eventRow?.reconciliation_note, "account_identity_conflict");
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.uniqueSessions(), 1);
    console.log(
      `MESSUNG r8-webhook-conflict: b=${afterB.status} c=${afterC?.status ?? "none"} vorgang=${rows[0].status} mails=${outboxCount()} grund=${event.reason}`,
    );
  });
});

await check("R8/R7-01-B: serverseitiger Abgleich mit fremder metadata.userId oder falscher Sitzungs-ID bleibt forbidden", async () => {
  seedUser("r8-recon-d");
  seedUser("r8-recon-e");
  const provider = createProvider();
  const t0 = Date.UTC(2027, 0, 1, 10, 0, 0);
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r8-recon-d",
      email: "r8-recon-d@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(created.ok, true);
    provider.markCompleted("cs_1", "paid");
    let subscriptionFetches = 0;
    provider.setOnSessionGet((id) =>
      id === "cs_1"
        ? jsonResponse({
            id: "cs_1",
            status: "complete",
            payment_status: "paid",
            customer: "cus_r8_recon",
            metadata: { userId: "r8-recon-e" },
            client_reference_id: "r8-recon-e",
            subscription: "sub_r8_recon",
          })
        : null,
    );
    provider.setOnSubscriptionGet((id) => {
      subscriptionFetches++;
      return id === "sub_r8_recon"
        ? jsonResponse({
            id: "sub_r8_recon",
            customer: "cus_r8_recon",
            status: "active",
            current_period_end: Math.floor(t0 / 1000) + 30 * 86_400,
            cancel_at_period_end: false,
            metadata: { userId: "r8-recon-e" },
          })
        : null;
    });
    const beforeD = subscriptionRow("r8-recon-d")!;
    const beforeE = subscriptionRow("r8-recon-e");
    const result = await reconcileCheckoutSession("cs_1", "r8-recon-d");
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.code, "forbidden");
    assert.equal(subscriptionFetches, 0, "Widerspruch vor externer Abo-Abfrage erkannt");
    assert.deepEqual(subscriptionRow("r8-recon-d"), beforeD);
    const afterE = subscriptionRow("r8-recon-e");
    if (beforeE) assert.deepEqual(afterE, beforeE);
    else assert.equal(afterE, undefined);
    let rows = attemptRows("r8-recon-d");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "ready");
    assert.equal(outboxCount(), 0);

    provider.setOnSessionGet((id) =>
      id === "cs_1"
        ? jsonResponse({
            id: "cs_other",
            status: "complete",
            payment_status: "paid",
            customer: "cus_r8_recon",
            metadata: { userId: "r8-recon-d" },
            client_reference_id: "r8-recon-d",
            subscription: "sub_r8_recon",
          })
        : null,
    );
    const wrongSession = await reconcileCheckoutSession("cs_1", "r8-recon-d");
    assert.equal(wrongSession.ok, false);
    assert.equal(!wrongSession.ok && wrongSession.code, "forbidden");
    rows = attemptRows("r8-recon-d");
    assert.equal(rows[0].status, "ready");
    assert.deepEqual(subscriptionRow("r8-recon-d"), beforeD);
    assert.equal(outboxCount(), 0);
    console.log(
      `MESSUNG r8-recon-conflict: d=${subscriptionRow("r8-recon-d")!.status} e=${afterE?.status ?? "none"} vorgang=${rows[0].status} mails=${outboxCount()}`,
    );
  });
});

await check("R8/R7-01-B2: fehlender unabhängiger Eigentumsnachweis wird kontrolliert abgelehnt", async () => {
  seedUser("r8-recon-orphan");
  seedSubscriptionRow("r8-recon-orphan", { status: "none", provider: "none" });
  const provider = createProvider();
  let subscriptionFetches = 0;
  await provider.withProvider(async () => {
    provider.setOnSessionGet((id) =>
      id === "cs_r8_orphan"
        ? jsonResponse({
            id: "cs_r8_orphan",
            status: "complete",
            payment_status: "paid",
            customer: "cus_r8_orphan",
            subscription: "sub_r8_orphan",
          })
        : null,
    );
    provider.setOnSubscriptionGet((id) => {
      subscriptionFetches++;
      return id === "sub_r8_orphan"
        ? jsonResponse({
            id: "sub_r8_orphan",
            customer: "cus_r8_orphan",
            status: "active",
            current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400,
            cancel_at_period_end: false,
          })
        : null;
    });
    const before = subscriptionRow("r8-recon-orphan")!;
    const result = await reconcileCheckoutSession("cs_r8_orphan", "r8-recon-orphan");
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.code, "forbidden");
    assert.deepEqual(subscriptionRow("r8-recon-orphan"), before);
    assert.equal(subscriptionRow("r8-recon-orphan")!.status, "none");
    assert.equal(subscriptionRow("r8-recon-orphan")!.provider_customer_id, null);
    assert.equal(subscriptionRow("r8-recon-orphan")!.provider_subscription_id, null);
    assert.equal(attemptRows("r8-recon-orphan").length, 0);
    assert.equal(outboxCount(), 0);
    assert.equal(subscriptionFetches, 0, "ohne Eigentumsnachweis keine externe Abo-Abfrage");
    console.log(
      `MESSUNG r8-01-missing-owner: abo=${subscriptionRow("r8-recon-orphan")!.status} mails=${outboxCount()} code=${!result.ok ? result.code : "ok"}`,
    );
  });
});

await check("R8/R7-01-C: konsistente bezahlte Sitzung aktiviert das richtige Konto genau einmal", async () => {
  seedUser("r8-consistent");
  const provider = createProvider();
  const t0 = Date.UTC(2027, 0, 1, 11, 0, 0);
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r8-consistent",
      email: "r8-consistent@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(created.ok, true);
    provider.markCompleted("cs_1", "paid");
    const subscriptionObject = {
      id: "sub_r8_consistent",
      customer: "cus_r8_consistent",
      status: "active",
      current_period_end: Math.floor(t0 / 1000) + 30 * 86_400,
      cancel_at_period_end: false,
      metadata: { userId: "r8-consistent" },
    };
    provider.setOnSubscriptionGet((id) =>
      id === "sub_r8_consistent" ? jsonResponse(subscriptionObject) : null,
    );
    const event = await applyStripeEvent({
      id: "evt_r8_consistent",
      type: "checkout.session.completed",
      created: Math.floor(t0 / 1000) + 100,
      data: {
        object: {
          id: "cs_1",
          subscription: "sub_r8_consistent",
          customer: "cus_r8_consistent",
          metadata: { userId: "r8-consistent" },
          client_reference_id: "r8-consistent",
          payment_status: "paid",
        },
      },
    });
    assert.equal(event.handled, true);
    assert.equal(event.status, "active");
    let sub = subscriptionRow("r8-consistent")!;
    assert.equal(sub.status, "active");
    assert.equal(sub.provider_subscription_id, "sub_r8_consistent");
    let rows = attemptRows("r8-consistent");
    assert.equal(rows[0].status, "completed");
    assert.equal(rows[0].close_reason, "checkout_completed");
    assert.equal(outboxCount(), 1);
    const version = sub.state_version;
    const duplicate = await applyStripeEvent({
      id: "evt_r8_consistent",
      type: "checkout.session.completed",
      created: Math.floor(t0 / 1000) + 100,
      data: { object: { id: "cs_1", subscription: "sub_r8_consistent", customer: "cus_r8_consistent", metadata: { userId: "r8-consistent" }, client_reference_id: "r8-consistent", payment_status: "paid" } },
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(outboxCount(), 1);
    assert.equal(subscriptionRow("r8-consistent")!.state_version, version);
    provider.setOnSessionGet((id) =>
      id === "cs_1"
        ? jsonResponse({
            id: "cs_1",
            created: Math.floor(t0 / 1000),
            status: "complete",
            payment_status: "paid",
            customer: "cus_r8_consistent",
            metadata: { userId: "r8-consistent" },
            client_reference_id: "r8-consistent",
            subscription: subscriptionObject,
          })
        : null,
    );
    const reconciled = await reconcileCheckoutSession("cs_1", "r8-consistent");
    assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
    assert.equal(reconciled.ok && reconciled.status, "active");
    sub = subscriptionRow("r8-consistent")!;
    assert.equal(sub.status, "active");
    assert.equal(sub.provider_subscription_id, "sub_r8_consistent");
    assert.equal(sub.state_version, version, "keine zweite Statuswirkung");
    rows = attemptRows("r8-consistent");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "completed");
    assert.equal(outboxCount(), 1, "genau eine Bestätigungsmail");
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.uniqueSessions(), 1);
    console.log(
      `MESSUNG r8-consistent: abo=${sub.status} vorgang=${rows[0].status} mails=${outboxCount()} version=${sub.state_version}`,
    );
  });
});

await check("R8/R7-01-C2: unabhängiger metadata.userId-Nachweis bleibt gültig", async () => {
  seedUser("r8-recon-metadata");
  seedSubscriptionRow("r8-recon-metadata", { status: "none", provider: "none" });
  const provider = createProvider();
  const t0 = Date.UTC(2027, 0, 1, 11, 30, 0);
  await provider.withProvider(async () => {
    provider.setOnSessionGet((id) =>
      id === "cs_r8_metadata"
        ? jsonResponse({
            id: "cs_r8_metadata",
            created: Math.floor(t0 / 1000),
            status: "complete",
            payment_status: "paid",
            customer: "cus_r8_metadata",
            metadata: { userId: "r8-recon-metadata" },
            subscription: "sub_r8_metadata",
          })
        : null,
    );
    provider.setOnSubscriptionGet((id) =>
      id === "sub_r8_metadata"
        ? jsonResponse({
            id: "sub_r8_metadata",
            customer: "cus_r8_metadata",
            status: "active",
            current_period_end: Math.floor(t0 / 1000) + 30 * 86_400,
            cancel_at_period_end: false,
          })
        : null,
    );
    const result = await reconcileCheckoutSession("cs_r8_metadata", "r8-recon-metadata");
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.ok && result.status, "active");
    const sub = subscriptionRow("r8-recon-metadata")!;
    assert.equal(sub.status, "active");
    assert.equal(sub.provider_customer_id, "cus_r8_metadata");
    assert.equal(sub.provider_subscription_id, "sub_r8_metadata");
    assert.equal(attemptRows("r8-recon-metadata").length, 0);
    assert.equal(outboxCount(), 1, "genau eine Bestätigung für die legitime Zuordnung");
    console.log(
      `MESSUNG r8-01-metadata-owner: abo=${sub.status} bindung=${sub.provider_subscription_id} mails=${outboxCount()}`,
    );
  });
});

await check("R8/R7-02-A: complete + unpaid + active erzeugt keine Berechtigung, keine Mail und bleibt geschützt", async () => {
  seedUser("r8-unpaid-active");
  const provider = createProvider();
  const t0 = Date.UTC(2027, 0, 1, 12, 0, 0);
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r8-unpaid-active",
      email: "r8-unpaid-active@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(created.ok, true);
    provider.markCompleted("cs_1", "unpaid");
    provider.setOnSubscriptionGet((id) =>
      id === "sub_r8_unpaid"
        ? jsonResponse({
            id: "sub_r8_unpaid",
            customer: "cus_r8_unpaid",
            status: "active",
            current_period_end: Math.floor(t0 / 1000) + 30 * 86_400,
            cancel_at_period_end: false,
            metadata: { userId: "r8-unpaid-active" },
          })
        : null,
    );
    const before = subscriptionRow("r8-unpaid-active")!;
    const unpaid = await applyStripeEvent({
      id: "evt_r8_unpaid_active",
      type: "checkout.session.completed",
      created: Math.floor(t0 / 1000) + 100,
      data: {
        object: {
          id: "cs_1",
          subscription: "sub_r8_unpaid",
          customer: "cus_r8_unpaid",
          metadata: { userId: "r8-unpaid-active" },
          client_reference_id: "r8-unpaid-active",
          payment_status: "unpaid",
        },
      },
    });
    assert.equal(unpaid.handled, true);
    let sub = subscriptionRow("r8-unpaid-active")!;
    assert.notEqual(sub.status, "active", "ungeklärte Zahlung aktiviert nicht");
    assert.equal(sub.provider_subscription_id, before.provider_subscription_id);
    assert.equal(sub.state_version, before.state_version);
    let rows = attemptRows("r8-unpaid-active");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "expiring", "Vorgang bleibt bis zur Klärung geschützt");
    assert.equal(rows[0].close_reason, "payment_pending");
    assert.equal(outboxCount(), 0, "keine Kaufbestätigung");

    const blocked = await createWebCheckout({
      userId: "r8-unpaid-active",
      email: "r8-unpaid-active@example.test",
      locale: "de",
      couponId: "coupon_conv_r5",
      now: t0 + 1_000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(!blocked.ok && blocked.code, "expiry_failed");
    rows = attemptRows("r8-unpaid-active");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "expiring");
    assert.equal(rows[0].last_error, "session_completed_payment_pending");
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(outboxCount(), 0);

    provider.markCompleted("cs_1", "paid");
    const paid = await applyStripeEvent({
      id: "evt_r8_paid_after_unpaid",
      type: "checkout.session.completed",
      created: Math.floor(t0 / 1000) + 200,
      data: {
        object: {
          id: "cs_1",
          subscription: "sub_r8_unpaid",
          customer: "cus_r8_unpaid",
          metadata: { userId: "r8-unpaid-active" },
          client_reference_id: "r8-unpaid-active",
          payment_status: "paid",
        },
      },
    });
    assert.equal(paid.handled, true);
    assert.equal(paid.status, "active");
    sub = subscriptionRow("r8-unpaid-active")!;
    assert.equal(sub.status, "active");
    assert.equal(sub.provider_subscription_id, "sub_r8_unpaid");
    rows = attemptRows("r8-unpaid-active");
    assert.equal(rows[0].status, "completed");
    assert.equal(rows[0].close_reason, "checkout_completed");
    assert.equal(outboxCount(), 1, "genau eine Kaufbestätigung");
    const version = sub.state_version;

    const duplicate = await applyStripeEvent({
      id: "evt_r8_paid_after_unpaid",
      type: "checkout.session.completed",
      created: Math.floor(t0 / 1000) + 200,
      data: {
        object: {
          id: "cs_1",
          subscription: "sub_r8_unpaid",
          customer: "cus_r8_unpaid",
          metadata: { userId: "r8-unpaid-active" },
          client_reference_id: "r8-unpaid-active",
          payment_status: "paid",
        },
      },
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(outboxCount(), 1);
    assert.equal(subscriptionRow("r8-unpaid-active")!.state_version, version);

    const subscriptionObject = {
      id: "sub_r8_unpaid",
      customer: "cus_r8_unpaid",
      status: "active",
      current_period_end: Math.floor(t0 / 1000) + 30 * 86_400,
      cancel_at_period_end: false,
      metadata: { userId: "r8-unpaid-active" },
    };
    provider.setOnSessionGet((id) =>
      id === "cs_1"
        ? jsonResponse({
            id: "cs_1",
            created: Math.floor(t0 / 1000),
            status: "complete",
            payment_status: "paid",
            customer: "cus_r8_unpaid",
            metadata: { userId: "r8-unpaid-active" },
            client_reference_id: "r8-unpaid-active",
            subscription: subscriptionObject,
          })
        : null,
    );
    const parallel = await Promise.all([
      reconcileCheckoutSession("cs_1", "r8-unpaid-active"),
      reconcileCheckoutSession("cs_1", "r8-unpaid-active"),
      reconcileCheckoutSession("cs_1", "r8-unpaid-active"),
    ]);
    for (const result of parallel) {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.ok && result.status, "active");
    }
    sub = subscriptionRow("r8-unpaid-active")!;
    assert.equal(sub.status, "active");
    assert.equal(sub.provider_subscription_id, "sub_r8_unpaid");
    assert.equal(sub.state_version, version, "genau eine fachliche Wirkung");
    rows = attemptRows("r8-unpaid-active");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "completed");
    assert.equal(outboxCount(), 1, "höchstens eine Bestätigung");
    assert.equal(provider.createKeys.length, 1);
    assert.equal(provider.uniqueSessions(), 1);
    console.log(
      `MESSUNG r8-unpaid-active: unpaid_abo=${before.status} unpaid_vorgang=expiring paid_abo=${sub.status} mails=${outboxCount()} version=${sub.state_version}`,
    );
  });
});

await check("R8/R7-02-B: bestehende legitime Rechte bleiben bei ungeklärter Zahlung erhalten", async () => {
  seedUser("r8-legit");
  seedSubscriptionRow("r8-legit", {
    status: "active",
    provider: "stripe",
    customerId: "cus_r8_legit",
    subscriptionId: "sub_r8_legit",
    stateVersion: 2,
  });
  const provider = createProvider();
  const t0 = Date.UTC(2027, 0, 1, 13, 0, 0);
  await provider.withProvider(async () => {
    provider.setOnSubscriptionGet((id) =>
      id === "sub_r8_legit"
        ? jsonResponse({
            id: "sub_r8_legit",
            customer: "cus_r8_legit",
            status: "active",
            current_period_end: Math.floor(t0 / 1000) + 30 * 86_400,
            cancel_at_period_end: false,
            metadata: { userId: "r8-legit" },
          })
        : null,
    );
    const before = subscriptionRow("r8-legit")!;
    const event = await applyStripeEvent({
      id: "evt_r8_legit_unpaid",
      type: "checkout.session.completed",
      created: Math.floor(t0 / 1000) + 100,
      data: {
        object: {
          id: "cs_r8_new_unpaid",
          subscription: "sub_r8_legit",
          customer: "cus_r8_legit",
          metadata: { userId: "r8-legit" },
          payment_status: "unpaid",
        },
      },
    });
    assert.equal(event.handled, true);
    const after = subscriptionRow("r8-legit")!;
    assert.equal(after.status, "active");
    assert.equal(after.provider_subscription_id, "sub_r8_legit");
    assert.equal(after.state_version, before.state_version);
    assert.equal(after.provider_customer_id, "cus_r8_legit");
    assert.equal(attemptRows("r8-legit").length, 0);
    assert.equal(outboxCount(), 0);
    console.log(
      `MESSUNG r8-legit: abo=${after.status} bindung=${after.provider_subscription_id} version=${after.state_version} mails=${outboxCount()}`,
    );
  });
});

await check("R8/R7-02-C: no_payment_required bleibt als zulässiger Fall ohne Zahlungspflicht erhalten", async () => {
  seedUser("r8-nopay");
  const provider = createProvider();
  const t0 = Date.UTC(2027, 0, 1, 14, 0, 0);
  await provider.withProvider(async () => {
    const created = await createWebCheckout({
      userId: "r8-nopay",
      email: "r8-nopay@example.test",
      locale: "de",
      now: t0,
    });
    assert.equal(created.ok, true);
    provider.markCompleted("cs_1", "no_payment_required");
    provider.setOnSubscriptionGet((id) =>
      id === "sub_r8_nopay"
        ? jsonResponse({
            id: "sub_r8_nopay",
            customer: "cus_r8_nopay",
            status: "active",
            current_period_end: Math.floor(t0 / 1000) + 30 * 86_400,
            cancel_at_period_end: false,
            metadata: { userId: "r8-nopay" },
          })
        : null,
    );
    const event = await applyStripeEvent({
      id: "evt_r8_nopay",
      type: "checkout.session.completed",
      created: Math.floor(t0 / 1000) + 100,
      data: {
        object: {
          id: "cs_1",
          subscription: "sub_r8_nopay",
          customer: "cus_r8_nopay",
          metadata: { userId: "r8-nopay" },
          payment_status: "no_payment_required",
        },
      },
    });
    assert.equal(event.handled, true);
    assert.equal(event.status, "active");
    const sub = subscriptionRow("r8-nopay")!;
    assert.equal(sub.status, "active");
    assert.equal(sub.provider_subscription_id, "sub_r8_nopay");
    const rows = attemptRows("r8-nopay");
    assert.equal(rows[0].status, "completed");
    assert.equal(outboxCount(), 1);
    console.log(
      `MESSUNG r8-nopay: abo=${sub.status} vorgang=${rows[0].status} mails=${outboxCount()}`,
    );
  });
});

await check("R8/R7-03: laufende Lease bleibt geschützt; Übernahme markiert Legacy-Zeile vor 401 als versucht und hält Schlüssel/Sitzung stabil", async () => {
  seedUser("r8-lease-takeover");
  const provider = createProvider();
  const t0 = Date.UTC(2027, 0, 1, 15, 0, 0);
  const key = "checkout-attempt-att-r8-legacy";
  const existing = provider.persistSession(
    key,
    new URLSearchParams({
      "line_items[0][price]": "price_month_r5",
      customer_email: "r8-lease-takeover@example.test",
      client_reference_id: "r8-lease-takeover",
      "metadata[userId]": "r8-lease-takeover",
    }).toString(),
  );
  insertLegacyAttempt({
    id: "att-r8-legacy",
    userId: "r8-lease-takeover",
    expiresAt: new Date(t0 + CHECKOUT_ATTEMPT_TTL_MS).toISOString(),
    createdAt: new Date(t0).toISOString(),
  });
  run(
    `UPDATE checkout_attempts SET claim_owner = 'r5-process', claim_expires_at = ? WHERE id = 'att-r8-legacy'`,
    new Date(t0 + 15_000).toISOString(),
  );
  let rows = attemptRows("r8-lease-takeover");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider_attempts, 0);
  assert.equal(rows[0].provider_result_unknown, 0);
  assert.equal(rows[0].attempt_origin, "legacy");
  await provider.withProvider(async () => {
    const live = await createWebCheckout({
      userId: "r8-lease-takeover",
      email: "r8-lease-takeover@example.test",
      locale: "de",
      consentAcceptedAt: "2026-07-01T00:00:00.000Z",
      consentVersion: "2026-01",
      now: t0,
    });
    assert.equal(live.ok, false);
    assert.equal(!live.ok && live.code, "in_progress");
    assert.equal(provider.createKeys.length, 0, "laufende Lease bleibt geschützt");
    rows = attemptRows("r8-lease-takeover");
    assert.equal(rows[0].claim_owner, "r5-process");
    assert.equal(rows[0].provider_attempts, 0);
    assert.equal(rows[0].provider_result_unknown, 0);

    let fail401 = true;
    provider.setOnCreate(() => {
      if (!fail401) return null;
      fail401 = false;
      return jsonResponse(
        { error: { type: "invalid_request_error", code: "simulated_401", message: "Unauthorized vor Schlüsselabgleich" } },
        401,
      );
    });
    const failed = await createWebCheckout({
      userId: "r8-lease-takeover",
      email: "r8-lease-takeover@example.test",
      locale: "de",
      consentAcceptedAt: "2026-07-01T00:00:00.000Z",
      consentVersion: "2026-01",
      now: t0 + 20_000,
    });
    assert.equal(failed.ok, false);
    assert.equal(!failed.ok && failed.code, "provider_error");
    rows = attemptRows("r8-lease-takeover");
    assert.equal(rows.length, 1, "kein neuer Vorgang");
    assert.equal(rows[0].status, "creating");
    assert.ok(rows[0].provider_attempts >= 1, "Legacy-Null zählt nicht als Nichterstellung");
    assert.equal(rows[0].provider_result_unknown, 1);
    assert.equal(rows[0].provider_session_id, null);
    assert.equal(rows[0].claim_owner, null);
    assert.equal(provider.distinctKeys(), 1, "kein neuer Schlüssel");
    assert.equal(provider.uniqueSessions(), 1, "keine zweite Sitzung");
    assert.equal(rows[0].idempotency_key, key);

    const retry = await createWebCheckout({
      userId: "r8-lease-takeover",
      email: "r8-lease-takeover@example.test",
      locale: "de",
      consentAcceptedAt: "2026-07-01T00:00:00.000Z",
      consentVersion: "2026-01",
      now: t0 + 21_000,
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.ok && retry.sessionId, existing.id);
    assert.equal(retry.ok && retry.attemptId, "att-r8-legacy");
    rows = attemptRows("r8-lease-takeover");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "ready");
    assert.equal(rows[0].provider_session_id, existing.id);
    assert.equal(rows[0].idempotency_key, key);
    assert.equal(provider.distinctKeys(), 1);
    assert.equal(provider.uniqueSessions(), 1);
    assert.equal(provider.createKeys.length, 2);
    assert.equal(provider.createKeys[0], key);
    assert.equal(provider.createKeys[1], key);

    const next = await createWebCheckout({
      userId: "r8-lease-takeover",
      email: "r8-lease-takeover@example.test",
      locale: "de",
      consentAcceptedAt: "2026-07-01T00:00:00.000Z",
      consentVersion: "2026-01",
      now: t0 + CHECKOUT_ATTEMPT_TTL_MS + 1,
    });
    assert.equal(next.ok, true);
    assert.equal(next.ok && next.sessionId, "cs_2");
    rows = attemptRows("r8-lease-takeover");
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, "expired");
    assert.equal(rows[0].close_reason, "ttl_elapsed");
    assert.equal(rows[1].status, "ready");
    assert.deepEqual(provider.expireCalls, [existing.id]);
    assert.equal(provider.effectiveSessions(), 1);
    console.log(
      `MESSUNG r8-lease: live=in_progress 401=creating/unknown retry=${existing.id} schluessel=${provider.distinctKeys()} sitzungen=${provider.uniqueSessions()} neu=${next.ok && next.sessionId}`,
    );
  });
});

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} Prüfungen bestanden.`);
if (failed.length > 0) {
  for (const result of failed) console.error(result.detail);
  process.exitCode = 1;
}
