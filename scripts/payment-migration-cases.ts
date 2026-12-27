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

function prepare() {
  if (mode === "old-schema" || mode === "rollback") createOldSchema();
  if (mode === "partial-schema") createPartialSchema();
}

prepare();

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

if (mode === "old-schema") {
  assert.equal(markerCount(), 1);
  const rows = all<{ id: string; processing_state: string; processed_at: string | null; created_at: string }>(
    `SELECT id, processing_state, processed_at, created_at FROM subscription_events ORDER BY id`,
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.processing_state, "legacy");
    assert.equal(row.processed_at, row.created_at, "Altbestand gilt als verarbeitet");
  }
  const cols = all<{ name: string }>(`PRAGMA table_info(subscription_events)`).map((r) => r.name);
  for (const name of ["processed_at", "processing_state", "claim_owner", "claim_expires_at"]) {
    assert.ok(cols.includes(name), `Spalte ${name} muss existieren`);
  }
  const outboxCols = all<{ name: string }>(`PRAGMA table_info(outbox_emails)`).map((r) => r.name);
  assert.ok(outboxCols.includes("dedupe_key"));
  assert.ok(outboxCols.includes("correlation_id"));
  const indexes = all<{ name: string }>(`PRAGMA index_list(outbox_emails)`).map((r) => r.name);
  assert.ok(indexes.includes("idx_outbox_dedupe"));
  integrity();
} else if (mode === "repeated") {
  // Zweiter Start auf derselben Datenbank: Marker bleibt einmalig, Daten unverändert.
  assert.equal(markerCount(), 1);
  const rows = all<{ id: string; processing_state: string; processed_at: string | null; created_at: string }>(
    `SELECT id, processing_state, processed_at, created_at FROM subscription_events ORDER BY id`,
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.processing_state, "legacy");
    assert.equal(row.processed_at, row.created_at);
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
  const oldRow = get<{ processing_state: string; processed_at: string | null }>(
    `SELECT processing_state, processed_at FROM subscription_events WHERE id = 'old-code-evt'`,
  )!;
  assert.equal(oldRow.processing_state, "legacy", "Altcode-Insert erhält Default legacy");
  assert.equal(oldRow.processed_at, null);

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
} else {
  throw new Error(`Unbekannter Fall: ${mode}`);
}

console.log(`  \u2713 Migration/Fallback: ${mode}`);
