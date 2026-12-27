/**
 * SQLite access layer built on Node's built-in node:sqlite (Node >= 22.5).
 * The connection is cached on globalThis so Next.js dev re-renders and route
 * handlers reuse a single handle. Schema creation is idempotent.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { env } from "./env";
import { SCHEMA_SQL } from "./schema";

type Statement = ReturnType<DatabaseSync["prepare"]>;

type GlobalCache = typeof globalThis & {
  __streaminghubDb?: DatabaseSync;
  __streaminghubStatements?: Map<string, Statement>;
};

const globalCache = globalThis as GlobalCache;

export function getDb(): DatabaseSync {
  if (globalCache.__streaminghubDb) return globalCache.__streaminghubDb;

  const dir = path.dirname(env.databasePath);
  fs.mkdirSync(dir, { recursive: true });

  const db = new DatabaseSync(env.databasePath);
  // Set the lock wait before the initial schema/migration writes. Next.js build
  // workers can otherwise race while creating the database during prerendering.
  db.exec("PRAGMA busy_timeout = 10000;");
  db.exec(SCHEMA_SQL);
  migrate(db);

  globalCache.__streaminghubDb = db;
  globalCache.__streaminghubStatements = new Map();
  return db;
}

/** Spalten einer Tabelle; eine noch fehlende Tabelle liefert eine leere Menge. */
function tableColumns(db: DatabaseSync, table: string) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return new Set(rows.map((row) => row.name));
}

/**
 * Additive Migration: legt die Spalte nur an, wenn sie fehlt.
 * `CREATE TABLE IF NOT EXISTS` ändert bestehende Tabellen nicht, deshalb braucht
 * jede neue Spalte diesen Weg. Tabellen- und Spaltennamen sind interne
 * Konstanten, niemals Nutzereingaben.
 */
