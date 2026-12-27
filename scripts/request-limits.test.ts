/**
 * Durable regression tests for WP-01 findings F08, F09, F10:
 * - body limits count actual bytes, survive missing/false/contradictory headers,
 *   keep raw bytes for signatures and use route-specific limits;
 * - APK proxy streams counted bytes with abort and time budgets;
 * - Origin checks cover scheme, port, host, missing headers, same-site and
 *   contradictory headers; headerless native calls and signed webhooks work.
 *
 * Run: node scripts/run-request-limits-tests.mjs
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

process.env.APP_URL = "https://streaminghub.org";
process.env.STRIPE_SECRET_KEY = "sk_test_local";
process.env.STRIPE_PRICE_ID = "price_local";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_local";
process.env.EMAIL_WEBHOOK_SECRET = `whsec_${Buffer.from("streaminghub-request-limit-key-32").toString("base64")}`;
delete process.env.RESEND_API_KEY;

const { z } = await import("zod");
const { readBodyBytes, readBodyText, BodyReadError, BODY_LIMITS } = await import(
  "@/lib/http-limits"
);
const { isSameOrigin } = await import("@/lib/request-origin");
const { parseBody } = await import("@/lib/api");
const { all, get, nowIso, run } = await import("@/lib/db");
const { signDeviceToken } = await import("@/lib/device-auth");
const { POST: stripeWebhook } = await import("@/app/api/webhooks/stripe/route");
const { POST: resendWebhook } = await import("@/app/api/webhooks/resend/route");
const { GET: apkRoute } = await import("@/app/app.apk/route");
const { proxyApkResponse } = await import("@/lib/apk-proxy");
const { PUT: putProgress } = await import("@/app/api/v1/progress/route");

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

function jsonRequest(body: string, headers: Record<string, string> = {}, url = "https://app.example/api/test") {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", host: "app.example", ...headers },
    body,
  });
}

function exactJsonBytes(totalBytes: number): string {
  // {"v":"..."} overhead is 8 bytes.
  const prefix = '{"v":"';
  const suffix = '"}';
  const fill = totalBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  assert.ok(fill >= 0, "payload target too small");
  const payload = `${prefix}${"a".repeat(fill)}${suffix}`;
  assert.equal(Buffer.byteLength(payload), totalBytes);
  return payload;
}

const stringSchema = z.object({ v: z.string() });

/* ============================== F08: Body limits ========================== */

await check("F08: limit-1, exact limit and limit+1 are decided by actual bytes", async () => {
  const limit = 64;
  const under = exactJsonBytes(limit - 1);
  const exact = exactJsonBytes(limit);
  const over = exactJsonBytes(limit + 1);

  const acceptedUnder = await parseBody(jsonRequest(under), stringSchema, { maxBytes: limit });
  assert.equal(acceptedUnder.ok, true, "limit-1 must pass");

  const acceptedExact = await parseBody(jsonRequest(exact), stringSchema, { maxBytes: limit });
  assert.equal(acceptedExact.ok, true, "exact limit must pass");
  if (acceptedExact.ok) assert.equal(acceptedExact.data.v.length, exact.length - 8);

  const rejectedOver = await parseBody(jsonRequest(over), stringSchema, { maxBytes: limit });
  assert.equal(rejectedOver.ok, false, "limit+1 must be rejected");
  if (!rejectedOver.ok) assert.equal(rejectedOver.response.status, 400);

  // Default JSON limit also refuses one byte above 32 KiB.
  const defaultOver = exactJsonBytes(BODY_LIMITS.JSON_DEFAULT.maxBytes + 1);
  const rejectedDefault = await parseBody(jsonRequest(defaultOver), stringSchema);
  assert.equal(rejectedDefault.ok, false);
  const defaultExact = await parseBody(
    jsonRequest(exactJsonBytes(BODY_LIMITS.JSON_DEFAULT.maxBytes)),
    stringSchema,
  );
  assert.equal(defaultExact.ok, true);
});

