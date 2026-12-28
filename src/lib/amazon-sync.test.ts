import "./ts-resolve-hooks.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, beforeEach } from "node:test";
import type { AmazonReceipt, AmazonVerifyResult } from "./amazon-iap.ts";

const databasePath = path.join(os.tmpdir(), `streaminghub-amazon-sync-${process.pid}.db`);
process.env.DATABASE_PATH = databasePath;
process.env.APP_URL = "http://localhost:3000";

const { all, get, nowIso, run } = await import("./db.ts");
const { receiptState } = await import("./amazon-iap.ts");
const { applyVerifiedReceipt, subscriptionView } = await import("./amazon-subscriptions.ts");
const { selectDueReceipts, syncAmazonReceipts } = await import("./amazon-sync.ts");

const DAY = 86_400_000;
const now = Date.now();

function seedUser(id: string) {
  run(
    `INSERT INTO users (id, email, password_hash, display_name, email_verified, created_at, updated_at)
     VALUES (?, ?, 'x', 'Test', 1, ?, ?)`,
    id,
    `${id}@example.com`,
    nowIso(),
    nowIso(),
  );
}

function receipt(overrides: Partial<AmazonReceipt> = {}): AmazonReceipt {
  return {
    receiptId: `receipt-${Math.random().toString(36).slice(2)}`,
    productId: "premium_monthly",
    termSku: "premium_monthly.term.1month",
    productType: "SUBSCRIPTION",
    autoRenewing: true,
    purchaseDate: now - DAY,
    renewalDate: now + 30 * DAY,
    cancelDate: null,
    gracePeriodEndDate: null,
    freeTrialEndDate: null,
    testTransaction: false,
    betaProduct: false,
    ...overrides,
  };
}

function grant(userId: string, appUserId: string, overrides: Partial<AmazonReceipt> = {}) {
  const value = receipt(overrides);
  applyVerifiedReceipt({
    userId,
    appUserId,
    receipt: value,
    state: receiptState(value, now),
    rawResponse: null,
  });
  return value;
}

// Every test starts from an empty schema so due-receipt queries stay predictable.
beforeEach(() => {
  for (const table of ["outbox_emails", "iap_receipts", "subscription_events", "subscriptions", "users"]) {
    run(`DELETE FROM ${table}`);
  }
});

after(() => {
  try {
    fs.rmSync(databasePath, { force: true });
  } catch {
    // Throwaway database in the temp directory.
  }
});

test("only receipts near their renewal or cancel date are due", () => {
  seedUser("sync-one");
  seedUser("sync-two");
  const dueSoon = grant("sync-one", "amazon-sync-one", { renewalDate: now + DAY });
  grant("sync-two", "amazon-sync-two", { renewalDate: now + 30 * DAY });

  const due = selectDueReceipts(now);
  const ids = due.map((row) => row.receipt_id);
  assert.equal(ids.includes(dueSoon.receiptId), true);
  assert.equal(due.length, 1);
});

test("sync stores a renewed period", async () => {
  seedUser("sync-three");
  const value = grant("sync-three", "amazon-sync-three", { renewalDate: now + DAY });

  const result = await syncAmazonReceipts({
    now,
    verify: async () => ({
      ok: true,
      receipt: { ...value, renewalDate: now + 31 * DAY },
    }),
  });

  assert.deepEqual(result, { checked: 1, updated: 1, canceled: 0, failed: 0 });
  assert.equal(
    subscriptionView("sync-three").currentPeriodEnd,
    new Date(now + 31 * DAY).toISOString(),
  );
  assert.equal(subscriptionView("sync-three").premiumActive, true);
});

test("sync ends premium when RVS reports a canceled receipt", async () => {
  seedUser("sync-four");
  grant("sync-four", "amazon-sync-four", { renewalDate: now + DAY });

  const canceled: AmazonVerifyResult = { ok: false, code: "canceled" };
  const result = await syncAmazonReceipts({ now, verify: async () => canceled });

  assert.deepEqual(result, { checked: 1, updated: 0, canceled: 1, failed: 0 });
  assert.equal(subscriptionView("sync-four").premiumActive, false);
});

test("sync counts failed verifications and keeps the current state", async () => {
  seedUser("sync-five");
  grant("sync-five", "amazon-sync-five", { renewalDate: now + DAY });

  const failed: AmazonVerifyResult = { ok: false, code: "provider_error" };
  const result = await syncAmazonReceipts({ now, verify: async () => failed });

  assert.deepEqual(result, { checked: 1, updated: 0, canceled: 0, failed: 1 });
  assert.equal(subscriptionView("sync-five").premiumActive, true);
});

