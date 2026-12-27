#!/usr/bin/env node
/**
 * Echte Standalone-Integration für die Origin-Prüfung (WP-01 R1-01).
 *
 * Startet den gebauten Next.js-Standalone-Server auf 127.0.0.1 (HTTP), davor
 * einen isolierten lokalen Reverse-Proxy mit anderem öffentlichen Host und
 * TLS-terminierter APP_URL. Alle Zugriffe bleiben lokal; es werden nur
 * synthetische Konten in einer temporären SQLite-Datei verwendet.
 *
 * Aufruf: npm run test:origin-standalone (benötigt vorher `npm run build`).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, scryptSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const standalone = path.join(repoRoot, ".next", "standalone", "server.js");
const publicOrigin = "https://app.example.test";
const internalPort = 3199;
const workDir = mkdtempSync(path.join(tmpdir(), "streaminghub-origin-standalone-"));
const databasePath = path.join(workDir, "origin.db");

let server = null;
let proxy = null;
let db = null;
try {
  try {
    await import("node:fs/promises").then((fs) => fs.access(standalone));
  } catch {
    console.error("Standalone-Build fehlt: zuerst `npm run build` ausführen.");
    process.exit(2);
  }

  const serverLog = [];
  server = spawn(process.execPath, ["server.js"], {
    cwd: path.dirname(standalone),
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(internalPort),
      HOSTNAME: "127.0.0.1",
      DATABASE_PATH: databasePath,
      APP_URL: publicOrigin,
      EMAIL_API_KEY: "",
      EMAIL_PROVIDER: "resend",
      STRIPE_SECRET_KEY: "",
      TRIAL_JOB_TOKEN: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => serverLog.push(String(chunk)));
  server.stderr.on("data", (chunk) => serverLog.push(String(chunk)));

  const request = (port, options) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          method: options.method ?? "GET",
          path: options.path,
          headers: options.headers ?? {},
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let body = null;
            try {
              body = text ? JSON.parse(text) : null;
            } catch {
              body = null;
            }
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              text,
              body,
            });
          });
        },
      );
      req.on("error", reject);
      if (options.body) req.write(options.body);
      req.end();
    });

  async function waitForServer() {
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) {
        throw new Error(`Standalone-Server beendet (${server.exitCode}):\n${serverLog.join("")}`);
      }
      try {
        const res = await request(internalPort, {
          method: "POST",
          path: "/api/auth/login",
          headers: { "content-type": "application/json", host: `127.0.0.1:${internalPort}` },
          body: JSON.stringify({ email: "nobody@example.test", password: "not-a-real-password-1" }),
        });
        if (res.status > 0) return;
      } catch {
        // Server hochfahren lassen.
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Standalone-Server nicht erreichbar:\n${serverLog.join("")}`);
  }

  await waitForServer();

  // Isolierter Reverse-Proxy: extern app.example.test (HTTPS terminiert),
  // intern HTTP auf 127.0.0.1:3199. Er schreibt den Host auf den internen Wert
  // um – genau die Konstellation, die der alte Stand fälschlich ablehnte.
  proxy = http.createServer((clientReq, clientRes) => {
    const chunks = [];
    clientReq.on("data", (chunk) => chunks.push(chunk));
    clientReq.on("end", () => {
      const headers = { ...clientReq.headers };
      headers.host = `127.0.0.1:${internalPort}`;
      headers["x-forwarded-host"] = "app.example.test";
      headers["x-forwarded-proto"] = "https";
      headers["x-forwarded-port"] = "443";
      const forwarded = http.request(
        {
          hostname: "127.0.0.1",
          port: internalPort,
          method: clientReq.method,
          path: clientReq.url,
          headers,
        },
        (upstream) => {
          clientRes.writeHead(upstream.statusCode ?? 502, upstream.headers);
          upstream.pipe(clientRes);
        },
      );
      forwarded.on("error", () => {
        clientRes.writeHead(502).end("proxy error");
      });
      forwarded.end(Buffer.concat(chunks));
    });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = proxy.address().port;

  db = new DatabaseSync(databasePath);
  db.exec("PRAGMA busy_timeout = 10000;");
  const hashPassword = (password) => {
    const salt = randomBytes(16);
    const key = scryptSync(password.normalize("NFKC"), salt, 32, { N: 16384, r: 8, p: 1 });
    return `scrypt$16384$8$1$${salt.toString("base64")}$${key.toString("base64")}`;
  };
  const at = new Date().toISOString();
  const seedUser = db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, locale, role, email_verified, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'de', ?, 1, ?, ?)`,
  );
  seedUser.run(
    "orig-customer-1",
    "orig-customer-1@example.test",
    hashPassword("CustomerPass123"),
    "Synthetischer Kunde 1",
    "customer",
    at,
    at,
  );
  seedUser.run(
    "orig-customer-2",
    "orig-customer-2@example.test",
    hashPassword("CustomerPass456"),
    "Synthetischer Kunde 2",
    "customer",
    at,
    at,
  );
  seedUser.run(
    "orig-support",
    "orig-support@example.test",
    hashPassword("SupportPass789"),
    "Synthetischer Support",
    "support",
    at,
    at,
  );
  db.prepare(
    `INSERT INTO mfa_secrets (user_id, secret, confirmed_at, recovery_codes, created_at)
     VALUES ('orig-support', 'JBSWY3DPEHPK3PXP', ?, '["RECOVERYCODE"]', ?)`,
  ).run(at, at);

  const loginBody = (email, password, extra = {}) =>
    JSON.stringify({ email, password, ...extra });
  const publicHeaders = {
    host: "app.example.test",
    origin: publicOrigin,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
    "user-agent": "Mozilla/5.0 (synthetischer Browser)",
  };
  const sessionCookie = (res) => {
    const cookies = res.headers["set-cookie"];
    const list = Array.isArray(cookies) ? cookies : cookies ? [cookies] : [];
    const match = list.map((value) => value.match(/sh_session=([^;]+)/)).find(Boolean);
    return match ? { raw: match[0], value: match[1], header: list.join("; ") } : null;
  };

  const checks = [];
  const check = async (name, fn) => {
    await fn();
    checks.push(name);
    console.log(`  ✓ ${name}`);
  };

  await check("direkter lokaler Zugriff mit gleicher Herkunft funktioniert", async () => {
    const res = await request(internalPort, {
      method: "POST",
      path: "/api/auth/login",
      headers: {
        host: `127.0.0.1:${internalPort}`,
        origin: `http://127.0.0.1:${internalPort}`,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: loginBody("orig-customer-1@example.test", "CustomerPass123"),
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body?.ok, true);
    assert.ok(sessionCookie(res), "Sitzungscookie wird gesetzt");
  });

  let customerCookie = null;
  await check("legitime Browser-Anmeldung über Reverse-Proxy und HTTPS-Terminierung funktioniert", async () => {
    const res = await request(proxyPort, {
      method: "POST",
      path: "/api/auth/login",
      headers: publicHeaders,
      body: loginBody("orig-customer-1@example.test", "CustomerPass123"),
    });
    assert.equal(res.status, 200, `erwartet 200, erhalten ${res.status}: ${res.text}`);
    assert.equal(res.body?.ok, true);
    assert.equal(res.body?.redirectTo, "/dashboard");
    customerCookie = sessionCookie(res);
    assert.ok(customerCookie, "Sitzungscookie vorhanden");
    assert.match(res.headers["set-cookie"]?.[0] ?? "", /HttpOnly/i);
  });

  await check("ungültige Anmeldedaten erreichen die normale Authentifizierungsprüfung", async () => {
    const res = await request(proxyPort, {
      method: "POST",
      path: "/api/auth/login",
      headers: publicHeaders,
      body: loginBody("orig-customer-1@example.test", "FalschesPasswort999"),
    });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.body?.error?.code, "invalid_request");
  });

  await check("fremde Herkunft, falsches Schema und falscher Port werden abgelehnt", async () => {
    for (const origin of [
      "https://evil.example",
      "http://app.example.test",
      "https://app.example.test:8443",
    ]) {
      const res = await request(proxyPort, {
        method: "POST",
        path: "/api/auth/login",
        headers: { ...publicHeaders, origin },
        body: loginBody("orig-customer-1@example.test", "CustomerPass123"),
      });
      assert.equal(res.status, 403, `${origin}: ${res.text}`);
      assert.equal(res.body?.error?.code, "forbidden");
    }
  });

  await check("widersprüchliche Browser-Header und manipulierte Hosts werden abgelehnt", async () => {
    const crossSite = await request(proxyPort, {
      method: "POST",
      path: "/api/auth/login",
      headers: { ...publicHeaders, "sec-fetch-site": "cross-site" },
      body: loginBody("orig-customer-1@example.test", "CustomerPass123"),
    });
    assert.equal(crossSite.status, 403);
    const sameSite = await request(proxyPort, {
      method: "POST",
      path: "/api/auth/login",
      headers: { ...publicHeaders, "sec-fetch-site": "same-site" },
      body: loginBody("orig-customer-1@example.test", "CustomerPass123"),
    });
    assert.equal(sameSite.status, 403);
    const hostMismatch = await request(internalPort, {
      method: "POST",
      path: "/api/auth/login",
      headers: {
        host: "evil.example",
        origin: "http://evil.example",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: loginBody("orig-customer-1@example.test", "CustomerPass123"),
    });
    assert.equal(hostMismatch.status, 403, "manipulierter Host erzeugt keine neue Herkunft");
    const missingOriginBrowser = await request(proxyPort, {
      method: "POST",
      path: "/api/auth/login",
      headers: {
        host: "app.example.test",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: loginBody("orig-customer-1@example.test", "CustomerPass123"),
    });
    assert.equal(missingOriginBrowser.status, 403, "Browser ohne Origin wird abgelehnt");
  });

  await check("native headerlose Aufrufe bleiben möglich", async () => {
    const res = await request(internalPort, {
      method: "POST",
      path: "/api/auth/login",
      headers: {
        host: `127.0.0.1:${internalPort}`,
        "content-type": "application/json",
      },
      body: loginBody("orig-customer-1@example.test", "FalschesPasswort999"),
    });
    assert.equal(res.status, 400, `native Anfrage muss Validierung erreichen: ${res.text}`);
    assert.equal(res.body?.error?.code, "invalid_request");
  });

  await check("MFA-Pending-Sitzung und anschließender MFA-Schritt über den Proxy", async () => {
    const pending = await request(proxyPort, {
      method: "POST",
      path: "/api/auth/login",
      headers: publicHeaders,
      body: loginBody("orig-support@example.test", "SupportPass789"),
    });
    assert.equal(pending.status, 200, pending.text);
    assert.equal(pending.body?.mfaRequired, true);
    const pendingCookie = sessionCookie(pending);
    assert.ok(pendingCookie, "Pending-Sitzungscookie");
    const protectedWhilePending = await request(proxyPort, {
      method: "POST",
      path: "/api/subscription/confirm",
      headers: {
        ...publicHeaders,
        cookie: `sh_session=${pendingCookie.value}`,
      },
      body: JSON.stringify({ sessionId: "cs_synthetic_origin" }),
    });
    assert.equal(protectedWhilePending.status, 401, "Pending-Sitzung erhält keine vollständigen Kontorechte");
    const mfa = await request(proxyPort, {
      method: "POST",
      path: "/api/auth/mfa",
      headers: {
        ...publicHeaders,
        cookie: `sh_session=${pendingCookie.value}`,
      },
      body: JSON.stringify({ code: "RECOVERYCODE" }),
    });
    assert.equal(mfa.status, 200, `MFA-Schritt: ${mfa.status} ${mfa.text}`);
    assert.equal(mfa.body?.ok, true);
    assert.equal(mfa.body?.redirectTo, "/admin");
    const tokenHash = createHash("sha256").update(pendingCookie.value).digest("hex");
    const session = db
      .prepare("SELECT mfa_ok, user_id FROM sessions WHERE token_hash = ?")
      .get(tokenHash);
    assert.equal(session?.user_id, "orig-support");
    assert.equal(session?.mfa_ok, 1, "MFA-Faktor ist nach dem Schritt bestätigt");
    const logout = await request(proxyPort, {
      method: "POST",
      path: "/api/auth/logout",
      headers: { ...publicHeaders, cookie: `sh_session=${pendingCookie.value}` },
    });
    assert.equal(logout.status, 200, logout.text);
    const afterLogout = db
      .prepare("SELECT COUNT(*) AS count FROM sessions WHERE token_hash = ?")
      .get(tokenHash);
    assert.equal(afterLogout?.count, 0, "Logout entwertet die Sitzung");
  });

  await check("Logout und Sitzungswechsel über getrennte Konten", async () => {
    assert.ok(customerCookie, "Kunde 1 ist angemeldet");
    const second = await request(proxyPort, {
      method: "POST",
      path: "/api/auth/login",
      headers: publicHeaders,
      body: loginBody("orig-customer-2@example.test", "CustomerPass456"),
    });
    assert.equal(second.status, 200, second.text);
    const secondCookie = sessionCookie(second);
    assert.ok(secondCookie);
    assert.notEqual(secondCookie.value, customerCookie.value, "neue Sitzung nach Kontowechsel");
    const logout = await request(proxyPort, {
      method: "POST",
      path: "/api/auth/logout",
      headers: { ...publicHeaders, cookie: `sh_session=${customerCookie.value}` },
    });
    assert.equal(logout.status, 200, logout.text);
    const hash1 = createHash("sha256").update(customerCookie.value).digest("hex");
    const hash2 = createHash("sha256").update(secondCookie.value).digest("hex");
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE token_hash = ?").get(hash1)?.count,
      0,
      "alte Sitzung ist abgemeldet",
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE token_hash = ?").get(hash2)?.count,
      1,
      "neue Sitzung bleibt vom Logout der alten getrennt",
    );
  });

  console.log(`\n${checks.length}/${checks.length} Standalone-/Proxy-Prüfungen bestanden.`);
} catch (error) {
  console.error("Standalone-/Proxy-Prüfung fehlgeschlagen:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  try {
    db?.close();
  } catch {
    // bereits geschlossen
  }
  try {
    proxy?.close();
  } catch {
    // bereits geschlossen
  }
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3_000);
      server.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    if (server.exitCode === null) server.kill("SIGKILL");
  }
  rmSync(workDir, { recursive: true, force: true });
}
