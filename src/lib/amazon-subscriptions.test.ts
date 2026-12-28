import "./ts-resolve-hooks.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import type { AmazonReceipt } from "./amazon-iap.ts";

const databasePath = path.join(os.tmpdir(), `streaminghub-amazon-${process.pid}.db`);
process.env.DATABASE_PATH = databasePath;
process.env.APP_URL = "http://localhost:3000";

const { get, nowIso, run } = await import("./db.ts");
const { receiptState } = await import("./amazon-iap.ts");
const {
  applyCanceledReceipt,
  applyCanceledReceiptDecision,
  applyVerifiedReceipt,
  applyVerifiedReceiptDecision,
  getReceipt,
  isActiveBoundReceipt,
  subscriptionView,
} = await import("./amazon-subscriptions.ts");
const { cancelSubscription, createWebCheckout, getSubscription } = await import("./payments.ts");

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

after(() => {
  try {
    fs.rmSync(databasePath, { force: true });
  } catch {
    // The database file is a throwaway in the temp directory.
  }
});

test("a verified receipt activates Amazon premium exactly once", () => {
  seedUser("user-one");
  const value = grant("user-one", "amazon-customer-one");

  const view = subscriptionView("user-one");
  assert.equal(view.channel, "amazon");
  assert.equal(view.status, "active");
  assert.equal(view.premiumActive, true);
  assert.equal(view.currentPeriodEnd, new Date(now + 30 * DAY).toISOString());

  // Replaying the same receipt must not create a second row or event.
  grant("user-one", "amazon-customer-one", { receiptId: value.receiptId });
  const rows = get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM iap_receipts WHERE user_id = ?`,
    "user-one",
  );
  assert.equal(rows?.count, 1);
  assert.equal(getReceipt(value.receiptId)?.status, "active");
});

test("a receipt RVS no longer honours removes premium", () => {
  seedUser("user-two");
  const value = grant("user-two", "amazon-customer-two");
  assert.equal(subscriptionView("user-two").premiumActive, true);

  applyCanceledReceipt({ userId: "user-two", receiptId: value.receiptId });

  const view = subscriptionView("user-two");
  assert.equal(view.status, "canceled");
  assert.equal(view.premiumActive, false);
  assert.equal(getReceipt(value.receiptId)?.status, "canceled");
});

test("an Amazon subscription cannot be cancelled on the website", async () => {
  seedUser("user-three");
  grant("user-three", "amazon-customer-three");

  const result = await cancelSubscription("user-three");
  assert.equal(result.ok, false);
  assert.match(result.message, /Amazon/);
});

test("an active Amazon subscription blocks a second web checkout", async () => {
  seedUser("user-four");
  grant("user-four", "amazon-customer-four");

  const result = await createWebCheckout({
    userId: "user-four",
    email: "user-four@example.com",
    locale: "de",
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "already_active");
});

test("one Amazon customer cannot hold premium on two accounts", () => {
  seedUser("user-five");
  seedUser("user-six");
  const first = grant("user-five", "amazon-customer-shared");
  const beforeOutbox = get<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)!.c;

  const second = receipt({ receiptId: "receipt-second-account", renewalDate: now + 40 * DAY });
  const outcome = applyVerifiedReceiptDecision({
    userId: "user-six",
    appUserId: "amazon-customer-shared",
    receipt: second,
    state: receiptState(second, now),
    rawResponse: null,
  });
  assert.deepEqual(outcome, {
    applied: false,
    confirmed: false,
    reason: "amazon_account_conflict",
    outboxId: null,
  });
  assert.equal(getReceipt(second.receiptId), null, "the conflict rolls the receipt audit back");
  assert.equal(getSubscription("user-six"), null);
  assert.equal(getReceipt(first.receiptId)?.user_id, "user-five");
  assert.equal(subscriptionView("user-six").premiumActive, false);
  assert.equal(subscriptionView("user-five").premiumActive, true);
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)!.c, beforeOutbox);
  const unique = get<{ sql: string }>(
    `SELECT sql FROM sqlite_master WHERE name = 'idx_subs_amazon_customer'`,
  );
  assert.match(unique?.sql ?? "", /UNIQUE/i, "the database UNIQUE guard stays in place");
});

test("an obsolete receipt cannot cancel or bump a newer active binding", () => {
  seedUser("user-binding");
  const oldReceipt = grant("user-binding", "amazon-binding", {
    receiptId: "receipt-old-binding",
    purchaseDate: now - 60 * DAY,
    renewalDate: now - 30 * DAY,
  });
  const currentReceipt = grant("user-binding", "amazon-binding", {
    receiptId: "receipt-current-binding",
    purchaseDate: now - DAY,
    renewalDate: now + 30 * DAY,
  });
  const before = getSubscription("user-binding")!;
  const outboxBefore = get<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)!.c;

  const canceled = applyCanceledReceiptDecision({
    userId: "user-binding",
    receiptId: oldReceipt.receiptId,
    appUserId: "amazon-binding",
  });
  assert.equal(canceled.applied, false);
  assert.equal(canceled.outboxId, null);
  assert.equal(getSubscription("user-binding")!.state_version, before.state_version);
  assert.equal(getSubscription("user-binding")!.provider_receipt_id, currentReceipt.receiptId);
  assert.equal(subscriptionView("user-binding").premiumActive, true);
  assert.equal(getReceipt(oldReceipt.receiptId)?.status, "canceled", "receipt audit still records it");
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)!.c, outboxBefore);

  const staleReceipt = { ...oldReceipt, renewalDate: now + 10 * DAY };
  const staleActive = applyVerifiedReceiptDecision({
    userId: "user-binding",
    appUserId: "amazon-binding",
    receipt: staleReceipt,
    state: receiptState(staleReceipt, now),
    rawResponse: null,
  });
  assert.equal(staleActive.confirmed, false);
  assert.equal(staleActive.applied, false);
  assert.equal(getSubscription("user-binding")!.provider_receipt_id, currentReceipt.receiptId);
  assert.equal(getSubscription("user-binding")!.state_version, before.state_version);
});

test("a legacy Amazon row without binding is adopted only when exactly one receipt exists", () => {
  seedUser("user-legacy-one");
  seedUser("user-legacy-many");
  for (const [userId, receiptId, appUserId] of [
    ["user-legacy-one", "receipt-legacy-one", "amz-legacy-one"],
    ["user-legacy-many", "receipt-legacy-a", "amz-legacy-many"],
  ] as const) {
    const at = nowIso();
    run(
      `INSERT INTO subscriptions (id, user_id, plan, status, channel, provider,
         provider_customer_id, provider_subscription_id, current_period_end, updated_at, created_at)
       VALUES (?, ?, 'premium', 'active', 'amazon', 'amazon', ?, 'premium_monthly', ?, ?, ?)`,
      `sub-${userId}`,
      userId,
      appUserId,
      new Date(now + 30 * DAY).toISOString(),
      at,
      at,
    );
    run(
      `INSERT INTO iap_receipts (id, user_id, provider, receipt_id, app_user_id, product_id,
         product_type, status, purchase_date, renewal_date, verified_at, created_at)
       VALUES (?, ?, 'amazon', ?, ?, 'premium_monthly', 'SUBSCRIPTION', 'active', ?, ?, ?, ?)`,
      `row-${receiptId}`,
      userId,
      receiptId,
      appUserId,
      new Date(now - DAY).toISOString(),
      new Date(now + 30 * DAY).toISOString(),
      at,
      at,
    );
  }

  const singleReceipt = receipt({
    receiptId: "receipt-legacy-one",
    purchaseDate: now - DAY,
    renewalDate: now + 40 * DAY,
  });
  const single = applyVerifiedReceiptDecision({
    userId: "user-legacy-one",
    appUserId: "amz-legacy-one",
    receipt: singleReceipt,
    state: receiptState(singleReceipt, now),
    rawResponse: null,
  });
  assert.equal(single.confirmed, true);
  assert.equal(getSubscription("user-legacy-one")!.provider_receipt_id, "receipt-legacy-one");

  const at = nowIso();
  run(
    `INSERT INTO iap_receipts (id, user_id, provider, receipt_id, app_user_id, product_id,
       product_type, status, purchase_date, renewal_date, verified_at, created_at)
     VALUES ('row-receipt-legacy-b', 'user-legacy-many', 'amazon', 'receipt-legacy-b', 'amz-legacy-many',
       'premium_monthly', 'SUBSCRIPTION', 'active', ?, ?, ?, ?)`,
    new Date(now - 10 * DAY).toISOString(),
    new Date(now + 20 * DAY).toISOString(),
    at,
    at,
  );
  const before = getSubscription("user-legacy-many")!;
  const outboxBefore = get<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)!.c;
  const ambiguousReceipt = receipt({
    receiptId: "receipt-legacy-b",
    renewalDate: now + 50 * DAY,
  });
  const ambiguous = applyVerifiedReceiptDecision({
    userId: "user-legacy-many",
    appUserId: "amz-legacy-many",
    receipt: ambiguousReceipt,
    state: receiptState(ambiguousReceipt, now),
    rawResponse: null,
  });
  assert.equal(ambiguous.confirmed, false);
  assert.equal(ambiguous.reason, "legacy_ambiguous");
  assert.equal(getSubscription("user-legacy-many")!.provider_receipt_id, null);
  assert.equal(getSubscription("user-legacy-many")!.state_version, before.state_version);
  assert.equal(get<{ c: number }>(`SELECT COUNT(*) AS c FROM outbox_emails`)!.c, outboxBefore);
});

test("a trial or another active channel does not confirm an unbound receipt", () => {
  seedUser("user-trial-confirm");
  const at = nowIso();
  run(
    `INSERT INTO subscriptions (id, user_id, plan, status, channel, provider, trial_ends_at, updated_at, created_at)
     VALUES ('sub-user-trial-confirm', 'user-trial-confirm', 'premium', 'none', 'web', 'none', ?, ?, ?)`,
    new Date(now + 5 * DAY).toISOString(),
    at,
    at,
  );
  const expiredReceipt = receipt({
    receiptId: "receipt-expired-check",
    renewalDate: now - DAY,
  });
  const state = receiptState(expiredReceipt, now);
  const outcome = applyVerifiedReceiptDecision({
    userId: "user-trial-confirm",
    appUserId: "amz-trial-confirm",
    receipt: expiredReceipt,
    state,
    rawResponse: null,
  });
  assert.equal(outcome.confirmed, false);
  assert.equal(getSubscription("user-trial-confirm")!.channel, "web");
  assert.equal(getSubscription("user-trial-confirm")!.trial_ends_at, new Date(now + 5 * DAY).toISOString());
  assert.equal(isActiveBoundReceipt({
    userId: "user-trial-confirm",
    receiptId: "receipt-expired-check",
    appUserId: "amz-trial-confirm",
  }), false);
  assert.equal(subscriptionView("user-trial-confirm").premiumActive, true);
});
