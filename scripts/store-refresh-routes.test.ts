/**
 * Headless-Tests für die Store-Refresh-Routen mit echtem Mailversand.
 *
 * Geprüft werden `/api/v1/apple/refresh` und `/api/v1/amazon/refresh` gegen
 * eine echte SQLite-Datei und echte Geräte-Tokens. Amazon RVS ist ein lokaler
 * HTTP-Server, dessen Antwort der Test umschaltet; Apple-Käufe lassen sich ohne
 * von Apple signierten JWS nicht auslösen und werden über
 * `applyVerifiedTransaction` nachgestellt.
 *
 * Aufruf: npm run test:store-api
 */

import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

let rvsMode: "410" | "active" | "expired" | "error" = "410";
let rvsCalls = 0;
let rvsReceiptIdOverride: string | null = null;
let rvsRenewalDate: number | null = null;
const rvsDelays = new Map<string, number>();
const expiredAt = Date.now() - 5_000;
const future = Date.now() + 30 * 86_400_000;

let rvsHold: { gate: Promise<void>; markReady: () => void; remaining: number } | null = null;
let afterRvsResponse: ((receiptId: string) => void) | null = null;
const originalFetch = globalThis.fetch;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const certificatePem = publicKey.export({ type: "spki", format: "pem" }).toString();
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://sns.eu-west-1.amazonaws.com/")) {
    return new Response(certificatePem, { status: 200 });
  }
  const response = await originalFetch(input, init);
  if (url.includes("/receiptId/")) {
    const active = rvsHold;
    if (active && active.remaining > 0) {
      active.remaining -= 1;
      active.markReady();
      await active.gate;
    }
    afterRvsResponse?.(decodeURIComponent(url.split("/receiptId/")[1] ?? ""));
  }
  return response;
}) as typeof fetch;

const server = createServer(async (request, response) => {
  rvsCalls += 1;
  const receiptId = decodeURIComponent(request.url?.split("/receiptId/")[1] ?? "unknown");
  const delay = rvsDelays.get(receiptId) ?? 0;
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  if (rvsMode === "error") {
    response.writeHead(500).end();
    return;
  }
  if (rvsMode === "410") {
    response.writeHead(410).end();
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      receiptId: rvsReceiptIdOverride ?? receiptId,
      productId: "premium_monthly",
      productType: "SUBSCRIPTION",
      autoRenewing: rvsMode === "active",
      purchaseDate: Date.now() - 31 * 86_400_000,
      renewalDate: rvsMode === "active" ? (rvsRenewalDate ?? future) : expiredAt,
    }),
  );
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as AddressInfo;

process.env.AMAZON_RVS_BASE = `http://127.0.0.1:${port}`;
process.env.AMAZON_RVS_SHARED_SECRET = "secret";
process.env.AMAZON_IAP_SKU = "premium_monthly";
process.env.APPLE_IAP_BUNDLE_ID = "org.streaminghub.app";
process.env.APPLE_IAP_PRODUCT_ID = "premium_monthly";
process.env.APP_URL = "https://streaminghub.org";
process.env.AMAZON_RTN_TOPIC_ARN = "arn:aws:sns:eu-west-1:123456789012:streaminghub-iap";
delete process.env.RESEND_API_KEY;

const { all, nowIso, run } = await import("@/lib/db");
const { signDeviceToken } = await import("@/lib/device-auth");
const { POST: appleRefresh } = await import("@/app/api/v1/apple/refresh/route");
const { POST: amazonRefresh } = await import("@/app/api/v1/amazon/refresh/route");
const { POST: amazonPurchase } = await import("@/app/api/v1/amazon/purchase/route");
const { POST: amazonRtn } = await import("@/app/api/webhooks/amazon/rtn/route");
const { applyVerifiedTransaction } = await import("@/lib/apple-subscriptions");
const { transactionState } = await import("@/lib/apple-iap");
const { POST: appleNotifications } = await import("@/app/api/v1/apple/notifications/route");
const { buildNotification } = await import("@/lib/__fixtures__/apple/jws.ts");
import type { AppleTransaction } from "@/lib/apple-iap";

const results: { name: string; ok: boolean; detail?: string }[] = [];