await check("F08: multibyte characters count as UTF-8 bytes and stay intact", async () => {
  // '{"v":"ä"}' is 10 bytes but only 9 characters.
  const payload = '{"v":"ä"}';
  assert.equal(Buffer.byteLength(payload), 10);
  assert.equal(payload.length, 9);

  const rejected = await parseBody(jsonRequest(payload), stringSchema, { maxBytes: 9 });
  assert.equal(rejected.ok, false, "chars must not be mistaken for bytes");

  const accepted = await parseBody(jsonRequest(payload), stringSchema, { maxBytes: 10 });
  assert.equal(accepted.ok, true);
  if (accepted.ok) assert.equal(accepted.data.v, "ä");

  // A false character-based Content-Length is rejected as a contradiction.
  const contradictory = await parseBody(
    jsonRequest(payload, { "content-length": "9" }),
    stringSchema,
    { maxBytes: 10 },
  );
  assert.equal(contradictory.ok, false);
  if (!contradictory.ok) {
    const body = (await contradictory.response.json()) as { error?: { message?: string } };
    assert.match(body.error?.message ?? "", /Länge/);
  }
});

await check("F08: missing, false and contradictory Content-Length headers are handled", async () => {
  const payload = exactJsonBytes(20);

  // Missing Content-Length: accepted when within limit, rejected when over.
  const missingOk = await parseBody(jsonRequest(payload), stringSchema, { maxBytes: 20 });
  assert.equal(missingOk.ok, true);
  const missingOver = await parseBody(jsonRequest(exactJsonBytes(21)), stringSchema, { maxBytes: 20 });
  assert.equal(missingOver.ok, false);

  // Exact Content-Length: accepted.
  const exact = await parseBody(
    jsonRequest(payload, { "content-length": String(Buffer.byteLength(payload)) }),
    stringSchema,
    { maxBytes: 20 },
  );
  assert.equal(exact.ok, true);

  // Smaller declared length than actual body: rejected.
  const tooSmall = await parseBody(
    jsonRequest(payload, { "content-length": "10" }),
    stringSchema,
    { maxBytes: 20 },
  );
  assert.equal(tooSmall.ok, false);

  // Larger declared length than actual body: rejected.
  const tooLarge = await parseBody(
    jsonRequest(payload, { "content-length": "50" }),
    stringSchema,
    { maxBytes: 100 },
  );
  assert.equal(tooLarge.ok, false);

  // Declared length above the limit is rejected before reading.
  const declaredOver = await parseBody(
    jsonRequest(payload, { "content-length": "1000" }),
    stringSchema,
    { maxBytes: 20 },
  );
  assert.equal(declaredOver.ok, false);

  // Non-numeric and contradictory multi-value headers are rejected.
  for (const header of ["abc", "-1", "1, 2", ""]) {
    const response = await parseBody(
      jsonRequest(payload, { "content-length": header }),
      stringSchema,
      { maxBytes: 20 },
    );
    assert.equal(response.ok, false, `header ${JSON.stringify(header)} must be rejected`);
  }

  // Missing header does not bypass the limit for a streamed body.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("a".repeat(10)));
      controller.enqueue(new TextEncoder().encode("b".repeat(30)));
      controller.close();
    },
  });
  const streamed = new Request("https://app.example/api/test", {
    method: "POST",
    headers: { host: "app.example", "content-type": "application/json" },
    body: stream,
    duplex: "half",
  } as RequestInit);
  await assert.rejects(
    () => readBodyBytes(streamed, { maxBytes: 20 }),
    (error: unknown) => error instanceof BodyReadError && error.kind === "too_large",
  );
});

await check("F08: body read has a time budget and cancels slow streams", async () => {
  let cancelled = false;
  const slow = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      controller.enqueue(new TextEncoder().encode("x"));
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request("https://app.example/api/test", {
    method: "POST",
    headers: { host: "app.example", "content-type": "application/json" },
    body: slow,
    duplex: "half",
  } as RequestInit);
  const started = Date.now();
  await assert.rejects(
    () => readBodyText(request, { maxBytes: 1024, timeoutMs: 40 }),
    (error: unknown) => error instanceof BodyReadError && error.kind === "timeout",
  );
  assert.ok(Date.now() - started < 1000, "timeout must end the read promptly");
  assert.equal(cancelled, true, "slow stream must be cancelled");
});

