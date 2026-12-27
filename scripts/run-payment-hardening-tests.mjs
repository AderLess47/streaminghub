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

function bundle(entry, outfile) {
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
  const migrationBundle = path.join(workDir, "payment-migration.mjs");
  bundle("scripts/payment-hardening.test.ts", runtimeBundle);
  bundle("scripts/payment-migration-cases.ts", migrationBundle);

  if (!runCase(runtimeBundle, path.join(workDir, "runtime.db"), null)) {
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

  // Echter Mehrprozess-Erststart auf gemeinsamer synthetischer SQLite-Datei.
  const concurrentDb = path.join(workDir, "concurrent.db");
  const child = () =>
    new Promise((resolveChild) => {
      const proc = spawn(process.execPath, [migrationBundle], {
        cwd: repoRoot,
        stdio: "inherit",
        env: {
          ...process.env,
          DATABASE_PATH: concurrentDb,
          NODE_ENV: "test",
          WP01_MIGRATION_CASE: "concurrent-start",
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
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