test("sync does not let a late RVS answer overwrite a newer state", async () => {
  seedUser("sync-stale-active");
  const value = grant("sync-stale-active", "amazon-sync-stale-active", {
    receiptId: "receipt-sync-stale-active",
    renewalDate: now + DAY,
  });
  const newer = now + 60 * DAY;
  const older = now + 45 * DAY;
  let calls = 0;

  await syncAmazonReceipts({
    now,
    verify: async () => {
      calls += 1;
      if (calls === 1) {
        grant("sync-stale-active", "amazon-sync-stale-active", {
          receiptId: value.receiptId,
          renewalDate: newer,
        });
        return { ok: true, receipt: { ...value, renewalDate: older } };
      }
      return { ok: true, receipt: { ...value, renewalDate: newer } };
    },
  });

  assert.equal(calls, 2, "a stale verification result is re-verified");
  assert.equal(subscriptionView("sync-stale-active").currentPeriodEnd, new Date(newer).toISOString());
  assert.equal(
    get<{ renewal_date: string }>(`SELECT renewal_date FROM iap_receipts WHERE receipt_id = ?`, value.receiptId)?.renewal_date,
    new Date(newer).toISOString(),
  );
});

test("sync does not let a late cancellation end a newer state", async () => {
  seedUser("sync-stale-cancel");
  const value = grant("sync-stale-cancel", "amazon-sync-stale-cancel", {
    receiptId: "receipt-sync-stale-cancel",
    renewalDate: now + DAY,
  });
  const newer = now + 60 * DAY;
  let calls = 0;

  await syncAmazonReceipts({
    now,
    verify: async () => {
      calls += 1;
      if (calls === 1) {
        grant("sync-stale-cancel", "amazon-sync-stale-cancel", {
          receiptId: value.receiptId,
          renewalDate: newer,
        });
        return { ok: false, code: "canceled" };
      }
      return { ok: true, receipt: { ...value, renewalDate: newer } };
    },
  });

  assert.equal(calls, 2, "a stale cancellation is re-verified");
  assert.equal(subscriptionView("sync-stale-cancel").status, "active");
  assert.equal(subscriptionView("sync-stale-cancel").currentPeriodEnd, new Date(newer).toISOString());
  assert.equal(all<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)[0].c, 0);
});

test("sync reports an Amazon account conflict without an uncaught error", async () => {
  seedUser("sync-owner");
  seedUser("sync-conflict");
  grant("sync-owner", "amazon-sync-shared", {
    receiptId: "receipt-sync-owner",
    renewalDate: now + 30 * DAY,
  });
  const at = nowIso();
  run(
    `INSERT INTO iap_receipts (id, user_id, provider, receipt_id, app_user_id, product_id, product_type,
       status, auto_renewing, purchase_date, renewal_date, verified_at, created_at)
     VALUES ('row-sync-conflict', 'sync-conflict', 'amazon', 'receipt-sync-conflict', 'amazon-sync-shared',
       'premium_monthly', 'SUBSCRIPTION', 'active', 0, ?, ?, ?, ?)`,
    new Date(now - 32 * DAY).toISOString(),
    new Date(now + DAY).toISOString(),
    at,
    at,
  );
  const before = get<{ status: string; app_user_id: string }>(
    `SELECT status, app_user_id FROM iap_receipts WHERE receipt_id = 'receipt-sync-conflict'`,
  );

  const result = await syncAmazonReceipts({
    now,
    verify: async () => ({
      ok: true,
      receipt: receipt({
        receiptId: "receipt-sync-conflict",
        renewalDate: now + 30 * DAY,
      }),
    }),
  });

  assert.equal(result.updated, 0, "a conflict does not grant the second account");
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM subscriptions WHERE user_id = 'sync-conflict'`)?.c, 0);
  assert.equal(subscriptionView("sync-conflict").premiumActive, false);
  assert.equal(subscriptionView("sync-owner").premiumActive, true);
  assert.deepEqual(
    get<{ status: string; app_user_id: string }>(
      `SELECT status, app_user_id FROM iap_receipts WHERE receipt_id = 'receipt-sync-conflict'`,
    ),
    before,
    "the conflict rolls the receipt audit back",
  );
  assert.equal(all<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)[0].c, 0);
});

test("a sync run records its summary once", async () => {
  seedUser("sync-six");
  grant("sync-six", "amazon-sync-six", { renewalDate: now + DAY });

  const failed: AmazonVerifyResult = { ok: false, code: "provider_error" };
  const options = { now, verify: async () => failed };
  await syncAmazonReceipts(options);
  await syncAmazonReceipts(options);

  const row = get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM subscription_events WHERE event_type = 'amazon.sync'`,
  );
  assert.equal(row?.count, 1);
});