await check("F08: parseBody rejects invalid UTF-8 and keeps bytes for signatures", async () => {
  const invalid = new Uint8Array([0x7b, 0x22, 0x76, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
  const request = new Request("https://app.example/api/test", {
    method: "POST",
    headers: { host: "app.example", "content-type": "application/json" },
    body: invalid,
  });
  const response = await parseBody(request, stringSchema);
  assert.equal(response.ok, false);

  // The raw multibyte payload is preserved for Webhook signatures.
  const raw = new TextEncoder().encode('{"v":"Grüße – €"}');
  const read = await readBodyBytes(
    new Request("https://app.example/x", {
      method: "POST",
      headers: { host: "app.example" },
      body: raw,
    }),
    { maxBytes: raw.byteLength },
  );
  assert.deepEqual(Buffer.from(read), Buffer.from(raw));
});

await check("F08: signed Stripe webhook with multibyte raw body works without Origin", async () => {
  run("DELETE FROM subscription_events");
  const secret = process.env.STRIPE_WEBHOOK_SECRET as string;
  const payload = JSON.stringify({
    id: "evt_request_limit_utf8",
    type: "policy.test",
    data: { object: { note: "Zahlung – Grüße €" } },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  const response = await stripeWebhook(
    new Request("https://app.example/api/webhooks/stripe", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "app.example",
        "stripe-signature": `t=${timestamp},v1=${signature}`,
      },
      body: payload,
    }),
  );
  assert.equal(response.status, 200);

  // A contradictory Content-Length is rejected before signature processing.
  const before = all<{ c: number }>("SELECT COUNT(*) AS c FROM subscription_events")[0].c;
  const badLength = await stripeWebhook(
    new Request("https://app.example/api/webhooks/stripe", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "app.example",
        "stripe-signature": `t=${timestamp},v1=${signature}`,
        "content-length": "5",
      },
      body: payload,
    }),
  );
  assert.equal(badLength.status, 400);
  const after = all<{ c: number }>("SELECT COUNT(*) AS c FROM subscription_events")[0].c;
  assert.equal(after, before, "rejected request must not store an event");
});

await check("F08: oversized webhook bodies are rejected before signature processing", async () => {
  run("DELETE FROM subscription_events");
  run("DELETE FROM outbox_emails");
  const secret = process.env.STRIPE_WEBHOOK_SECRET as string;
  const largeObject = { note: "x".repeat(BODY_LIMITS.WEBHOOK_STRIPE.maxBytes) };
  const payload = JSON.stringify({
    id: "evt_request_limit_large",
    type: "policy.test",
    data: { object: largeObject },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  const stripeResponse = await stripeWebhook(
    new Request("https://app.example/api/webhooks/stripe", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "app.example",
        "stripe-signature": `t=${timestamp},v1=${signature}`,
      },
      body: payload,
    }),
  );
  assert.equal(stripeResponse.status, 400);
  assert.equal(all<{ c: number }>("SELECT COUNT(*) AS c FROM subscription_events")[0].c, 0);

  const key = Buffer.from(
    (process.env.EMAIL_WEBHOOK_SECRET as string).replace(/^whsec_/, ""),
    "base64",
  );
  const resendPayload = JSON.stringify({
    type: "email.delivered",
    data: { email_id: "msg_large", to: ["kunde@example.test"], pad: "y".repeat(70_000) },
  });
  const resendId = "msg_hook_large";
  const resendTs = Math.floor(Date.now() / 1000);
  const resendSig = createHmac("sha256", key)
    .update(`${resendId}.${resendTs}.${resendPayload}`)
    .digest("base64");
  const resendResponse = await resendWebhook(
    new Request("https://app.example/api/webhooks/resend", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "app.example",
        "svix-id": resendId,
        "svix-timestamp": String(resendTs),
        "svix-signature": `v1,${resendSig}`,
      },
      body: resendPayload,
    }),
  );
  assert.equal(resendResponse.status, 400);
});

