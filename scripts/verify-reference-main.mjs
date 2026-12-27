#!/usr/bin/env node
/**
 * Gegenprobe mit dem echten Referenz-main (0dda972) für WP-01 R2 R1-02.
 *
 * Erzeugt einen temporären Worktree auf 0dda972, führt dort den echten
 * Altcode aus (Erfolg, Abbruch nach Insert, Abbruch nach Fachänderung, kein
 * Benutzer) und startet anschließend die R2-Migration auf denselben
 * synthetischen SQLite-Dateien. Kein nachgebautes SQL-Modell.
 *
 * Aufruf: node scripts/verify-reference-main.mjs
 * In flachen CI-Klonen ohne den Commit wird der Lauf sichtbar übersprungen.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REF = "0dda97264ae0d30f8bdd4a1f59c3affef718f665";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hasRef = spawnSync("git", ["cat-file", "-e", `${REF}^{commit}`], { cwd: repoRoot });
if (hasRef.status !== 0) {
  console.log(`SKIPPED: Referenz-main ${REF} ist in diesem Klon nicht vorhanden (flacher Klon).`);
  process.exit(0);
}
const headResult = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
if (headResult.status !== 0) throw new Error(headResult.stderr || "HEAD nicht ermittelbar");
const CURRENT_HEAD = headResult.stdout.trim();
console.log(`Prüfstand: Referenz-main ${REF}, aktueller Arbeitsstand ${CURRENT_HEAD}`);

const workDir = mkdtempSync(path.join(tmpdir(), "streaminghub-refmain-"));
const refRoot = path.join(workDir, "ref");
const fakes = path.join(repoRoot, "scripts", "fakes");

function esbuild(entry, outfile, root) {
  const result = spawnSync(
    "npx",
    [
      "--yes",
      "esbuild@0.25.0",
      entry,
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node22",
      `--alias:next/server=${path.join(fakes, "next-server.ts")}`,
      `--alias:next/headers=${path.join(fakes, "next-headers.ts")}`,
      `--alias:next/navigation=${path.join(fakes, "next-navigation.ts")}`,
      `--alias:next/cache=${path.join(fakes, "next-cache.ts")}`,
      `--alias:@=${path.join(root, "src")}`,
      `--outfile=${outfile}`,
      "--log-level=warning",
    ],
    { cwd: root, stdio: "inherit" },
  );
  if (result.status !== 0) throw new Error(`esbuild fehlgeschlagen: ${entry}`);
}

const oldHarness = `
import { run, nowIso } from "@/lib/db";
const { applyStripeEvent } = await import("@/lib/payments");
const scenario = process.env.SCENARIO!;
const at = nowIso();
run(\`INSERT OR IGNORE INTO users (id, email, password_hash, display_name, locale, created_at, updated_at)
     VALUES ('ref-user', 'ref-user@example.test', 'x', 'Ref', 'de', ?, ?)\`, at, at);
run(\`INSERT OR IGNORE INTO subscriptions
       (id, user_id, plan, status, channel, provider, provider_subscription_id, updated_at, created_at)
     VALUES ('sub-ref', 'ref-user', 'premium', 'active', 'web', 'stripe', 'sub_ref', ?, ?)\`, at, at);
if (scenario === "success") {
  await applyStripeEvent({
    id: "evt_ref_success",
    type: "customer.subscription.updated",
    data: { object: { id: "sub_ref", customer: "cus_ref", status: "active",
      metadata: { userId: "ref-user" } } },
  });
  console.log("ALT_SUCCESS_FERTIG");
} else if (scenario === "abort-insert") {
  globalThis.fetch = (async () => { process.exit(42); }) as typeof fetch;
  await applyStripeEvent({
    id: "evt_ref_abort_insert",
    type: "checkout.session.completed",
    data: { object: { id: "cs_ref_abort", subscription: "sub_ref_abort",
      customer: "cus_ref", metadata: { userId: "ref-user" } } },
  });
} else if (scenario === "abort-effect") {
  globalThis.fetch = (async () => { process.exit(43); }) as typeof fetch;
  await applyStripeEvent({
    id: "evt_ref_abort_effect",
    type: "customer.subscription.updated",
    data: { object: { id: "sub_ref", customer: "cus_ref", status: "unpaid",
      current_period_end: 1800000000, metadata: { userId: "ref-user" } } },
  });
} else if (scenario === "no-user") {
  const result = await applyStripeEvent({
    id: "evt_ref_no_user",
    type: "invoice.paid",
    data: { object: { id: "in_ref_nouser", customer: "cus_unbekannt", status: "paid" } },
  });
  console.log(JSON.stringify(result));
}
`;

const migrationHarness = `
import { all, get } from "@/lib/db";
const rows = all<{ id: string; user_id: string | null; processing_state: string;
  processed_at: string | null; legacy_processed_at: string | null;
  reconciliation_note: string | null; event_type: string }>(
  "SELECT id, user_id, processing_state, processed_at, legacy_processed_at, reconciliation_note, event_type FROM subscription_events ORDER BY created_at, id");
const sub = get<{ status: string; provider_subscription_id: string | null }>(
  "SELECT status, provider_subscription_id FROM subscriptions WHERE user_id = 'ref-user'");
const markers = {
  v1: get<{ c: number }>("SELECT COUNT(*) AS c FROM schema_migrations WHERE id = 'wp01_payment_events_v1'")!.c,
  v2: get<{ c: number }>("SELECT COUNT(*) AS c FROM schema_migrations WHERE id = 'wp01_payment_events_v2'")!.c,
};
console.log("REF_RESULT " + JSON.stringify({ rows, sub, markers }));
`;

try {
  mkdirSync(refRoot, { recursive: true });
  const wt = spawnSync(
    "git",
    ["worktree", "add", "--detach", refRoot, REF],
    { cwd: repoRoot, encoding: "utf8" },
  );
  if (wt.status !== 0) throw new Error(wt.stderr || wt.stdout);
  symlinkSync(path.join(repoRoot, "node_modules"), path.join(refRoot, "node_modules"));
  const oldEntry = path.join(refRoot, "scripts", "wp01-refmain-old.ts");
  writeFileSync(oldEntry, oldHarness);
  const oldBundle = path.join(workDir, "old.mjs");
  const migBundle = path.join(workDir, "migrate.mjs");
  esbuild(oldEntry, oldBundle, refRoot);
  // Die Migration kommt aus dem aktuellen Arbeitsbaum, nicht aus 0dda972.
  const migEntryCurrent = path.join(repoRoot, "scripts", "wp01-refmain-migrate.tmp.ts");
  writeFileSync(migEntryCurrent, migrationHarness);
  try {
    esbuild(migEntryCurrent, migBundle, repoRoot);
  } finally {
    rmSync(migEntryCurrent, { force: true });
  }

  const seedOld = (dbPath) => {
    const env = {
      ...process.env,
      DATABASE_PATH: dbPath,
      NODE_ENV: "test",
      EMAIL_API_KEY: "test-key",
      EMAIL_API_BASE: "http://127.0.0.1:9",
      EMAIL_FROM: "StreamingHub <service@example.test>",
      STRIPE_SECRET_KEY: "sk_test_local",
      STRIPE_PRICE_ID: "price_test",
      STRIPE_WEBHOOK_SECRET: "whsec_test",
    };
    return env;
  };
  const runNode = (bundle, dbPath, scenario) =>
    spawnSync(process.execPath, [bundle], {
      cwd: refRoot,
      env: { ...seedOld(dbPath), SCENARIO: scenario },
      encoding: "utf8",
    });
  const inspectR2 = (dbPath) =>
    spawnSync(process.execPath, [migBundle], {
      cwd: repoRoot,
      env: { ...process.env, DATABASE_PATH: dbPath, NODE_ENV: "test" },
      encoding: "utf8",
    }).stdout;

  // 1. Referenz-main erfolgreich verarbeitet → R2.
  {
    const db = path.join(workDir, "success.db");
    const old = runNode(oldBundle, db, "success");
    assert.equal(old.status, 0, old.stderr);
    const out = inspectR2(db);
    const result = JSON.parse(out.split("REF_RESULT ")[1]);
    const row = result.rows.find((r) => r.id && r.user_id === "ref-user");
    assert.equal(row.processing_state, "legacy");
    assert.ok(row.processed_at);
    assert.equal(result.sub.status, "active");
    console.log("  ✓ Referenz-main Erfolg → R2: legacy mit Abschlussnachweis");
  }
  // 2. Referenz-main bricht nach Ereignisinsert ab → R2.
  {
    const db = path.join(workDir, "abort-insert.db");
    const old = runNode(oldBundle, db, "abort-insert");
    assert.equal(old.status, 42, "Altcode muss im Insert-Abbruch enden");
    const result = JSON.parse(inspectR2(db).split("REF_RESULT ")[1]);
    const row = result.rows.find((r) => r.processing_state === "ambiguous");
    assert.ok(row, "abgebrochener Insert wird ambiguous");
    assert.equal(row.processed_at, null);
    assert.equal(row.user_id, null);
    assert.equal(row.reconciliation_note, "legacy_without_attribution");
    console.log("  ✓ Referenz-main Abbruch nach Insert → R2: ambiguous, erhalten");
  }
  // 3. Referenz-main bricht nach Fachänderung ab → R2.
  {
    const db = path.join(workDir, "abort-effect.db");
    const old = runNode(oldBundle, db, "abort-effect");
    assert.equal(old.status, 43, "Altcode muss nach Fachänderung abbrechen");
    const result = JSON.parse(inspectR2(db).split("REF_RESULT ")[1]);
    const row = result.rows.find((r) => r.processing_state === "ambiguous");
    assert.ok(row);
    assert.equal(row.processed_at, null);
    assert.equal(result.sub.status, "past_due", "bereits erfolgte Fachänderung bleibt erhalten");
    assert.equal(result.sub.provider_subscription_id, "sub_ref");
    console.log("  ✓ Referenz-main Abbruch nach Fachänderung → R2: Zustand erhalten, ambiguous");
  }
  // 4. Referenz-main ohne Benutzerzuordnung → R2.
  {
    const db = path.join(workDir, "no-user.db");
    const old = runNode(oldBundle, db, "no-user");
    assert.equal(old.status, 0, old.stderr);
    assert.match(old.stdout, /"reason":"no_user"/);
    const result = JSON.parse(inspectR2(db).split("REF_RESULT ")[1]);
    const row = result.rows.find((r) => r.user_id === null && r.processing_state === "ambiguous");
    assert.ok(row);
    assert.equal(row.processed_at, null);
    console.log("  ✓ Referenz-main ohne Benutzer → R2: ambiguous, keine automatische Wiederholung");
  }

  console.log(
    `\nReferenz-main-Gegenprobe (${REF.slice(0, 7)}) gegen Arbeitsstand ${CURRENT_HEAD.slice(0, 7)} (${CURRENT_HEAD}) bestanden.`,
  );
  assert.match(CURRENT_HEAD, /^[0-9a-f]{40}$/, "tatsächliche HEAD-SHA muss im Protokoll stehen");
  console.log(`PROTOKOLL_SHA referenz_main=${REF} arbeitsstand=${CURRENT_HEAD}`);
} finally {
  spawnSync("git", ["worktree", "remove", "--force", refRoot], { cwd: repoRoot });
  rmSync(workDir, { recursive: true, force: true });
}
