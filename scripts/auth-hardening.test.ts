/**
 * Dauerhafte Regressionstests für Sitzungen, MFA und Kontosicherheit
 * (WP-01 F01, F02, F03, F13).
 *
 * Aufruf: npm run test:auth-hardening
 */

import assert from "node:assert/strict";
import { lastSetSession, sessionToken } from "./fakes/next-headers.ts";
import { RedirectError } from "./fakes/next-navigation.ts";

process.env.APP_URL = "https://streaminghub.org";
process.env.EMAIL_API_KEY = "";

const { all, get, nowIso, run } = await import("@/lib/db");
const { hashPassword, issueAuthToken, sha256, verifyPassword } = await import("@/lib/auth");
const {
  activateSessionGuarded,
  createSession,
  createSessionGuarded,
  getSessionActor,
  getSessionUser,
  readCredentialSnapshot,
} = await import("@/lib/session");
const { totpCode } = await import("@/lib/totp");
const { POST: login } = await import("@/app/api/auth/login/route");
const { POST: mfa } = await import("@/app/api/auth/mfa/route");
const { POST: resetPassword } = await import("@/app/api/auth/reset-password/route");
const { GET: exportData } = await import("@/app/api/account/export/route");
const { GET: backupGet, POST: backupPost } = await import("@/app/api/backup/route");
const { DELETE: backupDelete } = await import("@/app/api/backup/[id]/route");
const { POST: backupRestore } = await import("@/app/api/backup/[id]/restore/route");
const { POST: localePost } = await import("@/app/api/locale/route");
const { POST: trialPost } = await import("@/app/api/subscription/trial/route");
const { POST: retentionPost } = await import("@/app/api/subscription/retention/route");
const { POST: checkoutPost } = await import("@/app/api/subscription/checkout/route");
const { POST: confirmPost } = await import("@/app/api/subscription/confirm/route");
const { POST: cancelPost } = await import("@/app/api/subscription/cancel/route");
const { POST: resendPost } = await import("@/app/api/auth/resend-verification/route");
const { POST: activatePost } = await import("@/app/api/devices/activate/route");
const {
  cancelSubscriptionAction,
  changePasswordAction,
  dataRequestAction,
  signOutOtherSessionsAction,
  updateProfileAction,
} = await import("@/lib/actions/dashboard");
const {
  confirmMfaSetupAction,
  releaseEmailSuppressionAction,
  resetCustomerMfaAction,
  searchCustomersAction,
  startMfaSetupAction,
  updateCustomerRoleAction,
} = await import("@/lib/actions/admin");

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

const PASSWORD = "SicheresPasswort123";
const PASSWORD_HASH = hashPassword(PASSWORD);
const SECRET = "JBSWY3DPEHPK3PXP";

function seedUser(
  id: string,
  options: {
    email?: string;
    role?: "customer" | "support" | "admin";
    mfa?: boolean;
    disabled?: boolean;
  } = {},
) {
  const at = nowIso();
  run(
    `INSERT INTO users (id, email, password_hash, display_name, locale, role, email_verified,
       credential_version, created_at, updated_at, disabled_at)
     VALUES (?, ?, ?, 'Test', 'de', ?, 1, 0, ?, ?, ?)`,
    id,
    options.email ?? `${id}@example.test`,
    PASSWORD_HASH,
    options.role ?? "customer",
    at,
    at,
    options.disabled ? at : null,
  );
  if (options.mfa) {
    run(
      `INSERT INTO mfa_secrets (user_id, secret, confirmed_at, recovery_codes, created_at)
       VALUES (?, ?, ?, '[]', ?)`,
      id,
      SECRET,
      at,
      at,
    );
  }
}