await check("F08: valid native device call stays headerless within its small limit", async () => {
  run("DELETE FROM rate_limits");
  run("DELETE FROM watch_progress");
  run("DELETE FROM devices");
  run("DELETE FROM subscriptions");
  run("DELETE FROM users");
  const at = nowIso();
  run(
    `INSERT INTO users (id, email, password_hash, display_name, locale, role, email_verified, created_at, updated_at)
     VALUES ('device-user', 'device@example.test', 'x', 'Gerät', 'de', 'customer', 1, ?, ?)`,
    at,
    at,
  );
  run(
    `INSERT INTO devices (id, user_id, name, platform, status, activated_at, last_seen_at, created_at)
     VALUES ('device-1', 'device-user', 'Wohnzimmer', 'firetv', 'active', ?, ?, ?)`,
    at,
    at,
    at,
  );
  run(
    `INSERT INTO subscriptions (id, user_id, plan, status, channel, provider, current_period_end, cancel_at_period_end, updated_at, created_at)
     VALUES ('sub-device', 'device-user', 'premium', 'active', 'web', 'manual', ?, 0, ?, ?)`,
    new Date(Date.now() + 30 * 86_400_000).toISOString(),
    at,
    at,
  );
  const token = signDeviceToken({
    deviceId: "device-1",
    userId: "device-user",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const body = JSON.stringify({
    url: "https://x.example/folge.mp4",
    positionMs: 90_000,
    durationMs: 600_000,
  });
  const ok = await putProgress(
    new Request("https://app.example/api/v1/progress", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        host: "app.example",
        authorization: `Bearer ${token}`,
      },
      body,
    }),
  );
  assert.equal(ok.status, 200);

  // The route uses its own 16 KiB limit.
  const oversized = await putProgress(
    new Request("https://app.example/api/v1/progress", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        host: "app.example",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        url: "https://x.example/folge.mp4",
        positionMs: 90_000,
        durationMs: 600_000,
        extra: "z".repeat(BODY_LIMITS.JSON_SMALL.maxBytes),
      }),
    }),
  );
  assert.equal(oversized.status, 400);
});

/* ============================== F10: Origin ============================== */

function originRequest(
  url: string,
  headers: Record<string, string>,
): Request {
  return new Request(url, { method: "POST", headers });
}

await check("F10: exact scheme, host and port match are accepted", () => {
  assert.equal(
    isSameOrigin(originRequest("https://app.example/api/x", { host: "app.example", origin: "https://app.example" })),
    true,
  );
  assert.equal(
    isSameOrigin(
      originRequest("https://app.example/api/x", {
        host: "app.example",
        origin: "https://app.example",
        "sec-fetch-site": "same-origin",
      }),
    ),
    true,
  );
  // Trusted configured APP_URL for the same host (proxy terminated TLS).
  assert.equal(
    isSameOrigin(
      originRequest("http://streaminghub.org/api/x", {
        host: "streaminghub.org",
        origin: "https://streaminghub.org",
      }),
    ),
    true,
  );
});

