/**
 * Dauerhafte Regressionstests für Administration und Wartung (WP-01 F11, F12, N01)
 * sowie die Periodengrenzen der Kündigung (O01).
 *
 * Aufruf: npm run test:admin-maintenance
 */

import assert from "node:assert/strict";
import { sessionToken } from "./fakes/next-headers.ts";
import { RedirectError } from "./fakes/next-navigation.ts";

process.env.APP_URL = "https://streaminghub.org";
process.env.EMAIL_API_KEY = "";

const { all, get, nowIso, run } = await import("@/lib/db");
const { createSession } = await import("@/lib/session");
const { listCustomers } = await import("@/lib/admin-customers");
const {
  applyMaintenanceStatus,
  createMaintenanceCheck,
  isMaintenanceBlocked,
  isMaintenanceExemptPath,
  maintenanceNavigationState,
} = await import("@/lib/maintenance-paths");
const { setMaintenanceMode } = await import("@/lib/maintenance");
const { GET: maintenanceStatus } = await import("@/app/api/maintenance/status/route");
const { previewAdminSubscriptionStatus, ADMIN_ACTIVE_GRANT_DAYS } = await import(
  "@/lib/subscription-status"
);
const { setSubscriptionStatusAction } = await import("@/lib/actions/admin");
const maintenancePaths = await import("@/lib/maintenance-paths");

const results: { name: string; ok: boolean; detail?: string }[] = [];