function form(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

function post(path: string, body: unknown, ip = "203.0.113.10") {
  return new Request(`https://streaminghub.org${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: "streaminghub.org",
      origin: "https://streaminghub.org",
      "x-forwarded-for": ip,
    },
    body: JSON.stringify(body),
  });
}

function cookieRequest(path: string, method = "GET", body?: unknown) {
  return new Request(`https://streaminghub.org${path}`, {
    method,
    headers: {
      host: "streaminghub.org",
      origin: "https://streaminghub.org",
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function redirectDigest(action: () => Promise<unknown>): Promise<string> {
  try {
    await action();
  } catch (error) {
    if (error instanceof RedirectError) return error.digest;
    throw error;
  }
  return "";
}

function count(table: string, where = "1=1", ...params: (string | number)[]) {
  return (
    get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`, ...params)?.c ?? 0
  );
}

function userRow(id: string) {
  return get<{
    locale: string;
    display_name: string;
    role: string;
    credential_version: number;
    disabled_at: string | null;
    password_hash: string;
  }>(
    `SELECT locale, display_name, role, credential_version, disabled_at, password_hash FROM users WHERE id = ?`,
    id,
  )!;
}

seedUser("pending-admin", { role: "admin", mfa: true });
seedUser("pending-support", { role: "support", mfa: true });
seedUser("customer-own", { role: "customer", mfa: true });
seedUser("customer-other", { role: "customer" });
seedUser("no-mfa-staff", { role: "support" });
run(
  `INSERT INTO devices (id, user_id, name, platform, status, created_at)
   VALUES ('dev-own', 'customer-own', 'Wohnzimmer', 'firetv', 'active', ?)`,
  nowIso(),
);
run(
  `INSERT INTO subscriptions (id, user_id, plan, status, channel, provider, updated_at, created_at)
   VALUES ('sub-own', 'customer-own', 'premium', 'active', 'web', 'stripe', ?, ?)`,
  nowIso(),
  nowIso(),
);
run(
  `INSERT INTO email_suppressions (email, reason, detail, created_at)
   VALUES ('blocked@example.test', 'manual', 'Test', ?)`,
  nowIso(),
);

/* ----------------------- F01: ausstehende Sitzungen ---------------------- */

await check("F01: Pending beider Personalrollen wird von allen Kontowegen abgewiesen", async () => {
  for (const userId of ["pending-admin", "pending-support"]) {
    sessionToken.value = await createSession(userId, { mfaOk: false });
    const before = {
      locale: userRow(userId).locale,
      display: userRow(userId).display_name,
      devices: count("devices"),
      requests: count("data_requests"),
      suppressions: count("email_suppressions"),
      tickets: count("support_tickets"),
      sessions: count("sessions", "user_id = ?", userId),
      outbox: count("outbox_emails"),
    };

    const responses = [
      await exportData(cookieRequest("/api/account/export")),
      await backupGet(),
      await backupPost(cookieRequest("/api/backup", "POST")),
      await backupDelete(cookieRequest("/api/backup/x", "DELETE"), { params: Promise.resolve({ id: "x" }) }),
      await backupRestore(cookieRequest("/api/backup/x/restore", "POST"), { params: Promise.resolve({ id: "x" }) }),
      await resendPost(cookieRequest("/api/auth/resend-verification", "POST")),
      await activatePost(post("/api/devices/activate", { code: "ABCD-1234" })),
      await trialPost(post("/api/subscription/trial", {})),
      await retentionPost(post("/api/subscription/retention", { decision: "accept" })),
      await checkoutPost(post("/api/subscription/checkout", { acceptTerms: true, acceptWithdrawalLoss: true })),
      await confirmPost(post("/api/subscription/confirm", { sessionId: "cs_x" })),
      await cancelPost(post("/api/subscription/cancel", {})),
    ];
    for (const response of responses) assert.equal(response.status, 401, `${userId}: Kontoweg muss 401 liefern`);

    // Sprache darf höchstens das Geräte-Cookie ändern, nicht das Konto.
    const localeResponse = await localePost(post("/api/locale", { locale: "en" }));
    assert.equal(localeResponse.status, 200);
    assert.equal(userRow(userId).locale, before.locale, "Pending darf Kontosprache nicht ändern");

    const digests = [
      await redirectDigest(() => updateProfileAction(null, form({ displayName: "X", locale: "en" }))),
      await redirectDigest(() => changePasswordAction(null, form({ currentPassword: PASSWORD, newPassword: "NeuesPasswort456" }))),
      await redirectDigest(() => dataRequestAction(null, form({ kind: "export", confirm: "on", password: PASSWORD }))),
      await redirectDigest(() => signOutOtherSessionsAction(null, new FormData())),
      await redirectDigest(() => cancelSubscriptionAction(null, new FormData())),
      await redirectDigest(() => startMfaSetupAction()),
      await redirectDigest(() => releaseEmailSuppressionAction(form({ email: "blocked@example.test" }))),
      await redirectDigest(() => resetCustomerMfaAction(form({ userId: "customer-own" }))),
      await redirectDigest(() => updateCustomerRoleAction(form({ userId: "customer-own", role: "admin" }))),
      await redirectDigest(() => searchCustomersAction("customer")),
    ];
    for (const digest of digests) assert.match(digest, /\/admin\/login\?step=mfa/, `${userId}: Pfad muss zur MFA-Stufe führen`);

    assert.equal(userRow(userId).locale, before.locale);
    assert.equal(userRow(userId).display_name, before.display);
    assert.equal(count("devices"), before.devices);
    assert.equal(count("data_requests"), before.requests);
    assert.equal(count("email_suppressions"), before.suppressions);
    assert.equal(count("support_tickets"), before.tickets);
    assert.equal(count("sessions", "user_id = ?", userId), before.sessions);
    assert.equal(count("outbox_emails"), before.outbox);
    assert.equal(userRow("customer-own").role, "customer");
    assert.ok(get(`SELECT 1 FROM mfa_secrets WHERE user_id = 'customer-own'`));
  }
});

await check("F01: nach MFA nur eigener Vollzugriff", async () => {
  run("DELETE FROM rate_limits");
  sessionToken.value = await createSession("pending-admin", { mfaOk: false });
  const mfaResponse = await mfa(post("/api/auth/mfa", { code: totpCode(SECRET) }));
  assert.equal(mfaResponse.status, 200);

  const actor = await getSessionActor();
  assert.equal(actor?.id, "pending-admin");
  assert.equal((await getSessionUser())?.id, "pending-admin");

  const exported = await exportData(cookieRequest("/api/account/export"));
  assert.equal(exported.status, 200);
  const body = (await exported.json()) as { account: { id: string } };
  assert.equal(body.account.id, "pending-admin");
  assert.equal((await backupGet()).status, 200);
});

/* ------------------- F02: Rollen- und Faktorwechsel --------------------- */

await check("F02: Pending bleibt unabhängig von Rollenwechsel ungültig", async () => {
  sessionToken.value = await createSession("pending-support", { mfaOk: false });
  // Rollenwechsel ohne Sitzungsbereinigung (direkte Datenbank), wie ein
  // veralteter Pfad: die Sitzung selbst bleibt unvollständig.
  run(`UPDATE users SET role = 'customer' WHERE id = 'pending-support'`);
  assert.equal(await getSessionUser(), null);
  assert.equal((await exportData(cookieRequest("/api/account/export"))).status, 401);
  run(`UPDATE users SET role = 'support' WHERE id = 'pending-support'`);
});

await check("F02: Rollenwechsel widerruft alte Sitzungen und Kontoversion", async () => {
  seedUser("actor-admin", { role: "admin", mfa: true });
  seedUser("target-role", { role: "support", mfa: true });
  const adminToken = await createSession("actor-admin");
  const targetPending = await createSession("target-role", { mfaOk: false });
  const targetFull = await createSession("target-role");
  const versionBefore = userRow("target-role").credential_version;

  sessionToken.value = adminToken;
  const digest = await redirectDigest(() =>
    updateCustomerRoleAction(form({ userId: "target-role", role: "customer" })),
  );
  assert.match(digest, /\/admin\/customers\?ok=role/);
  assert.equal(count("sessions", "user_id = ?", "target-role"), 0);
  assert.equal(userRow("target-role").credential_version, versionBefore + 1);

  for (const token of [targetPending, targetFull]) {
    sessionToken.value = token;
    assert.equal(await getSessionActor(), null, "alter Cookie muss abgelehnt werden");
  }
});

await check("F02: MFA-Reset widerruft alte Sitzungen", async () => {
  seedUser("target-mfa-reset", { role: "support", mfa: true });
  seedUser("actor-admin2", { role: "admin", mfa: true });
  const actor = await createSession("actor-admin2");
  const pending = await createSession("target-mfa-reset", { mfaOk: false });
  const full = await createSession("target-mfa-reset");

  sessionToken.value = actor;
  await redirectDigest(() => resetCustomerMfaAction(form({ userId: "target-mfa-reset" })));
  assert.equal(count("sessions", "user_id = ?", "target-mfa-reset"), 0);
  assert.equal(count("mfa_secrets", "user_id = ?", "target-mfa-reset"), 0);
  for (const token of [pending, full]) {
    sessionToken.value = token;
    assert.equal(await getSessionActor(), null);
  }
});

await check("F02: MFA-Einrichtung widerruft Sitzung; erneute Anmeldung braucht Faktor", async () => {
  run("DELETE FROM rate_limits");
  const oldToken = await createSession("no-mfa-staff");
  sessionToken.value = oldToken;
  await startMfaSetupAction();
  const row = get<{ secret: string }>(
    `SELECT secret FROM mfa_secrets WHERE user_id = 'no-mfa-staff'`,
  );
  assert.ok(row?.secret);
  const state = await confirmMfaSetupAction(null, form({ code: totpCode(row.secret) }));
  assert.equal(state?.ok, true);
  assert.equal(count("sessions", "user_id = ?", "no-mfa-staff"), 0);

  sessionToken.value = oldToken;
  assert.equal(await getSessionUser(), null);

  // Erneute Anmeldung: erst ausstehend, dann vollständig.
  sessionToken.value = null;
  const first = await login(post("/api/auth/login", { email: "no-mfa-staff@example.test", password: PASSWORD }));
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, mfaRequired: true });
  const pendingToken = lastSetSession.value as string;
  sessionToken.value = pendingToken;
  assert.equal((await getSessionUser()), null);
  const second = await mfa(post("/api/auth/mfa", { code: totpCode(row.secret) }));
  assert.equal(second.status, 200);
  assert.equal((await getSessionUser())?.id, "no-mfa-staff");
});

/* --------------------------- F03: Sitzungsbegrenzung --------------------- */

await check("F03: 11 gleiche Ausstellungen halten maximal zehn und schützen die neueste", async () => {
  seedUser("cap-user", { role: "customer" });
  seedUser("cap-other", { role: "customer" });
  const otherToken = await createSession("cap-other");
  const issuedAt = Date.UTC(2026, 11, 26, 12, 0, 0);
  const tokens: string[] = [];
  for (let index = 0; index < 11; index += 1) {
    tokens.push(await createSession("cap-user", { issuedAt }));
  }
  assert.equal(count("sessions", "user_id = ?", "cap-user"), 10);
  const newest = tokens[10];
  assert.ok(
    get(`SELECT 1 FROM sessions WHERE token_hash = ?`, sha256(newest)),
    "neueste Sitzung muss erhalten bleiben",
  );
  assert.equal(
    get(`SELECT 1 FROM sessions WHERE token_hash = ?`, sha256(tokens[0])),
    undefined,
    "älteste Sitzung muss weichen",
  );
  assert.ok(get(`SELECT 1 FROM sessions WHERE token_hash = ?`, sha256(otherToken)));
  assert.equal(count("sessions", "user_id = ?", "cap-other"), 1);
});

await check("F03: abgelaufene Einträge weichen zuerst", async () => {
  seedUser("expiry-user", { role: "customer" });
  const now = Date.UTC(2026, 11, 26, 13, 0, 0);
  const keep: string[] = [];
  for (let index = 0; index < 9; index += 1) {
    keep.push(await createSession("expiry-user", { issuedAt: now - 10_000 + index }));
  }
  const expired = await createSession("expiry-user", { issuedAt: now - 5_000 });
  run(
    `UPDATE sessions SET expires_at = ? WHERE token_hash = ?`,
    new Date(now - 1_000).toISOString(),
    sha256(expired),
  );
  const fresh = await createSession("expiry-user", { issuedAt: now });
  assert.equal(count("sessions", "user_id = ?", "expiry-user"), 10);
  assert.equal(get(`SELECT 1 FROM sessions WHERE token_hash = ?`, sha256(expired)), undefined);
  assert.ok(get(`SELECT 1 FROM sessions WHERE token_hash = ?`, sha256(fresh)));
  for (const token of keep) {
    assert.ok(get(`SELECT 1 FROM sessions WHERE token_hash = ?`, sha256(token)), "gültige Sitzung bleibt");
  }
});

/* --------------------- F13: veraltete Entscheidungen -------------------- */

await check("F13: veralteter Snapshot darf keine Sitzung ausstellen", async () => {
  seedUser("stale-direct", { role: "customer" });
  const snapshot = readCredentialSnapshot("stale-direct")!;
  run(
    `UPDATE users SET password_hash = ?, credential_version = credential_version + 1 WHERE id = 'stale-direct'`,
    hashPassword("AnderesPasswort456"),
  );
  const issued = createSessionGuarded({ userId: "stale-direct", expected: snapshot, meta: { mfaOk: true } });
  assert.equal(issued.ok, false);
  assert.equal(count("sessions", "user_id = ?", "stale-direct"), 0);
});

await check("F13: MFA-Freigabe mit veraltetem Faktorstand wird verworfen", async () => {
  seedUser("stale-mfa", { role: "admin", mfa: true });
  const token = await createSession("stale-mfa", { mfaOk: false });
  const snapshot = readCredentialSnapshot("stale-mfa")!;
  run(`DELETE FROM mfa_secrets WHERE user_id = 'stale-mfa'`);
  run(`UPDATE users SET credential_version = credential_version + 1 WHERE id = 'stale-mfa'`);
  const result = activateSessionGuarded({
    tokenHash: sha256(token),
    expected: snapshot,
  });
  assert.equal(result.ok, false);
  const row = get<{ mfa_ok: number }>(
    `SELECT mfa_ok FROM sessions WHERE token_hash = ?`,
    sha256(token),
  );
  assert.equal(Number(row?.mfa_ok), 0);
});

await check("F13: Login während Passwortwechsel wird verworfen", async () => {
  run("DELETE FROM rate_limits");
  seedUser("race-login", { role: "customer" });
  const requests = Array.from({ length: 6 }, () =>
    login(post("/api/auth/login", { email: "race-login@example.test", password: PASSWORD }, "203.0.113.77")),
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  run(
    `UPDATE users SET password_hash = ?, credential_version = credential_version + 1 WHERE id = 'race-login'`,
    hashPassword("ResetWaehrendLogin789"),
  );
  run(`DELETE FROM sessions WHERE user_id = 'race-login'`);
  const responses = await Promise.all(requests);
  for (const response of responses) assert.equal(response.status, 400, "stale Login muss scheitern");
  assert.equal(count("sessions", "user_id = ?", "race-login"), 0, "kein Sitzungsrest nach Reset");
});

await check("F13: zwei parallele Passwortänderungen gewinnen nicht beide", async () => {
  seedUser("race-change", { role: "customer" });
  sessionToken.value = await createSession("race-change");
  const [first, second] = await Promise.all([
    changePasswordAction(null, form({ currentPassword: PASSWORD, newPassword: "ErstesNeuesPasswort1" })),
    changePasswordAction(null, form({ currentPassword: PASSWORD, newPassword: "ZweitesNeuesPasswort2" })),
  ]);
  const winners = [first, second].filter((result) => result?.ok === true);
  const losers = [first, second].filter((result) => result?.ok === false);
  assert.equal(winners.length, 1, "genau eine Änderung darf gewinnen");
  assert.equal(losers.length, 1, "die zweite Änderung muss abgelehnt werden");
  assert.match(losers[0]?.message ?? "", /inzwischen geändert/);
  const hash = userRow("race-change").password_hash;
  const winnerPassword = first?.ok === true ? "ErstesNeuesPasswort1" : "ZweitesNeuesPasswort2";
  const loserPassword = first?.ok === true ? "ZweitesNeuesPasswort2" : "ErstesNeuesPasswort1";
  assert.equal(verifyPassword(winnerPassword, hash), true, "nur das gewinnende Passwort gilt");
  assert.equal(verifyPassword(loserPassword, hash), false, "das verworfene Passwort gilt nicht");
  assert.equal(verifyPassword(PASSWORD, hash), false, "altes Passwort gilt nicht mehr");
});

await check("F13: Reset entwertet auch eine parallel ausgestellte Sitzung", async () => {
  run("DELETE FROM rate_limits");
  seedUser("race-reset", { role: "customer" });
  sessionToken.value = await createSession("race-reset");
  const { raw } = issueAuthToken("race-reset", "reset_password", 3600);
  const loginPromise = login(
    post("/api/auth/login", { email: "race-reset@example.test", password: PASSWORD }, "203.0.113.78"),
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  const resetResponse = await resetPassword(
    post("/api/auth/reset-password", { token: raw, password: "ResetNachLogin456" }, "203.0.113.78"),
  );
  assert.equal(resetResponse.status, 200);
  await loginPromise;
  assert.equal(count("sessions", "user_id = ?", "race-reset"), 0, "altes Login darf keine Sitzung behalten");
});

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} Prüfungen bestanden.`);
if (failed.length > 0) process.exitCode = 1;