async function check(name: string, body: () => Promise<void> | void) {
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

function resetDb() {
  for (const table of [
    "outbox_emails",
    "subscription_events",
    "iap_receipts",
    "subscriptions",
    "devices",
    "rate_limits",
    "audit_log",
    "users",
  ]) {
    run(`DELETE FROM ${table}`);
  }
}

function seedUser(id: string, locale = "de") {
  const now = nowIso();
  run(
    `INSERT INTO users (id, email, password_hash, display_name, locale, created_at, updated_at)
     VALUES (?, ?, 'x', 'Testkonto', ?, ?, ?)`,
    id,
    `${id}@example.test`,
    locale,
    now,
    now,
  );
  run(
    `INSERT INTO devices (id, user_id, name, platform, status, activated_at, created_at)
     VALUES (?, ?, 'Gerät', 'android', 'active', ?, ?)`,
    `dev-${id}`,
    id,
    now,
    now,
  );
}

function tokenFor(userId: string) {
  return signDeviceToken({
    userId,
    deviceId: `dev-${userId}`,
    exp: Math.floor(Date.now() / 1000) + 3_600,
  });
}

function call(path: string, token: string, body?: unknown): Request {
  return new Request(`https://app.example${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      host: "app.example",
      origin: "https://app.example",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function mailCount() {
  return all<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)[0].c;
}

function seedApple(userId: string, renewalDate: string, status = "active") {
  seedUser(userId);
  const at = nowIso();
  run(
    `INSERT INTO subscriptions (id, user_id, plan, status, channel, provider, provider_customer_id,
       provider_subscription_id, current_period_end, cancel_at_period_end, updated_at, created_at)
     VALUES (?, ?, 'premium', ?, 'apple', 'apple', ?, 'premium_monthly', ?, 0, ?, ?)`,
    `sub-${userId}`,
    userId,
    status === "active" ? "active" : "canceled",
    `orig-${userId}`,
    renewalDate,
    at,
    at,
  );
  run(
    `INSERT INTO iap_receipts (id, user_id, provider, receipt_id, app_user_id, product_id, product_type,
       status, auto_renewing, purchase_date, renewal_date, verified_at, created_at)
     VALUES (?, ?, 'apple', ?, ?, 'premium_monthly', 'AUTO_RENEWABLE_SUBSCRIPTION', ?, 1, ?, ?, ?, ?)`,
    `receipt-${userId}`,
    userId,
    `orig-${userId}`,
    userId,
    status,
    new Date(Date.now() - 32 * 86_400_000).toISOString(),
    renewalDate,
    at,
    at,
  );
}

function appleTransaction(userId: string, expiresDate: number): AppleTransaction {
  return {
    transactionId: `tx-${userId}`,
    originalTransactionId: `orig-${userId}`,
    bundleId: "org.streaminghub.app",
    productId: "premium_monthly",
    productType: "Auto-Renewable Subscription",
    environment: "Production",
    purchaseDate: Date.now() - 60_000,
    expiresDate,
    revocationDate: null,
    inAppOwnershipType: "PURCHASED",
    appAccountToken: null,
  };
}

/* ------------------------------ Apple Refresh ----------------------------- */

await check("apple/refresh: laufendes Abo verschickt keine Mail", async () => {
  resetDb();
  seedApple("apple-active", new Date(future).toISOString());

  const response = await appleRefresh(call("/api/v1/apple/refresh", tokenFor("apple-active")));
  assert.equal(response.status, 200);
  const data = (await response.json()) as { subscription: { premiumActive: boolean } };
  assert.equal(data.subscription.premiumActive, true);
  assert.equal(mailCount(), 0);
});

await check("apple/refresh: Ablauf mailt einmal, Wiederholung nicht", async () => {
  resetDb();
  seedApple("apple-expired", new Date(Date.now() - 86_400_000).toISOString());

  const token = tokenFor("apple-expired");
  const first = await appleRefresh(call("/api/v1/apple/refresh", token));
  assert.equal(first.status, 200);
  const firstData = (await first.json()) as { subscription: { premiumActive: boolean } };
  assert.equal(firstData.subscription.premiumActive, false);
  assert.equal(mailCount(), 1);

  await appleRefresh(call("/api/v1/apple/refresh", token));
  assert.equal(mailCount(), 1, "derselbe Ablauf darf nur eine Mail erzeugen");
});

await check("apple/refresh: Wiederkauf mailt nichts, naechster Ablauf wieder", async () => {
  resetDb();
  seedApple("apple-cycle", new Date(Date.now() - 86_400_000).toISOString());
  const token = tokenFor("apple-cycle");

  await appleRefresh(call("/api/v1/apple/refresh", token));
  assert.equal(mailCount(), 1);

  // Wiederkauf: die Route selbst kann ohne Apple-JWS nicht laufen, der Effekt
  // ist derselbe Schreibvorgang wie nach erfolgreicher Prüfung.
  const purchased = appleTransaction("apple-cycle", future);
  applyVerifiedTransaction({
    userId: "apple-cycle",
    transaction: purchased,
    state: transactionState(purchased),
  });
  assert.equal(mailCount(), 1, "der Kauf darf keine Abschlussmail auslösen");

  // Naechster Zeitraum laeuft ab (Zeitpunkt in der Vergangenheit gesetzt).
  const nextEnd = new Date(Date.now() - 3_600_000).toISOString();
  run(`UPDATE iap_receipts SET status = 'active', renewal_date = ?, verified_at = ? WHERE receipt_id = ?`,
    nextEnd, nowIso(), "orig-apple-cycle");
  run(`UPDATE subscriptions SET status = 'active', current_period_end = ? WHERE user_id = ?`,
    nextEnd, "apple-cycle");

  await appleRefresh(call("/api/v1/apple/refresh", token));
  assert.equal(mailCount(), 2, "der zweite Ablauf braucht wieder eine Mail");

  await appleRefresh(call("/api/v1/apple/refresh", token));
  assert.equal(mailCount(), 2, "auch der zweite Ablauf wird dedupliziert");
});

await check("apple/notifications: EXPIRED mailt einmal, Refresh dedupliziert", async () => {
  resetDb();
  const expiredEnd = Date.now() - 3_600_000;
  seedApple("apple-note", new Date(expiredEnd).toISOString());
  const token = tokenFor("apple-note");

  const signedPayload = buildNotification({
    notificationType: "EXPIRED",
    transaction: {
      originalTransactionId: "orig-apple-note",
      expiresDate: expiredEnd,
    },
  });

  const response = await appleNotifications(
    call("/api/v1/apple/notifications", token, { signedPayload }),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { handled: boolean; status?: string };
  assert.equal(body.handled, true);
  assert.equal(mailCount(), 1);

  // Der Pull-Refresh stellt denselben Ablauf fest und darf nicht erneut mailen.
  const refreshed = await appleRefresh(call("/api/v1/apple/refresh", token));
  assert.equal(refreshed.status, 200);
  assert.equal(mailCount(), 1, "Notification und Refresh teilen sich die Markierung");

  // Dieselbe Transaktion als zweite Meldung (neue UUID): weiterhin eine Mail.
  const duplicate = buildNotification({
    notificationType: "EXPIRED",
    transaction: {
      originalTransactionId: "orig-apple-note",
      expiresDate: expiredEnd,
    },
  });
  await appleNotifications(call("/api/v1/apple/notifications", token, { signedPayload: duplicate }));
  assert.equal(mailCount(), 1);
});

await check("apple/notifications: REFUND mailt mit Erstattungsgrund, einmal", async () => {
  resetDb();
  const revocation = Date.now() - 3_600_000;
  seedApple("apple-refund", new Date(future).toISOString());
  const token = tokenFor("apple-refund");

  const signedPayload = buildNotification({
    notificationType: "REFUND",
    transaction: {
      originalTransactionId: "orig-apple-refund",
      expiresDate: future,
      revocationDate: revocation,
    },
  });

  const response = await appleNotifications(
    call("/api/v1/apple/notifications", token, { signedPayload }),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { handled: boolean };
  assert.equal(body.handled, true);
  assert.equal(mailCount(), 1);
  const [mail] = all<{ subject: string; body_text: string }>(
    `SELECT subject, body_text FROM outbox_emails`,
  );
  assert.match(mail.subject, /erstattet/);
  assert.match(mail.body_text, /erstattet/);

  // Dieselbe Erstattung noch einmal gemeldet: keine zweite Mail.
  const duplicate = buildNotification({
    notificationType: "REFUND",
    transaction: {
      originalTransactionId: "orig-apple-refund",
      expiresDate: future,
      revocationDate: revocation,
    },
  });
  await appleNotifications(call("/api/v1/apple/notifications", token, { signedPayload: duplicate }));
  assert.equal(mailCount(), 1);
});

await check("apple/notifications: EXPIRED nach REFUND mailt nicht erneut", async () => {
  resetDb();
  const periodEnd = Date.now() - 3_600_000;
  const revokedAt = periodEnd - 86_400_000;
  seedApple("apple-refund-then-expired", new Date(periodEnd).toISOString());
  const token = tokenFor("apple-refund-then-expired");

  await appleNotifications(
    call("/api/v1/apple/notifications", token, {
      signedPayload: buildNotification({
        notificationType: "REFUND",
        transaction: {
          originalTransactionId: "orig-apple-refund-then-expired",
          expiresDate: periodEnd,
          revocationDate: revokedAt,
        },
      }),
    }),
  );
  assert.equal(mailCount(), 1);

  // Apple schickt für dieselbe Periode noch den Ablauf hinterher.
  await appleNotifications(
    call("/api/v1/apple/notifications", token, {
      signedPayload: buildNotification({
        notificationType: "EXPIRED",
        transaction: {
          originalTransactionId: "orig-apple-refund-then-expired",
          expiresDate: periodEnd,
        },
      }),
    }),
  );
  assert.equal(mailCount(), 1, "die Erstattung deckt den Ablauf derselben Periode ab");
});

await check("apple: Wiederkauf nach REFUND schaltet frei und mailt erst beim naechsten Ablauf", async () => {
  resetDb();
  const refundedPeriod = Date.now() - 86_400_000;
  seedApple("apple-after-refund", new Date(refundedPeriod).toISOString());
  const token = tokenFor("apple-after-refund");

  await appleNotifications(
    call("/api/v1/apple/notifications", token, {
      signedPayload: buildNotification({
        notificationType: "REFUND",
        transaction: {
          originalTransactionId: "orig-apple-after-refund",
          expiresDate: refundedPeriod,
          revocationDate: refundedPeriod - 3_600_000,
        },
      }),
    }),
  );
  assert.equal(mailCount(), 1);

  // Wiederkauf nach der Erstattung: neuer Zeitraum, Premium wieder aktiv.
  const purchased = appleTransaction("apple-after-refund", future);
  applyVerifiedTransaction({
    userId: "apple-after-refund",
    transaction: purchased,
    state: transactionState(purchased),
  });
  const view = (await (
    await appleRefresh(call("/api/v1/apple/refresh", token))
  ).json()) as { subscription: { premiumActive: boolean } };
  assert.equal(view.subscription.premiumActive, true);
  assert.equal(mailCount(), 1, "der Wiederkauf darf keine Mail auslösen");

  // Naechster Ablauf: die alte Erstattungsmarkierung blockiert ihn nicht.
  const nextEnd = new Date(Date.now() - 60_000).toISOString();
  run(`UPDATE iap_receipts SET status = 'active', renewal_date = ?, verified_at = ? WHERE receipt_id = ?`,
    nextEnd, nowIso(), "orig-apple-after-refund");
  run(`UPDATE subscriptions SET status = 'active', current_period_end = ? WHERE user_id = ?`,
    nextEnd, "apple-after-refund");

  await appleRefresh(call("/api/v1/apple/refresh", token));
  assert.equal(mailCount(), 2, "der neue Ablauf braucht eine eigene Mail");
  const subjects = all<{ subject: string }>(`SELECT subject FROM outbox_emails ORDER BY created_at`).map(
    (row) => row.subject,
  );
  assert.match(subjects[1], /ausgelaufen/);
});

await check("apple/notifications: REFUND_REVERSED mailt nicht", async () => {
  resetDb();
  seedApple("apple-reversed", new Date(future).toISOString());
  const token = tokenFor("apple-reversed");

  const signedPayload = buildNotification({
    notificationType: "REFUND_REVERSED",
    transaction: {
      originalTransactionId: "orig-apple-reversed",
      expiresDate: future,
    },
  });

  const response = await appleNotifications(
    call("/api/v1/apple/notifications", token, { signedPayload }),
  );
  assert.equal(response.status, 200);
  assert.equal(mailCount(), 0, "eine aufgehobene Erstattung beendet kein Abo");
});

/* ----------------------------- Amazon Refresh ----------------------------- */

function seedAmazon(userId: string, renewalDate: string) {
  seedUser(userId);
  const at = nowIso();
  run(
    `INSERT INTO subscriptions (id, user_id, plan, status, channel, provider, provider_customer_id,
       provider_subscription_id, current_period_end, cancel_at_period_end, updated_at, created_at)
     VALUES (?, ?, 'premium', 'canceled', 'amazon', 'amazon', ?, 'premium_monthly', ?, 0, ?, ?)`,
    `sub-${userId}`,
    userId,
    `amz-${userId}`,
    renewalDate,
    at,
    at,
  );
  run(
    `INSERT INTO iap_receipts (id, user_id, provider, receipt_id, app_user_id, product_id, product_type,
       status, auto_renewing, purchase_date, renewal_date, verified_at, created_at)
     VALUES (?, ?, 'amazon', ?, ?, 'premium_monthly', 'SUBSCRIPTION', 'canceled', 0, ?, ?, ?, ?)`,
    `receipt-${userId}`,
    userId,
    `amz_receipt_${userId}`,
    `amz-${userId}`,
    new Date(Date.now() - 32 * 86_400_000).toISOString(),
    renewalDate,
    at,
    at,
  );
}

function resetRvs() {
  rvsReceiptIdOverride = null;
  rvsRenewalDate = null;
  rvsDelays.clear();
}

/** Haelt die naechste RVS-HTTP-Antwort zurueck, bis release() aufgerufen wird. */
function holdNextRvsResponse() {
  let release!: () => void;
  let markReady!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const state = { gate, markReady, remaining: 1 };
  rvsHold = state;
  return {
    ready,
    release() {
      if (rvsHold === state) rvsHold = null;
      release();
    },
  };
}

/** Fachliche Belegprotokoll-Felder, ohne den Zeitstempel der letzten Pruefung. */
function receiptProtocol(receiptId: string) {
  return all<{
    user_id: string;
    app_user_id: string;
    status: string;
    renewal_date: string | null;
    cancel_date: string | null;
  }>(
    `SELECT user_id, app_user_id, status, renewal_date, cancel_date
     FROM iap_receipts WHERE provider = 'amazon' AND receipt_id = ?`,
    receiptId,
  )[0];
}

function seedReceiptRow(params: {
  userId: string;
  receiptId: string;
  appUserId: string;
  status: string;
  renewalDate: string;
}) {
  const at = nowIso();
  run(
    `INSERT INTO iap_receipts (id, user_id, provider, receipt_id, app_user_id, product_id, product_type,
       status, auto_renewing, purchase_date, renewal_date, verified_at, created_at)
     VALUES (?, ?, 'amazon', ?, ?, 'premium_monthly', 'SUBSCRIPTION', ?, 0, ?, ?, ?, ?)`,
    `row-${params.userId}-${params.receiptId}`,
    params.userId,
    params.receiptId,
    params.appUserId,
    params.status,
    new Date(Date.now() - 32 * 86_400_000).toISOString(),
    params.renewalDate,
    at,
    at,
  );
}

function amazonBody(receiptId: string, appUserId: string, productId = "premium_monthly") {
  return { receiptId, appUserId, productId };
}

function subscriptionRow(userId: string) {
  return all<{
    provider: string;
    channel: string;
    status: string;
    provider_customer_id: string | null;
    provider_receipt_id: string | null;
    current_period_end: string | null;
    state_version: number;
  }>(
    `SELECT provider, channel, status, provider_customer_id, provider_receipt_id,
            current_period_end, state_version
     FROM subscriptions WHERE user_id = ?`,
    userId,
  )[0];
}

function receiptCount() {
  return all<{ c: number }>(`SELECT COUNT(*) AS c FROM iap_receipts`)[0].c;
}

function outboxCount() {
  return all<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)[0].c;
}

function snsEnvelope(input: {
  messageId: string;
  receiptId: string;
  appUserId: string;
  notificationType?: string;
  timestamp?: string;
  topicArn?: string;
}): string {
  const topicArn = input.topicArn ?? "arn:aws:sns:eu-west-1:123456789012:streaminghub-iap";
  const timestamp = input.timestamp ?? new Date().toISOString();
  const message = JSON.stringify({
    receiptId: input.receiptId,
    appUserId: input.appUserId,
    notificationType: input.notificationType ?? "SUBSCRIPTION_RENEWED",
  });
  const stringToSign = `${message}\n${input.messageId}\n${timestamp}`;
  const signature = sign("RSA-SHA256", Buffer.from(stringToSign, "utf8"), privateKey).toString(
    "base64",
  );
  return JSON.stringify({
    Type: "Notification",
    MessageId: input.messageId,
    TopicArn: topicArn,
    Message: message,
    Timestamp: timestamp,
    Signature: signature,
    SignatureVersion: "2",
    SigningCertURL: "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-test.pem",
  });
}

function rtnRequest(body: string): Request {
  return new Request("https://app.example/api/webhooks/amazon/rtn", {
    method: "POST",
    headers: { "content-type": "text/plain", host: "app.example" },
    body,
  });
}

await check("amazon/refresh: 410 mailt einmal, Wiederholung nicht", async () => {
  resetDb();
  seedAmazon("amz-expired", new Date(Date.now() - 86_400_000).toISOString());
  rvsMode = "410";
  const token = tokenFor("amz-expired");

  const first = await amazonRefresh(call("/api/v1/amazon/refresh", token));
  assert.equal(first.status, 200);
  assert.equal(mailCount(), 1);

  await amazonRefresh(call("/api/v1/amazon/refresh", token));
  assert.equal(mailCount(), 1);
});

await check("amazon/refresh: Wiederkauf mailt nichts, naechster Ablauf wieder", async () => {
  resetDb();
  seedAmazon("amz-cycle", new Date(Date.now() - 86_400_000).toISOString());
  const token = tokenFor("amz-cycle");

  rvsMode = "410";
  await amazonRefresh(call("/api/v1/amazon/refresh", token));
  assert.equal(mailCount(), 1);

  rvsMode = "active";
  const purchase = await amazonPurchase(
    call("/api/v1/amazon/purchase", token, {
      receiptId: "amz_receipt_amz-cycle",
      appUserId: "amz-amz-cycle",
      productId: "premium_monthly",
    }),
  );
  assert.equal(purchase.status, 200);
  const purchased = (await purchase.json()) as { subscription: { premiumActive: boolean } };
  assert.equal(purchased.subscription.premiumActive, true);
  assert.equal(mailCount(), 1, "der Wiederkauf darf keine Abschlussmail auslösen");

  rvsMode = "expired";
  await amazonRefresh(call("/api/v1/amazon/refresh", token));
  assert.equal(mailCount(), 2, "der zweite Ablauf braucht wieder eine Mail");

  await amazonRefresh(call("/api/v1/amazon/refresh", token));
  assert.equal(mailCount(), 2, "derselbe Ablauf wird dedupliziert");
});

await check("amazon/purchase: falsches Produkt erreicht RVS nicht", async () => {
  resetDb();
  seedUser("amz-wrong-sku");
  rvsMode = "active";
  const before = rvsCalls;

  const response = await amazonPurchase(
    call("/api/v1/amazon/purchase", tokenFor("amz-wrong-sku"), {
      receiptId: "amz_receipt_wrong",
      appUserId: "amz-wrong-sku",
      productId: "premium_yearly",
    }),
  );

  assert.equal(response.status, 400);
  assert.equal(rvsCalls, before, "ein fremdes Produkt darf RVS nicht erreichen");
  assert.equal(
    all<{ c: number }>(`SELECT COUNT(*) AS c FROM iap_receipts`)[0].c,
    0,
    "ohne passendes Produkt darf kein Beleg gespeichert werden",
  );
});

await check("amazon/purchase: Beleg eines anderen Kontos ist ein Konflikt", async () => {
  resetDb();
  seedUser("amz-first");
  seedUser("amz-second");
  rvsMode = "active";

  const first = await amazonPurchase(
    call("/api/v1/amazon/purchase", tokenFor("amz-first"), {
      receiptId: "amz_receipt_shared",
      appUserId: "amz-first",
      productId: "premium_monthly",
    }),
  );
  assert.equal(first.status, 200);

  const second = await amazonPurchase(
    call("/api/v1/amazon/purchase", tokenFor("amz-second"), {
      receiptId: "amz_receipt_shared",
      appUserId: "amz-second",
      productId: "premium_monthly",
    }),
  );
  assert.equal(second.status, 409);
});

await check("amazon/purchase: aktiver Beleg wird ohne RVS wiederholt", async () => {
  resetDb();
  seedUser("amz-replay");
  rvsMode = "active";
  const token = tokenFor("amz-replay");
  const body = {
    receiptId: "amz_receipt_replay",
    appUserId: "amz-replay",
    productId: "premium_monthly",
  };

  const first = await amazonPurchase(call("/api/v1/amazon/purchase", token, body));
  assert.equal(first.status, 200);
  const callsAfterFirst = rvsCalls;

  const second = await amazonPurchase(call("/api/v1/amazon/purchase", token, body));
  assert.equal(second.status, 200);
  const replay = (await second.json()) as { subscription: { premiumActive: boolean } };
  assert.equal(replay.subscription.premiumActive, true);
  assert.equal(rvsCalls, callsAfterFirst, "ein aktiver Beleg kommt aus der Datenbank");
});

/* ---------------------- WP03-02/03/04/05 Regressionen ---------------------- */

await check("amazon/purchase: unbekannter 410-Beleg aendert kein aktives Abo und keine Mail", async () => {
  resetDb();
  seedAmazon("case-unknown", new Date(future).toISOString());
  run("UPDATE subscriptions SET status='active' WHERE user_id='case-unknown'");
  run("UPDATE iap_receipts SET status='active' WHERE user_id='case-unknown'");
  const before = subscriptionRow("case-unknown");
  const beforeMails = mailCount();
  rvsMode = "410";
  resetRvs();

  const response = await amazonPurchase(
    call("/api/v1/amazon/purchase", tokenFor("case-unknown"), amazonBody("different_receipt", "amz-case-unknown")),
  );

  assert.equal(response.status, 400);
  const detail = (await response.json()) as { ok?: boolean };
  assert.notEqual(detail.ok, true, "410 darf keinen Kauf bestaetigen");
  assert.deepEqual(subscriptionRow("case-unknown"), before);
  assert.equal(mailCount(), beforeMails);
});

await check("amazon/refresh: abgelaufener Altbeleg verdraengt kein aktives Web-Abo", async () => {
  resetDb();
  seedAmazon("case-web", new Date(expiredAt).toISOString());
  run(
    `UPDATE subscriptions SET provider='stripe', channel='web', status='active',
       provider_subscription_id='current_web', provider_customer_id='cust',
       current_period_end=? WHERE user_id='case-web'`,
    new Date(future).toISOString(),
  );
  const before = subscriptionRow("case-web");
  const beforeMails = mailCount();
  rvsMode = "expired";
  resetRvs();

  const response = await amazonRefresh(call("/api/v1/amazon/refresh", tokenFor("case-web")));
  assert.equal(response.status, 200);
  assert.deepEqual(subscriptionRow("case-web"), before);
  assert.equal(mailCount(), beforeMails);
});

await check("amazon/purchase: Trial plus 410 bleibt erhalten und wird eindeutig abgelehnt", async () => {
  resetDb();
  seedUser("case-trial");
  const trialEnd = new Date(future + 5 * 86_400_000).toISOString();
  run(
    `INSERT INTO subscriptions (id, user_id, plan, status, channel, provider, trial_ends_at, updated_at, created_at)
     VALUES ('sub-case-trial', 'case-trial', 'premium', 'none', 'web', 'none', ?, ?, ?)`,
    trialEnd,
    nowIso(),
    nowIso(),
  );
  const before = subscriptionRow("case-trial");
  rvsMode = "410";
  resetRvs();

  const response = await amazonPurchase(
    call("/api/v1/amazon/purchase", tokenFor("case-trial"), amazonBody("amz_receipt_trial", "amz-trial")),
  );

  assert.equal(response.status, 400);
  const detail = (await response.json()) as { ok?: boolean; subscription?: unknown };
  assert.notEqual(detail.ok, true);
  assert.equal(detail.subscription, undefined);
  assert.deepEqual(subscriptionRow("case-trial"), before);
  const view = (await (await amazonRefresh(call("/api/v1/amazon/refresh", tokenFor("case-trial")))).json()) as {
    subscription: { premiumActive: boolean };
  };
  assert.equal(view.subscription.premiumActive, true, "der Trial bleibt in der Statusabfrage Premium");
  assert.equal(mailCount(), 0);
});

await check("amazon/purchase: abgelaufener 200-Beleg bestaetigt keinen Kauf", async () => {
  resetDb();
  seedUser("case-expired");
  rvsMode = "expired";
  resetRvs();

  const response = await amazonPurchase(
    call("/api/v1/amazon/purchase", tokenFor("case-expired"), amazonBody("amz_receipt_expired", "amz-expired")),
  );

  assert.equal(response.status, 400);
  const detail = (await response.json()) as { ok?: boolean };
  assert.notEqual(detail.ok, true);
  assert.equal(all<{ c: number }>(`SELECT COUNT(*) AS c FROM subscriptions WHERE user_id='case-expired'`)[0].c, 0);
  assert.equal(all<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)[0].c, 0);
  assert.equal(all<{ status: string }>(`SELECT status FROM iap_receipts WHERE receipt_id='amz_receipt_expired'`)[0]?.status, "canceled");
});

await check("amazon/purchase: Replay bestaetigt keinen fremden aktiven Vertrag", async () => {
  resetDb();
  seedUser("case-replay-other");
  rvsMode = "active";
  resetRvs();
  const token = tokenFor("case-replay-other");
  const body = amazonBody("amz_receipt_replay_other", "amz-replay-other");
  const first = await amazonPurchase(call("/api/v1/amazon/purchase", token, body));
  assert.equal(first.status, 200);

  run(
    `UPDATE subscriptions SET provider='stripe', channel='web', status='active',
       provider_customer_id='web-customer', provider_subscription_id='sub_web',
       provider_receipt_id=NULL, current_period_end=? WHERE user_id='case-replay-other'`,
    new Date(future).toISOString(),
  );
  const before = subscriptionRow("case-replay-other");
  const callsBefore = rvsCalls;

  const replay = await amazonPurchase(call("/api/v1/amazon/purchase", token, body));
  assert.notEqual(replay.status, 200);
  const detail = (await replay.json()) as { ok?: boolean };
  assert.notEqual(detail.ok, true);
  assert.equal(rvsCalls, callsBefore + 1, "ohne aktive Bindung muss RVS erneut gefragt werden");
  assert.deepEqual(subscriptionRow("case-replay-other"), before);
  assert.equal(outboxCount(), 0);
});

await check("amazon/purchase: verspaetete parallele Altantwort verdraengt neuen Beleg nicht", async () => {
  resetDb();
  seedUser("case-race");
  const token = tokenFor("case-race");
  rvsMode = "active";
  resetRvs();
  rvsDelays.set("amz_receipt_old_race", 450);

  const slow = amazonPurchase(
    call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_old_race", "amz-race-old")),
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  const fresh = await amazonPurchase(
    call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_new_race", "amz-race-new")),
  );
  assert.equal(fresh.status, 200);
  const afterFresh = subscriptionRow("case-race");
  assert.equal(afterFresh.provider_receipt_id, "amz_receipt_new_race");

  const old = await slow;
  assert.notEqual(old.status, 200);
  assert.deepEqual(subscriptionRow("case-race"), afterFresh);
  assert.equal(outboxCount(), 0);
});

await check("amazon: neue Amazon-ID nach Wiederkauf loest beendetes Abo ab", async () => {
  resetDb();
  seedUser("case-repurchase");
  const token = tokenFor("case-repurchase");
  rvsMode = "active";
  resetRvs();
  const first = await amazonPurchase(
    call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_repurchase_1", "amz-old-id")),
  );
  assert.equal(first.status, 200);
  rvsMode = "410";
  await amazonRefresh(call("/api/v1/amazon/refresh", token));
  assert.equal(subscriptionRow("case-repurchase").status, "canceled");

  rvsMode = "active";
  const second = await amazonPurchase(
    call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_repurchase_2", "amz-new-id")),
  );
  assert.equal(second.status, 200);
  const row = subscriptionRow("case-repurchase");
  assert.equal(row.provider_customer_id, "amz-new-id");
  assert.equal(row.provider_receipt_id, "amz_receipt_repurchase_2");
  assert.equal(row.status, "active");
});

await check("amazon/refresh: gueltige Verlaengerung aktualisiert Zeitraum ohne Mail", async () => {
  resetDb();
  seedUser("case-renew");
  const token = tokenFor("case-renew");
  rvsMode = "active";
  resetRvs();
  const bought = await amazonPurchase(
    call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_renew", "amz-renew")),
  );
  assert.equal(bought.status, 200);
  const before = subscriptionRow("case-renew");

  const later = Date.now() + 60 * 86_400_000;
  rvsRenewalDate = later;
  const refreshed = await amazonRefresh(call("/api/v1/amazon/refresh", token));
  assert.equal(refreshed.status, 200);
  const after = subscriptionRow("case-renew");
  assert.equal(after.provider_receipt_id, "amz_receipt_renew");
  assert.equal(after.current_period_end, new Date(later).toISOString());
  assert.ok(after.state_version > before.state_version);
  assert.equal(mailCount(), 0);
});

await check("amazon/purchase: echte Kuendigung (410) beendet gebundenes Abo, bestaetigt aber keinen Kauf", async () => {
  resetDb();
  seedUser("case-cancel");
  const token = tokenFor("case-cancel");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_cancel", "amz-cancel")))).status,
    200,
  );
  // Ausserhalb des Replay-Fensters muss der Kaufpfad RVS fragen und 410 anwenden.
  run(
    "UPDATE iap_receipts SET verified_at = ? WHERE receipt_id = 'amz_receipt_cancel'",
    new Date(Date.now() - 60 * 60_000).toISOString(),
  );
  rvsMode = "410";
  const canceled = await amazonPurchase(
    call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_cancel", "amz-cancel")),
  );
  assert.equal(canceled.status, 400);
  assert.equal(subscriptionRow("case-cancel").status, "canceled");
  assert.equal(mailCount(), 1);
});

await check("amazon/purchase: RVS-Antwort mit falscher Beleg-ID hat keine Wirkung", async () => {
  resetDb();
  seedUser("case-mismatch");
  rvsMode = "active";
  resetRvs();
  rvsReceiptIdOverride = "other-receipt";

  const response = await amazonPurchase(
    call("/api/v1/amazon/purchase", tokenFor("case-mismatch"), amazonBody("expected-receipt", "amz-mismatch")),
  );

  assert.notEqual(response.status, 200);
  const detail = (await response.json()) as { ok?: boolean };
  assert.notEqual(detail.ok, true);
  assert.equal(receiptCount(), 0);
  assert.equal(all<{ c: number }>(`SELECT COUNT(*) AS c FROM subscriptions`)[0].c, 0);
  assert.equal(outboxCount(), 0);
});

await check("amazon RTN: doppelte Nachricht, neue Message-ID mit neuer Periode und Metadaten", async () => {
  resetDb();
  seedUser("case-rtn");
  const token = tokenFor("case-rtn");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_rtn", "amz-rtn")))).status,
    200,
  );

  const envelope1 = snsEnvelope({
    messageId: "msg-1",
    receiptId: "amz_receipt_rtn",
    appUserId: "amz-rtn",
  });
  const first = await amazonRtn(rtnRequest(envelope1));
  assert.equal(first.status, 200);
  assert.equal(((await first.json()) as { duplicate?: boolean }).duplicate, undefined);
  const callsAfterFirst = rvsCalls;

  const duplicate = await amazonRtn(rtnRequest(envelope1));
  assert.equal(duplicate.status, 200);
  assert.equal(((await duplicate.json()) as { duplicate?: boolean }).duplicate, true);
  assert.equal(rvsCalls, callsAfterFirst, "dieselbe SNS-Nachricht wird vor RVS abgefangen");

  const later = Date.now() + 60 * 86_400_000;
  rvsRenewalDate = later;
  const envelope2 = snsEnvelope({
    messageId: "msg-2",
    receiptId: "amz_receipt_rtn",
    appUserId: "amz-rtn",
  });
  const renewed = await amazonRtn(rtnRequest(envelope2));
  assert.equal(renewed.status, 200);
  assert.equal(rvsCalls, callsAfterFirst + 1, "neue Message-ID wird erneut geprueft");
  assert.equal(subscriptionRow("case-rtn").current_period_end, new Date(later).toISOString());
  const events = all<{ provider_event_id: string }>(
    `SELECT provider_event_id FROM subscription_events WHERE event_type LIKE 'amazon.rtn.%' ORDER BY provider_event_id`,
  );
  assert.ok(events.some((row) => row.provider_event_id.includes("msg-1")));
  assert.ok(events.some((row) => row.provider_event_id.includes("msg-2")));
});

await check("amazon RTN: temporaerer RVS-Fehler blockiert denselben Retry nicht", async () => {
  resetDb();
  seedUser("case-rtn-retry");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(
      call("/api/v1/amazon/purchase", tokenFor("case-rtn-retry"), amazonBody("amz_receipt_rtn_retry", "amz-rtn-retry")),
    )).status,
    200,
  );
  const envelope = snsEnvelope({
    messageId: "msg-retry",
    receiptId: "amz_receipt_rtn_retry",
    appUserId: "amz-rtn-retry",
  });
  rvsMode = "error";
  const failed = await amazonRtn(rtnRequest(envelope));
  assert.equal(failed.status, 200);
  const failedBody = (await failed.json()) as { ignored?: boolean; reason?: string };
  assert.equal(failedBody.ignored, true);
  assert.equal(failedBody.reason, "provider_error");
  assert.equal(
    all<{ c: number }>(`SELECT COUNT(*) AS c FROM subscription_events WHERE provider_event_id LIKE '%msg-retry'`)[0].c,
    0,
  );

  rvsMode = "active";
  const retried = await amazonRtn(rtnRequest(envelope));
  assert.equal(retried.status, 200);
  assert.equal(((await retried.json()) as { duplicate?: boolean }).duplicate, undefined);
  assert.equal(
    all<{ c: number }>(`SELECT COUNT(*) AS c FROM subscription_events WHERE provider_event_id LIKE '%msg-retry'`)[0].c,
    1,
  );
});

await check("amazon RTN: parallele Zustellung derselben Nachricht wird fachlich einmal angewendet", async () => {
  resetDb();
  seedUser("case-rtn-race");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(
      call("/api/v1/amazon/purchase", tokenFor("case-rtn-race"), amazonBody("amz_receipt_rtn_race", "amz-rtn-race")),
    )).status,
    200,
  );
  const before = subscriptionRow("case-rtn-race");
  rvsRenewalDate = Date.now() + 90 * 86_400_000;
  const envelope = snsEnvelope({
    messageId: "msg-race",
    receiptId: "amz_receipt_rtn_race",
    appUserId: "amz-rtn-race",
  });

  const [a, b] = await Promise.all([amazonRtn(rtnRequest(envelope)), amazonRtn(rtnRequest(envelope))]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const bodies = [
    (await a.json()) as { duplicate?: boolean },
    (await b.json()) as { duplicate?: boolean },
  ];
  assert.equal(bodies.filter((body) => body.duplicate === true).length, 1);
  const after = subscriptionRow("case-rtn-race");
  assert.equal(after.current_period_end, new Date(rvsRenewalDate!).toISOString());
  assert.equal(after.state_version, before.state_version + 2, "einmal Status und Wasserzeichen");
  assert.equal(
    all<{ c: number }>(`SELECT COUNT(*) AS c FROM subscription_events WHERE provider_event_id LIKE '%msg-race'`)[0].c,
    1,
  );
});

await check("amazon RTN: Signaturpruefung bleibt vor jeder Wirkung", async () => {
  resetDb();
  seedUser("case-rtn-sig");
  rvsMode = "active";
  resetRvs();
  const body = JSON.parse(
    snsEnvelope({ messageId: "msg-sig", receiptId: "amz_receipt_sig", appUserId: "amz-sig" }),
  ) as Record<string, unknown>;
  body.Signature = "invalid";
  const response = await amazonRtn(rtnRequest(JSON.stringify(body)));
  assert.equal(response.status, 403);
  assert.equal(receiptCount(), 0);
  assert.equal(outboxCount(), 0);
});

/* ---------------------- R1-Regressionen (Race/Konflikt) ------------------- */

await check("amazon/refresh: verspaetete Altantwort verlaengert nicht rueckwaerts", async () => {
  resetDb();
  seedUser("r1-refresh-active");
  const token = tokenFor("r1-refresh-active");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(
      call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_r1_active", "amz-r1-active")),
    )).status,
    200,
  );

  const hold = holdNextRvsResponse();
  rvsRenewalDate = Date.now() + 45 * 86_400_000;
  const late = amazonRefresh(call("/api/v1/amazon/refresh", token));
  await hold.ready;

  const newer = Date.now() + 60 * 86_400_000;
  rvsRenewalDate = newer;
  const fresh = await amazonRefresh(call("/api/v1/amazon/refresh", token));
  assert.equal(fresh.status, 200);
  const beforeLateSub = subscriptionRow("r1-refresh-active");
  const beforeLateReceipt = receiptProtocol("amz_receipt_r1_active");
  assert.equal(beforeLateSub.current_period_end, new Date(newer).toISOString());
  assert.equal(beforeLateReceipt.renewal_date, new Date(newer).toISOString());
  assert.equal(mailCount(), 0);

  hold.release();
  assert.equal((await late).status, 200);
  assert.deepEqual(subscriptionRow("r1-refresh-active"), beforeLateSub);
  assert.deepEqual(receiptProtocol("amz_receipt_r1_active"), beforeLateReceipt);
  assert.equal(mailCount(), 0);
});

await check("amazon/refresh: verspaetetes 410 storniert eine neuere Verlaengerung nicht", async () => {
  resetDb();
  seedUser("r1-refresh-410");
  const token = tokenFor("r1-refresh-410");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(
      call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_r1_410", "amz-r1-410")),
    )).status,
    200,
  );

  const hold = holdNextRvsResponse();
  rvsMode = "410";
  const late = amazonRefresh(call("/api/v1/amazon/refresh", token));
  await hold.ready;

  rvsMode = "active";
  const newer = Date.now() + 60 * 86_400_000;
  rvsRenewalDate = newer;
  assert.equal((await amazonRefresh(call("/api/v1/amazon/refresh", token))).status, 200);
  const beforeLateSub = subscriptionRow("r1-refresh-410");
  const beforeLateReceipt = receiptProtocol("amz_receipt_r1_410");
  assert.equal(beforeLateSub.status, "active");
  assert.equal(beforeLateSub.current_period_end, new Date(newer).toISOString());
  assert.equal(beforeLateReceipt.status, "active");
  assert.equal(mailCount(), 0);

  hold.release();
  assert.equal((await late).status, 200);
  assert.deepEqual(subscriptionRow("r1-refresh-410"), beforeLateSub);
  assert.deepEqual(receiptProtocol("amz_receipt_r1_410"), beforeLateReceipt);
  assert.equal(mailCount(), 0, "eine verspaetete 410 darf keine Abschlussmail erzeugen");

  // Eine echte spaetere Kuendigung bleibt wirksam.
  rvsMode = "410";
  rvsRenewalDate = null;
  assert.equal((await amazonRefresh(call("/api/v1/amazon/refresh", token))).status, 200);
  assert.equal(subscriptionRow("r1-refresh-410").status, "canceled");
  assert.equal(mailCount(), 1);
});

await check("amazon/refresh: verspaetete aktive Antwort belebt eine spaetere Kuendigung nicht wieder", async () => {
  resetDb();
  seedUser("r1-refresh-cancel");
  const token = tokenFor("r1-refresh-cancel");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(
      call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_r1_cancel", "amz-r1-cancel")),
    )).status,
    200,
  );

  const hold = holdNextRvsResponse();
  rvsRenewalDate = Date.now() + 45 * 86_400_000;
  const late = amazonRefresh(call("/api/v1/amazon/refresh", token));
  await hold.ready;

  rvsMode = "410";
  rvsRenewalDate = null;
  assert.equal((await amazonRefresh(call("/api/v1/amazon/refresh", token))).status, 200);
  const beforeLateSub = subscriptionRow("r1-refresh-cancel");
  const beforeLateReceipt = receiptProtocol("amz_receipt_r1_cancel");
  assert.equal(beforeLateSub.status, "canceled");
  assert.equal(beforeLateReceipt.status, "canceled");
  assert.equal(mailCount(), 1);

  hold.release();
  assert.equal((await late).status, 200);
  assert.deepEqual(subscriptionRow("r1-refresh-cancel"), beforeLateSub);
  assert.deepEqual(receiptProtocol("amz_receipt_r1_cancel"), beforeLateReceipt);
  assert.equal(mailCount(), 1, "keine zweite oder falsche Abschlussmail");
});

await check("amazon/purchase: verspaetete Altantwort verdraengt neueren Zeitraum desselben Belegs nicht", async () => {
  resetDb();
  seedUser("r1-purchase-active");
  const token = tokenFor("r1-purchase-active");
  rvsMode = "active";
  resetRvs();
  const body = amazonBody("amz_receipt_r1_purchase", "amz-r1-purchase");

  const hold = holdNextRvsResponse();
  rvsRenewalDate = Date.now() + 45 * 86_400_000;
  const late = amazonPurchase(call("/api/v1/amazon/purchase", token, body));
  await hold.ready;

  const newer = Date.now() + 60 * 86_400_000;
  rvsRenewalDate = newer;
  assert.equal((await amazonPurchase(call("/api/v1/amazon/purchase", token, body))).status, 200);
  const beforeLateSub = subscriptionRow("r1-purchase-active");
  const beforeLateReceipt = receiptProtocol("amz_receipt_r1_purchase");
  assert.equal(beforeLateSub.current_period_end, new Date(newer).toISOString());
  assert.equal(beforeLateReceipt.renewal_date, new Date(newer).toISOString());
  assert.equal(mailCount(), 0);

  hold.release();
  assert.equal((await late).status, 200);
  assert.deepEqual(subscriptionRow("r1-purchase-active"), beforeLateSub);
  assert.deepEqual(receiptProtocol("amz_receipt_r1_purchase"), beforeLateReceipt);
  assert.equal(mailCount(), 0);
});

await check("amazon/purchase: verspaetetes 410 storniert eine neuere Verlaengerung nicht", async () => {
  resetDb();
  seedUser("r1-purchase-410");
  const token = tokenFor("r1-purchase-410");
  rvsMode = "active";
  resetRvs();
  const body = amazonBody("amz_receipt_r1_purchase_410", "amz-r1-purchase-410");
  assert.equal((await amazonPurchase(call("/api/v1/amazon/purchase", token, body))).status, 200);
  run(
    "UPDATE iap_receipts SET verified_at = ? WHERE receipt_id = 'amz_receipt_r1_purchase_410'",
    new Date(Date.now() - 60 * 60_000).toISOString(),
  );

  const hold = holdNextRvsResponse();
  rvsMode = "410";
  const late = amazonPurchase(call("/api/v1/amazon/purchase", token, body));
  await hold.ready;

  rvsMode = "active";
  const newer = Date.now() + 60 * 86_400_000;
  rvsRenewalDate = newer;
  assert.equal((await amazonRefresh(call("/api/v1/amazon/refresh", token))).status, 200);
  const beforeLateSub = subscriptionRow("r1-purchase-410");
  const beforeLateReceipt = receiptProtocol("amz_receipt_r1_purchase_410");
  assert.equal(beforeLateSub.status, "active");
  assert.equal(beforeLateSub.current_period_end, new Date(newer).toISOString());
  assert.equal(mailCount(), 0);

  hold.release();
  await late;
  assert.deepEqual(subscriptionRow("r1-purchase-410"), beforeLateSub);
  assert.deepEqual(receiptProtocol("amz_receipt_r1_purchase_410"), beforeLateReceipt);
  assert.equal(mailCount(), 0);
});

await check("amazon/refresh: verspaetete Altantwort verdraengt keinen Wiederkauf", async () => {
  resetDb();
  seedUser("r1-repurchase");
  const token = tokenFor("r1-repurchase");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(
      call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_r1_old", "amz-r1-old")),
    )).status,
    200,
  );

  const hold = holdNextRvsResponse();
  rvsRenewalDate = Date.now() + 45 * 86_400_000;
  const late = amazonRefresh(call("/api/v1/amazon/refresh", token));
  await hold.ready;

  rvsMode = "410";
  rvsRenewalDate = null;
  await amazonRefresh(call("/api/v1/amazon/refresh", token));
  assert.equal(subscriptionRow("r1-repurchase").status, "canceled");
  assert.equal(mailCount(), 1);

  rvsMode = "active";
  assert.equal(
    (await amazonPurchase(
      call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_r1_new", "amz-r1-new")),
    )).status,
    200,
  );
  const beforeLateSub = subscriptionRow("r1-repurchase");
  const beforeLateOldReceipt = receiptProtocol("amz_receipt_r1_old");
  const beforeLateNewReceipt = receiptProtocol("amz_receipt_r1_new");
  assert.equal(beforeLateSub.provider_receipt_id, "amz_receipt_r1_new");
  assert.equal(beforeLateOldReceipt.status, "canceled");
  assert.equal(beforeLateNewReceipt.status, "active");
  assert.equal(mailCount(), 1);

  hold.release();
  assert.equal((await late).status, 200);
  assert.deepEqual(subscriptionRow("r1-repurchase"), beforeLateSub);
  assert.deepEqual(receiptProtocol("amz_receipt_r1_old"), beforeLateOldReceipt);
  assert.deepEqual(receiptProtocol("amz_receipt_r1_new"), beforeLateNewReceipt);
  assert.equal(mailCount(), 1);
});

await check("amazon RTN: verspaetete Antwort ueberschreibt neueren Stand nicht", async () => {
  resetDb();
  seedUser("r1-rtn");
  const token = tokenFor("r1-rtn");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(
      call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_r1_rtn", "amz-r1-rtn")),
    )).status,
    200,
  );

  const hold = holdNextRvsResponse();
  rvsRenewalDate = Date.now() + 45 * 86_400_000;
  const envelope = snsEnvelope({
    messageId: "msg-r1-stale",
    receiptId: "amz_receipt_r1_rtn",
    appUserId: "amz-r1-rtn",
  });
  const late = amazonRtn(rtnRequest(envelope));
  await hold.ready;

  const newer = Date.now() + 60 * 86_400_000;
  rvsRenewalDate = newer;
  assert.equal((await amazonRefresh(call("/api/v1/amazon/refresh", token))).status, 200);
  const beforeLateSub = subscriptionRow("r1-rtn");
  const beforeLateReceipt = receiptProtocol("amz_receipt_r1_rtn");
  assert.equal(beforeLateSub.current_period_end, new Date(newer).toISOString());
  assert.equal(mailCount(), 0);

  hold.release();
  assert.equal((await late).status, 200);
  assert.deepEqual(subscriptionRow("r1-rtn"), beforeLateSub);
  assert.deepEqual(receiptProtocol("amz_receipt_r1_rtn"), beforeLateReceipt);
  assert.equal(mailCount(), 0);
  assert.equal(
    all<{ c: number }>(
      `SELECT COUNT(*) AS c FROM subscription_events WHERE provider_event_id LIKE '%msg-r1-stale'`,
    )[0].c,
    1,
    "die RTN bleibt fachlich abgearbeitet und geht nicht verloren",
  );
});

await check("amazon RTN: ungeklaerte verspaetete Antwort wird nicht als erledigt markiert", async () => {
  resetDb();
  seedUser("r1-rtn-unclear");
  const token = tokenFor("r1-rtn-unclear");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(
      call("/api/v1/amazon/purchase", token, amazonBody("amz_receipt_r1_unclear", "amz-r1-unclear")),
    )).status,
    200,
  );

  const callsBefore = rvsCalls;
  afterRvsResponse = () => {
    run(
      "UPDATE subscriptions SET state_version = state_version + 1 WHERE user_id = ?",
      "r1-rtn-unclear",
    );
  };
  try {
    const response = await amazonRtn(
      rtnRequest(
        snsEnvelope({
          messageId: "msg-r1-unclear",
          receiptId: "amz_receipt_r1_unclear",
          appUserId: "amz-r1-unclear",
        }),
      ),
    );
    assert.equal(response.status, 503, "ungeklaerte RTN bleibt fuer den SNS-Retry offen");
    assert.ok(rvsCalls - callsBefore >= 2, "RVS wird kontrolliert erneut geprueft");
    assert.equal(
      all<{ c: number }>(
        `SELECT COUNT(*) AS c FROM subscription_events WHERE provider_event_id LIKE '%msg-r1-unclear'`,
      )[0].c,
      0,
      "kein Erledigt-Marker fuer eine ungeklaerte RTN",
    );
    assert.equal(subscriptionRow("r1-rtn-unclear").status, "active");
    assert.equal(mailCount(), 0);
  } finally {
    afterRvsResponse = null;
  }
});

await check("amazon/purchase: Kontokonflikt liefert 409 ohne interne Fehlermeldung und ohne Zuordnung", async () => {
  resetDb();
  seedUser("r1-conflict-first");
  seedUser("r1-conflict-second");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(
      call("/api/v1/amazon/purchase", tokenFor("r1-conflict-first"), amazonBody("amz_receipt_r1_first", "amz-shared-customer")),
    )).status,
    200,
  );
  const ownerBefore = subscriptionRow("r1-conflict-first");

  const second = await amazonPurchase(
    call("/api/v1/amazon/purchase", tokenFor("r1-conflict-second"), amazonBody("amz_receipt_r1_second", "amz-shared-customer")),
  );
  assert.equal(second.status, 409);
  const body = (await second.json()) as { error?: { code?: string; message?: string } };
  assert.equal(body.error?.code, "conflict");
  assert.doesNotMatch(body.error?.message ?? "", /UNIQUE|constraint|subscriptions\./i);
  assert.deepEqual(subscriptionRow("r1-conflict-first"), ownerBefore);
  assert.equal(subscriptionRow("r1-conflict-second"), undefined);
  assert.equal(
    all<{ c: number }>(`SELECT COUNT(*) AS c FROM iap_receipts WHERE user_id = 'r1-conflict-second'`)[0].c,
    0,
    "der Konflikt wird vollstaendig zurueckgerollt",
  );
  assert.equal(
    all<{ c: number }>(`SELECT COUNT(*) AS c FROM subscriptions WHERE provider_customer_id = 'amz-shared-customer'`)[0].c,
    1,
  );
  assert.match(
    all<{ sql: string }>(`SELECT sql FROM sqlite_master WHERE name = 'idx_subs_amazon_customer'`)[0].sql,
    /UNIQUE/i,
    "der UNIQUE-Schutz bleibt erhalten",
  );
  assert.equal(mailCount(), 0);
});

await check("amazon/purchase: paralleler Kontokonflikt ergibt genau einen Gewinner und einen 409", async () => {
  resetDb();
  seedUser("r1-parallel-first");
  seedUser("r1-parallel-second");
  rvsMode = "active";
  resetRvs();

  const [first, second] = await Promise.all([
    amazonPurchase(
      call("/api/v1/amazon/purchase", tokenFor("r1-parallel-first"), amazonBody("amz_receipt_r1_parallel_first", "amz-parallel-customer")),
    ),
    amazonPurchase(
      call("/api/v1/amazon/purchase", tokenFor("r1-parallel-second"), amazonBody("amz_receipt_r1_parallel_second", "amz-parallel-customer")),
    ),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  assert.equal(
    all<{ c: number }>(`SELECT COUNT(*) AS c FROM subscriptions WHERE provider_customer_id = 'amz-parallel-customer'`)[0].c,
    1,
  );
  assert.equal(receiptCount(), 1, "nur der Gewinner hinterlaesst einen Beleg");
  assert.equal(mailCount(), 0);
});

await check("amazon/refresh: Kontokonflikt stuerzt nicht ab und ordnet kein zweites Konto zu", async () => {
  resetDb();
  seedUser("r1-refresh-owner");
  seedUser("r1-refresh-conflict");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(
      call("/api/v1/amazon/purchase", tokenFor("r1-refresh-owner"), amazonBody("amz_receipt_r1_refresh_owner", "amz-refresh-shared")),
    )).status,
    200,
  );
  seedReceiptRow({
    userId: "r1-refresh-conflict",
    receiptId: "amz_receipt_r1_refresh_conflict",
    appUserId: "amz-refresh-shared",
    status: "canceled",
    renewalDate: new Date(future).toISOString(),
  });
  const ownerBefore = subscriptionRow("r1-refresh-owner");
  const receiptBefore = receiptProtocol("amz_receipt_r1_refresh_conflict");

  const response = await amazonRefresh(call("/api/v1/amazon/refresh", tokenFor("r1-refresh-conflict")));
  assert.equal(response.status, 200);
  const body = (await response.json()) as { subscription?: { premiumActive?: boolean } };
  assert.equal(body.subscription?.premiumActive, false);
  assert.deepEqual(subscriptionRow("r1-refresh-owner"), ownerBefore);
  assert.equal(subscriptionRow("r1-refresh-conflict"), undefined);
  assert.deepEqual(receiptProtocol("amz_receipt_r1_refresh_conflict"), receiptBefore);
  assert.equal(mailCount(), 0);
});

await check("amazon RTN: Kontokonflikt bleibt ohne Wirkung und ohne Absturz", async () => {
  resetDb();
  seedUser("r1-rtn-owner");
  seedUser("r1-rtn-conflict");
  rvsMode = "active";
  resetRvs();
  assert.equal(
    (await amazonPurchase(
      call("/api/v1/amazon/purchase", tokenFor("r1-rtn-owner"), amazonBody("amz_receipt_r1_rtn_owner", "amz-rtn-shared")),
    )).status,
    200,
  );
  seedReceiptRow({
    userId: "r1-rtn-conflict",
    receiptId: "amz_receipt_r1_rtn_conflict",
    appUserId: "amz-rtn-shared",
    status: "canceled",
    renewalDate: new Date(future).toISOString(),
  });
  const ownerBefore = subscriptionRow("r1-rtn-owner");
  const receiptBefore = receiptProtocol("amz_receipt_r1_rtn_conflict");

  const response = await amazonRtn(
    rtnRequest(
      snsEnvelope({
        messageId: "msg-r1-conflict",
        receiptId: "amz_receipt_r1_rtn_conflict",
        appUserId: "amz-rtn-shared",
      }),
    ),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(subscriptionRow("r1-rtn-owner"), ownerBefore);
  assert.equal(subscriptionRow("r1-rtn-conflict"), undefined);
  assert.deepEqual(receiptProtocol("amz_receipt_r1_rtn_conflict"), receiptBefore);
  assert.equal(mailCount(), 0);
});

/* -------------------------------- Ergebnis -------------------------------- */

await new Promise<void>((resolve) => server.close(() => resolve()));

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} Prüfungen bestanden.`);
if (failed.length > 0) {
  process.exitCode = 1;
}