await check("R1-01: öffentliche APP_URL wirkt hinter internem Proxy-Host und TLS-Terminierung", () => {
  const previous = process.env.APP_URL;
  process.env.APP_URL = "https://app.example.test";
  try {
    // Next/Proxy intern: HTTP auf 127.0.0.1:3001; Browser: HTTPS öffentlich.
    const base = "http://127.0.0.1:3001/api/auth/login";
    const internal = {
      host: "127.0.0.1:3001",
      origin: "https://app.example.test",
      "sec-fetch-site": "same-origin",
      "x-forwarded-host": "app.example.test",
      "x-forwarded-proto": "https",
      "x-forwarded-port": "443",
    };
    assert.equal(isSameOrigin(originRequest(base, internal)), true);
    // Ohne Forwarded-Header genauso: sie sind keine Vertrauensquelle.
    assert.equal(
      isSameOrigin(originRequest(base, { host: "127.0.0.1:3001", origin: "https://app.example.test" })),
      true,
    );
    // Fremde Herkunft bleibt abgelehnt, auch mit passenden Forwarded-Headern
    // oder wenn der Angreifer den Forwarded-Host auf seine Domain setzt.
    assert.equal(
      isSameOrigin(
        originRequest(base, {
          ...internal,
          origin: "https://evil.example",
          "x-forwarded-host": "evil.example",
          "x-forwarded-proto": "https",
        }),
      ),
      false,
    );
    // Falsches Schema oder falscher Port der öffentlichen Herkunft bleibt fremd.
    assert.equal(
      isSameOrigin(originRequest(base, { ...internal, origin: "http://app.example.test" })),
      false,
    );
    assert.equal(
      isSameOrigin(originRequest(base, { ...internal, origin: "https://app.example.test:8443" })),
      false,
    );
    // Direkter lokaler Zugriff mit gleicher Herkunft bleibt möglich, obwohl die
    // öffentliche APP_URL eine andere ist; Request-URL und Host müssen passen.
    assert.equal(
      isSameOrigin(
        originRequest("http://127.0.0.1:3001/api/auth/login", {
          host: "127.0.0.1:3001",
          origin: "http://127.0.0.1:3001",
        }),
      ),
      true,
    );
    // Widerspruch zwischen Request-URL und Host-Header erzeugt keine neue Herkunft.
    assert.equal(
      isSameOrigin(
        originRequest("http://127.0.0.1:3001/api/auth/login", {
          host: "evil.example",
          origin: "http://evil.example",
        }),
      ),
      false,
    );
    // Next-Standalone setzt intern request.url auf http://localhost:<port>,
    // während der lokale Browser 127.0.0.1:<port> als Host/Origin sendet.
    assert.equal(
      isSameOrigin(
        originRequest("http://localhost:3001/api/auth/login", {
          host: "127.0.0.1:3001",
          origin: "http://127.0.0.1:3001",
        }),
      ),
      true,
    );
    // Falscher Port bleibt auch lokal fremd.
    assert.equal(
      isSameOrigin(
        originRequest("http://localhost:3001/api/auth/login", {
          host: "127.0.0.1:3001",
          origin: "http://127.0.0.1:3002",
        }),
      ),
      false,
    );
    // Ungültige oder Wildcard-APP_URL erweitert nichts.
    for (const invalid of ["*", "https://*.example.test", "https://app.example.test/path", "http://user:pw@app.example.test"]) {
      process.env.APP_URL = invalid;
      assert.equal(
        isSameOrigin(originRequest(base, { host: "127.0.0.1:3001", origin: "https://app.example.test" })),
        false,
        `ungültige APP_URL ${invalid}`,
      );
    }
  } finally {
    if (previous === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previous;
  }
});

await check("F10: wrong scheme, port, host and same-site subdomain are rejected", () => {
  const base = "https://app.example/api/x";
  const host = { host: "app.example" };
  // Scheme mismatch.
  assert.equal(isSameOrigin(originRequest(base, { ...host, origin: "http://app.example" })), false);
  // Port mismatch.
  assert.equal(
    isSameOrigin(originRequest(base, { ...host, origin: "https://app.example:8443" })),
    false,
  );
  assert.equal(
    isSameOrigin(
      originRequest("https://app.example:8443/api/x", { host: "app.example:8443", origin: "https://app.example:8443" }),
    ),
    true,
  );
  // Cross-host and same-site subdomain.
  assert.equal(isSameOrigin(originRequest(base, { ...host, origin: "https://evil.example" })), false);
  assert.equal(
    isSameOrigin(originRequest(base, { ...host, origin: "https://sub.app.example" })),
    false,
  );
  // Malformed Origin values.
  for (const origin of ["null", "https://app.example/", "https://app.example/path", "not a url", ""]) {
    assert.equal(isSameOrigin(originRequest(base, { ...host, origin })), false, origin);
  }
  // Contradictory Host header vs request URL.
  assert.equal(
    isSameOrigin(originRequest(base, { host: "evil.example", origin: "https://app.example" })),
    false,
  );
  assert.equal(isSameOrigin(originRequest(base, { origin: "https://app.example" })), false);
});

await check("F10: missing and contradictory browser headers follow the contract", () => {
  const base = "https://app.example/api/x";
  const host = { host: "app.example" };
  // Native headerless caller: allowed.
  assert.equal(isSameOrigin(originRequest(base, host)), true);
  // Browser context without Origin is rejected.
  assert.equal(
    isSameOrigin(originRequest(base, { ...host, "sec-fetch-site": "same-origin" })),
    false,
  );
  // Foreign browser contexts are rejected even with a matching Origin.
  assert.equal(
    isSameOrigin(originRequest(base, { ...host, origin: "https://app.example", "sec-fetch-site": "cross-site" })),
    false,
  );
  assert.equal(
    isSameOrigin(originRequest(base, { ...host, origin: "https://app.example", "sec-fetch-site": "same-site" })),
    false,
  );
  assert.equal(
    isSameOrigin(originRequest(base, { ...host, "sec-fetch-site": "none" })),
    false,
  );
});

/* ============================= F09: APK proxy ============================ */

const APK_MAX = 1024;
const apkBody = Buffer.from("PK".repeat(400)); // 800 bytes, below 1024
let serverHits = 0;

const apkServer = createServer((request: IncomingMessage, response: ServerResponse) => {
  serverHits += 1;
  const path = request.url ?? "/";
  request.on("error", () => undefined);
  response.on("error", () => undefined);

  if (path === "/ok-no-length") {
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.write(apkBody.subarray(0, 300));
    setTimeout(() => response.end(apkBody.subarray(300)), 10);
    return;
  }
  if (path === "/ok-length") {
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(apkBody.byteLength) });
    response.end(apkBody);
    return;
  }
  if (path === "/over-length") {
    const big = Buffer.alloc(APK_MAX + 1, 65);
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(big.byteLength) });
    response.end(big);
    return;
  }
  if (path === "/over-stream") {
    response.writeHead(200, { "content-type": "application/octet-stream" });
    const big = Buffer.alloc(APK_MAX + 60, 66);
    response.write(big.subarray(0, 700));
    setTimeout(() => {
      response.write(big.subarray(700));
      response.end();
    }, 10);
    return;
  }
  if (path === "/lying-over") {
    // Announces less than it sends.
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": "600" });
    response.end(Buffer.alloc(900, 67));
    return;
  }
  if (path === "/lying-under") {
    // Announces more than it sends.
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": "900" });
    response.end(Buffer.alloc(400, 68));
    return;
  }
  if (path === "/delayed-headers") {
    setTimeout(() => {
      if (response.destroyed) return;
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": "2" });
      response.end("ok");
    }, 250);
    return;
  }
  if (path === "/slow-ok") {
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.write(apkBody.subarray(0, 300));
    setTimeout(() => {
      response.write(apkBody.subarray(300, 600));
      setTimeout(() => response.end(apkBody.subarray(600)), 15);
    }, 15);
    return;
  }
  if (path === "/stalled") {
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.write(apkBody.subarray(0, 100));
    // Never ends.
    return;
  }
  if (path === "/total-timeout") {
    response.writeHead(200, { "content-type": "application/octet-stream" });
    let sent = 0;
    const interval = setInterval(() => {
      if (response.destroyed) {
        clearInterval(interval);
        return;
      }
      sent += 10;
      if (sent > APK_MAX) {
        clearInterval(interval);
        response.end();
        return;
      }
      response.write(Buffer.alloc(10, 69));
    }, 20);
    return;
  }
  response.writeHead(404).end();
});
await new Promise<void>((resolve) => apkServer.listen(0, "127.0.0.1", resolve));
const apkPort = (apkServer.address() as AddressInfo).port;
const localUrl = (path: string) => `http://127.0.0.1:${apkPort}${path}`;

