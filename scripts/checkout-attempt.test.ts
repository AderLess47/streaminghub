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
    console.log(`  \u2717 ${name}\n      ${detail.split("\n")[0]}`);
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
  }>(
    `SELECT id, status, interval, price_id, coupon_id, email, locale,
            consent_accepted_at, consent_version, idempotency_key,
            provider_session_id, provider_session_url, claim_owner, claim_expires_at,
            subscription_state_version, expires_at, closed_at, close_reason,
            expiry_attempts, last_error
     FROM checkout_attempts WHERE user_id = ? ORDER BY created_at ASC, id ASC`,
    userId,
  );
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
  let networkFailNextCreate = 0;
  let failNextCreateStatus = 0;
  let onCreate:
    | ((ctx: ProviderHookContext) => Promise<Response | null> | Response | null)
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
        return jsonResponse({ error: { message: "simulierter Anbieterfehler" } }, status);
      }
      const session = defaultSession(key, bodyText);
      return jsonResponse({ id: session.id, url: session.url });
    }
    if (url.includes("/v1/checkout/sessions/") && url.endsWith("/expire")) {
      const id = decodeURIComponent(
        url.split("/v1/checkout/sessions/")[1].split("/expire")[0],
      );
      expireCalls.push(id);
      if (failExpire) {
        return jsonResponse({ error: { code: "api_error", message: "expire nicht bestätigt" } }, 500);
      }
      const session = sessionsById.get(id);
      if (!session) return jsonResponse({ error: { message: "not found" } }, 404);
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
      throw new Error(`unerwarteter Sitzungsabruf: ${url}`);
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
    effectiveSessions: () => [...sessionsById.values()].filter((s) => !s.expired).length,
    uniqueSessions: () => sessionsById.size,
    successfulExpires: () => successfulExpires,
    session: (id: string) => sessionsById.get(id),
    markCompleted(id: string) {
      const session = sessionsById.get(id);
      if (session) session.expired = true;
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

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} Prüfungen bestanden.`);
if (failed.length > 0) {
  for (const result of failed) console.error(result.detail);
  process.exitCode = 1;
}
