/**
 * Migrations- und Rückfallszenarien für WP-01 F06/F07.
 * Läuft als eigener Prozess je Datenbankzustand; `DATABASE_PATH` und
 * `WP01_MIGRATION_CASE` kommen vom Runner.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

const mode = process.env.WP01_MIGRATION_CASE ?? "";
const databasePath: string = process.env.DATABASE_PATH ?? "";
if (!databasePath) throw new Error("DATABASE_PATH fehlt");

// R4/R3-04: Optionale gemeinsame Startzeit für synchronisierte Mehrprozess-
// Prüfungen. Beide Prozesse warten bis zum selben Zeitpunkt und treffen dann
// ohne weitere Abstimmung auf die frische bzw. bestehende Datenbank.
// WP-01 R5: synthetische Anbieterwerte für den Checkout-Pfad der
// Migrationsfälle; alle externen Aufrufe werden im Fall selbst gestubbt.
process.env.APP_URL ??= "http://localhost:3000";
process.env.STRIPE_SECRET_KEY ??= "sk_test_migration_r5";
process.env.STRIPE_PRICE_ID ??= "price_month_migration_r5";
process.env.STRIPE_WEBHOOK_SECRET ??= "whsec_test_migration_r5";
process.env.EMAIL_API_KEY = "";

const syncAt = Number(process.env.WP01_MIGRATION_SYNC_AT ?? "");
if (Number.isFinite(syncAt) && syncAt > Date.now()) {
  while (Date.now() < syncAt) {
    // kontrolliertes Warten für den Startzeitpunkt
  }
}

function createOldSchema() {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE subscription_events (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      provider TEXT NOT NULL,
      event_type TEXT NOT NULL,
      provider_event_id TEXT UNIQUE,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE outbox_emails (
      id TEXT PRIMARY KEY,
      to_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      body_text TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      error TEXT,
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
  `);
  const insert = db.prepare(
    `INSERT INTO subscription_events (id, user_id, provider, event_type, provider_event_id, payload, created_at)
     VALUES (?, ?, 'stripe', ?, ?, '{}', ?)`,
  );
  insert.run("old-1", null, "customer.subscription.updated", "evt_old_1", "2026-01-01T00:00:00.000Z");
  insert.run("mail-old", null, "mail.sent", "mail:subscription-ended:sub:2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z");
  db.close();
}

function createPartialSchema() {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE subscription_events (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      provider TEXT NOT NULL,
      event_type TEXT NOT NULL,
      provider_event_id TEXT UNIQUE,
      payload TEXT NOT NULL,
      processed_at TEXT,
      created_at TEXT NOT NULL
    );
  `);
  const insert = db.prepare(
    `INSERT INTO subscription_events (id, user_id, provider, event_type, provider_event_id, payload, processed_at, created_at)
     VALUES (?, ?, 'stripe', ?, ?, '{}', ?, ?)`,
  );
  insert.run("done-1", null, "invoice.paid", "evt_done_1", "2026-01-03T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  insert.run("open-1", null, "customer.subscription.updated", "evt_open_1", null, "2026-01-02T00:00:00.000Z");
  db.close();
}

type LegacyRow = { id: string; userId: string | null; type: string; eventId: string; createdAt: string };

function createOldRows(rows: LegacyRow[]) {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE subscription_events (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      provider TEXT NOT NULL,
      event_type TEXT NOT NULL,
      provider_event_id TEXT UNIQUE,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  const insert = db.prepare(
    `INSERT INTO subscription_events (id, user_id, provider, event_type, provider_event_id, payload, created_at)
     VALUES (?, ?, 'stripe', ?, ?, '{}', ?)`,
  );
  for (const row of rows) {
    insert.run(row.id, row.userId, row.type, row.eventId, row.createdAt);
  }
  db.close();
}

const R5_CHECKOUT_COLUMNS = [
  "provider_result_unknown",
  "provider_attempts",
  "expiry_claim_owner",
  "expiry_claim_expires_at",
  "next_attempt_at",
  "auto_retry_exhausted",
];

/** Legt den echten R5-Schemastand (ohne R6-Spalten) mit synthetischen
 *  offenen Vorgängen an, damit der additive Upgrade-Pfad R5 -> R6 geprüft wird. */
function createR5CheckoutSchema() {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      locale TEXT NOT NULL DEFAULT 'de',
      role TEXT NOT NULL DEFAULT 'customer',
      email_verified INTEGER NOT NULL DEFAULT 0,
      marketing_opt_in INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_login_at TEXT,
      disabled_at TEXT,
      credential_version INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE checkout_attempts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL DEFAULT 'stripe',
      interval TEXT NOT NULL,
      price_id TEXT NOT NULL,
      coupon_id TEXT,
      email TEXT NOT NULL,
      locale TEXT NOT NULL,
      consent_accepted_at TEXT,
      consent_version TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'creating',
      provider_session_id TEXT UNIQUE,
      provider_session_url TEXT,
      claim_owner TEXT,
      claim_expires_at TEXT,
      subscription_state_version INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT,
      close_reason TEXT,
      expiry_attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    );
    CREATE UNIQUE INDEX idx_checkout_attempt_active
      ON checkout_attempts(user_id) WHERE status IN ('creating', 'ready', 'expiring');
    CREATE INDEX idx_checkout_attempt_status ON checkout_attempts(status, expires_at);
    CREATE INDEX idx_checkout_attempt_session ON checkout_attempts(provider_session_id);
  `);
  const now = Date.now();
  const insertUser = db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, locale, created_at, updated_at)
     VALUES (?, ?, 'x', 'R5-Testkonto', 'de', ?, ?)`,
  );
  const insertAttempt = db.prepare(
    `INSERT INTO checkout_attempts
       (id, user_id, provider, interval, price_id, coupon_id, email, locale,
        consent_accepted_at, consent_version, idempotency_key, status,
        provider_session_id, provider_session_url, claim_owner, claim_expires_at,
        subscription_state_version, expires_at, created_at, updated_at, closed_at,
        close_reason, expiry_attempts, last_error)
     VALUES (?, ?, 'stripe', 'month', 'price_month_migration_r5', NULL, ?, 'de',
             '2026-07-01T00:00:00.000Z', '2026-01', ?, ?, ?, ?, NULL, NULL,
             0, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const rows: Array<{
    id: string;
    userId: string;
    status: string;
    sessionId: string | null;
    expiresAt: number;
    createdAt: number;
    closedAt?: number;
    closeReason?: string | null;
    expiryAttempts?: number;
    lastError?: string | null;
  }> = [
    { id: "att-r5-creating-silent", userId: "r5-creating-user", status: "creating", sessionId: null, expiresAt: now + 3_600_000, createdAt: now - 600_000 },
    { id: "att-r5-creating-503", userId: "r5-http-user", status: "creating", sessionId: null, expiresAt: now + 3_600_000, createdAt: now - 7_200_000, lastError: "HTTP 503 simulated" },
    { id: "att-r5-expiring-failed", userId: "r5-expiring-user", status: "expiring", sessionId: "cs_r5_expiring", expiresAt: now - 3_600_000, createdAt: now - 7_200_000, closeReason: "ttl_elapsed", expiryAttempts: 2, lastError: "expire_failed" },
    { id: "att-r5-expiring-unknown", userId: "r5-unknown-user", status: "expiring", sessionId: null, expiresAt: now - 3_600_000, createdAt: now - 10_800_000, closeReason: "ttl_elapsed", expiryAttempts: 1, lastError: "timeout" },
    { id: "att-r5-failed-http", userId: "r5-failed-user", status: "failed", sessionId: null, expiresAt: now - 3_600_000, createdAt: now - 14_400_000, closedAt: now - 3_500_000, closeReason: "provider_error", lastError: "HTTP 503 historical" },
    { id: "att-r5-ready", userId: "r5-ready-user", status: "ready", sessionId: "cs_r5_ready", expiresAt: now + 3_600_000, createdAt: now - 300_000 },
  ];
  for (const row of rows) {
    const email = `${row.userId}@example.test`;
    insertUser.run(row.userId, email, new Date(row.createdAt).toISOString(), new Date(row.createdAt).toISOString());
    insertAttempt.run(
      row.id,
      row.userId,
      email,
      `checkout-attempt-${row.id}`,
      row.status,
      row.sessionId,
      row.sessionId ? `https://checkout.test/${row.sessionId}` : null,
      new Date(row.expiresAt).toISOString(),
      new Date(row.createdAt).toISOString(),
      new Date(row.createdAt).toISOString(),
      row.closedAt ? new Date(row.closedAt).toISOString() : null,
      row.closeReason ?? null,
      row.expiryAttempts ?? 0,
      row.lastError ?? null,
    );
  }
  db.close();
}

