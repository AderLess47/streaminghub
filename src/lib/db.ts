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

/**
 * R4/R3-04: Gebündelte, nebenläufigkeitssichere Erstinitialisierung.
 *
 * Jeder Versuch öffnet eine eigene Verbindung, setzt busy_timeout,
 * foreign_keys und WAL und führt Basis-DDL plus Migration in genau einer
 * BEGIN-IMMEDIATE-Transaktion aus. Scheitert ein Versuch an einer realen
 * Sperre (SQLite primary code 5/6), wird die Verbindung geschlossen und der
 * gesamte Versuch begrenzt wiederholt. Andere Fehler werden sofort geworfen.
 * Erst eine vollständig initialisierte Verbindung landet im Cache.
 */
const INIT_BUSY_TIMEOUT_MS = 1000;
const INIT_MAX_ATTEMPTS = 6;
const INIT_BACKOFF_BASE_MS = 50;
const INIT_BACKOFF_MAX_MS = 400;

class RetryableInitError extends Error {
  readonly code = "ERR_SQLITE_ERROR";
  readonly errcode = 5;
}

function isRetryableInitError(error: unknown): boolean {
  if (error instanceof RetryableInitError) return true;
  const candidate = error as { code?: string; errcode?: number } | null;
  if (!candidate || candidate.code !== "ERR_SQLITE_ERROR" || typeof candidate.errcode !== "number") {
    return false;
  }
  // Primärer SQLite-Fehlercode in den unteren 8 Bit (BUSY=5, LOCKED=6).
  const primary = candidate.errcode & 0xff;
  return primary === 5 || primary === 6;
}

