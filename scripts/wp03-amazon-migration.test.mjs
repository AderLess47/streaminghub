import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function runChild(databasePath, code) {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/register-ts-extensions.mjs", "--input-type=module", "-e", code],
    {
      cwd: root,
      env: { ...process.env, DATABASE_PATH: databasePath, NODE_ENV: "test", APP_URL: "https://streaminghub.test" },
      encoding: "utf8",
    },
  );
  assert.equal(
    result.status,
    0,
    `child failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result.stdout;
}

function legacyDatabase(databasePath) {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      plan TEXT NOT NULL DEFAULT 'premium',
      status TEXT NOT NULL DEFAULT 'none',
      channel TEXT NOT NULL DEFAULT 'web',
      provider TEXT NOT NULL DEFAULT 'none',
      provider_customer_id TEXT,
      provider_subscription_id TEXT,
      current_period_end TEXT,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE iap_receipts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'amazon',
      receipt_id TEXT NOT NULL,
      app_user_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      term_sku TEXT,
      product_type TEXT NOT NULL,
      status TEXT NOT NULL,
      auto_renewing INTEGER NOT NULL DEFAULT 0,
      purchase_date TEXT,
      renewal_date TEXT,
      cancel_date TEXT,
      grace_period_end TEXT,
      test_transaction INTEGER NOT NULL DEFAULT 0,
      raw_response TEXT,
      verified_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO users (id, email, created_at, updated_at)
      VALUES ('legacy-wp03', 'legacy@example.test', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO subscriptions
      (id, user_id, plan, status, channel, provider, provider_customer_id,
       provider_subscription_id, current_period_end, updated_at, created_at)
      VALUES ('sub-legacy-wp03', 'legacy-wp03', 'premium', 'active', 'amazon', 'amazon',
        'amz-legacy-wp03', 'premium_monthly', '2027-02-01T00:00:00.000Z',
        '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    INSERT INTO iap_receipts
      (id, user_id, provider, receipt_id, app_user_id, product_id, product_type, status,
       purchase_date, renewal_date, verified_at, created_at)
      VALUES ('receipt-row-legacy-wp03', 'legacy-wp03', 'amazon', 'receipt-legacy-wp03',
        'amz-legacy-wp03', 'premium_monthly', 'SUBSCRIPTION', 'active',
        '2026-12-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z',
        '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
  `);
  db.close();
}

test("WP03-02 migration is additive, preserves legacy rows and survives code rollback", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wp03-migration-"));
  const databasePath = path.join(dir, "legacy.db");
  try {
    legacyDatabase(databasePath);

    const columnsBefore = new DatabaseSync(databasePath);
    const before = columnsBefore
      .prepare("SELECT name FROM pragma_table_info('subscriptions')")
      .all()
      .map((row) => row.name);
    assert.equal(before.includes("provider_receipt_id"), false);
    columnsBefore.close();

    runChild(
      databasePath,
      `
      import assert from "node:assert/strict";
      const { all, get } = await import("./src/lib/db.ts");
      const columns = all("SELECT name FROM pragma_table_info('subscriptions')").map((row) => row.name);
      assert.ok(columns.includes("provider_receipt_id"), "additive column missing");
      const row = get("SELECT * FROM subscriptions WHERE user_id = ?", "legacy-wp03");
      assert.equal(row.status, "active");
      assert.equal(row.provider_receipt_id, null, "legacy binding must stay NULL, no silent repair");
      const index = get("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_subscriptions_receipt'");
      assert.ok(index, "binding index missing");
      `,
    );

    // Restart: the additive migration stays idempotent and keeps data untouched.
    runChild(
      databasePath,
      `
      import assert from "node:assert/strict";
      const { get, all } = await import("./src/lib/db.ts");
      const row = get("SELECT * FROM subscriptions WHERE user_id = ?", "legacy-wp03");
      assert.equal(row.status, "active");
      assert.equal(row.provider_receipt_id, null);
      const count = get("SELECT COUNT(*) AS c FROM pragma_table_info('subscriptions') WHERE name='provider_receipt_id'");
      assert.equal(count.c, 1);
      `,
    );

    // Simulated code rollback: old code writes rows without mentioning the new column.
    const oldCode = new DatabaseSync(databasePath);
    oldCode
      .prepare(
        `UPDATE subscriptions SET status = 'active', current_period_end = ?, updated_at = ?
         WHERE user_id = 'legacy-wp03'`,
      )
      .run("2027-03-01T00:00:00.000Z", "2026-12-28T00:00:00.000Z");
    oldCode
      .prepare(
        `INSERT INTO users (id, email, created_at, updated_at)
         VALUES ('rollback-wp03', 'rollback@example.test', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`,
      )
      .run();
    oldCode
      .prepare(
        `INSERT INTO subscriptions
           (id, user_id, plan, status, channel, provider, provider_customer_id,
            provider_subscription_id, current_period_end, updated_at, created_at)
         VALUES ('sub-rollback-wp03', 'rollback-wp03', 'premium', 'active', 'amazon', 'amazon',
           'amz-rollback-wp03', 'premium_monthly', '2027-03-01T00:00:00.000Z',
           '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`,
      )
      .run();
    oldCode.close();

    // New code starts again on the rolled-back schema state; ambiguous/unbound legacy stays NULL.
    runChild(
      databasePath,
      `
      import assert from "node:assert/strict";
      const { get } = await import("./src/lib/db.ts");
      const legacy = get("SELECT * FROM subscriptions WHERE user_id = ?", "legacy-wp03");
      assert.equal(legacy.provider_receipt_id, null);
      assert.equal(legacy.current_period_end, "2027-03-01T00:00:00.000Z");
      const rolled = get("SELECT * FROM subscriptions WHERE user_id = ?", "rollback-wp03");
      assert.equal(rolled.provider_receipt_id, null);
      `,
    );

    // Recovered single legacy receipt is bound only when it is uniquely verified.
    runChild(
      databasePath,
      `
      import assert from "node:assert/strict";
      const { get } = await import("./src/lib/db.ts");
      const { applyVerifiedReceiptDecision } = await import("./src/lib/amazon-subscriptions.ts");
      const { receiptState } = await import("./src/lib/amazon-iap.ts");
      const now = Date.now();
      const receipt = {
        receiptId: "receipt-legacy-wp03",
        productId: "premium_monthly",
        termSku: "premium_monthly.term.1month",
        productType: "SUBSCRIPTION",
        autoRenewing: true,
        purchaseDate: now - 86_400_000,
        renewalDate: now + 30 * 86_400_000,
        cancelDate: null,
        gracePeriodEndDate: null,
        freeTrialEndDate: null,
        testTransaction: false,
        betaProduct: false,
      };
      const outcome = applyVerifiedReceiptDecision({
        userId: "legacy-wp03",
        appUserId: "amz-legacy-wp03",
        receipt,
        state: receiptState(receipt, now),
        rawResponse: null,
      });
      assert.equal(outcome.confirmed, true);
      const row = get("SELECT provider_receipt_id, status FROM subscriptions WHERE user_id = ?", "legacy-wp03");
      assert.equal(row.provider_receipt_id, "receipt-legacy-wp03");
      assert.equal(row.status, "active");
      `,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
