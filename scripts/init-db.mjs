#!/usr/bin/env node
/**
 * Creates the SQLite database and schema. FAQ content, settings and the
 * administrator account are seeded on the first server request (or by starting
 * the app once) – this keeps the schema in a single source of truth.
 */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const dbPath = process.env.DATABASE_PATH ?? path.join(process.cwd(), "data", "streaminghub.db");
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const source = fs.readFileSync(path.join(process.cwd(), "src", "lib", "schema.ts"), "utf8");
const match = source.match(/`([\s\S]*?)`/);
if (!match) {
  console.error("Could not read schema from src/lib/schema.ts");
  process.exit(1);
}
const schemaSql = match[1];

// R4/R3-04: Gleiche Reihenfolge wie src/lib/db.ts. PRAGMAs und WAL werden vor
// der Transaktion gesetzt und geprüft; Basis-DDL läuft unter BEGIN IMMEDIATE.
// Temporäre Sperren werden begrenzt wiederholt, andere Fehler sichtbar geworfen.
const BUSY_TIMEOUT_MS = 1000;
const MAX_ATTEMPTS = 6;

class RetryableInitError extends Error {
  constructor(message) {
    super(message);
    this.code = "ERR_SQLITE_ERROR";
    this.errcode = 5;
  }
}

function isRetryable(error) {
  if (error instanceof RetryableInitError) return true;
  if (!error || error.code !== "ERR_SQLITE_ERROR" || typeof error.errcode !== "number") {
    return false;
  }
  const primary = error.errcode & 0xff;
  return primary === 5 || primary === 6;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

let db;
let lastError;
for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
  db = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA journal_mode = WAL;");
    const mode = db.prepare("PRAGMA journal_mode").get();
    if (String(mode?.journal_mode ?? "").toLowerCase() !== "wal") {
      throw new RetryableInitError(`WAL nicht aktiv (${String(mode?.journal_mode)})`);
    }
    const fk = db.prepare("PRAGMA foreign_keys").get();
    if (Number(fk?.foreign_keys) !== 1) {
      throw new RetryableInitError("foreign_keys nicht aktiv");
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(schemaSql);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Transaktion war bereits zurückgerollt.
      }
      throw error;
    }
    lastError = undefined;
    break;
  } catch (error) {
    if (db) {
      try {
        db.close();
      } catch {
        // Verbindung bereits geschlossen.
      }
    }
    db = null;
    lastError = error;
    if (!isRetryable(error)) throw error;
    if (attempt >= MAX_ATTEMPTS) break;
    const delay = Math.min(50 * 2 ** (attempt - 1), 400) + Math.floor(Math.random() * 25);
    if (process.env.WP01_DB_INIT_TRACE === "1") {
      console.error(
        `[db-init] Versuch ${attempt}/${MAX_ATTEMPTS} fehlgeschlagen (${
          error instanceof Error ? error.message : String(error)
        }); Wiederholung in ${delay} ms`,
      );
    }
    sleepSync(delay);
  }
}

if (!db) {
  throw new Error(
    `Datenbankinitialisierung nach ${MAX_ATTEMPTS} Versuchen wegen anhaltender Sperre fehlgeschlagen: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
    { cause: lastError },
  );
}

const tables = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table'").get();
console.log(`Schema applied to ${dbPath} (${tables.c} tables).`);
db.close();
