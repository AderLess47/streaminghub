/**
 * Persistence for verified Amazon receipts: the `iap_receipts` audit rows and
 * the single `subscriptions` row that `/api/v1/me` and the dashboard read.
 *
 * WP03-02/03: Receipt audit and entitlement are separate. Only the receipt
 * stored in `subscriptions.provider_receipt_id` governs the entitlement, and
 * every write re-checks owner, channel, binding and concurrent changes inside
 * one SQLite transaction.
 */
import { randomUUID } from "node:crypto";
import { all, bit, get, nowIso, run, transaction } from "./db";
import { getEntitlements } from "./entitlements";
import {
  effectiveStatus,
  ensureSubscription,
  eventWatermark,
  getSubscription,
  markSubscriptionWatermark,
  queueStoreSubscriptionEndedTx,
  type Subscription,
  type SubscriptionStatus,
} from "./payments";
import type { AmazonReceipt, SubscriptionState } from "./amazon-iap";

export type ReceiptRow = {
  id: string;
  user_id: string;
  provider: string;
  receipt_id: string;
  app_user_id: string;
  product_id: string;
  term_sku: string | null;
  product_type: string;
  status: string;
  auto_renewing: number;
  purchase_date: string | null;
  renewal_date: string | null;
  cancel_date: string | null;
  grace_period_end: string | null;
  test_transaction: number;
  raw_response: string | null;
  verified_at: string;
  created_at: string;
};

export type SubscriptionView = {
  plan: "premium";
  status: SubscriptionStatus;
  channel: "web" | "amazon" | "apple";
  currentPeriodEnd: string | null;
  premiumActive: boolean;
};

export type ReceiptApplyReason =
  | "applied"
  | "receipt_inactive"
  | "unknown_receipt"
  | "foreign_receipt"
  | "owner_mismatch"
  | "other_channel_active"
  | "another_receipt_active"
  | "amazon_account_conflict"
  | "legacy_ambiguous"
  | "obsolete_receipt"
  | "stale_binding";

export type ReceiptBindingSnapshot = {
  stateVersion: number | null;
};

export function captureReceiptBinding(userId: string): ReceiptBindingSnapshot {
  const current = getSubscription(userId);
  return { stateVersion: current ? (current.state_version ?? 0) : null };
}

function bindingStillCurrent(userId: string, expected: ReceiptBindingSnapshot): boolean {
  const current = getSubscription(userId);
  const version = current ? (current.state_version ?? 0) : null;
  return version === expected.stateVersion;
}