function createR1Schema() {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE subscription_events (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      provider TEXT NOT NULL,
      event_type TEXT NOT NULL,
      provider_event_id TEXT UNIQUE,
      payload TEXT NOT NULL,
      processed_at TEXT,
      processing_state TEXT NOT NULL DEFAULT 'legacy',
      claim_owner TEXT,
      claim_expires_at TEXT,
      created_at TEXT NOT NULL
    );
    INSERT INTO schema_migrations (id, applied_at) VALUES ('wp01_payment_events_v1', '2026-01-05T00:00:00.000Z');
  `);
  const insert = db.prepare(
    `INSERT INTO subscription_events
       (id, user_id, provider, event_type, provider_event_id, payload, processed_at, processing_state, created_at)
     VALUES (?, ?, 'stripe', ?, ?, '{}', ?, ?, ?)`,
  );
  // R1 hatte bei user_id NULL automatisch processed_at gesetzt und legacy belassen.
  insert.run("r1-legacy-null", null, "customer.subscription.updated", "evt_r1_legacy_null", "2026-01-06T00:00:00.000Z", "legacy", "2026-01-06T00:00:00.000Z");
  insert.run("r1-legacy-user", "legacy-user", "invoice.paid", "evt_r1_legacy_user", "2026-01-06T00:01:00.000Z", "legacy", "2026-01-06T00:01:00.000Z");
  insert.run("r1-pending", null, "customer.subscription.updated", "evt_r1_pending", null, "pending", "2026-01-06T00:02:00.000Z");
  insert.run("r1-done", "legacy-user", "invoice.paid", "evt_r1_done", "2026-01-06T00:03:00.000Z", "done", "2026-01-06T00:03:00.000Z");
  insert.run("r1-ambiguous", null, "invoice.paid", "evt_r1_ambiguous", null, "ambiguous", "2026-01-06T00:04:00.000Z");
  db.close();
}

/** Legt den R6-Schemastand mit Marker und R6-Spalten an, ohne die R7-Spalte
 *  attempt_origin. Danach schreibt der simulierte R5-Altcode eine neue offene
 *  Zeile mit den Spaltendefaults (provider_attempts=0, unknown=0). */
function createR6RollbackState() {
  createR5CheckoutSchema();
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT OR IGNORE INTO schema_migrations (id, applied_at)
      VALUES ('wp01_checkout_recovery_v1', '2026-01-10T00:00:00.000Z');
    ALTER TABLE checkout_attempts ADD COLUMN provider_result_unknown INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE checkout_attempts ADD COLUMN provider_attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE checkout_attempts ADD COLUMN expiry_claim_owner TEXT;
    ALTER TABLE checkout_attempts ADD COLUMN expiry_claim_expires_at TEXT;
    ALTER TABLE checkout_attempts ADD COLUMN next_attempt_at TEXT;
    ALTER TABLE checkout_attempts ADD COLUMN auto_retry_exhausted INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX idx_checkout_attempt_recovery
      ON checkout_attempts(status, next_attempt_at, expiry_claim_expires_at, created_at);
  `);
  const now = Date.now();
  const userId = "r5-after-rollback-user";
  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, locale, created_at, updated_at)
     VALUES (?, ?, 'x', 'R5 Rollback Konto', 'de', ?, ?)`,
  ).run(userId, `${userId}@example.test`, new Date(now - 2000).toISOString(), new Date(now - 2000).toISOString());
  db.prepare(
    `INSERT INTO checkout_attempts
       (id, user_id, provider, interval, price_id, coupon_id, email, locale,
        consent_accepted_at, consent_version, idempotency_key, status,
        provider_session_id, provider_session_url, claim_owner, claim_expires_at,
        subscription_state_version, expires_at, created_at, updated_at, closed_at,
        close_reason, expiry_attempts, last_error)
     VALUES ('att-r5-after-rollback', ?, 'stripe', 'month', 'price_month_migration_r5', NULL,
             ?, 'de', '2026-07-01T00:00:00.000Z', '2026-01',
             'checkout-attempt-att-r5-after-rollback', 'creating', NULL, NULL, NULL, NULL,
             0, ?, ?, ?, NULL, NULL, 0, 'HTTP 503 rollback')`,
  ).run(
    userId,
    `${userId}@example.test`,
    new Date(now + 3_600_000).toISOString(),
    new Date(now - 1000).toISOString(),
    new Date(now - 1000).toISOString(),
  );
  db.close();
}

function prepare() {
  if (mode === "old-schema" || mode === "rollback" || mode === "checkout-upgrade") createOldSchema();
  if (mode === "partial-schema") createPartialSchema();
  if (mode === "r1-migration") createR1Schema();
  if (mode === "r5-checkout-upgrade" || mode === "r5-prepare") createR5CheckoutSchema();
  if (mode === "r7-r6-rollback-a" || mode === "r7-prepare") createR6RollbackState();
  if (mode === "r6-interrupted") {
    createR5CheckoutSchema();
    const db = new DatabaseSync(databasePath);
    // Eine unterbrochene R6-Migration hat nur einen Teil der additiven Spalten
    // angelegt; der nächste Start muss die fehlenden Spalten/Index nachziehen.
    db.exec(`
      ALTER TABLE checkout_attempts ADD COLUMN provider_result_unknown INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE checkout_attempts ADD COLUMN provider_attempts INTEGER NOT NULL DEFAULT 0;
    `);
    db.close();
  }
  if (mode === "old-code-success") {
    createOldRows([
      {
        id: "legacy-success",
        userId: "legacy-user",
        type: "invoice.paid",
        eventId: "evt_legacy_success",
        createdAt: "2026-01-07T00:00:00.000Z",
      },
    ]);
  }
  if (mode === "old-code-abort-insert") {
    createOldRows([
      {
        id: "legacy-abort-insert",
        userId: null,
        type: "customer.subscription.updated",
        eventId: "evt_legacy_abort_insert",
        createdAt: "2026-01-07T00:01:00.000Z",
      },
    ]);
  }
  if (mode === "old-code-abort-effect") {
    createOldRows([
      {
        id: "legacy-abort-effect",
        userId: null,
        type: "invoice.paid",
        eventId: "evt_legacy_abort_effect",
        createdAt: "2026-01-07T00:02:00.000Z",
      },
    ]);
  }
  if (mode === "old-code-mail-effect") {
    createOldRows([
      {
        id: "legacy-mail-abort",
        userId: null,
        type: "invoice.payment_failed",
        eventId: "evt_legacy_mail_abort",
        createdAt: "2026-01-07T00:03:00.000Z",
      },
      {
        id: "legacy-mail-marker",
        userId: "legacy-user",
        type: "mail.sent",
        eventId: "mail:payment-failed:legacy-user:evt_legacy_mail_abort",
        createdAt: "2026-01-07T00:03:01.000Z",
      },
    ]);
  }
}

prepare();

if (mode === "r5-prepare" || mode === "r7-prepare") {
  console.log(`  \u2713 Migration/Fallback: ${mode}`);
  process.exit(0);
}

const { all, get, nowIso, run } = await import("@/lib/db");
const { applyStripeEvent } = await import("@/lib/payments");
const { DatabaseSync: Inspect } = await import("node:sqlite");

function integrity() {
  const db = new Inspect(databasePath);
  try {
    const integrityRows = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    assert.deepEqual(
      integrityRows.map((row) => row.integrity_check),
      ["ok"],
      "integrity_check muss ok sein",
    );
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [], "keine FK-Verstöße");
  } finally {
    db.close();
  }
}

function markerCount() {
  return get<{ c: number }>(`SELECT COUNT(*) AS c FROM schema_migrations WHERE id = 'wp01_payment_events_v1'`)!.c;
}

function markerV2Count() {
  return get<{ c: number }>(`SELECT COUNT(*) AS c FROM schema_migrations WHERE id = 'wp01_payment_events_v2'`)!.c;
}

function markerR6Count() {
  return get<{ c: number }>(`SELECT COUNT(*) AS c FROM schema_migrations WHERE id = 'wp01_checkout_recovery_v1'`)!.c;
}

function seedUserAndSub(userId: string) {
  const at = nowIso();
  run(
    `INSERT OR IGNORE INTO users (id, email, password_hash, display_name, locale, created_at, updated_at)
     VALUES (?, ?, 'x', 'Test', 'de', ?, ?)`,
    userId,
    `${userId}@example.test`,
    at,
    at,
  );
  run(
    `INSERT OR IGNORE INTO subscriptions
       (id, user_id, plan, status, channel, provider, provider_subscription_id, updated_at, created_at)
     VALUES (?, ?, 'premium', 'active', 'web', 'stripe', NULL, ?, ?)`,
    `sub-${userId}`,
    userId,
    at,
    at,
  );
}

function seedUserWithSubscriptionStatus(userId: string, status: string) {
  seedUserAndSub(userId);
  run(`UPDATE subscriptions SET status = ?, provider = 'none' WHERE user_id = ?`, status, userId);
}

function insertAttempt(input: {
  id: string;
  userId: string;
  status: string;
  sessionId: string | null;
  sessionUrl?: string | null;
  expiresAt: string;
  stateVersion?: number;
  createdAt?: string;
}) {
  const at = input.createdAt ?? nowIso();
  run(
    `INSERT INTO checkout_attempts
       (id, user_id, provider, interval, price_id, coupon_id, email, locale,
        consent_accepted_at, consent_version, idempotency_key, status,
        provider_session_id, provider_session_url, claim_owner, claim_expires_at,
        subscription_state_version, expires_at, created_at, updated_at, expiry_attempts)
     VALUES (?, ?, 'stripe', 'month', 'price_month_migration_r5', NULL, ?, 'de',
             '2026-07-01T00:00:00.000Z', '2026-01', ?, ?, ?, ?, NULL, NULL,
             ?, ?, ?, ?, 0)`,
    input.id,
    input.userId,
    `${input.userId}@example.test`,
    `checkout-attempt-${input.id}`,
    input.status,
    input.sessionId,
    input.sessionUrl ?? (input.sessionId ? `https://checkout.test/${input.sessionId}` : null),
    input.stateVersion ?? 0,
    input.expiresAt,
    at,
    at,
  );
}

function insertR7Attempt(input: {
  id: string;
  userId: string;
  status: string;
  sessionId: string | null;
  expiresAt: string;
  createdAt: string;
  claimOwner?: string | null;
  claimExpiresAt?: string | null;
  providerAttempts: number;
  providerUnknown: number;
}) {
  const at = input.createdAt;
  run(
    `INSERT INTO checkout_attempts
       (id, user_id, provider, interval, price_id, coupon_id, email, locale,
        consent_accepted_at, consent_version, idempotency_key, status,
        provider_session_id, provider_session_url, claim_owner, claim_expires_at,
        subscription_state_version, expires_at, created_at, updated_at, expiry_attempts,
        provider_attempts, provider_result_unknown, attempt_origin)
     VALUES (?, ?, 'stripe', 'month', 'price_month_migration_r5', NULL, ?, 'de',
             '2026-07-01T00:00:00.000Z', '2026-01', ?, ?, ?, ?, ?, ?,
             0, ?, ?, ?, 0, ?, ?, 'r7')`,
    input.id,
    input.userId,
    `${input.userId}@example.test`,
    `checkout-attempt-${input.id}`,
    input.status,
    input.sessionId,
    input.sessionId ? `https://checkout.test/${input.sessionId}` : null,
    input.claimOwner ?? null,
    input.claimExpiresAt ?? null,
    input.expiresAt,
    at,
    at,
    input.providerAttempts,
    input.providerUnknown,
  );
}

