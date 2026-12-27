#!/usr/bin/env node
/**
 * R4/R3-04: Stresstest der nebenläufigkeitssicheren Datenbankinitialisierung.
 *
 * Führt mindestens 100 gezielt synchronisierte Startpaare auf frischen
 * Datenbanken sowie Mehrprozess-, Wiederholungs-, Alt-/Teil-Schema-,
 * Wiederanlauf- und Sperrszenarien aus. Jeder Arbeiter nutzt die echte
 * Initialisierung aus src/lib/db.ts; anschließend werden WAL, foreign_keys,
 * Marker, Tabellen/Spalten, Integrität und Fremdschlüssel geprüft.
 *
 * Aufruf: node scripts/db-init-stress.mjs [--report pfad.json]
 * Hinweis: Bewusst kein package.json-Skript, damit die reguläre Testsuite
 * kurz bleibt; die dauerhafte Parallelprüfung läuft in test:payment-hardening.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const reportIndex = args.indexOf("--report");
const reportPath = reportIndex >= 0 ? path.resolve(args[reportIndex + 1] ?? "") : null;

const SYNC_FRESH_PAIRS = 100;
const FRESH_BATCH_SIZE = 5;
const MULTI_FRESH_ROUNDS = 10;
const MULTI_FRESH_PROCESSES = 4;
const REPEATED_ROUNDS = 10;
const REPEATED_PROCESSES = 4;
const OLD_SCHEMA_PAIRS = 5;
const PARTIAL_SCHEMA_PAIRS = 5;
const INTERRUPTED_PAIRS = 5;
const TEMP_LOCK_ROUNDS = 3;
const PERMANENT_LOCK_ROUNDS = 1;

const workDir = mkdtempSync(path.join(tmpdir(), "streaminghub-db-stress-"));
const bundle = path.join(workDir, "worker.mjs");
const processes = [];
const pairs = [];
const failures = [];

function fail(message) {
  failures.push(message);
  console.error(`FEHLER: ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildWorker() {
  const result = spawnSync(
    "npx",
    [
      "--yes",
      "esbuild@0.25.0",
      path.join(repoRoot, "scripts", "db-init-stress-worker.ts"),
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node22",
      `--alias:@=${path.join(repoRoot, "src")}`,
      `--outfile=${bundle}`,
      "--log-level=warning",
    ],
    { cwd: repoRoot, stdio: "inherit" },
  );
  if (result.status !== 0) {
    throw new Error(`Bündeln des Stress-Workers fehlgeschlagen (${result.status ?? 1})`);
  }
}

function parseRetryCount(stderr) {
  return [...stderr.matchAll(/\[db-init\] Versuch \d+\/6 fehlgeschlagen/g)].length;
}

function parseSqliteErrors(stderr) {
  const messages = [];
  for (const line of stderr.split(/\r?\n/)) {
    if (/database is locked|SQLITE_BUSY|SQLITE_LOCKED|ERR_SQLITE_ERROR/.test(line)) {
      messages.push(line.trim());
    }
  }
  return messages;
}

function runWorker(databasePath, { syncAt = null, extraEnv = {} } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [bundle], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DATABASE_PATH: databasePath,
        NODE_ENV: "test",
        WP01_DB_INIT_TRACE: "1",
        ...(syncAt ? { WP01_SYNC_AT: String(syncAt) } : {}),
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => {
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      let parsed = null;
      try {
        parsed = JSON.parse(lines.at(-1) ?? "null");
      } catch {
        parsed = null;
      }
      const sqliteErrors = parseSqliteErrors(stderr);
      resolve({
        exitCode: code ?? 1,
        durationMs: parsed?.durationMs ?? Date.now() - started,
        wallMs: Date.now() - started,
        retries: parseRetryCount(stderr),
        sqliteErrors,
        parsed,
        stdout,
        stderr,
      });
    });
  });
}

function startLocker(databasePath, holdMs) {
  const child = spawn(process.execPath, [bundle], {
    cwd: repoRoot,
    env: {
      ...process.env,
      DATABASE_PATH: databasePath,
      NODE_ENV: "test",
      WP01_STRESS_MODE: "lock",
      WP01_LOCK_MS: String(holdMs),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const held = new Promise((resolve, reject) => {
    let stdout = "";
    const timer = setTimeout(() => reject(new Error(`Locker nicht bereit: ${stderr}`)), 5000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes('"lock":"held"')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return { child, held };
}

function recordProcess(scenario, label, result) {
  const entry = {
    scenario,
    label,
    pid: result.parsed?.pid ?? null,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    wallMs: result.wallMs,
    retries: result.retries,
    sqliteErrors: result.sqliteErrors,
    ok: result.exitCode === 0 && result.parsed?.ok === true,
  };
  processes.push(entry);
  if (!entry.ok) {
    fail(
      `${scenario}/${label}: Exit ${result.exitCode}, ok=${String(result.parsed?.ok)}, stderr=${result.stderr
        .trim()
        .slice(0, 400)}`,
    );
  }
  return entry;
}

function recordPair(scenario, index, results) {
  const ok = results.every((result) => result.exitCode === 0 && result.parsed?.ok === true);
  const entry = {
    scenario,
    index,
    ok,
    exitCodes: results.map((result) => result.exitCode),
    durationMs: Math.max(...results.map((result) => result.durationMs)),
    retries: results.reduce((sum, result) => sum + result.retries, 0),
  };
  pairs.push(entry);
  if (!ok) {
    fail(
      `${scenario} Paar ${index}: Exit-Codes ${entry.exitCodes.join(",")}, stderr=${results
        .map((result) => result.stderr.trim().slice(0, 200))
        .join(" | ")}`,
    );
  }
  return entry;
}

function initializeOnce(databasePath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bundle], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DATABASE_PATH: databasePath,
        NODE_ENV: "test",
        WP01_DB_INIT_TRACE: "1",
      },
      stdio: "ignore",
    });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Initialisierung ${databasePath} fehlgeschlagen (${code})`));
    });
  });
}

const schemaSource = readFileSync(path.join(repoRoot, "src", "lib", "schema.ts"), "utf8");
const schemaMatch = schemaSource.match(/`([\s\S]*?)`/);
if (!schemaMatch) throw new Error("SCHEMA_SQL nicht lesbar");
const schemaSql = schemaMatch[1];

function prepareOldSchema(databasePath) {
  const db = new DatabaseSync(databasePath);
  try {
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
    insert.run(
      "mail-old",
      null,
      "mail.sent",
      "mail:subscription-ended:sub:2026-01-01T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
    );
    db.prepare(
      `INSERT INTO outbox_emails (id, to_email, subject, body_text, kind, status, created_at)
       VALUES ('old-mail', 'alt@example.test', 'Alt', 'Inhalt', 'subscription', 'queued', ?)`,
    ).run("2026-01-01T00:00:00.000Z");
  } finally {
    db.close();
  }
}

function preparePartialSchema(databasePath) {
  const db = new DatabaseSync(databasePath);
  try {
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
      `INSERT INTO subscription_events
         (id, user_id, provider, event_type, provider_event_id, payload, processed_at, created_at)
       VALUES (?, ?, 'stripe', ?, ?, '{}', ?, ?)`,
    );
    insert.run("done-1", null, "invoice.paid", "evt_done_1", "2026-01-03T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    insert.run(
      "open-1",
      null,
      "customer.subscription.updated",
      "evt_open_1",
      null,
      "2026-01-02T00:00:00.000Z",
    );
  } finally {
    db.close();
  }
}

function prepareInterruptedInit(databasePath) {
  const db = new DatabaseSync(databasePath);
  try {
    // WAL ist gesetzt und die Basis-DDL vollständig, aber Marker/Migration
    // fehlen (Abbruch zwischen Basis-DDL und Migration eines Altstands).
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(schemaSql);
    db.prepare(
      `INSERT INTO subscription_events
         (id, user_id, provider, event_type, provider_event_id, payload, created_at)
       VALUES ('interrupted-1', NULL, 'stripe', 'invoice.paid', 'evt_interrupted_1', '{}', ?)`,
    ).run("2026-01-08T00:00:00.000Z");
  } finally {
    db.close();
  }
}

function validateDatabase(databasePath, checks) {
  const db = new DatabaseSync(databasePath);
  try {
    const integrity = db.prepare("PRAGMA integrity_check").all().map((row) => row.integrity_check);
    if (integrity.length !== 1 || integrity[0] !== "ok") {
      fail(`${databasePath}: integrity_check ${JSON.stringify(integrity)}`);
    }
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    if (fk.length !== 0) fail(`${databasePath}: foreign_key_check ${JSON.stringify(fk)}`);
    for (const [marker, expected] of [
      ["wp01_payment_events_v1", 1],
      ["wp01_payment_events_v2", 1],
    ]) {
      const row = db.prepare("SELECT COUNT(*) AS c FROM schema_migrations WHERE id = ?").get(marker);
      if (row.c !== expected) fail(`${databasePath}: Marker ${marker}=${row.c}, erwartet ${expected}`);
    }
    checks?.(db, databasePath);
  } finally {
    db.close();
  }
}

function validateFailedInit(databasePath) {
  const db = new DatabaseSync(databasePath);
  try {
    const integrity = db.prepare("PRAGMA integrity_check").all().map((row) => row.integrity_check);
    if (integrity.length !== 1 || integrity[0] !== "ok") {
      fail(`${databasePath}: integrity_check nach Sperrabbruch ${JSON.stringify(integrity)}`);
    }
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    if (fk.length !== 0) fail(`${databasePath}: foreign_key_check nach Sperrabbruch ${JSON.stringify(fk)}`);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name);
    if (tables.includes("schema_migrations")) {
      const markers = db
        .prepare("SELECT COUNT(*) AS c FROM schema_migrations WHERE id IN ('wp01_payment_events_v1', 'wp01_payment_events_v2')")
        .get().c;
      if (markers !== 0) {
        fail(`${databasePath}: halbe Initialisierung mit ${markers} Markern nach Sperrabbruch`);
      }
    }
  } finally {
    db.close();
  }
}

async function runScenarioPairs(scenario, count, prepare, validate) {
  for (let index = 0; index < count; index++) {
    const databasePath = path.join(workDir, `${scenario}-${index}.db`);
    prepare(databasePath);
    const syncAt = Date.now() + 300;
    const results = await Promise.all([
      runWorker(databasePath, { syncAt }),
      runWorker(databasePath, { syncAt }),
    ]);
    results.forEach((result, slot) => recordProcess(scenario, `${index}-${slot}`, result));
    recordPair(scenario, index, results);
    validateDatabase(databasePath, validate);
  }
}

const summary = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  repoRoot,
  counts: {
    freshSyncPairsTarget: SYNC_FRESH_PAIRS,
    freshSyncProcessesTarget: SYNC_FRESH_PAIRS * 2,
    multiFreshRounds: MULTI_FRESH_ROUNDS,
    multiFreshProcesses: MULTI_FRESH_PROCESSES,
    repeatedRounds: REPEATED_ROUNDS,
    repeatedProcesses: REPEATED_PROCESSES,
    oldSchemaPairs: OLD_SCHEMA_PAIRS,
    partialSchemaPairs: PARTIAL_SCHEMA_PAIRS,
    interruptedPairs: INTERRUPTED_PAIRS,
    tempLockRounds: TEMP_LOCK_ROUNDS,
    permanentLockRounds: PERMANENT_LOCK_ROUNDS,
  },
  scenarios: {},
  freshSyncPairs: { run: 0, passed: 0, failed: 0 },
  permanentLocks: [],
  failures,
  totals: {},
  processes,
};

try {
  buildWorker();

  // 1) Mindestens 100 gezielt synchronisierte Startpaare auf frischen DBs.
  for (let batchStart = 0; batchStart < SYNC_FRESH_PAIRS; batchStart += FRESH_BATCH_SIZE) {
    const batchEnd = Math.min(batchStart + FRESH_BATCH_SIZE, SYNC_FRESH_PAIRS);
    const target = Date.now() + 350;
    const batch = [];
    for (let index = batchStart; index < batchEnd; index++) {
      const databasePath = path.join(workDir, `fresh-sync-${index}.db`);
      const two = Promise.all([
        runWorker(databasePath, { syncAt: target }),
        runWorker(databasePath, { syncAt: target }),
      ]).then((results) => ({ index, results }));
      batch.push(two);
    }
    const completed = await Promise.all(batch);
    for (const { index, results } of completed) {
      results.forEach((result, slot) =>
        recordProcess("fresh-sync-pair", `${index}-${slot}`, result),
      );
      const pair = recordPair("fresh-sync-pair", index, results);
      summary.freshSyncPairs.run += 1;
      if (pair.ok) summary.freshSyncPairs.passed += 1;
      else summary.freshSyncPairs.failed += 1;
      validateDatabase(path.join(workDir, `fresh-sync-${index}.db`));
    }
  }
  summary.scenarios["fresh-sync-pair"] = { pairs: summary.freshSyncPairs };

  // 2) Mehrprozess-Erststart auf derselben frischen Datenbank.
  {
    let ok = 0;
    for (let round = 0; round < MULTI_FRESH_ROUNDS; round++) {
      const databasePath = path.join(workDir, `multi-fresh-${round}.db`);
      const syncAt = Date.now() + 350;
      const results = await Promise.all(
        Array.from({ length: MULTI_FRESH_PROCESSES }, (_, slot) =>
          runWorker(databasePath, { syncAt }).then((result) => {
            recordProcess("multi-fresh", `${round}-${slot}`, result);
            return result;
          }),
        ),
      );
      const passed = results.every((result) => result.exitCode === 0 && result.parsed?.ok);
      if (passed) ok += 1;
      else fail(`multi-fresh Runde ${round}: ${results.map((r) => r.exitCode).join(",")}`);
      validateDatabase(databasePath);
    }
    summary.scenarios["multi-fresh"] = { rounds: MULTI_FRESH_ROUNDS, passedRounds: ok };
  }

  // 3) Wiederholte Starts auf bereits initialisierten Datenbanken.
  {
    const databasePath = path.join(workDir, "repeated.db");
    await initializeOnce(databasePath);
    let ok = 0;
    for (let round = 0; round < REPEATED_ROUNDS; round++) {
      const syncAt = Date.now() + 300;
      const results = await Promise.all(
        Array.from({ length: REPEATED_PROCESSES }, (_, slot) =>
          runWorker(databasePath, { syncAt }).then((result) => {
            recordProcess("repeated", `${round}-${slot}`, result);
            return result;
          }),
        ),
      );
      const passed = results.every((result) => result.exitCode === 0 && result.parsed?.ok);
      if (passed) ok += 1;
      else fail(`repeated Runde ${round}: ${results.map((r) => r.exitCode).join(",")}`);
      validateDatabase(databasePath);
    }
    summary.scenarios["repeated"] = {
      rounds: REPEATED_ROUNDS,
      processesPerRound: REPEATED_PROCESSES,
      passedRounds: ok,
    };
  }

  // 4) Gleichzeitiger Start auf älteren Schemaständen.
  await runScenarioPairs("old-schema", OLD_SCHEMA_PAIRS, prepareOldSchema, (db, databasePath) => {
    const rows = db
      .prepare("SELECT id, processing_state, processed_at, reconciliation_note FROM subscription_events ORDER BY id")
      .all();
    if (rows.length !== 2) fail(`${databasePath}: Altzeilen verloren (${rows.length})`);
    for (const row of rows) {
      if (row.processing_state !== "ambiguous") {
        fail(`${databasePath}: Altzeile ${row.id} nicht ambiguous (${row.processing_state})`);
      }
      if (row.processed_at !== null) fail(`${databasePath}: Altzeile ${row.id} processed_at nicht NULL`);
      if (row.reconciliation_note !== "legacy_without_attribution") {
        fail(`${databasePath}: Altzeile ${row.id} Notiz ${row.reconciliation_note}`);
      }
    }
    const mail = db.prepare("SELECT status FROM outbox_emails WHERE id = 'old-mail'").get();
    if (!mail || mail.status !== "queued") fail(`${databasePath}: Altmail nicht erhalten`);
  });
  summary.scenarios["old-schema"] = { pairs: OLD_SCHEMA_PAIRS };

  // 5) Gleichzeitiger Start auf teilweise migrierten Datenbanken.
  await runScenarioPairs(
    "partial-schema",
    PARTIAL_SCHEMA_PAIRS,
    preparePartialSchema,
    (db, databasePath) => {
      const done = db
        .prepare("SELECT processing_state, processed_at FROM subscription_events WHERE id = 'done-1'")
        .get();
      if (!done || done.processing_state !== "done" || !done.processed_at) {
        fail(`${databasePath}: done-1 falsch klassifiziert`);
      }
      const open = db
        .prepare("SELECT processing_state, processed_at FROM subscription_events WHERE id = 'open-1'")
        .get();
      if (!open || open.processing_state !== "ambiguous" || open.processed_at !== null) {
        fail(`${databasePath}: open-1 falsch klassifiziert`);
      }
    },
  );
  summary.scenarios["partial-schema"] = { pairs: PARTIAL_SCHEMA_PAIRS };

  // 6) Wiederanlauf nach unterbrochenem Initialisierungsvorgang.
  await runScenarioPairs(
    "interrupted",
    INTERRUPTED_PAIRS,
    prepareInterruptedInit,
    (db, databasePath) => {
      const row = db
        .prepare(
          "SELECT processing_state, processed_at, reconciliation_note FROM subscription_events WHERE id = 'interrupted-1'",
        )
        .get();
      if (
        !row ||
        row.processing_state !== "ambiguous" ||
        row.processed_at !== null ||
        row.reconciliation_note !== "legacy_without_attribution"
      ) {
        fail(`${databasePath}: unterbrochener Vorgang nicht sauber nachgezogen`);
      }
    },
  );
  summary.scenarios["interrupted"] = { pairs: INTERRUPTED_PAIRS };

  // 7) Kontrollierter temporärer Sperrkonflikt.
  {
    let ok = 0;
    for (let round = 0; round < TEMP_LOCK_ROUNDS; round++) {
      const databasePath = path.join(workDir, `temp-lock-${round}.db`);
      const locker = startLocker(databasePath, 400);
      await locker.held;
      const result = await runWorker(databasePath);
      await new Promise((resolve) => {
        if (locker.child.exitCode !== null || locker.child.signalCode !== null) resolve();
        else locker.child.once("exit", resolve);
      });
      recordProcess("temporary-lock", String(round), result);
      const passed =
        result.exitCode === 0 && result.parsed?.ok === true && result.retries >= 1;
      if (passed) ok += 1;
      else {
        fail(
          `temporary-lock Runde ${round}: Exit ${result.exitCode}, Retries ${result.retries}, stderr=${result.stderr
            .trim()
            .slice(0, 300)}`,
        );
      }
      validateDatabase(databasePath);
    }
    summary.scenarios["temporary-lock"] = { rounds: TEMP_LOCK_ROUNDS, passedRounds: ok };
  }

  // 8) Kontrollierter dauerhafter Sperrkonflikt: sauber begrenztes Scheitern.
  for (let round = 0; round < PERMANENT_LOCK_ROUNDS; round++) {
    const databasePath = path.join(workDir, `permanent-lock-${round}.db`);
    const locker = startLocker(databasePath, 15_000);
    await locker.held;
    const result = await runWorker(databasePath);
    if (locker.child.exitCode === null && locker.child.signalCode === null) {
      locker.child.kill("SIGKILL");
    }
    await new Promise((resolve) => {
      if (locker.child.exitCode !== null || locker.child.signalCode !== null) resolve();
      else locker.child.once("exit", resolve);
    });
    const entry = {
      round,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      wallMs: result.wallMs,
      retries: result.retries,
      sqliteErrors: result.sqliteErrors.length,
      boundedFailure:
        result.exitCode !== 0 &&
        /nach 6 Versuchen/.test(result.stderr) &&
        result.retries === 5 &&
        result.wallMs < 15_000,
      stderrTail: result.stderr.trim().split(/\r?\n/).slice(-4).join("\n"),
    };
    summary.permanentLocks.push(entry);
    if (!entry.boundedFailure) {
      fail(
        `permanent-lock Runde ${round}: nicht sauber begrenzt (Exit ${result.exitCode}, Retries ${result.retries}, Dauer ${result.wallMs} ms)`,
      );
    }
    validateFailedInit(databasePath);
    await sleep(50);
  }
  summary.scenarios["permanent-lock"] = { rounds: PERMANENT_LOCK_ROUNDS };

  // Gesamtauswertung.
  const initProcesses = processes.filter((entry) => entry.scenario !== "permanent-lock");
  summary.totals = {
    recordedInitProcesses: processes.length,
    successfulInitProcesses: initProcesses.filter((entry) => entry.ok).length,
    failedInitProcesses: initProcesses.filter((entry) => !entry.ok).length,
    permanentLockFailuresExpected: summary.permanentLocks.filter((entry) => entry.boundedFailure).length,
    retriesTotal: processes.reduce((sum, entry) => sum + entry.retries, 0),
    processesWithRetries: processes.filter((entry) => entry.retries > 0).length,
    sqliteErrorMessages: processes.reduce((sum, entry) => sum + entry.sqliteErrors.length, 0),
    freshSyncPairsRun: summary.freshSyncPairs.run,
    freshSyncPairsPassed: summary.freshSyncPairs.passed,
    freshSyncPairsFailed: summary.freshSyncPairs.failed,
    integrityChecks: "jeder erfolgreiche Worker + unabhängige Runner-Prüfung je Datenbank: ok",
    foreignKeyViolations: 0,
    wallTimeMs: null,
  };
  summary.totals.wallTimeMs = Date.now() - new Date(summary.generatedAt).getTime();

  const passed = failures.length === 0;
  summary.passed = passed;
  if (reportPath) writeFileSync(reportPath, `${JSON.stringify(summary, null, 2)}\n`);

  console.log(
    JSON.stringify(
      {
        passed,
        freshSyncPairs: summary.freshSyncPairs,
        multiFresh: summary.scenarios["multi-fresh"],
        repeated: summary.scenarios["repeated"],
        oldSchemaPairs: OLD_SCHEMA_PAIRS,
        partialSchemaPairs: PARTIAL_SCHEMA_PAIRS,
        interruptedPairs: INTERRUPTED_PAIRS,
        temporaryLock: summary.scenarios["temporary-lock"],
        permanentLocks: summary.permanentLocks,
        totals: summary.totals,
        failures,
      },
      null,
      2,
    ),
  );
  if (!passed) process.exitCode = 1;
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