async function check(name: string, body: () => Promise<void> | void) {
  try {
    await body();
    results.push({ name, ok: true });
    console.log(`  \u2713 ${name}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail });
    console.log(`  \u2717 ${name}\n      ${detail.split("\n").slice(0, 8).join("\n      ")}`);
  }
}

function form(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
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

function seedUser(
  id: string,
  email: string,
  options: { role?: "customer" | "support" | "admin"; mfa?: boolean; createdAt?: string } = {},
) {
  const at = nowIso();
  run(
    `INSERT INTO users (id, email, password_hash, display_name, locale, role, email_verified,
       credential_version, created_at, updated_at)
     VALUES (?, ?, 'hash', ?, 'de', ?, 1, 0, ?, ?)`,
    id,
    email,
    `Name ${id}`,
    options.role ?? "customer",
    options.createdAt ?? at,
    at,
  );
  if (options.mfa || options.role === "support" || options.role === "admin") {
    run(
      `INSERT INTO mfa_secrets (user_id, secret, confirmed_at, created_at)
       VALUES (?, 'JBSWY3DPEHPK3PXP', ?, ?)`,
      id,
      at,
      at,
    );
  }
}

function seedSubscription(id: string, userId: string, channel: string, periodEnd: string | null) {
  const at = nowIso();
  run(
    `INSERT INTO subscriptions (id, user_id, plan, status, channel, provider, provider_subscription_id,
       current_period_end, updated_at, created_at)
     VALUES (?, ?, 'premium', 'active', ?, 'none', NULL, ?, ?, ?)`,
    id,
    userId,
    channel,
    periodEnd,
    at,
    at,
  );
}

/* ------------------------------------------------------------------ F11 */

await check("F11: >100 gleiche Zeitstempel, deterministische Sortierung, alle Seiten erreichbar", () => {
  const sameTime = "2026-01-01T00:00:00.000Z";
  for (let i = 0; i < 105; i++) {
    const id = `cust-${String(i).padStart(3, "0")}`;
    seedUser(id, `kunde-${String(i).padStart(3, "0")}@example.test`, { createdAt: sameTime });
  }
  seedUser("special-percent", "100%@example.test", { createdAt: sameTime });
  seedUser("special-underscore", "a_b@example.test", { createdAt: sameTime });
  seedUser("special-backslash", "c:\\\\temp@example.test", { createdAt: sameTime });
  run(`UPDATE users SET display_name = 'C:\\\\temp' WHERE id = 'special-backslash'`);

  const first = listCustomers({ page: "1", pageSize: 50 });
  const second = listCustomers({ page: "2", pageSize: 50 });
  const third = listCustomers({ page: "3", pageSize: 50 });
  assert.equal(first.total, 108);
  assert.equal(first.page.pages, 3);
  assert.equal(first.rows.length, 50);
  assert.equal(second.rows.length, 50);
  assert.equal(third.rows.length, 8);
  const allIds = [...first.rows, ...second.rows, ...third.rows].map((row) => row.id);
  const expectedOrder = allIds.toSorted().reverse();
  assert.deepEqual(allIds, expectedOrder, "Sortierung created_at DESC, id DESC");
  assert.equal(allIds[0], "special-underscore");
  assert.equal(first.rows[3].id, "cust-104");
  assert.equal(first.rows[4].id, "cust-103");
  assert.equal(second.rows[0].id, "cust-057");
  assert.equal(third.rows.at(-1)?.id, "cust-000");

  assert.equal(new Set(allIds).size, 108);
  assert.ok(allIds.includes("cust-000"));
  assert.ok(allIds.includes("cust-099"));
});

await check("F11: Suche >100 Treffer liefert gefilterte Gesamtzahl und alle Seiten", () => {
  const page1 = listCustomers({ q: "kunde-", page: "1", pageSize: 50 });
  const page2 = listCustomers({ q: "kunde-", page: "2", pageSize: 50 });
  const page3 = listCustomers({ q: "kunde-", page: "3", pageSize: 50 });
  assert.equal(page1.total, 105);
  assert.equal(page1.page.pages, 3);
  assert.equal(page1.rows.length, 50);
  assert.equal(page2.rows.length, 50);
  assert.equal(page3.rows.length, 5);
  const ids = [...page1.rows, ...page2.rows, ...page3.rows].map((row) => row.id);
  assert.equal(new Set(ids).size, 105);
  assert.ok(ids.includes("cust-000"));

  const subset = listCustomers({ q: "kunde-10", pageSize: 50 });
  assert.equal(subset.total, 5);
  assert.equal(subset.rows.length, 5);
  assert.equal(subset.page.page, 1);
});

await check("F11: Filterwechsel beginnt auf Seite 1; Zurücksetzen liefert alle Konten", () => {
  const fromPageThree = listCustomers({ q: "kunde-10", page: undefined, pageSize: 50 });
  assert.equal(fromPageThree.page.page, 1);
  assert.equal(fromPageThree.page.offset, 0);
  const reset = listCustomers({ q: "", page: undefined, pageSize: 50 });
  assert.equal(reset.query, "");
  assert.equal(reset.total, 108);
  assert.equal(reset.page.page, 1);
});

await check("F11: LIKE-Sonderzeichen % _ \\ werden maskiert, nicht verworfen", () => {
  const percent = listCustomers({ q: "100%", pageSize: 50 });
  assert.equal(percent.total, 1);
  assert.equal(percent.rows[0].id, "special-percent");

  const underscore = listCustomers({ q: "a_b", pageSize: 50 });
  assert.equal(underscore.total, 1);
  assert.equal(underscore.rows[0].id, "special-underscore");

  const backslash = listCustomers({ q: "\\", pageSize: 50 });
  assert.equal(backslash.total, 1);
  assert.equal(backslash.rows[0].id, "special-backslash");

  // Platzhalter allein dürfen nicht alle Konten treffen.
  assert.equal(listCustomers({ q: "%", pageSize: 50 }).total, 1);
  assert.equal(listCustomers({ q: "_", pageSize: 50 }).total, 1);
});

/* ------------------------------------------------------------------ F12 */

await check("F12: Wartungsmodus-Zugangsvertrag für Gäste, Kunden, Pending, Support und Admin", () => {
  const exempt = [
    "/admin",
    "/admin/login",
    "/admin/mfa",
    "/status",
    "/status/incidents",
    "/api",
    "/api/stripe/webhook",
    "/_next/static/chunk.js",
    "/app.apk",
    "/dashboard",
    "/login",
    "/register",
    "/forgot-password",
    "/reset-password",
    "/activate",
    "/widerruf",
    "/kuendigung",
    "/withdrawal",
    "/privacy",
    "/terms",
    "/imprint",
    "/barrierefreiheit",
    "/subscription-terms",
    "/account-deletion",
  ];
  for (const path of exempt) {
    assert.equal(isMaintenanceExemptPath(path), true, `frei: ${path}`);
    assert.equal(isMaintenanceBlocked(path, false), false, `Gast frei: ${path}`);
  }
  for (const path of ["/", "/premium", "/contact", "/adminx", "/statusfoo", "/dashboard-extra", "/api-docs"]) {
    assert.equal(isMaintenanceExemptPath(path), false, `gesperrt: ${path}`);
    assert.equal(isMaintenanceBlocked(path, false), true, `Gast gesperrt: ${path}`);
  }
  // Pending-Sitzungen werden wie Gäste behandelt, auch auf Admin-Login/MFA bleiben sie frei.
  assert.equal(isMaintenanceBlocked("/", false), true);
  assert.equal(isMaintenanceBlocked("/admin/login", false), false);
  // Personal mit vollständiger Sitzung ist nie gesperrt.
  assert.equal(isMaintenanceBlocked("/", true), false);
  assert.equal(isMaintenanceBlocked("/premium", true), false);
});

/* ------------------------------------------------------------------ N01 */

const at = nowIso();
seedUser("support-1", "support@example.test", { role: "support" });
seedUser("nr-expired", "expired@example.test");
seedUser("nr-valid", "valid@example.test");
seedUser("nr-apple", "apple@example.test");
seedUser("nr-invalid", "invalid@example.test");
seedUser("nr-canceled", "canceled@example.test");
const expired = new Date(Date.now() - 86_400_000).toISOString();
const future = new Date(Date.now() + 10 * 86_400_000).toISOString();
seedSubscription("sub-nr-expired", "nr-expired", "web", expired);
seedSubscription("sub-nr-valid", "nr-valid", "web", future);
seedSubscription("sub-nr-apple", "nr-apple", "apple", null);
seedSubscription("sub-nr-invalid", "nr-invalid", "web", "not-a-date");
seedSubscription("sub-nr-canceled", "nr-canceled", "web", future);
assert.ok(at);

await check("N01: Vorschau der Statuswirkung (gültige, fehlende, abgelaufene, unlesbare Periode)", () => {
  const now = Date.UTC(2030, 0, 1, 0, 0, 0);
  const valid = new Date(now + 86_400_000).toISOString();
  const expiredEnd = new Date(now - 86_400_000).toISOString();

  assert.deepEqual(previewAdminSubscriptionStatus("active", valid, now), {
    periodEnd: valid,
    grants30Days: false,
    grantedUntil: null,
  });
  for (const period of [null, expiredEnd, "not-a-date", ""]) {
    const preview = previewAdminSubscriptionStatus("active", period, now);
    assert.equal(preview.grants30Days, true, `Gewährung bei ${String(period)}`);
    assert.equal(
      preview.grantedUntil,
      new Date(now + ADMIN_ACTIVE_GRANT_DAYS * 86_400_000).toISOString(),
    );
  }
  // Exakt jetzt gilt als gültige Periode; eine Millisekunde vorher nicht.
  assert.equal(previewAdminSubscriptionStatus("active", new Date(now).toISOString(), now).grants30Days, false);
  assert.equal(
    previewAdminSubscriptionStatus("active", new Date(now - 1).toISOString(), now).grants30Days,
    true,
  );
  // Andere Status ändern die Periode nicht.
  assert.deepEqual(previewAdminSubscriptionStatus("canceled", null, now), {
    periodEnd: null,
    grants30Days: false,
    grantedUntil: null,
  });
});

await check("N01: Support darf Status setzen; active ohne gültige Periode gewährt 30 Tage", async () => {
  run("DELETE FROM audit_log");
  sessionToken.value = await createSession("support-1");
  const before = Date.now();
  const digest = await redirectDigest(() =>
    setSubscriptionStatusAction(form({ userId: "nr-expired", status: "active" })),
  );
  const after = Date.now();
  const match = digest.match(/\/admin\/subscriptions\?ok=status&grant=30&until=([^;]+)/);
  assert.ok(match, `Redirect mit Gewährung erwartet: ${digest}`);
  const until = decodeURIComponent(match[1]);

  const subscription = get<{
    status: string;
    current_period_end: string | null;
    event_watermark: string | null;
  }>(`SELECT status, current_period_end, event_watermark FROM subscriptions WHERE user_id = 'nr-expired'`);
  assert.equal(subscription?.status, "active");
  assert.equal(subscription?.current_period_end, until);
  const untilMs = Date.parse(until);
  assert.ok(untilMs >= before + 30 * 86_400_000 - 1000, "30 Tage ab jetzt");
  assert.ok(untilMs <= after + 30 * 86_400_000 + 1000, "30 Tage ab jetzt");
  assert.ok(subscription?.event_watermark);

  const audit = get<{ action: string; actor_email: string; meta: string | null }>(
    `SELECT action, actor_email, meta FROM audit_log WHERE action = 'admin.subscription_status_changed' ORDER BY rowid DESC LIMIT 1`,
  );
  assert.equal(audit?.action, "admin.subscription_status_changed");
  assert.equal(audit?.actor_email, "support@example.test");
  const meta = JSON.parse(audit?.meta ?? "{}") as {
    grantDays: number | null;
    grantedUntil: string | null;
    channel: string;
    from: string;
    to: string;
  };
  assert.equal(meta.grantDays, 30);
  assert.equal(meta.grantedUntil, until);
  assert.equal(meta.channel, "web");
  assert.equal(meta.from, "active");
  assert.equal(meta.to, "active");
});

await check("N01: gültige Periode bleibt erhalten; Store- und unlesbare Periode werden gewährt", async () => {
  sessionToken.value = await createSession("support-1");

  const validDigest = await redirectDigest(() =>
    setSubscriptionStatusAction(form({ userId: "nr-valid", status: "active" })),
  );
  assert.equal(validDigest, "NEXT_REDIRECT;replace;/admin/subscriptions?ok=status;307;");
  const valid = get<{ current_period_end: string | null }>(
    `SELECT current_period_end FROM subscriptions WHERE user_id = 'nr-valid'`,
  );
  assert.equal(valid?.current_period_end, future);

  const appleDigest = await redirectDigest(() =>
    setSubscriptionStatusAction(form({ userId: "nr-apple", status: "active" })),
  );
  assert.match(appleDigest, /grant=30/);
  const apple = get<{ status: string; current_period_end: string | null }>(
    `SELECT status, current_period_end FROM subscriptions WHERE user_id = 'nr-apple'`,
  );
  assert.equal(apple?.status, "active");
  assert.ok(apple?.current_period_end && Date.parse(apple.current_period_end) > Date.now() + 29 * 86_400_000);

  const invalidDigest = await redirectDigest(() =>
    setSubscriptionStatusAction(form({ userId: "nr-invalid", status: "active" })),
  );
  assert.match(invalidDigest, /grant=30/);
  const invalid = get<{ current_period_end: string | null }>(
    `SELECT current_period_end FROM subscriptions WHERE user_id = 'nr-invalid'`,
  );
  assert.ok(invalid?.current_period_end && Date.parse(invalid.current_period_end) > Date.now() + 29 * 86_400_000);

  const canceledDigest = await redirectDigest(() =>
    setSubscriptionStatusAction(form({ userId: "nr-canceled", status: "canceled" })),
  );
  assert.equal(canceledDigest, "NEXT_REDIRECT;replace;/admin/subscriptions?ok=status;307;");
  const canceled = get<{ status: string; current_period_end: string | null }>(
    `SELECT status, current_period_end FROM subscriptions WHERE user_id = 'nr-canceled'`,
  );
  assert.equal(canceled?.status, "canceled");
  assert.equal(canceled?.current_period_end, future);
});

await check("N01: ausstehende MFA-Sitzung darf Status nicht setzen", async () => {
  sessionToken.value = await createSession("support-1", { mfaOk: false });
  const before = get<{ status: string; current_period_end: string | null }>(
    `SELECT status, current_period_end FROM subscriptions WHERE user_id = 'nr-canceled'`,
  );
  const digest = await redirectDigest(() =>
    setSubscriptionStatusAction(form({ userId: "nr-canceled", status: "active" })),
  );
  assert.notEqual(digest, "NEXT_REDIRECT;replace;/admin/subscriptions?ok=status;307;");
  const unchanged = get<{ status: string; current_period_end: string | null }>(
    `SELECT status, current_period_end FROM subscriptions WHERE user_id = 'nr-canceled'`,
  );
  assert.deepEqual(unchanged, before);
});

/* ------------------------------------------------------------------ 8.4-B */

await check("8.4-B: Aktivierung während laufender Sitzung blockiert die Client-Navigation in der offenen App", async () => {
  setMaintenanceMode(false);
  sessionToken.value = null;
  try {
    // Eine bereits geöffnete App wurde ohne Wartungsmodus geladen (active=false).
    let guard = createMaintenanceCheck("/", false);
    assert.equal(maintenanceNavigationState(guard, "/"), "allowed");

    setMaintenanceMode(true);
    // Die Client-Navigation darf den Inhalt nicht zeigen, solange der aktuelle
    // Zustand nicht geprüft ist.
    assert.equal(maintenanceNavigationState(guard, "/premium"), "pending");
    const response = await maintenanceStatus();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const payload = (await response.json()) as { active: boolean };
    assert.equal(payload.active, true, "Gast erhält den aktuellen Wartungszustand");
    guard = applyMaintenanceStatus("/premium", { ok: true, active: payload.active });
    assert.equal(maintenanceNavigationState(guard, "/premium"), "blocked");
    // Freigestellte Seiten bleiben unabhängig von der Prüfung erreichbar.
    assert.equal(maintenanceNavigationState(guard, "/status"), "allowed");

    // Personal mit vollständiger Sitzung ist nie gesperrt; ausstehende
    // MFA-Sitzungen und Kunden werden wie Gäste behandelt.
    sessionToken.value = await createSession("support-1");
    const supportResponse = await maintenanceStatus();
    assert.deepEqual(await supportResponse.json(), { active: false });
    sessionToken.value = await createSession("support-1", { mfaOk: false });
    const pendingResponse = await maintenanceStatus();
    assert.deepEqual(await pendingResponse.json(), { active: true });
    sessionToken.value = await createSession("nr-valid");
    const customerResponse = await maintenanceStatus();
    assert.deepEqual(await customerResponse.json(), { active: true });
  } finally {
    sessionToken.value = null;
    setMaintenanceMode(false);
  }
});

await check("8.4-B: Deaktivierung während laufender Sitzung gibt die Client-Navigation wieder frei", async () => {
  setMaintenanceMode(true);
  sessionToken.value = null;
  try {
    // Tab wurde während des Wartungsmodus auf einer freigestellten Seite geladen.
    let guard = createMaintenanceCheck("/status", true);
    assert.equal(maintenanceNavigationState(guard, "/status"), "allowed");

    setMaintenanceMode(false);
    assert.equal(maintenanceNavigationState(guard, "/"), "pending");
    const response = await maintenanceStatus();
    assert.equal(response.status, 200);
    const payload = (await response.json()) as { active: boolean };
    assert.equal(payload.active, false, "Gast erhält den aktuellen Zustand nach Deaktivierung");
    guard = applyMaintenanceStatus("/", { ok: true, active: payload.active });
    assert.equal(maintenanceNavigationState(guard, "/"), "allowed");
  } finally {
    sessionToken.value = null;
    setMaintenanceMode(false);
  }
});

await check("8.4-B: fehlgeschlagene Statusprüfung blockiert öffentliche Seiten (fail closed)", () => {
  const failed = applyMaintenanceStatus("/premium", { ok: false });
  assert.equal(maintenanceNavigationState(failed, "/premium"), "blocked");
  assert.equal(maintenanceNavigationState(failed, "/status"), "allowed");
});

await check("R2-05: freigestellter Zwischenpfad invalidiert öffentliche Freigabe; Rückkehr prüft neu", () => {
  const invalidate = (maintenancePaths as Record<string, unknown>).invalidateMaintenanceCheck as
    | ((check: { pathname: string; active: boolean }, pathname: string) => { pathname: string; active: boolean })
    | undefined;
  assert.equal(typeof invalidate, "function", "invalidateMaintenanceCheck muss vorhanden sein");
  let guard = createMaintenanceCheck("/", false);
  assert.equal(maintenanceNavigationState(guard, "/"), "allowed");
  guard = invalidate!(guard, "/status");
  assert.equal(maintenanceNavigationState(guard, "/status"), "allowed");
  assert.equal(
    maintenanceNavigationState(guard, "/"),
    "pending",
    "alte öffentliche Freigabe darf nach Zwischenpfad nicht fortbestehen",
  );
  guard = applyMaintenanceStatus("/", { ok: true, active: true });
  assert.equal(maintenanceNavigationState(guard, "/"), "blocked");

  let deactivated = createMaintenanceCheck("/", true);
  deactivated = invalidate!(deactivated, "/status");
  assert.equal(maintenanceNavigationState(deactivated, "/"), "pending");
  deactivated = applyMaintenanceStatus("/", { ok: true, active: false });
  assert.equal(maintenanceNavigationState(deactivated, "/"), "allowed");

  let failed = createMaintenanceCheck("/", false);
  failed = invalidate!(failed, "/status");
  failed = applyMaintenanceStatus("/", { ok: false });
  assert.equal(maintenanceNavigationState(failed, "/"), "blocked");
  assert.equal(maintenanceNavigationState(failed, "/status"), "allowed");
});

await check("R3-03: Adminansicht zeigt Storniert und blendet unzulässige Wiederholungen aus", async () => {
  const { default: AdminEmailsPage } = await import("@/app/admin/(panel)/emails/page");
  const { env } = await import("@/lib/env");
  const emailEnv = env.email as { apiKey: string };
  const previousKey = emailEnv.apiKey;
  emailEnv.apiKey = "re_test_ui";
  run("DELETE FROM outbox_emails");
  sessionToken.value = await createSession("support-1");
  try {
    const at = nowIso();
    const activeLease = new Date(Date.now() + 60_000).toISOString();
    const expiredLease = new Date(Date.now() - 60_000).toISOString();
    const rows: [string, string, string | null, string | null][] = [
      ["mail-ui-canceled", "canceled", null, null],
      ["mail-ui-sent", "sent", null, null],
      ["mail-ui-suppressed", "suppressed", null, null],
      ["mail-ui-queued", "queued", null, null],
      ["mail-ui-failed", "failed", null, null],
      ["mail-ui-leased", "failed", "worker-a", activeLease],
      ["mail-ui-expired", "failed", "worker-b", expiredLease],
    ];
    for (const [id, status, owner, expires] of rows) {
      run(
        `INSERT INTO outbox_emails
           (id, to_email, subject, body_text, kind, status, attempts, created_at,
            delivery_owner, delivery_expires_at)
         VALUES (?, 'kunde@example.test', ?, 'Inhalt', 'subscription', ?, 1, ?, ?, ?)`,
        id,
        `Betreff ${id}`,
        status,
        at,
        owner,
        expires,
      );
    }

    type ReactNodeLike = { type?: unknown; props?: Record<string, unknown> } | string | number | null | undefined | boolean | ReactNodeLike[];
    const walk = (node: ReactNodeLike, visit: (element: { type?: unknown; props?: Record<string, unknown> }) => void) => {
      if (Array.isArray(node)) {
        for (const child of node) walk(child, visit);
        return;
      }
      if (!node || typeof node !== "object") return;
      const element = node as { type?: unknown; props?: Record<string, unknown> };
      const props = element.props;
      if (!props) return;
      visit(element);
      walk(props.children as ReactNodeLike, visit);
    };
    const collectText = (node: ReactNodeLike, out: string[] = []): string[] => {
      if (Array.isArray(node)) {
        for (const child of node) collectText(child, out);
      } else if (typeof node === "string" || typeof node === "number") {
        out.push(String(node));
      } else if (node && typeof node === "object") {
        const element = node as { props?: Record<string, unknown> };
        if (element.props) collectText(element.props.children as ReactNodeLike, out);
      }
      return out;
    };

    const tree = (await AdminEmailsPage({ searchParams: Promise.resolve({}) })) as unknown as ReactNodeLike;
    const details: { type?: unknown; props?: Record<string, unknown> }[] = [];
    const findDetails = (node: ReactNodeLike) => {
      walk(node, (element) => {
        if (element.type === "details") details.push(element);
      });
    };
    findDetails(tree);
    const entries = new Map<string, { text: string; retry: boolean }>();
    for (const entry of details) {
      let retry = false;
      walk(entry.props?.children as ReactNodeLike, (element) => {
        if (element.type === "form") retry = true;
      });
      const text = collectText(entry.props?.children as ReactNodeLike).join(" ");
      const idMatch = text.match(/Betreff (mail-ui-[a-z-]+)/);
      if (idMatch) entries.set(idMatch[1], { text, retry });
    }
    const entry = (id: string) => {
      const found = entries.get(id);
      assert.ok(found, `Eintrag ${id} muss in der Adminansicht vorhanden sein`);
      return found;
    };

    const canceled = entry("mail-ui-canceled");
    assert.match(canceled.text, /Storniert/);
    assert.equal(canceled.retry, false, "storniert: kein Retry-Formular");

    const sent = entry("mail-ui-sent");
    assert.match(sent.text, /Gesendet/);
    assert.equal(sent.retry, false, "gesendet: kein Retry-Formular");

    const suppressed = entry("mail-ui-suppressed");
    assert.match(suppressed.text, /Gesperrt/);
    assert.equal(suppressed.retry, false, "gesperrt: kein Retry-Formular");

    const queued = entry("mail-ui-queued");
    assert.match(queued.text, /Wartend/);
    assert.equal(queued.retry, true, "wartend: Retry zulässig");

    const failedMail = entry("mail-ui-failed");
    assert.match(failedMail.text, /Fehlgeschlagen/);
    assert.equal(failedMail.retry, true, "fehlgeschlagen: Retry zulässig");

    const leased = entry("mail-ui-leased");
    assert.match(leased.text, /Fehlgeschlagen/);
    assert.equal(leased.retry, false, "aktive Lease: kein Retry-Formular");

    const expired = entry("mail-ui-expired");
    assert.match(expired.text, /Fehlgeschlagen/);
    assert.equal(expired.retry, true, "abgelaufene Lease: Retry zulässig");
  } finally {
    emailEnv.apiKey = previousKey;
    sessionToken.value = null;
    run("DELETE FROM outbox_emails");
  }
});

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} Prüfungen bestanden.`);
if (failed.length > 0) process.exitCode = 1;