export type ReceiptApplyResult = {
  /** Die Berechtigung wurde tatsächlich geschrieben/beendet. */
  applied: boolean;
  /** Genau dieser geprüfte Beleg ist jetzt wirksam und aktiv. */
  confirmed: boolean;
  reason: ReceiptApplyReason;
  outboxId: string | null;
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export function getReceipt(receiptId: string): ReceiptRow | null {
  return (
    get<ReceiptRow>(
      `SELECT * FROM iap_receipts WHERE provider = 'amazon' AND receipt_id = ?`,
      receiptId,
    ) ?? null
  );
}

export function getLatestReceipt(userId: string): ReceiptRow | null {
  return (
    get<ReceiptRow>(
      `SELECT * FROM iap_receipts
       WHERE provider = 'amazon' AND user_id = ?
       ORDER BY COALESCE(purchase_date, renewal_date, created_at) DESC, verified_at DESC
       LIMIT 1`,
      userId,
    ) ?? null
  );
}

/** Bevorzugt den gebundenen Beleg; Altbestände fallen auf die Historie zurück. */
export function getCurrentReceipt(userId: string): ReceiptRow | null {
  const subscription = getSubscription(userId);
  if (subscription?.channel === "amazon" && subscription.provider_receipt_id) {
    const bound = getReceipt(subscription.provider_receipt_id);
    if (bound && bound.user_id === userId) return bound;
  }
  return getLatestReceipt(userId);
}

/** Verifizierte SNS-Nachrichtenidentität inklusive Topic und MessageId. */
export function rtnNotificationKey(topicArn: string, messageId: string): string {
  return `amazon:rtn:${topicArn}:${messageId}`;
}

export function hasNotificationEvent(eventId: string): boolean {
  return Boolean(
    get<{ id: string }>(
      `SELECT id FROM subscription_events WHERE provider_event_id = ?`,
      eventId,
    ),
  );
}

/** Records a processed Real-Time Notification so SNS retries are no-ops. */
export function recordNotificationEvent(
  userId: string,
  eventId: string,
  payload: {
    notificationType: string;
    receiptId: string;
    messageId: string;
    topicArn: string;
  },
) {
  recordEvent(userId, `amazon.rtn.${payload.notificationType}`, eventId, payload);
}

function recordEvent(userId: string, eventType: string, providerEventId: string, payload: unknown) {
  run(
    `INSERT OR IGNORE INTO subscription_events
       (id, user_id, provider, event_type, provider_event_id, payload, created_at)
     VALUES (?, ?, 'amazon', ?, ?, ?, ?)`,
    randomUUID(),
    userId,
    eventType,
    providerEventId,
    JSON.stringify(payload).slice(0, 4000),
    nowIso(),
  );
}

function saveReceipt(params: {
  userId: string;
  appUserId: string;
  receipt: AmazonReceipt;
  state: SubscriptionState;
  rawResponse: string | null;
}) {
  const { receipt, state } = params;
  run(
    `INSERT INTO iap_receipts
       (id, user_id, provider, receipt_id, app_user_id, product_id, term_sku, product_type,
        status, auto_renewing, purchase_date, renewal_date, cancel_date, grace_period_end,
        test_transaction, raw_response, verified_at, created_at)
     VALUES (?, ?, 'amazon', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider, receipt_id) DO UPDATE SET
       status = excluded.status,
       auto_renewing = excluded.auto_renewing,
       renewal_date = excluded.renewal_date,
       cancel_date = excluded.cancel_date,
       grace_period_end = excluded.grace_period_end,
       raw_response = excluded.raw_response,
       verified_at = excluded.verified_at`,
    randomUUID(),
    params.userId,
    receipt.receiptId,
    params.appUserId,
    receipt.productId,
    receipt.termSku,
    receipt.productType,
    state.status,
    bit(receipt.autoRenewing),
    iso(receipt.purchaseDate),
    iso(receipt.renewalDate),
    iso(receipt.cancelDate),
    iso(receipt.gracePeriodEndDate),
    bit(receipt.testTransaction),
    params.rawResponse,
    nowIso(),
    nowIso(),
  );
}

function isBlockingStatus(status: SubscriptionStatus): boolean {
  return status === "active" || status === "past_due";
}

function hasActiveTrial(subscription: Subscription | null, now = Date.now()): boolean {
  if (!subscription?.trial_ends_at) return false;
  const end = Date.parse(subscription.trial_ends_at);
  return Number.isFinite(end) && end > now;
}

function customerUsedByOtherUser(userId: string, appUserId: string): boolean {
  return Boolean(
    get<{ user_id: string }>(
      `SELECT user_id FROM subscriptions
       WHERE provider = 'amazon' AND provider_customer_id = ? AND user_id <> ?`,
      appUserId,
      userId,
    ),
  );
}

class AmazonAccountConflictRollback extends Error {
  constructor() {
    super("amazon account conflict");
    this.name = "AmazonAccountConflictRollback";
  }
}

function amazonReceiptIdsOfUser(userId: string): string[] {
  return all<{ receipt_id: string }>(
    `SELECT receipt_id FROM iap_receipts WHERE provider = 'amazon' AND user_id = ?`,
    userId,
  ).map((row) => row.receipt_id);
}

/**
 * Darf ein aktiver, geprüfter Beleg die Berechtigung binden?
 * Läuft innerhalb der Schreibtransaktion und liest den aktuellen Stand frisch.
 */
function authorizeActiveBinding(params: {
  userId: string;
  appUserId: string;
  receiptId: string;
  current: Subscription | null;
}):
  | { ok: true; adopt: boolean; replace: boolean }
  | { ok: false; reason: ReceiptApplyReason } {
  const { current } = params;
  if (!current) return { ok: true, adopt: true, replace: true };

  const status = effectiveStatus(current);
  const blocking = isBlockingStatus(status);

  if (current.channel !== "amazon") {
    if (blocking) return { ok: false, reason: "other_channel_active" };
    return { ok: true, adopt: true, replace: true };
  }

  const bound = current.provider_receipt_id ?? null;
  if (bound) {
    if (bound === params.receiptId) {
      if (current.provider_customer_id && current.provider_customer_id !== params.appUserId) {
        return { ok: false, reason: "owner_mismatch" };
      }
      return { ok: true, adopt: false, replace: false };
    }
    if (blocking) return { ok: false, reason: "another_receipt_active" };
    // Beendetes Abo: Wiederkauf mit neuem Beleg (auch neuer Amazon-ID) löst ab.
    return { ok: true, adopt: true, replace: true };
  }

  // Altbestand ohne Belegbindung: nur eindeutige Fälle werden übernommen.
  const candidates = amazonReceiptIdsOfUser(params.userId);
  if (candidates.length === 1 && candidates[0] === params.receiptId) {
    if (current.provider_customer_id && current.provider_customer_id !== params.appUserId) {
      return { ok: false, reason: "owner_mismatch" };
    }
    return { ok: true, adopt: true, replace: false };
  }
  if (blocking) {
    if (candidates.length === 0) {
      if (current.provider_customer_id && current.provider_customer_id !== params.appUserId) {
        return { ok: false, reason: "amazon_account_conflict" };
      }
      return { ok: true, adopt: true, replace: false };
    }
    return {
      ok: false,
      reason: candidates.length > 1 ? "legacy_ambiguous" : "another_receipt_active",
    };
  }
  return { ok: true, adopt: true, replace: true };
}

/** Darf ein 410/abgelaufener Beleg die laufende Berechtigung beenden? */
function authorizeCancellation(params: {
  userId: string;
  receiptId: string;
  receiptAppUserId: string;
  current: Subscription | null;
}):
  | { ok: true; adopt: boolean }
  | { ok: false; reason: ReceiptApplyReason } {
  const { current } = params;
  if (!current) return { ok: false, reason: "obsolete_receipt" };
  if (current.channel !== "amazon") return { ok: false, reason: "other_channel_active" };

  const bound = current.provider_receipt_id ?? null;
  if (bound) {
    if (bound !== params.receiptId) return { ok: false, reason: "obsolete_receipt" };
    if (
      current.provider_customer_id &&
      current.provider_customer_id !== params.receiptAppUserId
    ) {
      return { ok: false, reason: "owner_mismatch" };
    }
    return { ok: true, adopt: false };
  }

  const candidates = amazonReceiptIdsOfUser(params.userId);
  if (candidates.length === 1 && candidates[0] === params.receiptId) {
    if (
      current.provider_customer_id &&
      current.provider_customer_id !== params.receiptAppUserId
    ) {
      return { ok: false, reason: "owner_mismatch" };
    }
    return { ok: true, adopt: true };
  }
  return { ok: false, reason: "legacy_ambiguous" };
}

function writeConfirmedActive(params: {
  userId: string;
  appUserId: string;
  receipt: AmazonReceipt;
  state: SubscriptionState;
  current: Subscription;
}): boolean {
  const { current, receipt, state } = params;
  const productKey = receipt.termSku ?? receipt.productId;
  const material =
    current.channel !== "amazon" ||
    current.provider !== "amazon" ||
    current.plan !== "premium" ||
    current.status !== state.status ||
    current.provider_customer_id !== params.appUserId ||
    current.provider_subscription_id !== productKey ||
    (current.provider_receipt_id ?? null) !== receipt.receiptId ||
    current.current_period_end !== state.currentPeriodEnd ||
    current.cancel_at_period_end !== bit(state.cancelAtPeriodEnd);
  if (!material) return false;

  const result = run(
    `UPDATE subscriptions SET plan = 'premium', status = ?, channel = 'amazon', provider = 'amazon',
       provider_customer_id = ?, provider_subscription_id = ?, provider_receipt_id = ?,
       current_period_end = ?, cancel_at_period_end = ?,
       state_version = state_version + 1, updated_at = ?
     WHERE user_id = ? AND state_version = ?`,
    state.status,
    params.appUserId,
    productKey,
    receipt.receiptId,
    state.currentPeriodEnd,
    bit(state.cancelAtPeriodEnd),
    nowIso(),
    params.userId,
    current.state_version ?? 0,
  );
  if (Number(result.changes ?? 0) !== 1) {
    throw new Error("subscription state changed");
  }
  return true;
}

function writeBoundCancellation(params: {
  userId: string;
  receiptId: string;
  current: Subscription;
  periodEnd: string | null;
  reason: "rvs_410" | "receipt_expired";
}): { changed: boolean; outboxId: string | null } {
  const { current } = params;
  const material =
    current.status !== "canceled" ||
    current.cancel_at_period_end !== 0 ||
    (current.provider_receipt_id ?? null) !== params.receiptId;
  const at = nowIso();
  if (material) {
    const result = run(
      `UPDATE subscriptions SET status = 'canceled', cancel_at_period_end = 0,
         provider_receipt_id = ?, current_period_end = COALESCE(current_period_end, ?),
         state_version = state_version + 1, updated_at = ?
       WHERE user_id = ? AND state_version = ?`,
      params.receiptId,
      params.periodEnd,
      at,
      params.userId,
      current.state_version ?? 0,
    );
    if (Number(result.changes ?? 0) !== 1) {
      throw new Error("subscription state changed");
    }
    markSubscriptionWatermark(params.userId, eventWatermark());
  }

  recordEvent(params.userId, "amazon.receipt.canceled", `amazon:receipt:${params.receiptId}`, {
    reason: params.reason,
  });

  // Ein laufender Trial bleibt Premium; dann keine irreführende Abschlussmail.
  if (hasActiveTrial(current)) return { changed: material, outboxId: null };

  const outboxId = queueStoreSubscriptionEndedTx({
    userId: params.userId,
    store: "amazon",
    subscriptionKey: `amazon:${params.receiptId}`,
    periodEnd: params.periodEnd,
    correlationId: `amazon:receipt:${params.receiptId}`,
  }).outboxId;
  return { changed: material, outboxId };
}

/**
 * Verarbeitet einen positiv geprüften Beleg und liefert eine ausdrückliche
 * Entscheidung für die Route (WP03-03). Der Audit-Datensatz wird nur bei
 * eigenem, passendem Beleg geschrieben; fremde Belege haben keinerlei Wirkung.
 */
export function applyVerifiedReceiptDecision(params: {
  userId: string;
  appUserId: string;
  receipt: AmazonReceipt;
  state: SubscriptionState;
  rawResponse: string | null;
  /** Stand vor dem RVS-Aufruf; verhindert, dass eine verspaetete Antwort neuere Daten ueberschreibt. */
  binding?: ReceiptBindingSnapshot;
}): ReceiptApplyResult {
  const { receipt, state } = params;
  const decide = (): ReceiptApplyResult => transaction(() => {
    if (params.binding && !bindingStillCurrent(params.userId, params.binding)) {
      return { applied: false, confirmed: false, reason: "stale_binding", outboxId: null };
    }

    const existing = getReceipt(receipt.receiptId);
    if (
      existing &&
      (existing.user_id !== params.userId || existing.app_user_id !== params.appUserId)
    ) {
      return { applied: false, confirmed: false, reason: "foreign_receipt", outboxId: null };
    }

    // Belegprotokoll: auch ein überholter/abgelaufener eigener Beleg bleibt dokumentiert.
    saveReceipt({
      userId: params.userId,
      appUserId: params.appUserId,
      receipt,
      state,
      rawResponse: params.rawResponse,
    });

    const current = getSubscription(params.userId);

    if (state.status !== "active") {
      if (!current) {
        return { applied: false, confirmed: false, reason: "receipt_inactive", outboxId: null };
      }
      const auth = authorizeCancellation({
        userId: params.userId,
        receiptId: receipt.receiptId,
        receiptAppUserId: params.appUserId,
        current,
      });
      if (!auth.ok) {
        const reason: ReceiptApplyReason =
          auth.reason === "owner_mismatch" ? "owner_mismatch" : "receipt_inactive";
        return { applied: false, confirmed: false, reason, outboxId: null };
      }
      const periodEnd =
        state.currentPeriodEnd ??
        existing?.renewal_date ??
        existing?.cancel_date ??
        current?.current_period_end ??
        null;
      const cancel = writeBoundCancellation({
        userId: params.userId,
        receiptId: receipt.receiptId,
        current: current!,
        periodEnd,
        reason: "receipt_expired",
      });
      return {
        applied: cancel.changed,
        confirmed: false,
        reason: "receipt_inactive",
        outboxId: cancel.outboxId,
      };
    }

    const auth = authorizeActiveBinding({
      userId: params.userId,
      appUserId: params.appUserId,
      receiptId: receipt.receiptId,
      current,
    });
    if (!auth.ok) {
      return { applied: false, confirmed: false, reason: auth.reason, outboxId: null };
    }

    if (customerUsedByOtherUser(params.userId, params.appUserId)) {
      // Rollback fuer den konkreten Kontokonflikt; andere DB-Fehler bleiben sichtbar.
      throw new AmazonAccountConflictRollback();
    }

    let activeCurrent = current;
    if (!activeCurrent) {
      activeCurrent = ensureSubscription(params.userId);
    }
    const changed = writeConfirmedActive({
      userId: params.userId,
      appUserId: params.appUserId,
      receipt,
      state,
      current: activeCurrent,
    });
    if (changed) {
      recordEvent(
        params.userId,
        `amazon.receipt.${state.status}`,
        `amazon:receipt:${receipt.receiptId}`,
        {
          productId: receipt.productId,
          termSku: receipt.termSku,
          cancelAtPeriodEnd: state.cancelAtPeriodEnd,
        },
      );
      markSubscriptionWatermark(params.userId, eventWatermark());
    }
    return { applied: true, confirmed: true, reason: "applied", outboxId: null };
  });

  try {
    return decide();
  } catch (error) {
    if (error instanceof AmazonAccountConflictRollback) {
      return { applied: false, confirmed: false, reason: "amazon_account_conflict", outboxId: null };
    }
    throw error;
  }
}

/** Bisherige Schnittstelle: liefert nur die eventuell erzeugte Outbox-ID. */
export function applyVerifiedReceipt(params: {
  userId: string;
  appUserId: string;
  receipt: AmazonReceipt;
  state: SubscriptionState;
  rawResponse: string | null;
}): string | null {
  return applyVerifiedReceiptDecision(params).outboxId;
}

/**
 * RVS answered 410: der Beleg ist nicht mehr gültig. Beendet nur die
 * Berechtigung, wenn genau dieser Beleg (oder ein eindeutiger Altbestand) sie
 * trägt. Unbekannte, fremde oder überholte Belege ändern keine Rechte, keine
 * Versionsmarker und keine Mails.
 */
export function applyCanceledReceiptDecision(params: {
  userId: string;
  receiptId: string;
  appUserId?: string;
  binding?: ReceiptBindingSnapshot;
}): ReceiptApplyResult {
  return transaction(() => {
    if (params.binding && !bindingStillCurrent(params.userId, params.binding)) {
      return { applied: false, confirmed: false, reason: "stale_binding", outboxId: null };
    }

    const row = get<ReceiptRow>(
      `SELECT * FROM iap_receipts WHERE provider = 'amazon' AND receipt_id = ?`,
      params.receiptId,
    );
    if (!row) {
      return { applied: false, confirmed: false, reason: "unknown_receipt", outboxId: null };
    }
    if (
      row.user_id !== params.userId ||
      (params.appUserId !== undefined && row.app_user_id !== params.appUserId)
    ) {
      return { applied: false, confirmed: false, reason: "foreign_receipt", outboxId: null };
    }

    const at = nowIso();
    run(
      `UPDATE iap_receipts SET status = 'canceled', verified_at = ?
       WHERE provider = 'amazon' AND receipt_id = ? AND user_id = ?`,
      at,
      params.receiptId,
      params.userId,
    );

    const current = getSubscription(params.userId);
    const auth = authorizeCancellation({
      userId: params.userId,
      receiptId: params.receiptId,
      receiptAppUserId: row.app_user_id,
      current,
    });
    if (!auth.ok) {
      return {
        applied: false,
        confirmed: false,
        reason: auth.reason,
        outboxId: null,
      };
    }

    const periodEnd =
      row.renewal_date ?? row.cancel_date ?? current?.current_period_end ?? null;
    const cancel = writeBoundCancellation({
      userId: params.userId,
      receiptId: params.receiptId,
      current: current!,
      periodEnd,
      reason: "rvs_410",
    });
    return {
      applied: true,
      confirmed: false,
      reason: "applied",
      outboxId: cancel.outboxId,
    };
  });
}

export function applyCanceledReceipt(params: {
  userId: string;
  receiptId: string;
  appUserId?: string;
}): string | null {
  return applyCanceledReceiptDecision(params).outboxId;
}

/**
 * Replay ist nur zulässig, wenn genau dieser Beleg das aktive, wirksame Abo
 * trägt. Allgemeines Premium (Trial, Stripe, Apple oder ein anderer Beleg)
 * bestätigt einen Kaufbeleg nicht (WP03-03).
 */
export function isActiveBoundReceipt(params: {
  userId: string;
  receiptId: string;
  appUserId: string;
}): boolean {
  const current = getSubscription(params.userId);
  if (!current || current.channel !== "amazon") return false;
  if (effectiveStatus(current) !== "active") return false;
  if (current.provider_customer_id !== params.appUserId) return false;
  const bound = current.provider_receipt_id ?? null;
  if (bound) return bound === params.receiptId;
  const candidates = amazonReceiptIdsOfUser(params.userId);
  return candidates.length === 1 && candidates[0] === params.receiptId;
}

/** Subscription shape shared by `/api/v1/me` and the Amazon endpoints. */
export function subscriptionView(userId: string): SubscriptionView {
  const subscription = getSubscription(userId);
  const status = effectiveStatus(subscription);
  return {
    plan: "premium",
    status,
    channel: subscription?.channel ?? "web",
    currentPeriodEnd: subscription?.current_period_end ?? null,
    // Wie auf der Website: der Testzeitraum zählt als Premium, auch wenn der
    // Abo-Status noch `none` ist.
    premiumActive: getEntitlements(userId).premium,
  };
}
