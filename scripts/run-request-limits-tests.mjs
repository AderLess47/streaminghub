#!/usr/bin/env node
/**
 * Führt `scripts/request-limits.test.ts` headless aus (WP-01 F08/F09/F10).
 *
 * Gebündelt werden die echten Routen und die echte API-Schicht; ersetzt ist
 * nur `next/server` (NextResponse-Helfer). Datenbank, Signaturprüfung,
 * Device-Tokens und der lokale HTTP-Upstream laufen im Original.
 *
 * Aufruf: node scripts/run-request-limits-tests.mjs
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workDir = mkdtempSync(path.join(tmpdir(), "streaminghub-request-limits-"));
const bundle = path.join(workDir, "request-limits.mjs");
const databasePath = path.join(workDir, "test.db");

try {
  const esbuild = spawnSync(
    "npx",
    [
      "--yes",
      "esbuild@0.25.0",
      path.join(repoRoot, "scripts", "request-limits.test.ts"),
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node22",
      `--alias:next/server=${path.join(repoRoot, "scripts", "fakes", "next-server.ts")}`,
      `--alias:@=${path.join(repoRoot, "src")}`,
      `--outfile=${bundle}`,
      "--log-level=warning",
    ],
    { cwd: repoRoot, stdio: "inherit" },
  );

  if (esbuild.status !== 0) {
    console.error("\nBündeln fehlgeschlagen.");
    process.exit(esbuild.status ?? 1);
  }

  const env = { ...process.env, DATABASE_PATH: databasePath, NODE_ENV: "test" };
  const run = spawnSync(process.execPath, [bundle], { cwd: repoRoot, stdio: "inherit", env });
  process.exit(run.status ?? 1);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