function addColumn(db: DatabaseSync, table: string, name: string, definition: string) {
  if (tableColumns(db, table).has(name)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
}

/**
 * Additive migrations for databases created before a column existed.
 * `CREATE TABLE IF NOT EXISTS` does not alter existing tables.
 */
function migrate(db: DatabaseSync) {
  const outboxAdditions: [string, string][] = [
    ["provider_id", "TEXT"],
    ["provider_status", "TEXT"],
    ["attempts", "INTEGER NOT NULL DEFAULT 0"],
    ["last_attempt_at", "TEXT"],
  ];
  for (const [name, definition] of outboxAdditions) {
    addColumn(db, "outbox_emails", name, definition);
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_outbox_provider ON outbox_emails(provider_id)");

  // Geräte: warum ein Gerät abgemeldet wurde (Trial-Ende, Abo-Ende, Aufräumen,
  // Admin oder Kunde selbst). Alte Zeilen haben keinen Grund und bleiben NULL.
  // Sicherheitsrelevante Kontozustände: Passwort, Rolle, MFA und Sperre
  // erhöhen die Version. Sitzungen speichern ihre Ausstellungsversion und
  // gelten nicht mehr, wenn der Stand nicht mehr passt.
  addColumn(db, "users", "credential_version", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "sessions", "auth_version", "INTEGER NOT NULL DEFAULT 0");

  addColumn(db, "devices", "revoked_reason", "TEXT");

  addColumn(db, "customer_playlists", "customer_requested", "INTEGER NOT NULL DEFAULT 0");
  addColumn(
    db,
    "customer_playlists",
    "device_id",
    "TEXT REFERENCES devices(id) ON DELETE CASCADE",
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_customer_playlists_device ON customer_playlists(device_id)");

  // Widerrufe und Kündigungen: „erledigt“ kam später dazu, alte Datenbanken
  // kennen die Spalten noch nicht.
  addColumn(db, "contract_requests", "handled_at", "TEXT");
  addColumn(db, "contract_requests", "handled_by", "TEXT");

  // Abo-Modell: Trial, Abrechnungsintervall und Preis sind eigene Spalten.
  // `plan`/`status` bleiben die Wahrheit für Tarif und Laufzeit, damit
  // Webhooks, Store-Pfade und Bestandsabos unverändert weiterlaufen.
  const subscriptionAdditions: [string, string][] = [
    ["billing_interval", "TEXT"],
    ["provider_price_id", "TEXT"],
    ["price_cents", "INTEGER"],
    ["started_at", "TEXT"],
    ["canceled_at", "TEXT"],
    ["trial_started_at", "TEXT"],
    ["trial_ends_at", "TEXT"],
    ["trial_source", "TEXT"],
    ["trial_used_at", "TEXT"],
    ["trial_converted_at", "TEXT"],
    ["trial_reminder_sent_at", "TEXT"],
    ["trial_ended_at", "TEXT"],
    ["coupon_id", "TEXT"],
    ["retention_outcome", "TEXT"],
    ["retention_decided_at", "TEXT"],
  ];
  for (const [name, definition] of subscriptionAdditions) {
    addColumn(db, "subscriptions", name, definition);
  }

  migratePaymentEvents(db);

  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_subscription_events_pending ON subscription_events(processed_at)",
  );
}

/**
 * Versionierte, wiederanlauffähige Migration für Zahlungsereignisse und
 * Outbox-Deduplizierung (WP-01 F06/F07).
 *
 * - Referenz-main (keine Spalte processed_at): alle vorhandenen Zeilen sind
 *   bekannter Altbestand und werden als `legacy` mit `processed_at=created_at`
 *   eingeordnet. Der Altcode hat sie bereits verarbeitet.
 * - Bereits teilweise migrierte Datenbank (processed_at vorhanden, Marker fehlt):
 *   `processed_at NOT NULL` wird `done`, `NULL` wird `ambiguous`. Mehrdeutige
 *   Zeilen werden weder automatisch verarbeitet noch gelöscht.
 * - Frische Datenbank: keine Zeilen, nur Marker setzen.
 *
 * Die DDL- und Datenänderungen laufen in einer Transaktion; der Marker wird
 * zuletzt geschrieben. Ein Abbruch an jeder Grenze hinterlässt keine
 * halbfertige Klassifikation.
 */
function migratePaymentEvents(db: DatabaseSync) {
  const markerId = "wp01_payment_events_v1";
  const hasMarker = Boolean(
    db.prepare("SELECT 1 AS present FROM schema_migrations WHERE id = ?").get(markerId),
  );
  if (hasMarker) return;

  const eventColumns = tableColumns(db, "subscription_events");
  const hadProcessedAt = eventColumns.has("processed_at");
  const hadProcessingState = eventColumns.has("processing_state");

  db.exec("BEGIN IMMEDIATE");
  try {
    if (!hadProcessedAt) {
      db.exec("ALTER TABLE subscription_events ADD COLUMN processed_at TEXT");
    }
    if (!hadProcessingState) {
      db.exec(
        "ALTER TABLE subscription_events ADD COLUMN processing_state TEXT NOT NULL DEFAULT 'legacy'",
      );
    }
    addColumn(db, "subscription_events", "claim_owner", "TEXT");
    addColumn(db, "subscription_events", "claim_expires_at", "TEXT");
    addColumn(db, "subscriptions", "event_watermark", "TEXT");
    addColumn(db, "outbox_emails", "dedupe_key", "TEXT");
    addColumn(db, "outbox_emails", "correlation_id", "TEXT");
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_subscription_events_state ON subscription_events(processing_state, claim_expires_at, processed_at)",
    );
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_dedupe ON outbox_emails(dedupe_key) WHERE dedupe_key IS NOT NULL",
    );

    if (!hadProcessedAt) {
      // Bekannter Altbestand aus dem Referenz-main: nur diese Zeilen werden
      // klassifiziert; kein pauschales UPDATE über alle NULL-Zeilen.
      db.exec(
        "UPDATE subscription_events SET processing_state = 'legacy', processed_at = COALESCE(processed_at, created_at) WHERE processing_state = 'legacy' AND processed_at IS NULL",
      );
    } else {
      // Teil-/vormigrierter Bestand: pro Zeile anhand des gespeicherten
      // Zustands klassifizieren, ohne Daten zu verändern oder zu löschen.
      db.prepare(
        "UPDATE subscription_events SET processing_state = 'done' WHERE processing_state = 'legacy' AND processed_at IS NOT NULL",
      ).run();
      db.prepare(
        "UPDATE subscription_events SET processing_state = 'ambiguous' WHERE processing_state = 'legacy' AND processed_at IS NULL",
      ).run();
    }

    db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
      markerId,
      new Date().toISOString(),
    );
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Transaktion war bereits zurückgerollt.
    }
    throw error;
  }
}

function prepare(sql: string): Statement {
  getDb();
  const cache = globalCache.__streaminghubStatements!;
  const cached = cache.get(sql);
  if (cached) return cached;
  const statement = getDb().prepare(sql);
  cache.set(sql, statement);
  return statement;
}

export function all<T = Record<string, unknown>>(
  sql: string,
  ...params: SQLInputValue[]
): T[] {
  return prepare(sql).all(...params) as T[];
}

export function get<T = Record<string, unknown>>(
  sql: string,
  ...params: SQLInputValue[]
): T | undefined {
  return prepare(sql).get(...params) as T | undefined;
}

export function run(sql: string, ...params: SQLInputValue[]) {
  return prepare(sql).run(...params);
}

/** node:sqlite has no boolean binding – normalise before writing. */
export const bit = (value: boolean | number) => (value ? 1 : 0);

let transactionDepth = 0;

export function transaction<T>(fn: () => T): T {
  const db = getDb();
  if (transactionDepth > 0) {
    const name = `sp_${transactionDepth}`;
    db.exec(`SAVEPOINT ${name}`);
    transactionDepth += 1;
    try {
      const result = fn();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw error;
    } finally {
      transactionDepth -= 1;
    }
  }
  db.exec("BEGIN IMMEDIATE");
  transactionDepth += 1;
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    transactionDepth -= 1;
  }
}

export const nowIso = () => new Date().toISOString();

export const addSeconds = (seconds: number, from = Date.now()) =>
  new Date(from + seconds * 1000).toISOString();

export const addDays = (days: number, from = Date.now()) => addSeconds(days * 86_400, from);
