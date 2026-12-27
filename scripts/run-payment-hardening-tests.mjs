#!/usr/bin/env node
/**
 * Führt die Zahlungs-/Migrations-Regressionstests (F04–F07) aus.
 * Laufzeitfälle und Migrationsfälle laufen in getrennten Prozessen mit
 * synthetischen temporären SQLite-Datenbanken.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workDir = mkdtempSync(path.join(tmpdir(), "streaminghub-payment-hardening-"));
const fakes = path.join(repoRoot, "scripts", "fakes");

function bundle(entry, outfile, extraAliases = []) {
  const result = spawnSync(
    "npx",
    [
      "--yes",
      "esbuild@0.25.0",
      path.join(repoRoot, entry),
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node22",
      `--alias:next/server=${path.join(fakes, "next-server.ts")}`,
      `--alias:next/headers=${path.join(fakes, "next-headers.ts")}`,
      `--alias:next/navigation=${path.join(fakes, "next-navigation.ts")}`,
      `--alias:next/cache=${path.join(fakes, "next-cache.ts")}`,
      ...extraAliases,
      `--alias:@=${path.join(repoRoot, "src")}`,
      `--outfile=${outfile}`,
      "--log-level=warning",
    ],
    { cwd: repoRoot, stdio: "inherit" },
  );
  if (result.status !== 0) {
    console.error(`\nBündeln fehlgeschlagen: ${entry}`);
    process.exit(result.status ?? 1);
  }
}

function runCase(bundlePath, databasePath, caseName) {
  const env = {
    ...process.env,
    DATABASE_PATH: databasePath,
    NODE_ENV: "test",
    WP01_MIGRATION_CASE: caseName ?? "",
  };
  const run = spawnSync(process.execPath, [bundlePath], { cwd: repoRoot, stdio: "inherit", env });
  if (run.status !== 0) {
    process.exitCode = run.status ?? 1;
    return false;
  }
  return true;
}

try {
  const runtimeBundle = path.join(workDir, "payment-hardening.mjs");
  const checkoutBundle = path.join(workDir, "checkout-attempt.mjs");
  const migrationBundle = path.join(workDir, "payment-migration.mjs");
  bundle("scripts/payment-hardening.test.ts", runtimeBundle);
  // WP-01 R5: echte HTTP-Route; nur Session- und API-Helfer sind Test-Doubles.
  bundle("scripts/checkout-attempt.test.ts", checkoutBundle, [
    `--alias:@/lib/session=${path.join(fakes, "api.ts")}`,
    `--alias:@/lib/api=${path.join(fakes, "api.ts")}`,
  ]);
  bundle("scripts/payment-migration-cases.ts", migrationBundle);

  if (!runCase(runtimeBundle, path.join(workDir, "runtime.db"), null)) {
    // Weiter zu den Migrationsfällen, damit der Bericht vollständig ist.
  }
  if (!runCase(checkoutBundle, path.join(workDir, "checkout-attempt.db"), null)) {
    // Weiter zu den Migrationsfällen, damit der Bericht vollständig ist.
  }

  const oldDb = path.join(workDir, "old.db");
  runCase(migrationBundle, oldDb, "old-schema");
  runCase(migrationBundle, oldDb, "repeated");
  runCase(migrationBundle, path.join(workDir, "partial.db"), "partial-schema");
  runCase(migrationBundle, path.join(workDir, "fresh.db"), "fresh");
  const rollbackDb = path.join(workDir, "rollback.db");
  runCase(migrationBundle, rollbackDb, "rollback");
  runCase(migrationBundle, rollbackDb, "rollback-reopen");
  runCase(migrationBundle, path.join(workDir, "r1.db"), "r1-migration");
  runCase(migrationBundle, path.join(workDir, "old-success.db"), "old-code-success");
  runCase(migrationBundle, path.join(workDir, "old-abort-insert.db"), "old-code-abort-insert");
  runCase(migrationBundle, path.join(workDir, "old-abort-effect.db"), "old-code-abort-effect");
  runCase(migrationBundle, path.join(workDir, "old-mail-effect.db"), "old-code-mail-effect");
  // WP-01 R5: Schema-Upgrade, Rückfall eines Altstands und Wiederupgrade mit
  // offenen Checkout-Vorgängen auf derselben temporären Datenbank.
  const checkoutMigrationDb = path.join(workDir, "checkout-migration.db");
  runCase(migrationBundle, checkoutMigrationDb, "checkout-upgrade");
  runCase(migrationBundle, checkoutMigrationDb, "checkout-rollback");
  runCase(migrationBundle, checkoutMigrationDb, "checkout-reopen");
  // WP-01 R6: echtes R5-Schema mit offenen/unklaren/expiring Vorgängen -> R6,
  // Mehrfachstart sowie R6 -> R5-Schema -> R6 und unterbrochene Migration.
  const r5CheckoutDb = path.join(workDir, "r5-checkout-migration.db");
  runCase(migrationBundle, r5CheckoutDb, "r5-checkout-upgrade");
  runCase(migrationBundle, r5CheckoutDb, "r5-checkout-reopen");
  const roundtripDb = path.join(workDir, "r6-roundtrip.db");
  runCase(migrationBundle, roundtripDb, "r6-roundtrip-a");
  runCase(migrationBundle, roundtripDb, "r6-roundtrip-b");
  runCase(migrationBundle, path.join(workDir, "r6-interrupted.db"), "r6-interrupted");
  // WP-01 R7: R6 -> R5 -> R7 und R7 -> R5 -> R7 ohne Schemaabbau, neue
  // Altcode-Zeilen trotz Marker, Schutz von Claims/Sitzungen und Wiederholung.
  const r7R6RollbackDb = path.join(workDir, "r7-r6-rollback.db");
  runCase(migrationBundle, r7R6RollbackDb, "r7-r6-rollback-a");
  runCase(migrationBundle, r7R6RollbackDb, "r7-r6-rollback-b");
  runCase(migrationBundle, r7R6RollbackDb, "r7-r6-rollback-c");
  const r7RoundtripDb = path.join(workDir, "r7-roundtrip.db");
  runCase(migrationBundle, r7RoundtripDb, "r7-roundtrip-a");
  runCase(migrationBundle, r7RoundtripDb, "r7-roundtrip-b");
  runCase(migrationBundle, r7RoundtripDb, "r7-roundtrip-c");

  // Echter Mehrprozess-Erststart auf gemeinsamer synthetischer SQLite-Datei.
  const concurrentDb = path.join(workDir, "concurrent.db");
  const child = (databasePath = concurrentDb, syncAt = null, caseName = "concurrent-start") =>
    new Promise((resolveChild) => {
      const proc = spawn(process.execPath, [migrationBundle], {
        cwd: repoRoot,
        stdio: "inherit",
        env: {
          ...process.env,
          DATABASE_PATH: databasePath,
          NODE_ENV: "test",
          WP01_MIGRATION_CASE: caseName,
          ...(syncAt ? { WP01_MIGRATION_SYNC_AT: String(syncAt) } : {}),
        },
      });
      proc.on("exit", (code) => resolveChild(code ?? 1));
    });
  const [codeA, codeB] = await Promise.all([child(), child()]);
  if (codeA !== 0 || codeB !== 0) {
    console.error(`Mehrprozess-Erststart fehlgeschlagen: A=${codeA} B=${codeB}`);
    process.exitCode = 1;
  } else {
    console.log("  \u2713 Migration/Fallback: concurrent-start (2 Prozesse)");
  }

  // WP-01 R6: zwei Prozesse starten gleichzeitig auf einer vorhandenen
  // R5-Datenbank und führen das additive Upgrade parallel aus.
  const r5ParallelDb = path.join(workDir, "r5-parallel.db");
  if (runCase(migrationBundle, r5ParallelDb, "r5-prepare")) {
    const [r5A, r5B] = await Promise.all([
      child(r5ParallelDb, null, "r5-concurrent-start"),
      child(r5ParallelDb, null, "r5-concurrent-start"),
    ]);
    if (r5A !== 0 || r5B !== 0) {
      console.error(`Paralleles R5->R6-Upgrade fehlgeschlagen: A=${r5A} B=${r5B}`);
      process.exitCode = 1;
    } else {
      console.log("  \u2713 Migration/Fallback: r5-concurrent-start (2 Prozesse)");
    }
  }

  // WP-01 R7: zwei Prozesse starten parallel auf einem R6+R5-Zustand ohne
  // R7-Spalte; die Altcode-Zeile wird idempotent als unbekannt erkannt.
  const r7ParallelDb = path.join(workDir, "r7-parallel.db");
  if (runCase(migrationBundle, r7ParallelDb, "r7-prepare")) {
    const [r7A, r7B] = await Promise.all([
      child(r7ParallelDb, null, "r7-concurrent-start"),
      child(r7ParallelDb, null, "r7-concurrent-start"),
    ]);
    if (r7A !== 0 || r7B !== 0) {
      console.error(`Paralleles R6->R7-Upgrade fehlgeschlagen: A=${r7A} B=${r7B}`);
      process.exitCode = 1;
    } else {
      console.log("  \u2713 Migration/Fallback: r7-concurrent-start (2 Prozesse)");
    }
  }

  // R4/R3-04: gezielt synchronisierte Startpaare auf frischen Datenbanken.
  // Beide Prozesse warten bis zum selben Millisekunden-Zeitpunkt und starten
  // dann gleichzeitig; jeder Prozess prüft Marker, Spalten, Integrität und FK.
  const configuredPairs = Number(process.env.WP01_SYNC_PAIRS ?? "");
  const SYNC_PAIRS = Number.isFinite(configuredPairs) && configuredPairs > 0 ? Math.trunc(configuredPairs) : 100;
  let syncFailedPairs = 0;
  for (let index = 0; index < SYNC_PAIRS; index++) {
    const syncDb = path.join(workDir, `sync-${index}.db`);
    const target = Date.now() + 250 + (index % 5) * 20;
    const [a, b] = await Promise.all([child(syncDb, target), child(syncDb, target)]);
    if (a !== 0 || b !== 0) {
      syncFailedPairs++;
      console.error(`Synchronisiertes Startpaar ${index} fehlgeschlagen: A=${a} B=${b}`);
    }
  }
  if (syncFailedPairs > 0) {
    console.error(`Synchronisierte Erststarts: ${syncFailedPairs}/${SYNC_PAIRS} Paare fehlgeschlagen`);
    process.exitCode = 1;
  } else {
    console.log(`  \u2713 Migration/Fallback: synchronized-start (${SYNC_PAIRS} Paare, 0 Fehler)`);
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
