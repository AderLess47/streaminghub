/**
 * Arbeiter für scripts/db-init-stress.mjs (R4/R3-04).
 *
 * Modus "init": wartet optional auf WP01_SYNC_AT und führt die echte
 * Datenbankinitialisierung aus src/lib/db.ts aus. Danach prüft er WAL,
 * foreign_keys, Marker, Tabellen/Spalten, Integrität und Fremdschlüssel.
 *
 * Modus "lock": öffnet die Datenbank direkt, hält eine Schreibsperre für
 * WP01_LOCK_MS und beendet sich sauber. Wird für kontrollierte Sperrtests
 * verwendet.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { getDb } from "@/lib/db";
import { SCHEMA_SQL } from "@/lib/schema";

const mode = process.env.WP01_STRESS_MODE ?? "init";
const databasePath = process.env.DATABASE_PATH;
if (!databasePath) throw new Error("DATABASE_PATH fehlt");

if (mode === "lock") {
  const holdMs = Number(process.env.WP01_LOCK_MS ?? "500");
  const db = new DatabaseSync(databasePath);
  db.exec("PRAGMA busy_timeout = 1000;");
  db.exec("BEGIN IMMEDIATE");
  console.log(JSON.stringify({ lock: "held", pid: process.pid, holdMs }));
  await new Promise((resolve) => setTimeout(resolve, holdMs));
  try {
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  process.exit(0);
}

const syncAt = Number(process.env.WP01_SYNC_AT ?? "");
if (Number.isFinite(syncAt) && syncAt > Date.now()) {
  while (Date.now() < syncAt) {
    // gemeinsamer Startzeitpunkt
  }
}

const startedAt = Date.now();
const db = getDb();
const durationMs = Date.now() - startedAt;

const journal = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string };
assert.equal(String(journal?.journal_mode ?? "").toLowerCase(), "wal", "WAL muss aktiv sein");
const foreignKeys = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number };
assert.equal(Number(foreignKeys?.foreign_keys), 1, "foreign_keys muss aktiv sein");

for (const marker of ["wp01_payment_events_v1", "wp01_payment_events_v2"]) {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM schema_migrations WHERE id = ?")
    .get(marker) as { c: number };
  assert.equal(row.c, 1, `Marker ${marker} muss genau einmal vorhanden sein`);
}

const tables = new Set(
  (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[]
  ).map((row) => row.name),
);
const expectedTables = [...SCHEMA_SQL.matchAll(/CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(/g)].map(
  (match) => match[1],
);
assert.ok(expectedTables.length > 10, "Tabellenliste aus SCHEMA_SQL muss vollständig sein");
for (const table of expectedTables) {
  assert.ok(tables.has(table), `Tabelle ${table} muss existieren`);
}

// Alle Basisspalten aus den CREATE TABLE-Blöcken müssen vorhanden sein.
for (const match of SCHEMA_SQL.matchAll(/CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(([\s\S]*?)\n\);/g)) {
  const table = match[1];
  const block = match[2];
  const expectedColumns = block
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[a-z_][a-z0-9_]*\s+(TEXT|INTEGER|REAL|BLOB|NUMERIC)\b/i.test(line))
    .map((line) => line.split(/\s+/)[0]);
  const actual = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name),
  );
  for (const column of expectedColumns) {
    assert.ok(actual.has(column), `Spalte ${table}.${column} muss existieren`);
  }
}

// Spalten, die ausschließlich die Migration ergänzt.
const migratedColumns: Record<string, string[]> = {
  users: ["credential_version"],
  sessions: ["auth_version"],
  devices: ["revoked_reason"],
  customer_playlists: ["customer_requested", "device_id"],
  contract_requests: ["handled_at", "handled_by"],
  subscriptions: [
    "state_version",
    "event_watermark",
    "billing_interval",
    "provider_price_id",
    "price_cents",
    "started_at",
    "canceled_at",
    "trial_started_at",
    "trial_ends_at",
    "trial_source",
    "trial_used_at",
    "trial_converted_at",
    "trial_reminder_sent_at",
    "trial_ended_at",
    "coupon_id",
    "retention_outcome",
    "retention_decided_at",
  ],
  outbox_emails: [
    "provider_id",
    "provider_status",
    "attempts",
    "last_attempt_at",
    "delivery_owner",
    "delivery_expires_at",
    "next_attempt_at",
    "dedupe_key",
    "correlation_id",
  ],
  subscription_events: [
    "processed_at",
    "processing_state",
    "claim_owner",
    "claim_expires_at",
    "event_created",
    "processing_attempts",
    "next_attempt_at",
    "last_error",
    "reconciliation_note",
    "legacy_processed_at",
  ],
};
for (const [table, columns] of Object.entries(migratedColumns)) {
  const actual = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name),
  );
  for (const column of columns) {
    assert.ok(actual.has(column), `Migrationsspalte ${table}.${column} muss existieren`);
  }
}

const integrity = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
assert.deepEqual(
  integrity.map((row) => row.integrity_check),
  ["ok"],
  "PRAGMA integrity_check muss ok sein",
);
assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [], "keine FK-Verstöße");

console.log(
  JSON.stringify({
    ok: true,
    pid: process.pid,
    durationMs,
    tables: expectedTables.length,
    markers: 2,
    integrity: "ok",
    foreignKeyViolations: 0,
  }),
);