if (mode === "old-schema") {
  assert.equal(markerCount(), 1);
  assert.equal(markerV2Count(), 1);
  const rows = all<{
    id: string;
    processing_state: string;
    processed_at: string | null;
    legacy_processed_at: string | null;
    created_at: string;
    reconciliation_note: string | null;
  }>(
    `SELECT id, processing_state, processed_at, legacy_processed_at, created_at, reconciliation_note
     FROM subscription_events ORDER BY id`,
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.processing_state, "ambiguous", "Altbestand ohne Benutzerzuordnung ist nicht als erledigt nachweisbar");
    assert.equal(row.processed_at, null, "kein automatischer Abschlussnachweis");
    assert.equal(row.legacy_processed_at, null, "Altcode hatte keinen processed_at-Wert; nichts zu sichern");
    assert.equal(row.reconciliation_note, "legacy_without_attribution");
  }
  // Eine erneute Zustellung darf nicht als erledigtes Duplikat verschwinden.
  seedUserAndSub("old-user");
  const replay = await applyStripeEvent({
    id: "evt_old_1",
    type: "customer.subscription.updated",
    created: 1_800_000_000,
    data: { object: { id: "sub_old", customer: "cus_old", status: "canceled" } },
  });
  assert.equal(replay.handled, false);
  assert.equal((replay as { reason?: string }).reason, "ambiguous");
  assert.equal(get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'old-user'`)!.status, "active");
  const cols = all<{ name: string }>(`PRAGMA table_info(subscription_events)`).map((r) => r.name);
  for (const name of ["processed_at", "processing_state", "claim_owner", "claim_expires_at", "next_attempt_at"]) {
    assert.ok(cols.includes(name), `Spalte ${name} muss existieren`);
  }
  const outboxCols = all<{ name: string }>(`PRAGMA table_info(outbox_emails)`).map((r) => r.name);
  assert.ok(outboxCols.includes("dedupe_key"));
  assert.ok(outboxCols.includes("correlation_id"));
  assert.ok(outboxCols.includes("next_attempt_at"));
  const indexes = all<{ name: string }>(`PRAGMA index_list(outbox_emails)`).map((r) => r.name);
  assert.ok(indexes.includes("idx_outbox_dedupe"));
  integrity();
} else if (mode === "repeated") {
  // Zweiter Start auf derselben Datenbank: Marker bleibt einmalig, Daten unverändert.
  assert.equal(markerCount(), 1);
  assert.equal(markerV2Count(), 1);
  const rows = all<{
    id: string;
    processing_state: string;
    processed_at: string | null;
    legacy_processed_at: string | null;
    created_at: string;
  }>(
    `SELECT id, processing_state, processed_at, legacy_processed_at, created_at
     FROM subscription_events ORDER BY id`,
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.processing_state, "ambiguous");
    assert.equal(row.processed_at, null);
    assert.equal(row.legacy_processed_at, null);
  }
  integrity();
} else if (mode === "partial-schema") {
  assert.equal(markerCount(), 1);
  const done = get<{ processing_state: string; processed_at: string }>(
    `SELECT processing_state, processed_at FROM subscription_events WHERE id = 'done-1'`,
  )!;
  assert.equal(done.processing_state, "done");
  assert.equal(done.processed_at, "2026-01-03T00:00:00.000Z");
  const open = get<{ processing_state: string; processed_at: string | null }>(
    `SELECT processing_state, processed_at FROM subscription_events WHERE id = 'open-1'`,
  )!;
  assert.equal(open.processing_state, "ambiguous");
  assert.equal(open.processed_at, null, "NULL bleibt erhalten, nichts wird gelöscht");
  assert.equal(
    get<{ c: number }>(`SELECT COUNT(*) AS c FROM subscription_events`)!.c,
    2,
    "keine Zeile gelöscht",
  );

  // Mehrdeutiges Ereignis wird nicht automatisch verarbeitet.
  const ambiguous = await applyStripeEvent({
    id: "evt_open_1",
    type: "customer.subscription.updated",
    data: { object: { id: "sub_x", customer: "cus_x", status: "canceled" } },
  });
  assert.equal(ambiguous.handled, false);
  assert.equal((ambiguous as { reason?: string }).reason, "ambiguous");
  assert.equal(
    get<{ processing_state: string; processed_at: string | null }>(
      `SELECT processing_state, processed_at FROM subscription_events WHERE id = 'open-1'`,
    )!.processing_state,
    "ambiguous",
  );
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)!.c, 0);
  integrity();
} else if (mode === "fresh") {
  assert.equal(markerCount(), 1);
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM subscription_events`)!.c, 0);
  seedUserAndSub("fresh-user");
  const result = await applyStripeEvent({
    id: "evt_fresh_1",
    type: "customer.subscription.updated",
    created: 1_800_000_000,
    data: {
      object: {
        id: "sub_fresh",
        customer: "cus_fresh",
        status: "active",
        current_period_end: Math.floor(Date.now() / 1000) + 86_400,
        metadata: { userId: "fresh-user" },
      },
    },
  });
  assert.equal(result.handled, true);
  assert.equal(result.duplicate, false);
  const row = get<{ processing_state: string; processed_at: string | null }>(
    `SELECT processing_state, processed_at FROM subscription_events WHERE provider_event_id = 'evt_fresh_1'`,
  )!;
  assert.equal(row.processing_state, "done");
  assert.ok(row.processed_at);
  integrity();
} else if (mode === "rollback") {
  // Zustand nach erfolgreicher Migration; nun simuliert der Altcode (main)
  // einen Schreibvorgang ohne die neuen Spalten.
  assert.equal(markerCount(), 1);
  seedUserAndSub("rollback-user");
  run(
    `INSERT INTO subscription_events (id, user_id, provider, event_type, provider_event_id, payload, created_at)
     VALUES ('old-code-evt', 'rollback-user', 'stripe', 'customer.subscription.updated', 'evt_rollback', '{}', ?)`,
    nowIso(),
  );
  // Altcode bricht nach dem Insert ab (user_id bleibt NULL).
  run(
    `INSERT INTO subscription_events (id, user_id, provider, event_type, provider_event_id, payload, created_at)
     VALUES ('old-code-abort', NULL, 'stripe', 'invoice.paid', 'evt_rollback_abort', '{}', ?)`,
    nowIso(),
  );
  const oldRow = get<{ processing_state: string; processed_at: string | null }>(
    `SELECT processing_state, processed_at FROM subscription_events WHERE id = 'old-code-evt'`,
  )!;
  assert.equal(oldRow.processing_state, "legacy", "Altcode-Insert erhält Default legacy");
  assert.equal(oldRow.processed_at, null);
  assert.equal(markerV2Count(), 1);

  // Erneutes Upgrade: das vom Altcode angewendete Ereignis darf nicht erneut
  // laufen, auch wenn processed_at NULL ist.
  const replay = await applyStripeEvent({
    id: "evt_rollback",
    type: "customer.subscription.updated",
    data: { object: { id: "sub-rollback-user", customer: null, status: "canceled" } },
  });
  assert.equal(replay.duplicate, true);
  assert.equal(get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'rollback-user'`)!.status, "active");
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)!.c, 0);

  // Ein offenes Ereignis bleibt für den Altcode ein Duplikat (seine
  // Duplikaterkennung prüft nur die Existenz) und wird nach dem erneuten
  // Upgrade kontrolliert verarbeitet.
  run(
    `INSERT INTO subscription_events
       (id, user_id, provider, event_type, provider_event_id, payload, processed_at, processing_state, created_at)
     VALUES ('open-new', NULL, 'stripe', 'customer.subscription.updated', 'evt_open_upgrade', '{}', NULL, 'pending', ?)`,
    nowIso(),
  );
  const oldCodeDuplicate = get<{ id: string }>(
    `SELECT id FROM subscription_events WHERE provider_event_id = 'evt_open_upgrade'`,
  );
  assert.ok(oldCodeDuplicate, "Altcode würde das offene Ereignis als Duplikat verwerfen");
  const upgraded = await applyStripeEvent({
    id: "evt_open_upgrade",
    type: "customer.subscription.updated",
    data: {
      object: {
        id: "sub-rollback-user",
        customer: null,
        status: "canceled",
        metadata: { userId: "rollback-user" },
      },
    },
  });
  assert.equal(upgraded.duplicate, false);
  assert.equal(upgraded.handled, true);
  assert.equal(
    get<{ processing_state: string }>(`SELECT processing_state FROM subscription_events WHERE provider_event_id = 'evt_open_upgrade'`)!
      .processing_state,
    "done",
  );
  integrity();
} else if (mode === "r1-migration") {
  // Bereits vollständig ausgeführte R1-Migration: Marker v1 vorhanden, R2
  // ergänzt v2 und reklassifiziert nur legacy ohne Abschlussnachweis.
  assert.equal(markerCount(), 1);
  assert.equal(markerV2Count(), 1);
  const nullRow = get<{
    processing_state: string;
    processed_at: string | null;
    legacy_processed_at: string | null;
    reconciliation_note: string | null;
  }>(
    `SELECT processing_state, processed_at, legacy_processed_at, reconciliation_note
     FROM subscription_events WHERE id = 'r1-legacy-null'`,
  )!;
  assert.equal(nullRow.processing_state, "ambiguous");
  assert.equal(nullRow.processed_at, null);
  assert.equal(nullRow.legacy_processed_at, "2026-01-06T00:00:00.000Z", "R1- processed_at bleibt gesichert");
  assert.equal(nullRow.reconciliation_note, "legacy_without_attribution");
  const userRow = get<{ processing_state: string; processed_at: string | null; legacy_processed_at: string | null }>(
    `SELECT processing_state, processed_at, legacy_processed_at FROM subscription_events WHERE id = 'r1-legacy-user'`,
  )!;
  assert.equal(userRow.processing_state, "legacy", "zugeordnete R1-Zeile bleibt abgeschlossen");
  assert.equal(userRow.processed_at, "2026-01-06T00:01:00.000Z");
  assert.equal(userRow.legacy_processed_at, null);
  const doneRow = get<{ processing_state: string; processed_at: string | null }>(
    `SELECT processing_state, processed_at FROM subscription_events WHERE id = 'r1-done'`,
  )!;
  assert.equal(doneRow.processing_state, "done");
  assert.equal(doneRow.processed_at, "2026-01-06T00:03:00.000Z");
  const ambiguousRow = get<{ processing_state: string; processed_at: string | null }>(
    `SELECT processing_state, processed_at FROM subscription_events WHERE id = 'r1-ambiguous'`,
  )!;
  assert.equal(ambiguousRow.processing_state, "ambiguous");
  assert.equal(ambiguousRow.processed_at, null);
  const pendingRow = get<{ processing_state: string; processed_at: string | null }>(
    `SELECT processing_state, processed_at FROM subscription_events WHERE id = 'r1-pending'`,
  )!;
  assert.equal(pendingRow.processing_state, "pending", "offener R1-Vorgang bleibt sichtbar offen");
  // Recovery ohne event_created erfindet keinen Zeitstempel, sondern markiert
  // den Altbestand sichtbar zur Abstimmung.
  const { runPaymentRecovery } = await import("@/lib/payments");
  const summary = await runPaymentRecovery({ ownerPrefix: "r1-recovery", now: Date.UTC(2026, 6, 3, 12, 0, 0) });
  assert.ok(summary.ambiguous >= 2);
  const pendingAfter = get<{ processing_state: string; reconciliation_note: string | null; processed_at: string | null }>(
    `SELECT processing_state, reconciliation_note, processed_at FROM subscription_events WHERE id = 'r1-pending'`,
  )!;
  assert.equal(pendingAfter.processing_state, "ambiguous");
  assert.equal(pendingAfter.reconciliation_note, "missing_event_created");
  assert.equal(pendingAfter.processed_at, null);
  integrity();
} else if (mode === "old-code-success") {
  const row = get<{ processing_state: string; processed_at: string | null; user_id: string | null }>(
    `SELECT processing_state, processed_at, user_id FROM subscription_events WHERE id = 'legacy-success'`,
  )!;
  assert.equal(row.processing_state, "legacy");
  assert.equal(row.user_id, "legacy-user");
  assert.ok(row.processed_at, "abgeschlossener Altvorgang mit Benutzerzuordnung bleibt erledigt");
  seedUserAndSub("legacy-user");
  const replay = await applyStripeEvent({
    id: "evt_legacy_success",
    type: "invoice.paid",
    created: 1_800_000_000,
    data: { object: { id: "sub-other", customer: "cus_x", status: "canceled" } },
  });
  assert.equal(replay.duplicate, true);
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)!.c, 0);
  integrity();
} else if (mode === "old-code-abort-insert") {
  const row = get<{ processing_state: string; processed_at: string | null; user_id: string | null }>(
    `SELECT processing_state, processed_at, user_id FROM subscription_events WHERE id = 'legacy-abort-insert'`,
  )!;
  assert.equal(row.processing_state, "ambiguous");
  assert.equal(row.processed_at, null);
  assert.equal(row.user_id, null, "Zuordnung wird nicht erfunden");
  seedUserAndSub("abort-user");
  run(`UPDATE subscriptions SET status = 'active' WHERE user_id = 'abort-user'`);
  const replay = await applyStripeEvent({
    id: "evt_legacy_abort_insert",
    type: "customer.subscription.updated",
    created: 1_800_000_000,
    data: {
      object: {
        id: "sub-abort-user",
        customer: "cus_abort",
        status: "canceled",
        metadata: { userId: "abort-user" },
      },
    },
  });
  assert.equal(replay.handled, false);
  assert.equal((replay as { reason?: string }).reason, "ambiguous");
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'abort-user'`)!.status,
    "active",
    "abgebrochener Altvorgang wird nicht automatisch angewendet",
  );
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)!.c, 0);
  integrity();
} else if (mode === "old-code-abort-effect") {
  seedUserAndSub("effect-user");
  run(`UPDATE subscriptions SET status = 'past_due' WHERE user_id = 'effect-user'`);
  const row = get<{ processing_state: string; processed_at: string | null }>(
    `SELECT processing_state, processed_at FROM subscription_events WHERE id = 'legacy-abort-effect'`,
  )!;
  assert.equal(row.processing_state, "ambiguous");
  assert.equal(row.processed_at, null);
  const replay = await applyStripeEvent({
    id: "evt_legacy_abort_effect",
    type: "invoice.paid",
    created: 1_800_000_000,
    data: {
      object: {
        id: "sub-effect-user",
        customer: "cus_effect",
        status: "active",
        metadata: { userId: "effect-user" },
      },
    },
  });
  assert.equal(replay.handled, false);
  assert.equal((replay as { reason?: string }).reason, "ambiguous");
  assert.equal(
    get<{ status: string }>(`SELECT status FROM subscriptions WHERE user_id = 'effect-user'`)!.status,
    "past_due",
    "bereits erfolgte Fachänderung bleibt erhalten und wird nicht doppelt angewendet",
  );
  integrity();
} else if (mode === "old-code-mail-effect") {
  const abort = get<{ processing_state: string; processed_at: string | null }>(
    `SELECT processing_state, processed_at FROM subscription_events WHERE id = 'legacy-mail-abort'`,
  )!;
  assert.equal(abort.processing_state, "ambiguous");
  assert.equal(abort.processed_at, null);
  const marker = get<{ processing_state: string; processed_at: string | null; user_id: string | null }>(
    `SELECT processing_state, processed_at, user_id FROM subscription_events WHERE id = 'legacy-mail-marker'`,
  )!;
  assert.equal(marker.processing_state, "legacy", "vorhandene Mailwirkung bleibt abgeschlossen");
  assert.ok(marker.processed_at);
  assert.equal(marker.user_id, "legacy-user");
  seedUserAndSub("mail-user");
  const replay = await applyStripeEvent({
    id: "evt_legacy_mail_abort",
    type: "invoice.payment_failed",
    created: 1_800_000_000,
    data: { object: { id: "sub-mail-user", customer: "cus_x", status: "past_due" } },
  });
  assert.equal(replay.handled, false);
  assert.equal((replay as { reason?: string }).reason, "ambiguous");
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)!.c, 0, "keine doppelte Mail");
  integrity();
} else if (mode === "rollback-reopen") {
  // Nach dem Rollback-Zustand startet R2 erneut: der abgebrochene Altcode-Insert
  // ohne Zuordnung wird sichtbar mehrdeutig; der erfolgreiche bleibt legacy.
  assert.equal(markerCount(), 1);
  assert.equal(markerV2Count(), 1);
  const aborted = get<{ processing_state: string; processed_at: string | null; reconciliation_note: string | null }>(
    `SELECT processing_state, processed_at, reconciliation_note FROM subscription_events WHERE id = 'old-code-abort'`,
  )!;
  assert.equal(aborted.processing_state, "ambiguous");
  assert.equal(aborted.processed_at, null);
  assert.equal(aborted.reconciliation_note, "legacy_without_attribution");
  const success = get<{ processing_state: string; processed_at: string | null; user_id: string | null }>(
    `SELECT processing_state, processed_at, user_id FROM subscription_events WHERE id = 'old-code-evt'`,
  )!;
  assert.equal(success.processing_state, "legacy");
  assert.equal(success.user_id, "rollback-user");
  assert.equal(success.processed_at, null, "Altcode schreibt kein processed_at; Zuordnung ist Abschlussnachweis");
  const done = get<{ processing_state: string }>(
    `SELECT processing_state FROM subscription_events WHERE provider_event_id = 'evt_open_upgrade'`,
  )!;
  assert.equal(done.processing_state, "done");
  integrity();
} else if (mode === "checkout-upgrade") {
  // WP-01 R5: Altstand (ohne checkout_attempts) wurde in prepare() angelegt;
  // der Start hat Tabelle, Indizes und FK-Anbindung additiv ergänzt.
  const cols = all<{ name: string }>(`PRAGMA table_info(checkout_attempts)`).map((r) => r.name);
  for (const name of [
    "id",
    "user_id",
    "provider",
    "interval",
    "price_id",
    "coupon_id",
    "email",
    "locale",
    "consent_accepted_at",
    "consent_version",
    "idempotency_key",
    "status",
    "provider_session_id",
    "provider_session_url",
    "claim_owner",
    "claim_expires_at",
    "subscription_state_version",
    "expires_at",
    "created_at",
    "updated_at",
    "closed_at",
    "close_reason",
    "expiry_attempts",
    "last_error",
    ...R5_CHECKOUT_COLUMNS,
  ]) {
    assert.ok(cols.includes(name), `Spalte checkout_attempts.${name} muss existieren`);
  }
  const indexes = all<{ name: string }>(`PRAGMA index_list(checkout_attempts)`).map((r) => r.name);
  for (const name of [
    "idx_checkout_attempt_active",
    "idx_checkout_attempt_status",
    "idx_checkout_attempt_session",
    "idx_checkout_attempt_recovery",
  ]) {
    assert.ok(indexes.includes(name), `Index ${name} muss existieren`);
  }
  const fkRows = all<{ table: string; from: string; on_delete: string }>(
    `PRAGMA foreign_key_list(checkout_attempts)`,
  );
  assert.equal(fkRows.length, 1, "genau eine FK-Anbindung an users");
  assert.equal(fkRows[0].table, "users");
  assert.equal(fkRows[0].from, "user_id");
  assert.equal(fkRows[0].on_delete, "CASCADE");

  const now = Date.now();
  seedUserWithSubscriptionStatus("attempt-valid-user", "none");
  seedUserWithSubscriptionStatus("attempt-expired-user", "none");
  seedUserWithSubscriptionStatus("attempt-changed-user", "none");
  insertAttempt({
    id: "att-valid",
    userId: "attempt-valid-user",
    status: "ready",
    sessionId: "cs_valid",
    expiresAt: new Date(now + 3_600_000).toISOString(),
    createdAt: new Date(now - 3000).toISOString(),
  });
  insertAttempt({
    id: "att-expired",
    userId: "attempt-expired-user",
    status: "ready",
    sessionId: "cs_expired",
    expiresAt: new Date(now - 1000).toISOString(),
    createdAt: new Date(now - 2000).toISOString(),
  });
  insertAttempt({
    id: "att-changed",
    userId: "attempt-changed-user",
    status: "ready",
    sessionId: "cs_changed",
    expiresAt: new Date(now + 3_600_000).toISOString(),
    createdAt: new Date(now - 1000).toISOString(),
  });

  // Partieller Unique-Index: pro Konto genau ein aktiver Vorgang.
  assert.throws(
    () =>
      insertAttempt({
        id: "att-valid-duplicate",
        userId: "attempt-valid-user",
        status: "ready",
        sessionId: "cs_duplicate",
        expiresAt: new Date(now + 3_600_000).toISOString(),
      }),
    /UNIQUE|constraint/i,
    "zweiter aktiver Vorgang desselben Kontos muss scheitern",
  );
  // FK: Vorgang ohne existierendes Konto wird abgewiesen.
  assert.throws(
    () =>
      insertAttempt({
        id: "att-missing-user",
        userId: "missing-user",
        status: "ready",
        sessionId: "cs_missing",
        expiresAt: new Date(now + 3_600_000).toISOString(),
      }),
    /FOREIGN KEY|constraint/i,
    "FK-Verletzung muss abgewiesen werden",
  );
  assert.equal(markerCount(), 1);
  assert.equal(markerV2Count(), 1);
  const openCount = get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM checkout_attempts WHERE status IN ('creating', 'ready', 'expiring')`,
  )!.c;
  assert.equal(openCount, 3);
  integrity();
} else if (mode === "checkout-rollback") {
  // Rückfall auf den Altstand: dessen Code kennt weder checkout_attempts noch
  // state_version. Er ändert ein Abo (Aktivierung) ohne Versionserhöhung und
  // schreibt ein LegacY-Ereignis; die Tabelle bleibt unangetastet erhalten.
  assert.equal(
    get<{ status: string }>(`SELECT status FROM checkout_attempts WHERE id = 'att-valid'`)!.status,
    "ready",
  );
  assert.equal(
    get<{ status: string }>(`SELECT status FROM checkout_attempts WHERE id = 'att-expired'`)!.status,
    "expiring",
    "Start unter R5 hat den abgelaufenen Vorgang bereits vorgemerkt",
  );
  run(`UPDATE subscriptions SET status = 'active', provider = 'stripe' WHERE user_id = 'attempt-changed-user'`);
  run(
    `INSERT INTO subscription_events (id, user_id, provider, event_type, provider_event_id, payload, created_at)
     VALUES ('legacy-r5-rollback', 'attempt-changed-user', 'stripe', 'customer.subscription.updated',
             'evt_legacy_r5_rollback', '{}', ?)`,
    nowIso(),
  );
  assert.equal(
    get<{ state_version: number }>(`SELECT state_version FROM subscriptions WHERE user_id = 'attempt-changed-user'`)!
      .state_version,
    0,
    "Altcode erhöht state_version nicht",
  );
  assert.equal(
    get<{ c: number }>(`SELECT COUNT(*) AS c FROM checkout_attempts`)!.c,
    3,
    "Altcode löscht keine Vorgänge und legt keine an",
  );
  assert.equal(markerCount(), 1);
  assert.equal(markerV2Count(), 1);
  integrity();
} else if (mode === "checkout-reopen") {
  // Wiederupgrade: der Start gleicht offene Vorgänge explizit mit dem
  // inzwischen vom Altcode geänderten Abo ab. Gültige bleiben erhalten.
  const valid = get<{ status: string; close_reason: string | null; provider_session_id: string | null }>(
    `SELECT status, close_reason, provider_session_id FROM checkout_attempts WHERE id = 'att-valid'`,
  )!;
  assert.equal(valid.status, "ready", "gültiger Vorgang überlebt Neustart und Rückfall");
  assert.equal(valid.close_reason, null);
  assert.equal(valid.provider_session_id, "cs_valid");
  const expired = get<{ status: string; close_reason: string | null }>(
    `SELECT status, close_reason FROM checkout_attempts WHERE id = 'att-expired'`,
  )!;
  assert.equal(expired.status, "expiring");
  assert.equal(expired.close_reason, "ttl_elapsed");
  const changed = get<{ status: string; close_reason: string | null }>(
    `SELECT status, close_reason FROM checkout_attempts WHERE id = 'att-changed'`,
  )!;
  assert.equal(changed.status, "expiring", "durch Altcode-Aktivierung überholter Vorgang wird beendet");
  assert.equal(changed.close_reason, "subscription_changed");
  assert.equal(markerCount(), 1, "wiederholter Start legt keinen zweiten Marker an");
  assert.equal(markerV2Count(), 1);

  // Recovery beendet die beiden vorgemerkten Sitzungen über den Anbieter und
  // lässt den gültigen Vorgang unberührt. Danach ist ein neuer Versuch für
  // das Konto mit abgelaufenem Vorgang sofort legitim.
  const { createWebCheckout, runPaymentRecovery } = await import("@/lib/payments");
  const originalFetch = globalThis.fetch;
  const expiries: string[] = [];
  const creates: Array<{ key: string; body: string }> = [];
  const sessionsByKey = new Map<string, string>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/v1/checkout/sessions") && init?.method === "POST") {
      const key = new Headers(init.headers).get("idempotency-key") ?? "";
      creates.push({ key, body: String(init.body ?? "") });
      let id = sessionsByKey.get(key);
      if (!id) {
        id = `cs_new_${sessionsByKey.size + 1}`;
        sessionsByKey.set(key, id);
      }
      return new Response(JSON.stringify({ id, url: `https://checkout.test/${id}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/v1/checkout/sessions/") && url.endsWith("/expire")) {
      const id = decodeURIComponent(url.split("/v1/checkout/sessions/")[1].split("/expire")[0]);
      expiries.push(id);
      return new Response(JSON.stringify({ id, status: "expired" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unerwarteter externer Aufruf im Migrationsfall: ${url}`);
  }) as typeof fetch;
  try {
    const summary = await runPaymentRecovery({ now: Date.now() });
    assert.equal(summary.checkoutAttemptsClosed, 2, "beide vorgemerkten Vorgänge bestätigt beendet");
    assert.equal(summary.checkoutAttemptsExpiryFailed, 0);
    assert.equal(summary.openCheckoutAttempts, 1, "gültiger Vorgang bleibt offen");
    assert.deepEqual(expiries.sort(), ["cs_changed", "cs_expired"], "cs_valid wird nicht beendet");
    assert.equal(
      get<{ status: string }>(`SELECT status FROM checkout_attempts WHERE id = 'att-valid'`)!.status,
      "ready",
    );
    assert.equal(
      get<{ status: string; close_reason: string | null }>(
        `SELECT status, close_reason FROM checkout_attempts WHERE id = 'att-expired'`,
      )!.status,
      "expired",
    );
    assert.equal(
      get<{ status: string }>(`SELECT status FROM checkout_attempts WHERE id = 'att-changed'`)!.status,
      "superseded",
    );

    const resumed = await createWebCheckout({
      userId: "attempt-expired-user",
      email: "attempt-expired-user@example.test",
      locale: "de",
      now: Date.now(),
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.ok && resumed.sessionId, "cs_new_1");
    assert.equal(creates.length, 1, "genau ein neuer Anbieteraufruf für das freie Konto");
    assert.match(creates[0].key, /^checkout-attempt-/);
    assert.notEqual(creates[0].key, "checkout-attempt-att-expired");
    const fresh = get<{ status: string; id: string; idempotency_key: string }>(
      `SELECT status, id, idempotency_key FROM checkout_attempts
       WHERE user_id = 'attempt-expired-user' AND status IN ('creating', 'ready', 'expiring')`,
    )!;
    assert.equal(fresh.status, "ready");
    assert.notEqual(fresh.id, "att-expired");
    assert.equal(fresh.idempotency_key, creates[0].key);
  } finally {
    globalThis.fetch = originalFetch;
  }
  integrity();
} else if (mode === "r5-checkout-upgrade") {
  // Upgrade von echtem R5-Schema mit offenen Vorgängen auf R6.
  const cols = all<{ name: string }>(`PRAGMA table_info(checkout_attempts)`).map((r) => r.name);
  for (const name of R5_CHECKOUT_COLUMNS) {
    assert.ok(cols.includes(name), `R5->R6: Spalte checkout_attempts.${name} muss existieren`);
  }
  const indexes = all<{ name: string }>(`PRAGMA index_list(checkout_attempts)`).map((r) => r.name);
  assert.ok(indexes.includes("idx_checkout_attempt_recovery"), "Recovery-Index muss existieren");
  assert.equal(markerCount(), 1);
  assert.equal(markerV2Count(), 1);

  const silent = get<{ status: string; provider_result_unknown: number; provider_attempts: number }>(
    `SELECT status, provider_result_unknown, provider_attempts FROM checkout_attempts WHERE id = 'att-r5-creating-silent'`,
  )!;
  assert.equal(silent.status, "creating");
  assert.equal(silent.provider_result_unknown, 1, "offener R5-Vorgang ohne Sitzung wird als unbekannt markiert");
  assert.equal(silent.provider_attempts, 1, "offener R5-Vorgang gilt als versucht");
  const http503 = get<{ provider_result_unknown: number; provider_attempts: number; last_error: string | null }>(
    `SELECT provider_result_unknown, provider_attempts, last_error FROM checkout_attempts WHERE id = 'att-r5-creating-503'`,
  )!;
  assert.equal(http503.provider_result_unknown, 1);
  assert.equal(http503.provider_attempts, 1);
  assert.equal(http503.last_error, "HTTP 503 simulated");
  const expiringFailed = get<{ status: string; expiry_attempts: number; last_error: string | null; provider_session_id: string | null; next_attempt_at: string | null }>(
    `SELECT status, expiry_attempts, last_error, provider_session_id, next_attempt_at FROM checkout_attempts WHERE id = 'att-r5-expiring-failed'`,
  )!;
  assert.equal(expiringFailed.status, "expiring");
  assert.equal(expiringFailed.expiry_attempts, 2, "R5-Fehlversuche bleiben erhalten");
  assert.equal(expiringFailed.last_error, "expire_failed");
  assert.equal(expiringFailed.provider_session_id, "cs_r5_expiring");
  assert.equal(expiringFailed.next_attempt_at, null, "R5-Fälligkeit gilt als sofort fällig");
  const expiringUnknown = get<{ provider_result_unknown: number; provider_attempts: number; expiry_attempts: number }>(
    `SELECT provider_result_unknown, provider_attempts, expiry_attempts FROM checkout_attempts WHERE id = 'att-r5-expiring-unknown'`,
  )!;
  assert.equal(expiringUnknown.provider_result_unknown, 1);
  assert.equal(expiringUnknown.provider_attempts, 1);
  assert.equal(expiringUnknown.expiry_attempts, 1);
  const failedHistorical = get<{ status: string; close_reason: string | null; provider_result_unknown: number; provider_attempts: number }>(
    `SELECT status, close_reason, provider_result_unknown, provider_attempts FROM checkout_attempts WHERE id = 'att-r5-failed-http'`,
  )!;
  assert.equal(failedHistorical.status, "failed");
  assert.equal(failedHistorical.close_reason, "provider_error");
  assert.equal(failedHistorical.provider_result_unknown, 0, "historische R5-failed-Zeilen werden nicht automatisch reaktiviert");
  const ready = get<{ status: string; provider_session_id: string | null; provider_result_unknown: number }>(
    `SELECT status, provider_session_id, provider_result_unknown FROM checkout_attempts WHERE id = 'att-r5-ready'`,
  )!;
  assert.equal(ready.status, "ready");
  assert.equal(ready.provider_session_id, "cs_r5_ready");
  assert.equal(ready.provider_result_unknown, 0);
  integrity();

  // Bestehende R5-expiring-Vorgänge werden über denselben Schlüssel geklärt
  // und beendet; der bekannte Vorgang nutzt seine gespeicherte Sitzungs-ID.
  const { runPaymentRecovery } = await import("@/lib/payments");
  const originalFetch = globalThis.fetch;
  const creates: Array<{ key: string; body: string }> = [];
  const expiries: string[] = [];
  const sessionsByKey = new Map<string, string>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/v1/checkout/sessions") && init?.method === "POST") {
      const key = new Headers(init.headers).get("idempotency-key") ?? "";
      creates.push({ key, body: String(init.body ?? "") });
      let id = sessionsByKey.get(key);
      if (!id) {
        id = `cs_r5_retrieved_${sessionsByKey.size + 1}`;
        sessionsByKey.set(key, id);
      }
      return new Response(JSON.stringify({ id, url: `https://checkout.test/${id}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/v1/checkout/sessions/") && url.endsWith("/expire")) {
      const id = decodeURIComponent(url.split("/v1/checkout/sessions/")[1].split("/expire")[0]);
      expiries.push(id);
      return new Response(JSON.stringify({ id, status: "expired" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unerwarteter externer Aufruf im R5-Upgrade-Fall: ${url}`);
  }) as typeof fetch;
  try {
    const summary = await runPaymentRecovery({ now: Date.now(), ownerPrefix: "r5-upgrade-recovery" });
    assert.equal(summary.checkoutAttemptsClosed, 2, "beide R5-expiring-Vorgänge bestätigt beendet");
    assert.equal(summary.checkoutAttemptsExpiryFailed, 0);
    assert.equal(summary.checkoutAttemptsUnresolved, 2, "beide unbekannten creating-Vorgänge bleiben sichtbar");
    assert.equal(summary.openCheckoutAttempts, 3, "ready + zwei creating bleiben offen");
    assert.equal(creates.length, 1, "genau ein Abruf über den alten R5-Schlüssel");
    assert.equal(creates[0].key, "checkout-attempt-att-r5-expiring-unknown");
    assert.match(creates[0].body, /price_month_migration_r5/);
    assert.deepEqual(expiries.sort(), ["cs_r5_expiring", "cs_r5_retrieved_1"]);
    const resolvedUnknown = get<{ status: string; provider_session_id: string | null; provider_result_unknown: number; last_error: string | null }>(
      `SELECT status, provider_session_id, provider_result_unknown, last_error FROM checkout_attempts WHERE id = 'att-r5-expiring-unknown'`,
    )!;
    assert.equal(resolvedUnknown.status, "expired");
    assert.equal(resolvedUnknown.provider_session_id, "cs_r5_retrieved_1");
    assert.equal(resolvedUnknown.provider_result_unknown, 0);
    assert.equal(resolvedUnknown.last_error, null);
    assert.equal(
      get<{ status: string }>(`SELECT status FROM checkout_attempts WHERE id = 'att-r5-expiring-failed'`)!.status,
      "expired",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  integrity();
} else if (mode === "r5-checkout-reopen") {
  // Mehrfache Initialisierung auf derselben R5->R6-Datenbank: keine Duplikate,
  // keine Änderung an abgeschlossenen oder historischen Zeilen.
  const cols = all<{ name: string }>(`PRAGMA table_info(checkout_attempts)`).map((r) => r.name);
  for (const name of R5_CHECKOUT_COLUMNS) assert.ok(cols.includes(name), `Spalte ${name} bleibt nach erneutem Start erhalten`);
  const indexes = all<{ name: string }>(`PRAGMA index_list(checkout_attempts)`).map((r) => r.name);
  assert.equal(indexes.filter((name) => name === "idx_checkout_attempt_recovery").length, 1, "Recovery-Index bleibt einmalig");
  assert.equal(markerCount(), 1);
  assert.equal(markerV2Count(), 1);
  const silent = get<{ provider_result_unknown: number; provider_attempts: number; status: string }>(
    `SELECT provider_result_unknown, provider_attempts, status FROM checkout_attempts WHERE id = 'att-r5-creating-silent'`,
  )!;
  assert.equal(silent.provider_result_unknown, 1);
  assert.equal(silent.provider_attempts, 1);
  assert.equal(silent.status, "creating");
  const failed = get<{ status: string; provider_result_unknown: number; provider_attempts: number }>(
    `SELECT status, provider_result_unknown, provider_attempts FROM checkout_attempts WHERE id = 'att-r5-failed-http'`,
  )!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.provider_result_unknown, 0);
  assert.equal(failed.provider_attempts, 0);
  assert.equal(get<{ status: string }>(`SELECT status FROM checkout_attempts WHERE id = 'att-r5-ready'`)!.status, "ready");
  assert.equal(get<{ status: string }>(`SELECT status FROM checkout_attempts WHERE id = 'att-r5-expiring-unknown'`)!.status, "expired");
  integrity();
} else if (mode === "r6-interrupted") {
  // Unterbrochene R6-Migration: vorhandene Teilspalten bleiben, fehlende
  // Spalten/Index werden additiv ergänzt und der Backfill läuft vollständig.
  const cols = all<{ name: string }>(`PRAGMA table_info(checkout_attempts)`).map((r) => r.name);
  for (const name of [...R5_CHECKOUT_COLUMNS, "attempt_origin"]) {
    assert.ok(cols.includes(name), `Spalte ${name} muss nach unterbrochener Migration existieren`);
  }
  const indexes = all<{ name: string }>(`PRAGMA index_list(checkout_attempts)`).map((r) => r.name);
  assert.ok(indexes.includes("idx_checkout_attempt_recovery"));
  const silent = get<{ provider_result_unknown: number; provider_attempts: number }>(
    `SELECT provider_result_unknown, provider_attempts FROM checkout_attempts WHERE id = 'att-r5-creating-silent'`,
  )!;
  assert.equal(silent.provider_result_unknown, 1);
  assert.equal(silent.provider_attempts, 1);
  assert.equal(
    get<{ expiry_attempts: number }>(`SELECT expiry_attempts FROM checkout_attempts WHERE id = 'att-r5-expiring-failed'`)!.expiry_attempts,
    2,
  );
  assert.equal(get<{ status: string }>(`SELECT status FROM checkout_attempts WHERE id = 'att-r5-failed-http'`)!.status, "failed");
  integrity();
} else if (mode === "r5-concurrent-start") {
  // Zwei Prozesse starten gleichzeitig auf einer vorhandenen R5-Datenbank.
  const cols = all<{ name: string }>(`PRAGMA table_info(checkout_attempts)`).map((r) => r.name);
  for (const name of [...R5_CHECKOUT_COLUMNS, "attempt_origin"]) {
    assert.ok(cols.includes(name), `Spalte ${name} sichtbar nach parallelem Start`);
  }
  const indexes = all<{ name: string }>(`PRAGMA index_list(checkout_attempts)`).map((r) => r.name);
  assert.equal(indexes.filter((name) => name === "idx_checkout_attempt_recovery").length, 1);
  const silent = get<{ provider_result_unknown: number; provider_attempts: number }>(
    `SELECT provider_result_unknown, provider_attempts FROM checkout_attempts WHERE id = 'att-r5-creating-silent'`,
  )!;
  assert.equal(silent.provider_result_unknown, 1);
  assert.equal(silent.provider_attempts, 1);
  integrity();
} else if (mode === "r6-roundtrip-a") {
  // R6-Datenbank mit offenen/unklaren/expiring Vorgängen; danach wird ein
  // expliziter Schema-Rückfall auf R5 simuliert (Entfernen der R6-Spalten und
  // des R6-Index) und R5-Code schreibt auf der Datenbank weiter.
  const now = Date.now();
  const cols = all<{ name: string }>(`PRAGMA table_info(checkout_attempts)`).map((r) => r.name);
  for (const name of R5_CHECKOUT_COLUMNS) assert.ok(cols.includes(name));
  seedUserWithSubscriptionStatus("rt-open", "none");
  seedUserWithSubscriptionStatus("rt-ready", "none");
  seedUserWithSubscriptionStatus("rt-expiring", "none");
  seedUserWithSubscriptionStatus("rt-old", "none");
  insertAttempt({ id: "att-r6-open", userId: "rt-open", status: "creating", sessionId: null, expiresAt: new Date(now + 3_600_000).toISOString(), createdAt: new Date(now - 600_000).toISOString() });
  insertAttempt({ id: "att-r6-ready", userId: "rt-ready", status: "ready", sessionId: "cs_rt_ready", expiresAt: new Date(now + 3_600_000).toISOString(), createdAt: new Date(now - 300_000).toISOString() });
  insertAttempt({ id: "att-r6-expiring", userId: "rt-expiring", status: "expiring", sessionId: "cs_rt_expiring", expiresAt: new Date(now - 600_000).toISOString(), createdAt: new Date(now - 1_200_000).toISOString() });
  run(`UPDATE checkout_attempts SET provider_result_unknown = 1, provider_attempts = 1, next_attempt_at = ? WHERE id = 'att-r6-open'`, new Date(now + 60_000).toISOString());
  run(`UPDATE checkout_attempts SET close_reason = 'ttl_elapsed', expiry_attempts = 1, last_error = 'expire_failed', next_attempt_at = ? WHERE id = 'att-r6-expiring'`, new Date(now + 60_000).toISOString());

  // R6/R7-Schema-Rückfall auf R5: alle additiven R6- und R7-Spalten entfernt,
  // der R6-Marker bleibt bestehen (expliziter Schema-Rückfall).
  run(`DROP INDEX idx_checkout_attempt_recovery`);
  for (const name of [...R5_CHECKOUT_COLUMNS, "attempt_origin"]) {
    run(`ALTER TABLE checkout_attempts DROP COLUMN ${name}`);
  }
  const afterDrop = all<{ name: string }>(`PRAGMA table_info(checkout_attempts)`).map((r) => r.name);
  for (const name of [...R5_CHECKOUT_COLUMNS, "attempt_origin"]) {
    assert.ok(!afterDrop.includes(name), `R5-Schema kennt ${name} nicht`);
  }
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM checkout_attempts`)!.c, 3, "R5-Rückfall erhält alle Vorgänge");

  // R5-Code führt seine Recovery aus und legt einen neuen R5-Vorgang an.
  run(`UPDATE checkout_attempts SET status = 'expired', closed_at = ?, close_reason = 'ttl_elapsed', last_error = NULL WHERE id = 'att-r6-expiring'`, new Date(now).toISOString());
  run(
    `INSERT INTO checkout_attempts
       (id, user_id, provider, interval, price_id, coupon_id, email, locale,
        consent_accepted_at, consent_version, idempotency_key, status,
        provider_session_id, provider_session_url, claim_owner, claim_expires_at,
        subscription_state_version, expires_at, created_at, updated_at, closed_at,
        close_reason, expiry_attempts, last_error)
     VALUES ('att-r5-after-rollback', 'rt-old', 'stripe', 'month', 'price_month_migration_r5', NULL,
             'rt-old@example.test', 'de', '2026-07-01T00:00:00.000Z', '2026-01',
             'checkout-attempt-att-r5-after-rollback', 'creating', NULL, NULL, NULL, NULL,
             0, ?, ?, ?, NULL, NULL, 0, 'HTTP 503 rollback')`,
    new Date(now + 3_600_000).toISOString(),
    new Date(now - 1_000).toISOString(),
    new Date(now - 1_000).toISOString(),
  );
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM checkout_attempts`)!.c, 4);
  assert.equal(get<{ status: string }>(`SELECT status FROM checkout_attempts WHERE id = 'att-r6-open'`)!.status, "creating");
  assert.equal(get<{ status: string }>(`SELECT status FROM checkout_attempts WHERE id = 'att-r6-ready'`)!.status, "ready");
  assert.equal(get<{ status: string }>(`SELECT status FROM checkout_attempts WHERE id = 'att-r6-expiring'`)!.status, "expired");
  integrity();
} else if (mode === "r6-roundtrip-b") {
  // Wiederupgrade R5 -> R6 nach Schema-Rückfall: additive Spalten/Index werden
  // wiederhergestellt, bestehende Vorgänge bleiben erhalten und offene
  // Vorgänge ohne Sitzung werden erneut konservativ als unbekannt markiert.
  const cols = all<{ name: string }>(`PRAGMA table_info(checkout_attempts)`).map((r) => r.name);
  for (const name of [...R5_CHECKOUT_COLUMNS, "attempt_origin"]) {
    assert.ok(cols.includes(name), `Spalte ${name} nach Wiederupgrade vorhanden`);
  }
  const indexes = all<{ name: string }>(`PRAGMA index_list(checkout_attempts)`).map((r) => r.name);
  assert.ok(indexes.includes("idx_checkout_attempt_recovery"));
  const oldRow = get<{ provider_result_unknown: number; provider_attempts: number }>(
    `SELECT provider_result_unknown, provider_attempts FROM checkout_attempts WHERE id = 'att-r5-after-rollback'`,
  )!;
  assert.equal(oldRow.provider_result_unknown, 1);
  assert.equal(oldRow.provider_attempts, 1);
  const open = get<{ status: string; provider_result_unknown: number; provider_attempts: number }>(
    `SELECT status, provider_result_unknown, provider_attempts FROM checkout_attempts WHERE id = 'att-r6-open'`,
  )!;
  assert.equal(open.status, "creating");
  assert.equal(open.provider_result_unknown, 1, "R6-Vorgang bleibt nach Schema-Rückfall/Wiederupgrade unbekannt");
  assert.equal(open.provider_attempts, 1);
  const ready = get<{ status: string; provider_session_id: string | null; provider_result_unknown: number; provider_attempts: number }>(
    `SELECT status, provider_session_id, provider_result_unknown, provider_attempts FROM checkout_attempts WHERE id = 'att-r6-ready'`,
  )!;
  assert.equal(ready.status, "ready");
  assert.equal(ready.provider_session_id, "cs_rt_ready");
  assert.equal(ready.provider_result_unknown, 0);
  assert.equal(ready.provider_attempts, 0);
  const expired = get<{ status: string; close_reason: string | null; last_error: string | null }>(
    `SELECT status, close_reason, last_error FROM checkout_attempts WHERE id = 'att-r6-expiring'`,
  )!;
  assert.equal(expired.status, "expired");
  assert.equal(expired.close_reason, "ttl_elapsed");
  assert.equal(expired.last_error, null);
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM checkout_attempts`)!.c, 4);
  assert.equal(markerCount(), 1);
  assert.equal(markerV2Count(), 1);
  integrity();
} else if (mode === "r7-r6-rollback-a") {
  // R6-Schema + R6-Marker bleiben erhalten; der R5-Altcode hat danach eine
  // neue offene Zeile mit Spaltendefaults geschrieben. R7 muss sie trotz
  // gesetztem Marker und vorhandener R6-Spalten als versucht/unbekannt erkennen.
  const cols = all<{ name: string }>(`PRAGMA table_info(checkout_attempts)`).map((r) => r.name);
  for (const name of [...R5_CHECKOUT_COLUMNS, "attempt_origin"]) {
    assert.ok(cols.includes(name), `R6->R7: Spalte ${name} muss existieren`);
  }
  assert.equal(markerR6Count(), 1, "R6-Marker bleibt erhalten");
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM checkout_attempts`)!.c, 7);
  const rolledBack = get<{
    status: string;
    provider_attempts: number;
    provider_result_unknown: number;
    attempt_origin: string;
    last_error: string | null;
  }>(
    `SELECT status, provider_attempts, provider_result_unknown, attempt_origin, last_error
     FROM checkout_attempts WHERE id = 'att-r5-after-rollback'`,
  )!;
  assert.equal(rolledBack.status, "creating");
  assert.equal(rolledBack.provider_attempts, 1, "Altcode-Default 0 beweist keinen unterbliebenen Aufruf");
  assert.equal(rolledBack.provider_result_unknown, 1);
  assert.equal(rolledBack.attempt_origin, "legacy");
  assert.equal(rolledBack.last_error, "HTTP 503 rollback", "Fehlertext bleibt erhalten");
  const silent = get<{ provider_attempts: number; provider_result_unknown: number; attempt_origin: string }>(
    `SELECT provider_attempts, provider_result_unknown, attempt_origin FROM checkout_attempts WHERE id = 'att-r5-creating-silent'`,
  )!;
  assert.equal(silent.provider_attempts, 1);
  assert.equal(silent.provider_result_unknown, 1);
  assert.equal(silent.attempt_origin, "legacy");
  const failed = get<{ status: string; provider_attempts: number; provider_result_unknown: number }>(
    `SELECT status, provider_attempts, provider_result_unknown FROM checkout_attempts WHERE id = 'att-r5-failed-http'`,
  )!;
  assert.equal(failed.status, "failed", "historische failed-Zeile bleibt getrennt");
  assert.equal(failed.provider_attempts, 0);
  assert.equal(failed.provider_result_unknown, 0);
  const ready = get<{ status: string; provider_session_id: string | null; provider_attempts: number; provider_result_unknown: number }>(
    `SELECT status, provider_session_id, provider_attempts, provider_result_unknown
     FROM checkout_attempts WHERE id = 'att-r5-ready'`,
  )!;
  assert.equal(ready.status, "ready");
  assert.equal(ready.provider_session_id, "cs_r5_ready");
  assert.equal(ready.provider_attempts, 0);
  assert.equal(ready.provider_result_unknown, 0);
  const expiringKnown = get<{ status: string; provider_session_id: string | null; expiry_attempts: number }>(
    `SELECT status, provider_session_id, expiry_attempts FROM checkout_attempts WHERE id = 'att-r5-expiring-failed'`,
  )!;
  assert.equal(expiringKnown.status, "expiring");
  assert.equal(expiringKnown.provider_session_id, "cs_r5_expiring");
  assert.equal(expiringKnown.expiry_attempts, 2, "bestehende Ablaufversuche bleiben erhalten");
  integrity();
} else if (mode === "r7-r6-rollback-b") {
  // Wiederholter Start ist idempotent; danach schreibt der simulierte
  // R5-Altcode erneut eine offene Zeile bei weiterhin gesetztem Marker.
  assert.equal(markerR6Count(), 1);
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM checkout_attempts`)!.c, 7);
  const before = get<{ provider_attempts: number; provider_result_unknown: number }>(
    `SELECT provider_attempts, provider_result_unknown FROM checkout_attempts WHERE id = 'att-r5-after-rollback'`,
  )!;
  assert.equal(before.provider_attempts, 1);
  assert.equal(before.provider_result_unknown, 1);
  seedUserWithSubscriptionStatus("r5-after-r7-user", "none");
  const now = Date.now();
  insertAttempt({
    id: "att-r5-after-r7",
    userId: "r5-after-r7-user",
    status: "creating",
    sessionId: null,
    expiresAt: new Date(now + 3_600_000).toISOString(),
    createdAt: new Date(now - 500).toISOString(),
  });
  const fresh = get<{ status: string; provider_attempts: number; provider_result_unknown: number; attempt_origin: string }>(
    `SELECT status, provider_attempts, provider_result_unknown, attempt_origin
     FROM checkout_attempts WHERE id = 'att-r5-after-r7'`,
  )!;
  assert.equal(fresh.status, "creating");
  assert.equal(fresh.provider_attempts, 0);
  assert.equal(fresh.provider_result_unknown, 0);
  assert.equal(fresh.attempt_origin, "legacy");
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM checkout_attempts`)!.c, 8);
  integrity();
} else if (mode === "r7-r6-rollback-c") {
  // Der erneute R7-Start erkennt die neue Altcode-Zeile auch ohne neuen
  // Marker und ohne erneutes Anlegen von Spalten.
  assert.equal(markerR6Count(), 1);
  const fresh = get<{ status: string; provider_attempts: number; provider_result_unknown: number; attempt_origin: string }>(
    `SELECT status, provider_attempts, provider_result_unknown, attempt_origin
     FROM checkout_attempts WHERE id = 'att-r5-after-r7'`,
  )!;
  assert.equal(fresh.status, "creating");
  assert.equal(fresh.provider_attempts, 1);
  assert.equal(fresh.provider_result_unknown, 1);
  assert.equal(fresh.attempt_origin, "legacy");
  const old = get<{ provider_attempts: number; provider_result_unknown: number }>(
    `SELECT provider_attempts, provider_result_unknown FROM checkout_attempts WHERE id = 'att-r5-after-rollback'`,
  )!;
  assert.equal(old.provider_attempts, 1, "idempotent ohne Aufsummieren");
  assert.equal(old.provider_result_unknown, 1);
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM checkout_attempts`)!.c, 8);
  integrity();
} else if (mode === "r7-roundtrip-a") {
  // Frische R7-Datenbank; danach schreibt der R5-Altcode auf demselben
  // Schema (ohne Schemaabbau) neue Zeilen mit Spaltendefaults.
  const cols = all<{ name: string }>(`PRAGMA table_info(checkout_attempts)`).map((r) => r.name);
  for (const name of [...R5_CHECKOUT_COLUMNS, "attempt_origin"]) {
    assert.ok(cols.includes(name), `R7-Schema: Spalte ${name} muss existieren`);
  }
  assert.equal(markerR6Count(), 1);
  const now = Date.now();
  for (const userId of [
    "rt7-ready-user",
    "rt7-live-user",
    "rt7-unknown-user",
    "rt5-new-user",
    "rt5-ready-user",
    "rt5-failed-user",
  ]) {
    seedUserWithSubscriptionStatus(userId, "none");
  }
  insertR7Attempt({
    id: "att-rt7-ready",
    userId: "rt7-ready-user",
    status: "ready",
    sessionId: "cs_rt7_ready",
    expiresAt: new Date(now + 3_600_000).toISOString(),
    createdAt: new Date(now - 3000).toISOString(),
    providerAttempts: 1,
    providerUnknown: 0,
  });
  insertR7Attempt({
    id: "att-rt7-live",
    userId: "rt7-live-user",
    status: "creating",
    sessionId: null,
    expiresAt: new Date(now + 3_600_000).toISOString(),
    createdAt: new Date(now - 2000).toISOString(),
    claimOwner: "rt7-live-owner",
    claimExpiresAt: new Date(now + 60_000).toISOString(),
    providerAttempts: 0,
    providerUnknown: 0,
  });
  insertR7Attempt({
    id: "att-rt7-unknown",
    userId: "rt7-unknown-user",
    status: "creating",
    sessionId: null,
    expiresAt: new Date(now + 3_600_000).toISOString(),
    createdAt: new Date(now - 1500).toISOString(),
    providerAttempts: 1,
    providerUnknown: 1,
  });
  insertAttempt({
    id: "att-rt5-new",
    userId: "rt5-new-user",
    status: "creating",
    sessionId: null,
    expiresAt: new Date(now + 3_600_000).toISOString(),
    createdAt: new Date(now - 1000).toISOString(),
  });
  insertAttempt({
    id: "att-rt5-ready",
    userId: "rt5-ready-user",
    status: "ready",
    sessionId: "cs_rt5_ready",
    expiresAt: new Date(now + 3_600_000).toISOString(),
    createdAt: new Date(now - 900).toISOString(),
  });
  insertAttempt({
    id: "att-rt5-failed",
    userId: "rt5-failed-user",
    status: "failed",
    sessionId: null,
    expiresAt: new Date(now - 1_000).toISOString(),
    createdAt: new Date(now - 5000).toISOString(),
  });
  run(
    `UPDATE checkout_attempts
     SET closed_at = ?, close_reason = 'provider_error', last_error = 'HTTP 503 historical'
     WHERE id = 'att-rt5-failed'`,
    new Date(now - 4_000).toISOString(),
  );
  const r5New = get<{ provider_attempts: number; provider_result_unknown: number; attempt_origin: string }>(
    `SELECT provider_attempts, provider_result_unknown, attempt_origin FROM checkout_attempts WHERE id = 'att-rt5-new'`,
  )!;
  assert.equal(r5New.provider_attempts, 0);
  assert.equal(r5New.provider_result_unknown, 0);
  assert.equal(r5New.attempt_origin, "legacy");
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM checkout_attempts`)!.c, 6);
  integrity();
} else if (mode === "r7-roundtrip-b") {
  // Wiederupgrade R5 -> R7 ohne Schemaabbau: neue Altcode-Zeile wird erkannt,
  // R7-Claim und gültige Sitzungen bleiben unangetastet, Historien bleiben.
  assert.equal(markerR6Count(), 1);
  const ready = get<{ status: string; provider_session_id: string | null; provider_attempts: number; provider_result_unknown: number; attempt_origin: string }>(
    `SELECT status, provider_session_id, provider_attempts, provider_result_unknown, attempt_origin
     FROM checkout_attempts WHERE id = 'att-rt7-ready'`,
  )!;
  assert.equal(ready.status, "ready");
  assert.equal(ready.provider_session_id, "cs_rt7_ready");
  assert.equal(ready.provider_attempts, 1);
  assert.equal(ready.provider_result_unknown, 0);
  assert.equal(ready.attempt_origin, "r7");
  const live = get<{ status: string; claim_owner: string | null; claim_expires_at: string | null; provider_attempts: number; provider_result_unknown: number; attempt_origin: string }>(
    `SELECT status, claim_owner, claim_expires_at, provider_attempts, provider_result_unknown, attempt_origin
     FROM checkout_attempts WHERE id = 'att-rt7-live'`,
  )!;
  assert.equal(live.status, "creating");
  assert.equal(live.claim_owner, "rt7-live-owner", "laufender R7-Claim bleibt erhalten");
  assert.ok(live.claim_expires_at);
  assert.equal(live.provider_attempts, 0);
  assert.equal(live.provider_result_unknown, 0, "laufender R7-Claim wird nicht umgedeutet");
  assert.equal(live.attempt_origin, "r7");
  const unknown = get<{ provider_attempts: number; provider_result_unknown: number; attempt_origin: string }>(
    `SELECT provider_attempts, provider_result_unknown, attempt_origin FROM checkout_attempts WHERE id = 'att-rt7-unknown'`,
  )!;
  assert.equal(unknown.provider_attempts, 1);
  assert.equal(unknown.provider_result_unknown, 1);
  assert.equal(unknown.attempt_origin, "r7");
  const r5New = get<{ status: string; provider_attempts: number; provider_result_unknown: number; attempt_origin: string }>(
    `SELECT status, provider_attempts, provider_result_unknown, attempt_origin
     FROM checkout_attempts WHERE id = 'att-rt5-new'`,
  )!;
  assert.equal(r5New.status, "creating");
  assert.equal(r5New.provider_attempts, 1, "neue Altcode-Zeile nach Rückfall erkannt");
  assert.equal(r5New.provider_result_unknown, 1);
  assert.equal(r5New.attempt_origin, "legacy");
  const r5Ready = get<{ status: string; provider_session_id: string | null; provider_attempts: number; provider_result_unknown: number }>(
    `SELECT status, provider_session_id, provider_attempts, provider_result_unknown
     FROM checkout_attempts WHERE id = 'att-rt5-ready'`,
  )!;
  assert.equal(r5Ready.status, "ready");
  assert.equal(r5Ready.provider_session_id, "cs_rt5_ready");
  assert.equal(r5Ready.provider_attempts, 0);
  assert.equal(r5Ready.provider_result_unknown, 0);
  const failed = get<{ status: string; close_reason: string | null; provider_attempts: number; provider_result_unknown: number }>(
    `SELECT status, close_reason, provider_attempts, provider_result_unknown
     FROM checkout_attempts WHERE id = 'att-rt5-failed'`,
  )!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.close_reason, "provider_error");
  assert.equal(failed.provider_attempts, 0);
  assert.equal(failed.provider_result_unknown, 0);
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM checkout_attempts`)!.c, 6);
  integrity();
} else if (mode === "r7-roundtrip-c") {
  // Wiederholter Start auf derselben R7->R5->R7-Datenbank bleibt idempotent.
  assert.equal(markerR6Count(), 1);
  const live = get<{ claim_owner: string | null; provider_attempts: number; provider_result_unknown: number; attempt_origin: string }>(
    `SELECT claim_owner, provider_attempts, provider_result_unknown, attempt_origin
     FROM checkout_attempts WHERE id = 'att-rt7-live'`,
  )!;
  assert.equal(live.claim_owner, "rt7-live-owner");
  assert.equal(live.provider_attempts, 0);
  assert.equal(live.provider_result_unknown, 0);
  assert.equal(live.attempt_origin, "r7");
  const r5New = get<{ provider_attempts: number; provider_result_unknown: number }>(
    `SELECT provider_attempts, provider_result_unknown FROM checkout_attempts WHERE id = 'att-rt5-new'`,
  )!;
  assert.equal(r5New.provider_attempts, 1, "kein Aufsummieren bei Wiederholung");
  assert.equal(r5New.provider_result_unknown, 1);
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM checkout_attempts`)!.c, 6);
  integrity();
} else if (mode === "r7-concurrent-start") {
  // Zwei Prozesse starten parallel auf dem vorbereiteten R6+R5-Zustand; R7
  // ergänzt die Spalte und erkennt die Altcode-Zeile genau einmal konservativ.
  const cols = all<{ name: string }>(`PRAGMA table_info(checkout_attempts)`).map((r) => r.name);
  for (const name of [...R5_CHECKOUT_COLUMNS, "attempt_origin"]) {
    assert.ok(cols.includes(name), `Spalte ${name} nach parallelem R7-Upgrade sichtbar`);
  }
  assert.equal(markerR6Count(), 1);
  const rolledBack = get<{ provider_attempts: number; provider_result_unknown: number; attempt_origin: string }>(
    `SELECT provider_attempts, provider_result_unknown, attempt_origin
     FROM checkout_attempts WHERE id = 'att-r5-after-rollback'`,
  )!;
  assert.equal(rolledBack.provider_attempts, 1);
  assert.equal(rolledBack.provider_result_unknown, 1);
  assert.equal(rolledBack.attempt_origin, "legacy");
  const silent = get<{ provider_attempts: number; provider_result_unknown: number }>(
    `SELECT provider_attempts, provider_result_unknown FROM checkout_attempts WHERE id = 'att-r5-creating-silent'`,
  )!;
  assert.equal(silent.provider_attempts, 1);
  assert.equal(silent.provider_result_unknown, 1);
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM checkout_attempts`)!.c, 7);
  integrity();
} else if (mode === "concurrent-start") {
  assert.equal(markerCount(), 1);
  assert.equal(markerV2Count(), 1);
  const cols = all<{ name: string }>(`PRAGMA table_info(subscription_events)`).map((r) => r.name);
  for (const name of ["processed_at", "processing_state", "event_created", "processing_attempts", "reconciliation_note"]) {
    assert.ok(cols.includes(name), `Spalte ${name} sichtbar nach Sperre`);
  }
  const checkoutCols = all<{ name: string }>(`PRAGMA table_info(checkout_attempts)`).map((r) => r.name);
  for (const name of R5_CHECKOUT_COLUMNS) {
    assert.ok(checkoutCols.includes(name), `Spalte checkout_attempts.${name} sichtbar nach parallelem Start`);
  }
  integrity();
} else {
  throw new Error(`Unbekannter Fall: ${mode}`);
}

console.log(`  \u2713 Migration/Fallback: ${mode}`);