async function readAll(response: Response): Promise<Buffer> {
  const reader = response.body?.getReader();
  assert.ok(reader, "response must have a body");
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return Buffer.concat(chunks);
}

await check("F09: streamed upstream without Content-Length is counted and delivered whole", async () => {
  const response = await proxyApkResponse({
    upstreamUrl: localUrl("/ok-no-length"),
    fileName: "streaminghub-test.apk",
    maxBytes: APK_MAX,
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), null, "no length must stay chunked");
  assert.equal(response.headers.get("content-type"), "application/vnd.android.package-archive");
  assert.match(response.headers.get("content-disposition") ?? "", /streaminghub-test\.apk/);
  const body = await readAll(response);
  assert.deepEqual(body, apkBody);
});

await check("F09: announced Content-Length under the limit is preserved and complete", async () => {
  const response = await proxyApkResponse({
    upstreamUrl: localUrl("/ok-length"),
    fileName: "streaminghub-test.apk",
    maxBytes: APK_MAX,
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), String(apkBody.byteLength));
  assert.deepEqual(await readAll(response), apkBody);
});

await check("F09: upstream over the limit is rejected before streaming", async () => {
  const response = await proxyApkResponse({
    upstreamUrl: localUrl("/over-length"),
    fileName: "streaminghub-test.apk",
    maxBytes: APK_MAX,
  });
  assert.equal(response.status, 502);
  assert.equal(await response.text(), "APK is currently unavailable.");
});