function initRetryDelayMs(attempt: number): number {
  const base = Math.min(INIT_BACKOFF_BASE_MS * 2 ** (attempt - 1), INIT_BACKOFF_MAX_MS);
  return base + Math.floor(Math.random() * 25);
}

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function initializeDatabase(): DatabaseSync {
  let lastError: unknown;
  for (let attempt = 1; attempt <= INIT_MAX_ATTEMPTS; attempt++) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(env.databasePath);
      db.exec(`PRAGMA busy_timeout = ${INIT_BUSY_TIMEOUT_MS};`);
      db.exec("PRAGMA foreign_keys = ON;");
      // WAL ist persistent, muss aber vor der Transaktion gesetzt und geprüft
      // werden. Eine parallele Umstellung kann vorübergehend "delete" oder
      // BUSY liefern; beides wird als Sperrversuch behandelt und wiederholt.
      db.exec("PRAGMA journal_mode = WAL;");
      const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
      if (String(mode?.journal_mode ?? "").toLowerCase() !== "wal") {
        throw new RetryableInitError(`WAL nicht aktiv (${String(mode?.journal_mode)})`);
      }
      const fk = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
      if (Number(fk?.foreign_keys) !== 1) {
        throw new RetryableInitError("foreign_keys nicht aktiv");
      }

      db.exec("BEGIN IMMEDIATE");
      try {
        // Idempotente Basis-DDL und alle Spalten-/Marker-/Datenmigrationen
        // laufen unter derselben Schreibsperre. Ein wartender Prozess liest
        // Marker erst NACH BEGIN IMMEDIATE und sieht keinen halben Stand.
        db.exec(SCHEMA_SQL);
        migrateLocked(db);
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Transaktion war bereits zurückgerollt.
        }
        throw error;
      }
      return db;
    } catch (error) {
      if (db) {
        try {
          db.close();
        } catch {
          // Verbindung bereits geschlossen.
        }
      }
      lastError = error;
      if (!isRetryableInitError(error)) throw error;
      if (attempt >= INIT_MAX_ATTEMPTS) {
        throw new Error(
          `Datenbankinitialisierung nach ${INIT_MAX_ATTEMPTS} Versuchen wegen anhaltender Sperre fehlgeschlagen: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { cause: error },
        );
      }
      const delay = initRetryDelayMs(attempt);
      if (process.env.WP01_DB_INIT_TRACE === "1") {
        console.error(
          `[db-init] Versuch ${attempt}/${INIT_MAX_ATTEMPTS} fehlgeschlagen (${
            error instanceof Error ? error.message : String(error)
          }); Wiederholung in ${delay} ms`,
        );
      }
      sleepSync(delay);
    }
  }
  throw lastError;
}

export function getDb(): DatabaseSync {
  if (globalCache.__streaminghubDb) return globalCache.__streaminghubDb;

  const dir = path.dirname(env.databasePath);
  fs.mkdirSync(dir, { recursive: true });

  const db = initializeDatabase();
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
 * Läuft ausschließlich innerhalb der Initialisierungstransaktion.
 */
function migrateLocked(db: DatabaseSync) {
  const outboxAdditions: [string, string][] = [
    ["provider_id", "TEXT"],
    ["provider_status", "TEXT"],
    ["attempts", "INTEGER NOT NULL DEFAULT 0"],
    ["last_attempt_at", "TEXT"],
    ["delivery_owner", "TEXT"],
    ["delivery_expires_at", "TEXT"],
    ["next_attempt_at", "TEXT"],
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
    ["state_version", "INTEGER NOT NULL DEFAULT 0"],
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
    ["provider_receipt_id", "TEXT"],
  ];
  for (const [name, definition] of subscriptionAdditions) {
    addColumn(db, "subscriptions", name, definition);
  }
  // WP03-02: additive Belegbindung; Altbestände ohne eindeutige Bindung
  // bleiben unverändert NULL und werden nicht still repariert.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_subscriptions_receipt ON subscriptions(provider, provider_receipt_id)",
  );

  migratePaymentEventsLocked(db);

  // WP-01 R6: Additive Spalten für unbekannte Anbieterergebnisse, getrennte
  // Ablauf-Lease sowie faire, begrenzte Checkout-Recovery (R5-01/R5-02).
  const r6CheckoutColumns = [
    "provider_result_unknown",
    "provider_attempts",
    "expiry_claim_owner",
    "expiry_claim_expires_at",
    "next_attempt_at",
    "auto_retry_exhausted",
  ];
  const checkoutColumnsBefore = tableColumns(db, "checkout_attempts");
  const r6CheckoutColumnsAdded = r6CheckoutColumns.some((name) => !checkoutColumnsBefore.has(name));
  addColumn(db, "checkout_attempts", "provider_result_unknown", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "checkout_attempts", "provider_attempts", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "checkout_attempts", "expiry_claim_owner", "TEXT");
  addColumn(db, "checkout_attempts", "expiry_claim_expires_at", "TEXT");
  addColumn(db, "checkout_attempts", "next_attempt_at", "TEXT");
  addColumn(db, "checkout_attempts", "auto_retry_exhausted", "INTEGER NOT NULL DEFAULT 0");
  // WP-01 R7: Additive Herkunftsspalte. Bestehende R5-/R6-Zeilen erhalten
  // den Default 'legacy'; nur R7-Nachfolger schreiben ausdrücklich 'r7'.
  addColumn(db, "checkout_attempts", "attempt_origin", "TEXT NOT NULL DEFAULT 'legacy'");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_checkout_attempt_recovery ON checkout_attempts(status, next_attempt_at, expiry_claim_expires_at, created_at)",
  );
  // Upgrade von R5 bzw. Wiederupgrade nach Schema-Rückfall: Jeder offene
  // Vorgang ohne Sitzungs-ID kann trotz HTTP-Fehler, Antwortverlust oder
  // Prozessabbruch eine Sitzung erzeugt haben. Er wird deshalb als versucht
  // und unbekannt markiert und weiter mit demselben Schlüssel geklärt; er
  // verschwindet nicht still als failed und wird nicht fälschlich als nie an
  // den Anbieter gesendet abgeschlossen. Der Marker verhindert, dass normale
  // R6-Neustarts bereits laufende neue Vorgänge nachträglich umdeuten.
  const r6CheckoutMarker = "wp01_checkout_recovery_v1";
  const r6CheckoutMarkerApplied = Boolean(
    db.prepare("SELECT 1 AS present FROM schema_migrations WHERE id = ?").get(r6CheckoutMarker),
  );
  if (!r6CheckoutMarkerApplied || r6CheckoutColumnsAdded) {
    db.exec(
      `UPDATE checkout_attempts
       SET provider_attempts = 1
       WHERE provider_attempts = 0
         AND provider_session_id IS NULL
         AND status IN ('creating', 'expiring')`,
    );
    db.exec(
      `UPDATE checkout_attempts
       SET provider_result_unknown = 1
       WHERE provider_session_id IS NULL
         AND status IN ('creating', 'expiring')`,
    );
    db.prepare("INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
      r6CheckoutMarker,
      new Date().toISOString(),
    );
  }

  // WP-01 R7/R6-02: Auch nach gesetztem Marker können neue offene Altcode-
  // Zeilen entstehen (R6 -> R5 -> R7 oder R7 -> R5 -> R7 ohne Schemaabbau).
  // Deren provider_attempts=0 stammt aus Spaltendefaults und beweist keinen
  // unterbliebenen Anbieteraufruf. Deshalb läuft diese konservative Erkennung
  // bei JEDEM Start, unabhängig vom Marker, idempotent und ohne laufende
  // Claims oder gültige Sitzungen anzutasten. R7-Zeilen sind über
  // attempt_origin='r7' ausgenommen; live gehaltene Claims werden nicht
  // umgedeutet.
  const r7Now = new Date().toISOString();
  db.prepare(
    `UPDATE checkout_attempts
     SET provider_attempts = CASE WHEN provider_attempts = 0 THEN 1 ELSE provider_attempts END,
         provider_result_unknown = 1
     WHERE attempt_origin <> 'r7'
       AND provider_session_id IS NULL
       AND status IN ('creating', 'expiring')
       AND (provider_attempts = 0 OR provider_result_unknown = 0)
       AND NOT (claim_owner IS NOT NULL AND claim_expires_at IS NOT NULL AND claim_expires_at > ?)
       AND NOT (expiry_claim_owner IS NOT NULL AND expiry_claim_expires_at IS NOT NULL AND expiry_claim_expires_at > ?)`,
  ).run(r7Now, r7Now);

  // WP-01 R5: Offene Checkout-Vorgänge beim Start abgleichen. Ein noch
  // gültiger Vorgang mit unverändertem Abo bleibt erhalten (Neustart setzt
  // ihn fort). Abgelaufene Vorgänge und Vorgänge, deren Abo sich ohne sie
  // geändert hat (Webhook, Admin, Trial, Rollback/Altcode), werden sichtbar
  // zur Anbieter-Ablaufbestätigung markiert und blockieren keine stillen
  // Zweitzahlungen. Die eigentliche Anbieterabfrage erfolgt asynchron beim
  // nächsten Checkout oder im Wiederanlauf.
  reconcileCheckoutAttemptsLocked(db);

  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_subscription_events_pending ON subscription_events(processed_at)",
  );
}

/**
 * Versionierte, wiederanlauffähige Migration für Zahlungsereignisse und
 * Outbox-Deduplizierung (WP-01 F06/F07, R2 R1-02).
 *
 * Der Altcode (Referenz-main, Commit 0dda972) schrieb die Ereigniszeile zuerst
 * mit `user_id = NULL`, änderte danach das Abonnement und setzte `user_id` als
 * letzte Handlung. Eine vorhandene Ereignis-ID oder ein von R1 automatisch
 * gesetztes `processed_at` ist daher kein Abschlussnachweis:
 *
 * - Altbestand ohne `processed_at` (Referenz-main) bzw. eine bereits komplett
 *   ausgeführte R1-Migration: Zeilen mit `user_id IS NOT NULL` sind durch den
 *   Altcode abgeschlossen und bleiben `legacy` (bzw. erhalten ihr echtes
 *   `processed_at`). Zeilen mit `user_id IS NULL` sind mehrdeutig (Abbruch nach
 *   Insert, Abbruch nach Fachänderung, fehlende Benutzerzuordnung oder
 *   ignorierter Typ). Sie werden `ambiguous`, behalten ihre Daten und verlieren
 *   nur das automatisch gesetzte `processed_at` (gesichert in
 *   `legacy_processed_at`).
 * - Teilweise migrierte Datenbank ohne R1-Marker: `processed_at NOT NULL` wird
 *   wie bisher `done`, `NULL` wird `ambiguous`; anschließend greift dieselbe
 *   Reklassifikation für `legacy`-Zeilen ohne Zuordnung.
 * - Frische Datenbank: keine Zeilen, nur Marker setzen.
 *
 * Jeder Start führt zusätzlich `reconcileLegacyPaymentEventsLocked` aus, damit
 * auch Ereignisse, die während eines Code-Rollbacks vom Altcode geschrieben
 * wurden, beim nächsten R2-Start sichtbar mehrdeutig bleiben und nicht als
 * erledigt unterdrückt werden. Es werden nie Zeilen gelöscht oder pauschal
 * auf NULL gesetzt; eng begrenzte UPDATEs treffen nur nachweislich
 * mehrdeutige `legacy`-Zeilen.
 */
const PAYMENT_EVENTS_MARKER_V1 = "wp01_payment_events_v1";
const PAYMENT_EVENTS_MARKER_V2 = "wp01_payment_events_v2";

function migratePaymentEventsLocked(db: DatabaseSync) {
  const markerV2 = Boolean(
    db.prepare("SELECT 1 AS present FROM schema_migrations WHERE id = ?").get(PAYMENT_EVENTS_MARKER_V2),
  );
  const markerV1 = Boolean(
    db.prepare("SELECT 1 AS present FROM schema_migrations WHERE id = ?").get(PAYMENT_EVENTS_MARKER_V1),
  );

  // Spalten müssen vor jeder Klassifikation existieren; die Entscheidung,
  // welche Spalten ursprünglich fehlten, wird INNERHALB der Schreibsperre
  // getroffen (siehe migrate()).
  const eventColumns = tableColumns(db, "subscription_events");
  const hadProcessedAt = eventColumns.has("processed_at");
  const hadProcessingState = eventColumns.has("processing_state");

  if (!eventColumns.has("processed_at")) {
    db.exec("ALTER TABLE subscription_events ADD COLUMN processed_at TEXT");
  }
  if (!eventColumns.has("processing_state")) {
    db.exec(
      "ALTER TABLE subscription_events ADD COLUMN processing_state TEXT NOT NULL DEFAULT 'legacy'",
    );
  }
  addColumn(db, "subscription_events", "claim_owner", "TEXT");
  addColumn(db, "subscription_events", "claim_expires_at", "TEXT");
  addColumn(db, "subscription_events", "event_created", "TEXT");
  addColumn(db, "subscription_events", "processing_attempts", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "subscription_events", "next_attempt_at", "TEXT");
  addColumn(db, "subscription_events", "last_error", "TEXT");
  addColumn(db, "subscription_events", "reconciliation_note", "TEXT");
  addColumn(db, "subscription_events", "legacy_processed_at", "TEXT");
  addColumn(db, "subscriptions", "state_version", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "subscriptions", "event_watermark", "TEXT");
  addColumn(db, "outbox_emails", "dedupe_key", "TEXT");
  addColumn(db, "outbox_emails", "correlation_id", "TEXT");
  addColumn(db, "outbox_emails", "delivery_owner", "TEXT");
  addColumn(db, "outbox_emails", "delivery_expires_at", "TEXT");
  addColumn(db, "outbox_emails", "next_attempt_at", "TEXT");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_subscription_events_state ON subscription_events(processing_state, claim_expires_at, processed_at)",
  );
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_dedupe ON outbox_emails(dedupe_key) WHERE dedupe_key IS NOT NULL",
  );

  if (!markerV2) {
    if (!hadProcessedAt) {
      // Referenz-main (vor R1) oder Erststart auf einer alten Datenbank.
      // Abschlussnachweis ist ausschließlich die vom Altcode zuletzt gesetzte
      // Benutzerzuordnung; kein pauschales UPDATE über alle NULL-Zeilen.
      db.prepare(
        `UPDATE subscription_events
         SET processed_at = COALESCE(processed_at, created_at)
         WHERE processing_state = 'legacy' AND processed_at IS NULL AND user_id IS NOT NULL`,
      ).run();
    } else if (!hadProcessingState && !markerV1) {
      // Teilweise migrierte Datenbank ohne R1: gespeicherter Zustand entscheidet.
      db.prepare(
        "UPDATE subscription_events SET processing_state = 'done' WHERE processing_state = 'legacy' AND processed_at IS NOT NULL",
      ).run();
      db.prepare(
        "UPDATE subscription_events SET processing_state = 'ambiguous' WHERE processing_state = 'legacy' AND processed_at IS NULL",
      ).run();
    }
    // R1 bereits ausgeführt: bestehende done/ambiguous/ignored/pending/
    // processing-Zustände bleiben unangetastet. Unten werden nur legacy-Zeilen
    // ohne Abschlussnachweis reklassifiziert.
    db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
      PAYMENT_EVENTS_MARKER_V2,
      new Date().toISOString(),
    );
  }
  // Kompatibilitätsmarker der Vorgängerversion: R2 setzt beide Marker, damit
  // ein späterer R1-Code den Stand nicht für eine unberührte/teilweise
  // migrierte Datenbank hält. Bereits vorhandene Marker bleiben unverändert.
  if (!markerV1) {
    db.prepare("INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
      PAYMENT_EVENTS_MARKER_V1,
      new Date().toISOString(),
    );
  }

  reconcileLegacyPaymentEventsLocked(db);
}

/**
 * Macht mehrdeutige Altcode-Zeilen sichtbar. Läuft bei jedem Start innerhalb
 * der Migrations-Transaktion und ist idempotent. Nur `legacy`-Zeilen ohne
 * Benutzerzuordnung werden umklassifiziert; ein automatisch gesetztes
 * processed_at wird nicht gelöscht, sondern in legacy_processed_at gesichert.
 */
function reconcileCheckoutAttemptsLocked(db: DatabaseSync) {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE checkout_attempts
     SET status = 'expiring',
         close_reason = CASE
           WHEN expires_at <= ? THEN COALESCE(close_reason, 'ttl_elapsed')
           ELSE COALESCE(close_reason, 'subscription_changed')
         END,
         claim_owner = NULL,
         claim_expires_at = NULL,
         updated_at = ?
     WHERE status IN ('creating', 'ready')
       AND (
         expires_at <= ?
         OR EXISTS (
           SELECT 1 FROM subscriptions s
           WHERE s.user_id = checkout_attempts.user_id
             AND (
               s.state_version <> checkout_attempts.subscription_state_version
               OR s.status IN ('active', 'past_due', 'canceled')
             )
         )
       )`,
  ).run(now, now, now);
}

function reconcileLegacyPaymentEventsLocked(db: DatabaseSync) {
  db.prepare(
    `UPDATE subscription_events
     SET legacy_processed_at = COALESCE(legacy_processed_at, processed_at),
         processed_at = NULL,
         processing_state = 'ambiguous',
         reconciliation_note = COALESCE(reconciliation_note, 'legacy_without_attribution'),
         last_error = COALESCE(last_error, 'legacy_without_attribution')
     WHERE processing_state = 'legacy' AND user_id IS NULL`,
  ).run();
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