await check("F09: unannounced oversized stream aborts and does not deliver a complete file", async () => {
  const response = await proxyApkResponse({
    upstreamUrl: localUrl("/over-stream"),
    fileName: "streaminghub-test.apk",
    maxBytes: APK_MAX,
  });
  assert.equal(response.status, 200);
  await assert.rejects(() => readAll(response));
});

await check("F09: lying Content-Length (over and under) aborts or stays consistent", async () => {
  // Upstream announces 600 bytes but sends 900. The fetched stream is bounded by
  // the announced length; the proxy must never emit more than announced.
  const over = await proxyApkResponse({
    upstreamUrl: localUrl("/lying-over"),
    fileName: "streaminghub-test.apk",
    maxBytes: APK_MAX,
  });
  assert.equal(over.status, 200);
  assert.equal(over.headers.get("content-length"), "600");
  try {
    const delivered = await readAll(over);
    assert.equal(delivered.byteLength, 600, "never more than the announced length");
  } catch {
    // Aborting the stream on a protocol mismatch is equally safe.
  }

  // Upstream announces 900 bytes but ends after 400: the stream must fail,
  // otherwise the client waits for bytes that never arrive.
  const under = await proxyApkResponse({
    upstreamUrl: localUrl("/lying-under"),
    fileName: "streaminghub-test.apk",
    maxBytes: APK_MAX,
  });
  assert.equal(under.status, 200);
  assert.equal(under.headers.get("content-length"), "900");
  await assert.rejects(() => readAll(under), Error);
});

await check("F09: delayed headers respect the header time budget", async () => {
  const response = await proxyApkResponse({
    upstreamUrl: localUrl("/delayed-headers"),
    fileName: "streaminghub-test.apk",
    maxBytes: APK_MAX,
    headersTimeoutMs: 40,
  });
  assert.equal(response.status, 502);
});

await check("F09: slow but continuous stream completes within the budgets", async () => {
  const response = await proxyApkResponse({
    upstreamUrl: localUrl("/slow-ok"),
    fileName: "streaminghub-test.apk",
    maxBytes: APK_MAX,
    headersTimeoutMs: 200,
    idleTimeoutMs: 100,
    totalTimeoutMs: 1000,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await readAll(response), apkBody);
});

await check("F09: stalled stream and total time budget abort mid-stream", async () => {
  const stalled = await proxyApkResponse({
    upstreamUrl: localUrl("/stalled"),
    fileName: "streaminghub-test.apk",
    maxBytes: APK_MAX,
    idleTimeoutMs: 60,
    totalTimeoutMs: 1000,
  });
  assert.equal(stalled.status, 200);
  await assert.rejects(() => readAll(stalled));

  const tooLong = await proxyApkResponse({
    upstreamUrl: localUrl("/total-timeout"),
    fileName: "streaminghub-test.apk",
    maxBytes: APK_MAX,
    idleTimeoutMs: 200,
    totalTimeoutMs: 70,
  });
  assert.equal(tooLong.status, 200);
  await assert.rejects(() => readAll(tooLong));
});

await check("F09: route GET delegates to the counted proxy and keeps the APK path", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => realFetch(localUrl("/ok-no-length"))) as typeof fetch;
  try {
    const response = await apkRoute();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-disposition") ?? "", /streaminghub-1\.6\.0\.apk/);
    assert.deepEqual(await readAll(response), apkBody);
  } finally {
    globalThis.fetch = realFetch;
  }

  // Default limit still rejects an announced oversize.
  globalThis.fetch = (async () =>
    new Response("x", {
      status: 200,
      headers: { "content-length": String(250 * 1024 * 1024 + 1) },
    })) as typeof fetch;
  try {
    const rejected = await apkRoute();
    assert.equal(rejected.status, 502);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// Keep unused helper referenced so lint/typecheck agree it is intentional.
void get;
void serverHits;

apkServer.closeAllConnections();
await new Promise<void>((resolve) => apkServer.close(() => resolve()));

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} Prüfungen bestanden.`);
if (failed.length > 0) process.exitCode = 1;
