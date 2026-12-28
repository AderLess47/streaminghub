import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { all, get, nowIso, run, transaction } from "./db";
import { freeDeviceLimit, revokeDevicesOverLimit } from "./device-access";
import { env, isBillingConfigured } from "./env";
import {
  OUTBOX_MAX_TOTAL_ATTEMPTS,
  cancelOutboxMailByDedupeKey,
  paymentFailedMail,
  paymentFailedSupportNotice,
  paymentRecoveredMail,
  purchaseConfirmationMail,
  deliverOutboxMail,
  enqueueMailSync,
  storeSubscriptionEndedMail,
  storeSubscriptionRefundedMail,
  subscriptionEndedMail,
} from "./mail";
import {
  billingIntervalOf,
  cents,
  PREMIUM_PLAN_ID,
  PREMIUM_PRICE_EUR,
} from "./pricing";

// Weiterhin von hier exportiert, damit bestehende Importe unverändert bleiben.
export { PREMIUM_PLAN_ID, PREMIUM_PRICE_EUR };

const STRIPE_TIMEOUT_MS = 10_000;

export type CheckoutOutcome =
  | {
      ok: true;
      url: string;
      sessionId: string;
      attemptId?: string;
      consentAcceptedAt?: string;
      consentVersion?: string;
      expiresAt?: string;
      resumed?: boolean;
    }
  | {
      ok: false;
      code:
        | "not_configured"
        | "already_active"
        | "unsupported_channel"
        | "provider_error"
        | "stale"
        | "in_progress"
        | "expiry_failed";
      message: string;
      attemptId?: string;
      consentAcceptedAt?: string;
      consentVersion?: string;
    };

export type SubscriptionStatus =
  | "none"
  | "pending"
  | "active"
  | "past_due"
  | "canceled"
  | "incomplete";

export type Subscription = {
  id: string;
  user_id: string;
  status: SubscriptionStatus;
  channel: "web" | "amazon" | "apple";
  provider: string;
  provider_customer_id: string | null;
  provider_subscription_id: string | null;
  /** Wirksamer Beleg (WP03-02); NULL bei Altbeständen ohne eindeutige Bindung. */
  provider_receipt_id?: string | null;
  current_period_end: string | null;
  cancel_at_period_end: number;
  updated_at: string;
  // Seit dem Abo-Modell zusätzlich vorhanden (per Migration ergänzt). Der
  // Status bleibt die Laufzeit-Wahrheit; diese Felder beschreiben Tarif,
  // Abrechnung und Trial.
  plan?: string;
  billing_interval?: string | null;
  provider_price_id?: string | null;
  price_cents?: number | null;
  started_at?: string | null;
  canceled_at?: string | null;
  trial_started_at?: string | null;
  trial_ends_at?: string | null;
  trial_source?: string | null;
  trial_used_at?: string | null;
  trial_converted_at?: string | null;
  trial_reminder_sent_at?: string | null;
  trial_ended_at?: string | null;
  /** Rabatt, der beim Checkout oder für die Kündigungs-Rettung hinterlegt wurde. */
  coupon_id?: string | null;
  retention_outcome?: "accepted" | "declined" | null;
  retention_decided_at?: string | null;
  event_watermark?: string | null;
  /** Fachliche Revision; jede Status-/Identitätsänderung erhöht sie (R2). */
  state_version?: number;
};

type StripeSubscriptionObject = {
  id?: string;
  status?: string;
  customer?: unknown;
  current_period_end?: number;
  cancel_at_period_end?: boolean;
  metadata?: Record<string, string>;
  items?: { data?: { price?: { id?: string; unit_amount?: number | null } }[] };
};

/**
 * Tarif und Abrechnung aus dem abgeschlossenen Preis. Unbekannte Preise (etwa
 * Alt-Abos mit dem frueheren Betrag) bleiben unbenannt, damit dort nichts
 * umgeschrieben wird.
 */
function planPatch(priceId: string | undefined): { plan?: string; billingInterval?: "month" | "year" } {
  if (!priceId) return {};
  if (env.billing.stripeAnnualPriceId && priceId === env.billing.stripeAnnualPriceId) {
    return { plan: "standard_annual", billingInterval: "year" };
  }
  if (priceId === env.billing.stripePriceId) {
    return { plan: "standard_monthly", billingInterval: "month" };
  }
  return {};
}

export function getSubscription(userId: string): Subscription | null {
  return (
    get<Subscription>(`SELECT * FROM subscriptions WHERE user_id = ?`, userId) ?? null
  );
}

export function ensureSubscription(userId: string): Subscription {
  const existing = getSubscription(userId);
  if (existing) return existing;
  const id = randomUUID();
  const now = nowIso();
  run(
    `INSERT INTO subscriptions (id, user_id, plan, status, channel, provider, updated_at, created_at)
     VALUES (?, ?, 'premium', 'none', 'web', 'none', ?, ?)`,
    id,
    userId,
    now,
    now,
  );
  return getSubscription(userId)!;
}

export function effectiveStatus(subscription: Subscription | null): SubscriptionStatus {
  if (!subscription) return "none";
  if (subscription.status === "active" && subscription.current_period_end) {
    const end = new Date(subscription.current_period_end).getTime();
    if (Number.isFinite(end) && end < Date.now()) return "canceled";
  }
  return subscription.status;
}

export const billingConfigured = isBillingConfigured;

/* ------------------------------- stripe api ------------------------------- */

async function stripeRequest(path: string, init: RequestInit = {}) {
  return fetch(`${env.billing.stripeApiBase}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.billing.stripeSecretKey}`,
      "user-agent": "StreamingHub/1.0",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(Number(env.billing.stripeTimeoutMs ?? STRIPE_TIMEOUT_MS)),
  });
}

function idOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string") {
    return (value as { id: string }).id;
  }
  return null;
}

function isoFromSeconds(seconds: number | undefined | null) {
  if (!seconds || !Number.isFinite(seconds)) return undefined;
  return new Date(seconds * 1000).toISOString();
}

function mapStripeStatus(status: string | undefined): SubscriptionStatus {
  switch (status) {
    case "active":
    case "trialing":
      return "active";
    case "past_due":
    case "unpaid":
      return "past_due";
    case "canceled":
    case "incomplete_expired":
    case "paused":
      return "canceled";
    case "incomplete":
      return "incomplete";
    default:
      return "pending";
  }
}

/* -------------------- WP-01 R8: gemeinsame Zahlungsregeln -------------------- */

/**
 * Einheitliche Zahlungsstatus-Regel für Webhook, Reconcile und Recovery.
 * Nur ausdrücklich bezahlte Sitzungen oder solche ohne Zahlungspflicht dürfen
 * eine neue Berechtigung auslösen. `undefined` bleibt für bestehende
 * Webhook-/Fixture-Formate ohne Zahlungspflicht zulässig; jedes andere
 * ausdrückliche Status (insbesondere `unpaid`) ist ungeklärt.
 */
type CheckoutPaymentRule = {
  settled: boolean;
  reason: "paid" | "no_payment_required" | "not_required_by_absence" | "unpaid" | "other";
};

function checkoutPaymentRule(paymentStatus: unknown): CheckoutPaymentRule {
  if (paymentStatus === undefined) {
    return { settled: true, reason: "not_required_by_absence" };
  }
  if (paymentStatus === "paid") return { settled: true, reason: "paid" };
  if (paymentStatus === "no_payment_required") {
    return { settled: true, reason: "no_payment_required" };
  }
  if (paymentStatus === "unpaid") return { settled: false, reason: "unpaid" };
  return { settled: false, reason: "other" };
}

type CheckoutCompletionDecision = {
  active: boolean;
  payment: CheckoutPaymentRule;
  closeReason: "payment_pending" | "subscription_changed";
  reason:
    | "active"
    | "session_not_complete"
    | "payment_unsettled"
    | "subscription_not_active";
};

/**
 * Gemeinsame Übergangsentscheidung: Eine neue aktive Berechtigung entsteht
 * nur bei vollständiger Sitzung, geklärter Zahlung und aktivem Anbieter-Abo.
 * Andere Fälle bleiben sichtbar blockiert und dürfen keine Bestätigung mailen.
 */
function evaluateCheckoutCompletion(input: {
  sessionStatus: unknown;
  paymentStatus: unknown;
  subscriptionStatus: SubscriptionStatus;
}): CheckoutCompletionDecision {
  const payment = checkoutPaymentRule(input.paymentStatus);
  if (input.sessionStatus !== "complete") {
    return {
      active: false,
      payment,
      closeReason: "payment_pending",
      reason: "session_not_complete",
    };
  }
  if (!payment.settled) {
    return {
      active: false,
      payment,
      closeReason: "payment_pending",
      reason: "payment_unsettled",
    };
  }
  if (input.subscriptionStatus !== "active") {
    return {
      active: false,
      payment,
      closeReason: "payment_pending",
      reason: "subscription_not_active",
    };
  }
  return {
    active: true,
    payment,
    closeReason: "subscription_changed",
    reason: "active",
  };
}

type PaymentOwnerEvidence = {
  expectedSessionId?: string | null;
  observedSessionId?: string | null;
  signedInUserId?: string | null;
  metadataUserId?: string | null;
  clientReferenceId?: string | null;
  customerId?: string | null;
  subscriptionId?: string | null;
  providerSubscriptionMetadataUserId?: string | null;
  providerSubscriptionCustomerId?: string | null;
};

type PaymentOwnerResolution =
  | { ok: true; userId: string }
  | {
      ok: false;
      reason:
        | "no_user"
        | "session_id_mismatch"
        | "customer_identity_mismatch"
        | "subscription_identity_mismatch"
        | "account_identity_conflict";
      details: string[];
    };

function findUserIdsByCustomerId(customerId: string | null | undefined) {
  if (!customerId) return [] as string[];
  return all<{ user_id: string }>(
    `SELECT DISTINCT user_id FROM subscriptions WHERE provider_customer_id = ?`,
    customerId,
  ).map((row) => row.user_id);
}

function findUserIdsBySubscriptionId(subscriptionId: string | null | undefined) {
  if (!subscriptionId) return [] as string[];
  return all<{ user_id: string }>(
    `SELECT DISTINCT user_id FROM subscriptions WHERE provider_subscription_id = ?`,
    subscriptionId,
  ).map((row) => row.user_id);
}

/**
 * WP-01 R8/R7-01 + R8-01: Alle verfügbaren unabhängigen Kontobeweise werden
 * gleichrangig geprüft. Keine Feldpriorität darf einen Widerspruch übergehen.
 * Quellen sind erwartete und beobachtete Sitzungs-ID, lokaler Checkout-Vorgang,
 * metadata.userId, client_reference_id sowie lokale und Anbieter-Zuordnungen
 * von Kunde und Abo. Das aktuell angemeldete Konto ist nur ein
 * Widerspruchsmerkmal und allein kein Eigentumsnachweis für eine externe
 * Checkout-Sitzung.
 */
function resolvePaymentOwner(evidence: PaymentOwnerEvidence): PaymentOwnerResolution {
  if (
    evidence.expectedSessionId &&
    evidence.observedSessionId !== evidence.expectedSessionId
  ) {
    return {
      ok: false,
      reason: "session_id_mismatch",
      details: [
        `expected_session=${evidence.expectedSessionId}`,
        `observed_session=${evidence.observedSessionId ?? "<missing>"}`,
      ],
    };
  }

  const owners = new Map<string, Set<string>>();
  const add = (source: string, value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const set = owners.get(source) ?? new Set<string>();
    set.add(trimmed);
    owners.set(source, set);
  };

  const signedInUserId =
    typeof evidence.signedInUserId === "string" ? evidence.signedInUserId.trim() : "";
  add("metadata", evidence.metadataUserId);
  add("client_reference", evidence.clientReferenceId);
  add("provider_subscription_metadata", evidence.providerSubscriptionMetadataUserId);

  const sessionId = evidence.observedSessionId ?? evidence.expectedSessionId ?? null;
  if (sessionId) {
    for (const row of all<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM checkout_attempts WHERE provider_session_id = ?`,
      sessionId,
    )) {
      add("local_attempt", row.user_id);
    }
  }
  for (const uid of findUserIdsByCustomerId(evidence.customerId)) {
    add("local_customer", uid);
  }
  for (const uid of findUserIdsByCustomerId(evidence.providerSubscriptionCustomerId)) {
    add("provider_subscription_customer", uid);
  }
  for (const uid of findUserIdsBySubscriptionId(evidence.subscriptionId)) {
    add("local_subscription", uid);
  }

  const independentOwners = new Set<string>();
  for (const values of owners.values()) {
    for (const value of values) independentOwners.add(value);
  }
  const details = [
    ...(signedInUserId ? [`signed_in=${signedInUserId}`] : []),
    ...[...owners.entries()].flatMap(([source, values]) =>
      [...values].sort().map((value) => `${source}=${value}`),
    ),
  ];

  if (independentOwners.size === 0) {
    return { ok: false, reason: "no_user", details };
  }
  const allOwners = new Set(independentOwners);
  if (signedInUserId) allOwners.add(signedInUserId);
  if (
    evidence.customerId &&
    evidence.providerSubscriptionCustomerId &&
    evidence.customerId !== evidence.providerSubscriptionCustomerId
  ) {
    details.push(
      `session_customer=${evidence.customerId}`,
      `subscription_customer=${evidence.providerSubscriptionCustomerId}`,
    );
    return { ok: false, reason: "customer_identity_mismatch", details };
  }
  if (allOwners.size > 1) {
    if (owners.has("local_customer") || owners.has("provider_subscription_customer")) {
      return { ok: false, reason: "customer_identity_mismatch", details };
    }
    if (owners.has("local_subscription")) {
      return { ok: false, reason: "subscription_identity_mismatch", details };
    }
    return { ok: false, reason: "account_identity_conflict", details };
  }
  return { ok: true, userId: [...allOwners][0] };
}

function patchSubscription(
  userId: string,
  patch: {
    status?: SubscriptionStatus;
    customerId?: string | null;
    subscriptionId?: string | null;
    periodEnd?: string | null;
    cancelAtPeriodEnd?: boolean;
    /** Betrag des abgeschlossenen Preises in Cent, damit die Anzeige stimmt. */
    priceCents?: number | null;
    priceId?: string | null;
    /** Tarif und Abrechnung, abgeleitet aus dem abgeschlossenen Preis. */
    plan?: string | null;
    billingInterval?: "month" | "year" | null;
  },
  expectedVersion?: number,
): { version: number; changed: boolean } {
  const current = ensureSubscription(userId);
  const currentVersion = current.state_version ?? 0;
  if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
    throw new SubscriptionStateChangedError();
  }
  const result = run(
    `UPDATE subscriptions SET status = ?, provider = 'stripe', channel = 'web',
       provider_customer_id = ?, provider_subscription_id = ?, current_period_end = ?,
       cancel_at_period_end = ?, price_cents = ?, provider_price_id = ?, plan = ?, billing_interval = ?,
       state_version = state_version + 1, updated_at = ?
     WHERE user_id = ?${expectedVersion !== undefined ? " AND state_version = ?" : ""}`,
    patch.status ?? current.status,
    patch.customerId === undefined ? current.provider_customer_id : patch.customerId,
    patch.subscriptionId === undefined ? current.provider_subscription_id : patch.subscriptionId,
    patch.periodEnd === undefined ? current.current_period_end : patch.periodEnd,
    patch.cancelAtPeriodEnd === undefined
      ? current.cancel_at_period_end
      : patch.cancelAtPeriodEnd
        ? 1
        : 0,
    patch.priceCents === undefined ? (current.price_cents ?? null) : patch.priceCents,
    patch.priceId === undefined ? (current.provider_price_id ?? null) : patch.priceId,
    patch.plan === undefined ? (current.plan ?? "premium") : (patch.plan ?? "premium"),
    patch.billingInterval === undefined
      ? (current.billing_interval ?? null)
      : patch.billingInterval,
    nowIso(),
    userId,
    ...(expectedVersion !== undefined ? [expectedVersion] : []),
  );
  if (Number(result.changes ?? 0) !== 1) throw new SubscriptionStateChangedError();
  return { version: currentVersion + 1, changed: true };
}

/** Signalisiert eine zwischenzeitliche Änderung des Abonnements (R1-03). */
class SubscriptionStateChangedError extends Error {
  constructor() {
    super("subscription state changed");
    this.name = "SubscriptionStateChangedError";
  }
}

async function fetchSubscription(subscriptionId: string) {
  try {
    const response = await stripeRequest(`/v1/subscriptions/${encodeURIComponent(subscriptionId)}`);
    if (!response.ok) return null;
    return (await response.json()) as StripeSubscriptionObject;
  } catch {
    return null;
  }
}

/**
 * Creates a Stripe-hosted subscription checkout session for the web
 * (sideload) distribution channel.
 *
 * Amazon Appstore builds must not link to external checkout – those
 * subscriptions are handled by Amazon In-App Purchasing and are recorded via
 * the admin/provider sync instead (channel = 'amazon').
 */
/** Lease eines Anbieteraufrufs; nach Ablauf darf ein Retry denselben
 *  Vorgang mit demselben Idempotenzschlüssel fortsetzen. */
const CHECKOUT_ATTEMPT_LEASE_MS = 15_000;
/** Lease eines Ablauf-/Recovery-Anbieteraufrufs (Schutz vor Doppelarbeit). */
export const CHECKOUT_EXPIRY_CLAIM_LEASE_MS = 60_000;
/** Gültigkeitsdauer eines logischen Kaufversuchs. */
export const CHECKOUT_ATTEMPT_TTL_MS = 30 * 60_000;
/** Sicheres Zeitfenster für die Wiederverwendung eines Anbieterschlüssels.
 *  Stripe hält Idempotenzschlüssel 24 Stunden; 23 Stunden lassen Sicherheits-
 *  abstand und verhindern eine neue Erstellung über einen abgelaufenen Schlüssel. */
export const CHECKOUT_PROVIDER_KEY_WINDOW_MS = 23 * 60 * 60_000;
/** Begrenzter automatischer Wiederanlauf für Ablauf-/Recovery-Vorgänge. */
export const MAX_CHECKOUT_EXPIRY_ATTEMPTS = 5;
export const CHECKOUT_RECOVERY_BASE_DELAY_MS = 30_000;
export const CHECKOUT_RECOVERY_MAX_DELAY_MS = 3_600_000;

const CHECKOUT_ATTEMPT_ACTIVE_SQL = "('creating', 'ready', 'expiring')";

type CheckoutAttemptStatus =
  | "creating"
  | "ready"
  | "expiring"
  | "completed"
  | "expired"
  | "aborted"
  | "superseded"
  | "failed";

type CheckoutAttemptRow = {
  id: string;
  user_id: string;
  provider: string;
  interval: "month" | "year";
  price_id: string;
  coupon_id: string | null;
  email: string;
  locale: string;
  consent_accepted_at: string | null;
  consent_version: string | null;
  idempotency_key: string;
  status: CheckoutAttemptStatus;
  provider_session_id: string | null;
  provider_session_url: string | null;
  claim_owner: string | null;
  claim_expires_at: string | null;
  subscription_state_version: number;
  expires_at: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  close_reason: string | null;
  expiry_attempts: number;
  last_error: string | null;
  provider_result_unknown: number;
  provider_attempts: number;
  expiry_claim_owner: string | null;
  expiry_claim_expires_at: string | null;
  next_attempt_at: string | null;
  auto_retry_exhausted: number;
  // WP-01 R7: Herkunft der Zeile. Nur ausdrücklich von R7/R7-Nachfolgern
  // angelegte Zeilen dürfen aus provider_attempts=0 auf einen unterbliebenen
  // Anbieteraufruf schließen. Altcode-Zeilen behalten den Default 'legacy'.
  attempt_origin?: string | null;
};

type CheckoutProviderResult =
  | { ok: true; sessionId: string; url: string }
  | {
      ok: false;
      outcome: "not_created" | "unknown";
      message: string;
      error: string;
      status?: number;
    };

function isCheckoutAttemptActive(status: CheckoutAttemptStatus): boolean {
  return status === "creating" || status === "ready" || status === "expiring";
}

/** Nur ein sicher bekanntes Zeitfenster erlaubt die Schlüssel-Wiederverwendung. */
function checkoutKeyReuseAllowed(attempt: CheckoutAttemptRow, now: number): boolean {
  const created = Date.parse(attempt.created_at);
  return Number.isFinite(created) && now <= created + CHECKOUT_PROVIDER_KEY_WINDOW_MS;
}

function checkoutExpiryRetryDelayMs(attempts: number): number {
  return Math.min(
    CHECKOUT_RECOVERY_BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1),
    CHECKOUT_RECOVERY_MAX_DELAY_MS,
  );
}

function getCheckoutAttempt(id: string) {
  return get<CheckoutAttemptRow>(`SELECT * FROM checkout_attempts WHERE id = ?`, id);
}

function getActiveCheckoutAttempt(userId: string) {
  return get<CheckoutAttemptRow>(
    `SELECT * FROM checkout_attempts WHERE user_id = ? AND status IN ${CHECKOUT_ATTEMPT_ACTIVE_SQL} LIMIT 1`,
    userId,
  );
}

function checkoutAttemptMeta(
  attempt:
    | { id: string; consent_accepted_at: string | null; consent_version: string | null }
    | null
    | undefined,
) {
  return {
    ...(attempt ? { attemptId: attempt.id } : {}),
    ...(attempt?.consent_accepted_at ? { consentAcceptedAt: attempt.consent_accepted_at } : {}),
    ...(attempt?.consent_version ? { consentVersion: attempt.consent_version } : {}),
  };
}

function checkoutAttemptFinalStatus(reason: string): "expired" | "aborted" | "superseded" {
  if (reason === "ttl_elapsed") return "expired";
  if (reason === "aborted") return "aborted";
  return "superseded";
}

function completeCheckoutAttemptExpiryTx(
  attemptId: string,
  reason: string,
  at: string,
  expiryClaimOwner?: string | null,
) {
  run(
    `UPDATE checkout_attempts
     SET status = ?, closed_at = ?, close_reason = ?,
         claim_owner = NULL, claim_expires_at = NULL,
         expiry_claim_owner = NULL, expiry_claim_expires_at = NULL,
         next_attempt_at = NULL, auto_retry_exhausted = 0,
         provider_result_unknown = 0, last_error = NULL, updated_at = ?
     WHERE id = ? AND status = 'expiring'${expiryClaimOwner ? " AND expiry_claim_owner = ?" : ""}`,
    checkoutAttemptFinalStatus(reason),
    at,
    reason,
    at,
    attemptId,
    ...(expiryClaimOwner ? [expiryClaimOwner] : []),
  );
}

/**
 * Hält einen fehlgeschlagenen Ablauf-/Klärungsversuch sichtbar offen.
 * Unbekannte Anbieterergebnisse bleiben `provider_result_unknown`; der nächste
 * automatische Versuch wird persistent nach hinten gelegt und hart begrenzt.
 */
function recordCheckoutExpiryFailureTx(input: {
  attemptId: string;
  reason: string;
  now: number;
  nowText: string;
  errorText: string;
  expiryClaimOwner?: string | null;
  unknown?: boolean;
  closeReason?: string;
  overrideCloseReason?: string;
}): boolean {
  return transaction(() => {
    const row = getCheckoutAttempt(input.attemptId);
    if (!row || !isCheckoutAttemptActive(row.status)) return false;
    if (
      input.expiryClaimOwner &&
      row.expiry_claim_owner &&
      row.expiry_claim_owner !== input.expiryClaimOwner
    ) {
      return false;
    }
    const attempts = (row.expiry_attempts ?? 0) + 1;
    const exhausted = attempts >= MAX_CHECKOUT_EXPIRY_ATTEMPTS;
    const nextAttemptAt = exhausted
      ? null
      : new Date(input.now + checkoutExpiryRetryDelayMs(attempts)).toISOString();
    const result = run(
      `UPDATE checkout_attempts
       SET status = 'expiring', close_reason = ?,
           expiry_attempts = ?, last_error = ?,
           provider_result_unknown = CASE WHEN ? = 1 THEN 1 ELSE provider_result_unknown END,
           next_attempt_at = ?, auto_retry_exhausted = ?,
           claim_owner = NULL, claim_expires_at = NULL,
           expiry_claim_owner = NULL, expiry_claim_expires_at = NULL, updated_at = ?
       WHERE id = ? AND status IN ${CHECKOUT_ATTEMPT_ACTIVE_SQL}${
         input.expiryClaimOwner ? " AND (expiry_claim_owner IS NULL OR expiry_claim_owner = ?)" : ""
       }`,
      input.overrideCloseReason ?? row.close_reason ?? input.closeReason ?? input.reason,
      attempts,
      input.errorText.slice(0, 500),
      input.unknown ? 1 : 0,
      nextAttemptAt,
      exhausted ? 1 : 0,
      input.nowText,
      input.attemptId,
      ...(input.expiryClaimOwner ? [input.expiryClaimOwner] : []),
    );
    return Number(result.changes ?? 0) === 1;
  });
}

/**
 * Schließt offene Vorgänge nach einer Abo-Änderung. Eine bestätigte Sitzung
 * wird als abgeschlossen markiert; alle anderen offenen Vorgänge werden zur
 * Anbieter-Ablaufbestätigung vorgemerkt, damit keine zweite nutzbare Sitzung
 * zurückbleibt.
 */
function closeCheckoutAttemptsForSubscriptionTx(
  userId: string,
  options: { completedSessionId?: string | null; reason?: string; at: string },
) {
  const reason = options.reason ?? "subscription_changed";
  if (options.completedSessionId) {
    run(
      `UPDATE checkout_attempts
       SET status = 'completed', closed_at = ?, close_reason = 'checkout_completed',
           claim_owner = NULL, claim_expires_at = NULL, last_error = NULL, updated_at = ?
       WHERE provider_session_id = ? AND user_id = ? AND status IN ${CHECKOUT_ATTEMPT_ACTIVE_SQL}`,
      options.at,
      options.at,
      options.completedSessionId,
      userId,
    );
  }
  run(
    `UPDATE checkout_attempts
     SET status = 'expiring', close_reason = COALESCE(close_reason, ?),
         claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
     WHERE user_id = ? AND status IN ${CHECKOUT_ATTEMPT_ACTIVE_SQL}`,
    reason,
    options.at,
    userId,
  );
}

/**
 * Ein widersprüchliches Checkout-Ereignis zu einer Sitzung beendet den
 * zugehörigen offenen Vorgang sichtbar; der Konflikt bleibt in
 * `subscription_events` zur Abstimmung erhalten.
 */
function closeCheckoutAttemptBySessionTx(
  sessionId: string,
  note: string,
  at: string,
  userId?: string | null,
) {
  // WP-01 R8: Abschluss- und Konfliktupdates bleiben an Sitzung UND Konto
  // gebunden. Ohne eindeutiges Konto wird kein fremder Vorgang verändert.
  if (!userId) return;
  // WP-01 R7/R6-03: Ein widersprüchliches oder überholtes Abschlussereignis
  // beweist keinen bestätigten Ablauf. Der Vorgang bleibt aktiv blockierend
  // (`expiring`) und wird erst nach vertrauenswürdiger Klärung freigegeben.
  run(
    `UPDATE checkout_attempts
     SET status = 'expiring', close_reason = ?, last_error = ?,
         claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
     WHERE provider_session_id = ? AND user_id = ? AND status IN ${CHECKOUT_ATTEMPT_ACTIVE_SQL}`,
    note,
    note,
    at,
    sessionId,
    userId,
  );
}

function checkoutSessionRequestBody(attempt: {
  user_id: string;
  email: string;
  locale: string;
  interval: string;
  price_id: string;
  coupon_id: string | null;
  consent_accepted_at: string | null;
  consent_version: string | null;
}) {
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": attempt.price_id,
    "line_items[0][quantity]": "1",
    customer_email: attempt.email,
    client_reference_id: attempt.user_id,
    "metadata[userId]": attempt.user_id,
    "subscription_data[metadata][userId]": attempt.user_id,
    "subscription_data[metadata][interval]": attempt.interval,
    locale: stripeLocale(attempt.locale),
    success_url: `${env.appUrl}/dashboard/subscription?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${env.appUrl}/premium?checkout=canceled`,
    allow_promotion_codes: "false",
  });
  if (attempt.coupon_id) {
    // Rabatte kommen ausschließlich von hier: kein frei eintippbarer Code im
    // Checkout, und der Betrag wird erst nach serverseitiger Prüfung gesetzt.
    body.set("discounts[0][coupon]", attempt.coupon_id);
    body.set("metadata[coupon]", attempt.coupon_id);
  }
  if (attempt.consent_accepted_at) {
    // Gespeicherter Nachweis des Vorgangs; bei Wiederholungen unverändert.
    body.set("metadata[consentAcceptedAt]", attempt.consent_accepted_at);
    body.set("metadata[consentWithdrawalLoss]", "true");
    if (attempt.consent_version) body.set("metadata[consentVersion]", attempt.consent_version);
  }
  return body;
}

/**
 * Erzeugt eine Checkout-Sitzung mit dem stabilen Idempotenzschlüssel des
 * logischen Vorgangs. Ein Anbieter liefert je Schlüssel genau eine Sitzung;
 * Wiederholungen nach Antwortverlust oder Absturz erhalten dieselbe Sitzung.
 */
type CheckoutErrorPayload = { type?: string; code?: string; message?: string };

/**
 * Entscheidet, ob ein Anbieterfehler die Nichterstellung fachlich beweist.
 * 5xx, 429, 409, 408, 425, Idempotenzkonflikte, Lock-/Processing-Fehler sowie
 * unlesbare oder unvollständige Antworten bleiben ausdrücklich unbekannt.
 */
function checkoutFailureOutcome(
  status: number,
  error: CheckoutErrorPayload | undefined,
): "not_created" | "unknown" {
  if (status === 408 || status === 409 || status === 425 || status === 429 || status >= 500) {
    return "unknown";
  }
  if (status < 400) return "unknown";
  const type = (error?.type ?? "").toLowerCase();
  const code = (error?.code ?? "").toLowerCase();
  const message = (error?.message ?? "").toLowerCase();
  if (
    type === "api_error" ||
    type === "idempotency_error" ||
    code === "idempotency_error" ||
    code === "lock_timeout" ||
    code === "rate_limit" ||
    code === "processing_error" ||
    code.includes("idempotenc") ||
    message.includes("idempotenc") ||
    message.includes("already in progress")
  ) {
    return "unknown";
  }
  if (status === 400) {
    // Ohne verwertbare Fehlerklassifikation ist eine 400-Antwort nicht sicher.
    if (!error || (typeof error.type !== "string" && typeof error.code !== "string")) {
      return "unknown";
    }
    return "not_created";
  }
  if (status === 401 || status === 403 || status === 404 || status === 422) {
    return "not_created";
  }
  return "unknown";
}

async function requestStripeCheckoutSession(attempt: CheckoutAttemptRow): Promise<CheckoutProviderResult> {
  const body = checkoutSessionRequestBody(attempt);
  let response: Response;
  let payload: { id?: string; url?: string; error?: CheckoutErrorPayload };
  try {
    response = await stripeRequest("/v1/checkout/sessions", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        // Stabil je logischem Vorgang, nicht je Aufruf und nicht minutengebunden.
        "idempotency-key": attempt.idempotency_key,
      },
      // Stripe replaces the literal placeholder; keep its braces unescaped.
      body: body.toString().replace(/%7BCHECKOUT_SESSION_ID%7D/g, "{CHECKOUT_SESSION_ID}"),
    });
    payload = (await response.json()) as {
      id?: string;
      url?: string;
      error?: CheckoutErrorPayload;
    };
  } catch (error) {
    console.error("stripe checkout failed", error);
    return {
      ok: false,
      outcome: "unknown",
      message: "Der Status der Checkout-Sitzung ist ungeklärt. Bitte versuche es erneut.",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (!response.ok) {
    const outcome = checkoutFailureOutcome(response.status, payload?.error);
    console.error("stripe checkout error", response.status, payload?.error?.message);
    const detail = [
      payload?.error?.code,
      payload?.error?.message,
    ].filter(Boolean).join(": ") || `HTTP ${response.status}`;
    return {
      ok: false,
      outcome,
      message:
        outcome === "unknown"
          ? "Der Status der Checkout-Sitzung ist ungeklärt. Eine neue Sitzung wird erst nach Klärung erstellt."
          : "Der Zahlungsdienstleister hat die Sitzung nicht erstellt. Bitte später erneut versuchen.",
      error: detail,
      status: response.status,
    };
  }
  if (!payload?.url || !payload?.id) {
    console.error("stripe checkout error", response.status, "Sitzung ohne ID oder URL");
    return {
      ok: false,
      outcome: "unknown",
      message: "Der Status der Checkout-Sitzung ist ungeklärt. Bitte versuche es erneut.",
      error: "missing_session_fields",
      status: response.status,
    };
  }
  return { ok: true, sessionId: payload.id, url: payload.url };
}

type StripeCheckoutSessionStatusPayload = {
  id?: string;
  status?: string;
  payment_status?: string;
  metadata?: Record<string, string>;
  client_reference_id?: string;
  customer?: unknown;
  subscription?: unknown;
};

type CheckoutExpireResult =
  | { kind: "expired" }
  | { kind: "completed"; paymentStatus: string | null }
  | { kind: "unknown"; error: string };

/**
 * WP-01 R7/R6-03: Vertrauenswürdige Status- und Identitätsprüfung einer
 * Checkout-Sitzung. Ein Fehlermeldungs-Textmuster allein darf weder einen
 * Vorgang freigeben noch ein Abonnement aktivieren.
 */
async function inspectStripeCheckoutSession(
  sessionId: string,
  expectedUserId: string,
): Promise<CheckoutExpireResult> {
  try {
    const response = await stripeRequest(
      `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
      { method: "GET" },
    );
    if (!response.ok) return { kind: "unknown", error: `session_status_http_${response.status}` };
    let payload: StripeCheckoutSessionStatusPayload;
    try {
      payload = (await response.json()) as StripeCheckoutSessionStatusPayload;
    } catch {
      return { kind: "unknown", error: "session_status_malformed" };
    }
    if (!payload || typeof payload !== "object") {
      return { kind: "unknown", error: "session_status_malformed" };
    }
    if (payload.id !== sessionId) {
      return { kind: "unknown", error: "session_id_mismatch" };
    }
    const subscriptionObject =
      payload.subscription && typeof payload.subscription === "object"
        ? (payload.subscription as StripeSubscriptionObject)
        : null;
    const binding = resolvePaymentOwner({
      expectedSessionId: sessionId,
      observedSessionId: typeof payload.id === "string" ? payload.id : null,
      signedInUserId: expectedUserId,
      metadataUserId:
        typeof payload.metadata?.userId === "string" ? payload.metadata.userId : null,
      clientReferenceId:
        typeof payload.client_reference_id === "string" ? payload.client_reference_id : null,
      customerId: idOf(payload.customer),
      subscriptionId: idOf(payload.subscription),
      providerSubscriptionMetadataUserId:
        typeof subscriptionObject?.metadata?.userId === "string"
          ? subscriptionObject.metadata.userId
          : null,
      providerSubscriptionCustomerId: subscriptionObject ? idOf(subscriptionObject.customer) : null,
    });
    if (!binding.ok) {
      return {
        kind: "unknown",
        error: binding.reason === "session_id_mismatch" ? "session_id_mismatch" : "session_identity_mismatch",
      };
    }
    if (binding.userId !== expectedUserId) {
      return { kind: "unknown", error: "session_identity_mismatch" };
    }
    const status = typeof payload.status === "string" ? payload.status : "";
    if (status === "expired") return { kind: "expired" };
    if (status === "complete") {
      return {
        kind: "completed",
        paymentStatus: typeof payload.payment_status === "string" ? payload.payment_status : null,
      };
    }
    return { kind: "unknown", error: `session_status_${status || "missing"}` };
  } catch (error) {
    console.error("stripe checkout status failed", error);
    return { kind: "unknown", error: "session_status_check_failed" };
  }
}

/**
 * Beendet eine beim Anbieter erzeugte Checkout-Sitzung und trennt dabei
 * bestätigten Ablauf, bestätigten Abschluss und ungeklärten Zustand.
 */
async function expireStripeCheckoutSession(
  sessionId: string,
  attempt: { user_id: string },
): Promise<CheckoutExpireResult> {
  try {
    const response = await stripeRequest(
      `/v1/checkout/sessions/${encodeURIComponent(sessionId)}/expire`,
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } },
    );
    let payload: {
      status?: string;
      error?: { code?: string; message?: string };
    } | null = null;
    try {
      payload = (await response.json()) as {
        status?: string;
        error?: { code?: string; message?: string };
      };
    } catch {
      // Antwortkörper nicht lesbar; bei Erfolg wird der Status nachgeprüft.
    }
    if (response.ok) {
      if (payload?.status === "expired") return { kind: "expired" };
      if (payload?.status === "complete") {
        return inspectStripeCheckoutSession(sessionId, attempt.user_id);
      }
      return inspectStripeCheckoutSession(sessionId, attempt.user_id);
    }
    if (response.status === 404) {
      // Keine vorhandene Sitzung mehr: kein wirksamer Checkout mehr möglich.
      return { kind: "expired" };
    }
    const detail =
      `${payload?.error?.code ?? ""} ${payload?.error?.message ?? ""}`.toLowerCase();
    if (
      detail.includes("already expired") ||
      detail.includes("session is expired") ||
      detail.includes("already complete") ||
      detail.includes("already been completed") ||
      detail.includes("session is complete")
    ) {
      // Textmuster sind nur ein Hinweis auf eine Nachprüfung, nie ein Beweis.
      return inspectStripeCheckoutSession(sessionId, attempt.user_id);
    }
    console.error("stripe checkout expire error", response.status);
    return { kind: "unknown", error: "expire_failed" };
  } catch (error) {
    console.error("stripe checkout expire failed", error);
    return { kind: "unknown", error: "expire_failed" };
  }
}

/**
 * Beendet einen offenen Vorgang beim Anbieter. Ohne gespeicherte Sitzungs-ID
 * wird die Sitzung über denselben Idempotenzschlüssel und dieselben ursprünglichen
 * Parameter abgerufen (oder bei sicherer Wiederverwendung erzeugt) und danach
 * beendet. Ein unbekanntes Ergebnis bleibt über alle Fehlversuche und Neustarts
 * hinweg bestehen; erst bestätigte Nichterstellung oder bestätigter Ablauf gibt
 * den Vorgang frei. Nach Ablauf des sicheren Schlüsselzeitfensters wird der
 * Vorgang sichtbar dauerhaft ungeklärt und nicht mehr automatisch fortgesetzt.
 */
async function performAttemptExpiry(
  attempt: CheckoutAttemptRow,
  reason: string,
  now: number,
  options: {
    creationClaimOwner?: string;
    hooks?: { afterExpiryClaim?: (attemptId: string) => void | Promise<void> };
  } = {},
): Promise<{ ok: boolean; busy?: boolean }> {
  const nowText = new Date(now).toISOString();
  const expiryOwner = randomUUID();
  type ClaimAction =
    | { kind: "done" }
    | { kind: "busy" }
    | { kind: "unresolved" }
    | { kind: "claimed"; row: CheckoutAttemptRow };
  const claim = transaction((): ClaimAction => {
    const row = getCheckoutAttempt(attempt.id);
    if (!row || !isCheckoutAttemptActive(row.status)) return { kind: "done" };
    if (
      row.status === "creating" &&
      row.claim_owner !== null &&
      row.claim_owner !== options.creationClaimOwner &&
      row.claim_expires_at !== null &&
      Date.parse(row.claim_expires_at) > now
    ) {
      return { kind: "busy" };
    }
    if (
      row.expiry_claim_owner !== null &&
      row.expiry_claim_owner !== expiryOwner &&
      row.expiry_claim_expires_at !== null &&
      Date.parse(row.expiry_claim_expires_at) > now
    ) {
      return { kind: "busy" };
    }
    // Ein früherer Anbieteraufruf kann trotz HTTP-Fehler eine Sitzung erzeugt
    // haben. Nach Ablauf des sicheren Schlüsselfensters darf weder eine neue
    // Sitzung über diesen Schlüssel entstehen noch der Vorgang still freigegeben
    // werden: sichtbar dauerhaft ungeklärt, manuell abzustimmen.
    if (
      !row.provider_session_id &&
      (row.provider_attempts ?? 0) > 0 &&
      !checkoutKeyReuseAllowed(row, now)
    ) {
      run(
        `UPDATE checkout_attempts
         SET status = 'expiring', close_reason = 'provider_unresolved',
             provider_result_unknown = 1, auto_retry_exhausted = 1,
             next_attempt_at = NULL, last_error = 'idempotency_key_window_exceeded',
             claim_owner = NULL, claim_expires_at = NULL,
             expiry_claim_owner = NULL, expiry_claim_expires_at = NULL, updated_at = ?
         WHERE id = ? AND status IN ${CHECKOUT_ATTEMPT_ACTIVE_SQL}`,
        nowText,
        row.id,
      );
      return { kind: "unresolved" };
    }
    const legacyUnproven = row.attempt_origin !== "r7" && !row.provider_session_id;
    const claimed = run(
      `UPDATE checkout_attempts
       SET status = 'expiring', close_reason = COALESCE(close_reason, ?),
           provider_attempts = CASE WHEN ? = 1 AND provider_attempts = 0 THEN 1 ELSE provider_attempts END,
           provider_result_unknown = CASE
             WHEN provider_session_id IS NOT NULL THEN 0
             WHEN ? = 1 THEN 1
             ELSE provider_result_unknown
           END,
           claim_owner = NULL, claim_expires_at = NULL,
           expiry_claim_owner = ?, expiry_claim_expires_at = ?, updated_at = ?
       WHERE id = ? AND status IN ${CHECKOUT_ATTEMPT_ACTIVE_SQL}`,
      reason,
      legacyUnproven ? 1 : 0,
      legacyUnproven ? 1 : 0,
      expiryOwner,
      new Date(now + CHECKOUT_EXPIRY_CLAIM_LEASE_MS).toISOString(),
      nowText,
      row.id,
    );
    if (Number(claimed.changes ?? 0) !== 1) return { kind: "busy" };
    return { kind: "claimed", row: getCheckoutAttempt(row.id)! };
  });

  if (claim.kind === "done") return { ok: true };
  if (claim.kind === "busy") return { ok: false, busy: true };
  if (claim.kind === "unresolved") return { ok: false };
  await options.hooks?.afterExpiryClaim?.(claim.row.id);

  let row = claim.row;
  let sessionId = row.provider_session_id;
  if (!sessionId) {
    // Nur eine ausdrücklich von R7 angelegte Zeile ohne bisherigen
    // Anbieteraufruf beweist die Nichterstellung. Null aus Spaltendefaults
    // einer Altcode-Zeile beweist nichts.
    const provenNeverSent =
      row.attempt_origin === "r7" && (row.provider_attempts ?? 0) === 0;
    if (provenNeverSent) {
      transaction(() => completeCheckoutAttemptExpiryTx(row.id, reason, nowText, expiryOwner));
      return { ok: true };
    }
    const retrieved = await requestStripeCheckoutSession(row);
    if (!retrieved.ok) {
      const stillUnknown =
        row.provider_result_unknown === 1 ||
        retrieved.outcome === "unknown" ||
        (row.provider_attempts ?? 0) > 0;
      if (stillUnknown) {
        recordCheckoutExpiryFailureTx({
          attemptId: row.id,
          reason,
          now,
          nowText,
          errorText: retrieved.error,
          expiryClaimOwner: expiryOwner,
          unknown: true,
        });
        return { ok: false };
      }
      // Bestätigte Nichterstellung ohne früheres unbekanntes Ergebnis.
      transaction(() => completeCheckoutAttemptExpiryTx(row.id, reason, nowText, expiryOwner));
      return { ok: true };
    }
    sessionId = retrieved.sessionId;
    const saved = run(
      `UPDATE checkout_attempts
       SET provider_session_id = ?, provider_result_unknown = 0,
           last_error = NULL, updated_at = ?
       WHERE id = ? AND status = 'expiring' AND expiry_claim_owner = ?`,
      sessionId,
      nowText,
      row.id,
      expiryOwner,
    );
    if (Number(saved.changes ?? 0) !== 1) return { ok: false, busy: true };
    row = getCheckoutAttempt(row.id) ?? row;
  }

  const expiration = await expireStripeCheckoutSession(sessionId, row);
  if (expiration.kind === "expired") {
    transaction(() => completeCheckoutAttemptExpiryTx(row.id, reason, nowText, expiryOwner));
    return { ok: true };
  }
  if (expiration.kind === "completed") {
    // WP-01 R8: Auch der Recovery-Pfad verwendet dieselbe Zahlungsregel.
    // Eine ungeklärte Zahlung schließt den Vorgang nie als completed und
    // erzeugt weder Berechtigung noch Bestätigungsmail.
    const payment = checkoutPaymentRule(expiration.paymentStatus);
    if (!payment.settled) {
      recordCheckoutExpiryFailureTx({
        attemptId: row.id,
        reason,
        now,
        nowText,
        errorText: "session_completed_payment_pending",
        expiryClaimOwner: expiryOwner,
        unknown: false,
        overrideCloseReason: "provider_completed",
      });
      return { ok: false };
    }
    const currentSub = getSubscription(row.user_id);
    if (currentSub && effectiveStatus(currentSub) === "active") {
      // Der Abschluss ist bereits durch ein aktives, vertrauenswürdig
      // gesetztes Abo geklärt. Nur den Vorgang schließen, keine zweite
      // Abo- oder Mailwirkung auslösen.
      transaction(() => {
        run(
          `UPDATE checkout_attempts
           SET status = 'completed', closed_at = ?, close_reason = 'checkout_completed',
               provider_result_unknown = 0, last_error = NULL, next_attempt_at = NULL,
               auto_retry_exhausted = 0, claim_owner = NULL, claim_expires_at = NULL,
               expiry_claim_owner = NULL, expiry_claim_expires_at = NULL, updated_at = ?
           WHERE id = ? AND user_id = ? AND status IN ${CHECKOUT_ATTEMPT_ACTIVE_SQL}
             AND expiry_claim_owner = ?`,
          nowText,
          nowText,
          row.id,
          row.user_id,
          expiryOwner,
        );
      });
      return { ok: true };
    }
    recordCheckoutExpiryFailureTx({
      attemptId: row.id,
      reason,
      now,
      nowText,
      errorText: "session_completed_reconciliation_required",
      expiryClaimOwner: expiryOwner,
      unknown: false,
      overrideCloseReason: "provider_completed",
    });
    return { ok: false };
  }
  recordCheckoutExpiryFailureTx({
    attemptId: row.id,
    reason,
    now,
    nowText,
    errorText: expiration.error,
    expiryClaimOwner: expiryOwner,
    unknown: expiration.error !== "expire_failed",
  });
  return { ok: false };
}

/**
 * Expliziter Abbruch eines offenen Checkout-Vorgangs (z. B. Kunde bricht ab
 * oder ein neuer Tarif löst den alten Vorgang ab). Die Sitzung wird erst nach
 * Anbieterbestätigung freigegeben; bei Fehler bleibt der Vorgang sichtbar
 * `expiring` und ein neuer Versuch wird kontrolliert abgewiesen.
 */
export async function cancelCheckoutAttempt(
  userId: string,
  options: { now?: number } = {},
): Promise<{ ok: true; attemptId: string } | { ok: false; code: "not_found" | "expiry_failed"; attemptId?: string }> {
  const now = options.now ?? Date.now();
  const attempt = getActiveCheckoutAttempt(userId);
  if (!attempt) return { ok: false, code: "not_found" };
  if (attempt.status === "expiring") {
    const result = await performAttemptExpiry(
      attempt,
      attempt.close_reason ?? "aborted",
      now,
    );
    return result.ok
      ? { ok: true, attemptId: attempt.id }
      : { ok: false, code: "expiry_failed", attemptId: attempt.id };
  }
  const result = await performAttemptExpiry(attempt, "aborted", now);
  return result.ok
    ? { ok: true, attemptId: attempt.id }
    : { ok: false, code: "expiry_failed", attemptId: attempt.id };
}

export async function createWebCheckout(params: {
  userId: string;
  email: string;
  locale: string;
  /** Optionaler Stripe-Coupon (z. B. Umwandlung nach dem Testzeitraum). */
  couponId?: string | null;
  /** Abrechnung; ohne Angabe monatlich, damit bestehende Aufrufer gleich bleiben. */
  interval?: "month" | "year";
  /** Zeitpunkt der AGB-/Widerrufszustimmung; wird als Nachweis an Stripe übergeben. */
  consentAcceptedAt?: string;
  consentVersion?: string;
  /** Nur für Tests: feste Uhrzeit in Millisekunden. */
  now?: number;
  /** Nur für Tests: Prozessabbruch nach Anbieterantwort vor lokaler Bestätigung. */
  hooks?: { afterProviderCreate?: (info: { attemptId: string; sessionId: string }) => void };
}): Promise<CheckoutOutcome> {
  const now = params.now ?? Date.now();
  const nowText = new Date(now).toISOString();
  const owner = randomUUID();
  const interval: "month" | "year" = params.interval === "year" ? "year" : "month";
  const couponId = params.couponId ?? null;
  const consentAcceptedAt = params.consentAcceptedAt ?? null;
  const consentVersion = params.consentVersion ?? null;

  ensureSubscription(params.userId);
  const initial = getSubscription(params.userId)!;
  if (effectiveStatus(initial) === "active") {
    return {
      ok: false,
      code: "already_active",
      message: "Für dieses Konto ist bereits ein aktives Premium-Abonnement hinterlegt.",
    };
  }

  for (let round = 0; round < 8; round++) {
    type ReserveAction =
      | { kind: "already_active" }
      | { kind: "not_configured"; message: string }
      | { kind: "resume"; attempt: CheckoutAttemptRow }
      | { kind: "in_progress"; attempt: CheckoutAttemptRow }
      | { kind: "expire"; attempt: CheckoutAttemptRow; reason: string }
      | { kind: "call_provider"; attempt: CheckoutAttemptRow; fresh: boolean };

    const action = transaction((): ReserveAction => {
      const current = ensureSubscription(params.userId);
      if (effectiveStatus(current) === "active") return { kind: "already_active" };
      const currentVersion = current.state_version ?? 0;
      const requestedPrice =
        interval === "year" ? env.billing.stripeAnnualPriceId : env.billing.stripePriceId;
      const active = getActiveCheckoutAttempt(params.userId);

      if (active) {
        // Jede Änderung am Abo (auch außerhalb dieses Vorgangs, z. B. durch
        // Webhook, Kündigung, Admin, Trial oder Rollback-Altcode) macht den
        // gespeicherten Ausgangszustand ungültig. Die alte Sitzung wird vor
        // einer neuen Anfrage bestätigt beendet.
        if (currentVersion !== active.subscription_state_version) {
          return { kind: "expire", attempt: active, reason: "subscription_changed" };
        }
        if (active.status === "expiring") {
          return { kind: "expire", attempt: active, reason: active.close_reason ?? "reconcile" };
        }
        const expired = Date.parse(active.expires_at) <= now;
        if (expired) return { kind: "expire", attempt: active, reason: "ttl_elapsed" };
        if (
          active.status === "creating" &&
          (active.provider_attempts ?? 0) > 0 &&
          !active.provider_session_id &&
          !checkoutKeyReuseAllowed(active, now)
        ) {
          return { kind: "expire", attempt: active, reason: "provider_unresolved" };
        }
        const consentShapeMatches =
          (active.consent_accepted_at === null) === (consentAcceptedAt === null) &&
          (active.consent_version ?? null) === consentVersion;
        const paramsMatch =
          active.provider === "stripe" &&
          active.interval === interval &&
          (!requestedPrice || active.price_id === requestedPrice) &&
          (active.coupon_id ?? null) === couponId &&
          active.email === params.email &&
          active.locale === params.locale &&
          consentShapeMatches;
        if (!paramsMatch) {
          return { kind: "expire", attempt: active, reason: "parameters_changed" };
        }
        if (active.status === "ready") {
          return { kind: "resume", attempt: active };
        }
        // status === "creating"
        const leaseLive =
          active.claim_owner !== null &&
          active.claim_expires_at !== null &&
          Date.parse(active.claim_expires_at) > now;
        if (leaseLive) return { kind: "in_progress", attempt: active };
        // WP-01 R8/R7-03: Bei der Übernahme einer abgelaufenen Lease werden
        // Herkunft und mögliche frühere Anbieterwirkung atomar geprüft.
        // Legacy-Defaults (0 Versuche, unknown=0) beweisen keine
        // Nichterstellung; die Übernahme markiert sie vor jedem neuen Aufruf
        // als versucht und unbekannt. R7-Zeilen bleiben unverändert, weil
        // ihr Versuchszähler bereits vor dem Anbieteraufruf atomar gesetzt wird.
        const claimed = run(
          `UPDATE checkout_attempts
           SET claim_owner = ?, claim_expires_at = ?, updated_at = ?,
               provider_attempts = CASE
                 WHEN COALESCE(attempt_origin, 'legacy') <> 'r7'
                   AND provider_session_id IS NULL
                   AND provider_attempts = 0
                 THEN 1 ELSE provider_attempts END,
               provider_result_unknown = CASE
                 WHEN COALESCE(attempt_origin, 'legacy') <> 'r7'
                   AND provider_session_id IS NULL
                 THEN 1 ELSE provider_result_unknown END
           WHERE id = ? AND status = 'creating'
             AND (claim_owner IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= ?)`,
          owner,
          new Date(now + CHECKOUT_ATTEMPT_LEASE_MS).toISOString(),
          nowText,
          active.id,
          nowText,
        );
        if (Number(claimed.changes ?? 0) !== 1) return { kind: "in_progress", attempt: active };
        return { kind: "call_provider", attempt: getCheckoutAttempt(active.id)!, fresh: false };
      }

      if (!billingConfigured()) {
        return {
          kind: "not_configured",
          message:
            "Die Zahlungsabwicklung ist noch nicht mit einem Zahlungsanbieter verbunden. Es wurde keine Zahlung ausgelöst.",
        };
      }
      if (!requestedPrice) {
        return { kind: "not_configured", message: "Der Jahresabschluss ist derzeit nicht verfügbar." };
      }
      const id = randomUUID();
      const expiresAt = new Date(now + CHECKOUT_ATTEMPT_TTL_MS).toISOString();
      try {
        run(
          `INSERT INTO checkout_attempts
             (id, user_id, provider, interval, price_id, coupon_id, email, locale,
              consent_accepted_at, consent_version, idempotency_key, status,
              claim_owner, claim_expires_at, subscription_state_version, expires_at,
              created_at, updated_at, expiry_attempts, attempt_origin)
           VALUES (?, ?, 'stripe', ?, ?, ?, ?, ?, ?, ?, ?, 'creating', ?, ?, ?, ?, ?, ?, 0, 'r7')`,
          id,
          params.userId,
          interval,
          requestedPrice,
          couponId,
          params.email,
          params.locale,
          consentAcceptedAt,
          consentVersion,
          `checkout-attempt-${id}`,
          owner,
          new Date(now + CHECKOUT_ATTEMPT_LEASE_MS).toISOString(),
          currentVersion,
          expiresAt,
          nowText,
          nowText,
        );
      } catch (error) {
        const again = getActiveCheckoutAttempt(params.userId);
        if (again) return { kind: "in_progress", attempt: again };
        throw error;
      }
      return { kind: "call_provider", attempt: getCheckoutAttempt(id)!, fresh: true };
    });

    if (action.kind === "already_active") {
      return {
        ok: false,
        code: "already_active",
        message: "Für dieses Konto ist bereits ein aktives Premium-Abonnement hinterlegt.",
      };
    }
    if (action.kind === "not_configured") {
      return { ok: false, code: "not_configured", message: action.message };
    }
    if (action.kind === "in_progress") {
      return {
        ok: false,
        code: "in_progress",
        message: "Ein Checkout wird bereits erstellt. Bitte lade die Seite neu.",
        ...checkoutAttemptMeta(action.attempt),
      };
    }
    if (action.kind === "resume") {
      return {
        ok: true,
        url: action.attempt.provider_session_url!,
        sessionId: action.attempt.provider_session_id!,
        ...checkoutAttemptMeta(action.attempt),
        expiresAt: action.attempt.expires_at,
        resumed: true,
      };
    }
    if (action.kind === "expire") {
      const expired = await performAttemptExpiry(action.attempt, action.reason, now);
      if (!expired.ok) {
        return {
          ok: false,
          code: "expiry_failed",
          message:
            "Ein früherer Checkout-Vorgang konnte nicht beendet werden. Bitte versuche es erneut.",
          ...checkoutAttemptMeta(action.attempt),
        };
      }
      continue;
    }

    const attempt = action.attempt;
    if (action.fresh) {
      const freshSub = ensureSubscription(params.userId);
      const freshActive = effectiveStatus(freshSub) === "active";
      const freshChanged = (freshSub.state_version ?? 0) !== attempt.subscription_state_version;
      if (freshActive || freshChanged) {
        // Noch kein Anbieteraufruf erfolgt; der frische Vorgang kann ohne
        // Sitzung kontrolliert geschlossen werden.
        run(
          `UPDATE checkout_attempts
           SET status = 'superseded', closed_at = ?, close_reason = ?,
               claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
           WHERE id = ? AND status = 'creating' AND claim_owner = ?`,
          nowText,
          freshActive ? "subscription_active" : "subscription_changed",
          nowText,
          attempt.id,
          owner,
        );
        if (freshActive) continue;
        return {
          ok: false,
          code: "stale",
          message: "Der Abonnementstatus hat sich zwischenzeitlich geändert. Bitte lade die Seite neu.",
          ...checkoutAttemptMeta(attempt),
        };
      }
    } else {
      const reclaimedSub = ensureSubscription(params.userId);
      const reclaimedActive = effectiveStatus(reclaimedSub) === "active";
      const reclaimedChanged =
        (reclaimedSub.state_version ?? 0) !== attempt.subscription_state_version;
      if (reclaimedActive || reclaimedChanged) {
        const cleanup = await performAttemptExpiry(attempt, "subscription_changed", now, {
          creationClaimOwner: owner,
        });
        if (!cleanup.ok) {
          return {
            ok: false,
            code: "expiry_failed",
            message:
              "Ein früherer Checkout-Vorgang konnte nicht beendet werden. Bitte versuche es erneut.",
            ...checkoutAttemptMeta(attempt),
          };
        }
        if (reclaimedActive) continue;
        return {
          ok: false,
          code: "stale",
          message: "Der Abonnementstatus hat sich zwischenzeitlich geändert. Bitte lade die Seite neu.",
          ...checkoutAttemptMeta(attempt),
        };
      }
    }

    const hadPriorProviderAttempt =
      (attempt.provider_attempts ?? 0) > 0 || attempt.provider_result_unknown === 1;
    const markedProviderCall = run(
      `UPDATE checkout_attempts
       SET provider_attempts = provider_attempts + 1,
           provider_result_unknown = 1, updated_at = ?
       WHERE id = ? AND status = 'creating' AND claim_owner = ?`,
      nowText,
      attempt.id,
      owner,
    );
    if (Number(markedProviderCall.changes ?? 0) !== 1) {
      return {
        ok: false,
        code: "in_progress",
        message: "Ein Checkout wird bereits erstellt. Bitte lade die Seite neu.",
        ...checkoutAttemptMeta(attempt),
      };
    }
    const provider = await requestStripeCheckoutSession(attempt);
    if (!provider.ok) {
      // Ein einmal unbekanntes Anbieterergebnis darf durch einen späteren
      // Fehlschlag (auch 4xx) nicht als Nichterstellung gelten. Schlüssel und
      // Originalparameter bleiben gebunden; der Vorgang bleibt aktiv blockierend.
      // Vor dem externen Aufruf wurde atomar `provider_result_unknown=1`
      // gesetzt. Nur eine eindeutige Ablehnung des allerersten Versuchs darf
      // den Vorgang freigeben; jede spätere Ablehnung lässt einen möglichen
      // früheren Erfolg ausdrücklich offen.
      const outcomeUnknown = provider.outcome === "unknown" || hadPriorProviderAttempt;
      if (outcomeUnknown) {
        run(
          `UPDATE checkout_attempts
           SET provider_result_unknown = 1,
               claim_owner = NULL, claim_expires_at = NULL, last_error = ?, updated_at = ?
           WHERE id = ? AND status = 'creating' AND claim_owner = ?`,
          provider.error.slice(0, 500),
          nowText,
          attempt.id,
          owner,
        );
        return {
          ok: false,
          code: "provider_error",
          message:
            provider.outcome === "unknown"
              ? provider.message
              : "Der Status der Checkout-Sitzung ist ungeklärt. Eine neue Sitzung wird erst nach Klärung erstellt.",
          ...checkoutAttemptMeta(attempt),
        };
      }
      // Nur fachlich eindeutig bestätigte Nichterstellung gibt den Vorgang frei.
      run(
        `UPDATE checkout_attempts
         SET status = 'failed', closed_at = ?, close_reason = 'provider_error',
             provider_result_unknown = 0,
             claim_owner = NULL, claim_expires_at = NULL, last_error = ?, updated_at = ?
         WHERE id = ? AND status = 'creating' AND claim_owner = ?`,
        nowText,
        provider.error.slice(0, 500),
        nowText,
        attempt.id,
        owner,
      );
      return {
        ok: false,
        code: "provider_error",
        message: provider.message,
        ...checkoutAttemptMeta(attempt),
      };
    }

    const sessionId = provider.sessionId;
    const sessionUrl = provider.url;
    params.hooks?.afterProviderCreate?.({ attemptId: attempt.id, sessionId });

    type FinalizeAction =
      | { kind: "bound"; attempt: CheckoutAttemptRow }
      | { kind: "existing_success"; attempt: CheckoutAttemptRow }
      | { kind: "deferred_to_owner"; attempt: CheckoutAttemptRow }
      | { kind: "stale_expire"; reason: string; transitioned: boolean; attempt: CheckoutAttemptRow };
    let final: FinalizeAction;
    try {
      final = transaction((): FinalizeAction => {
        const current = ensureSubscription(params.userId);
        const row = getCheckoutAttempt(attempt.id);
        if (!row) {
          return { kind: "stale_expire", reason: "attempt_missing", transitioned: false, attempt };
        }
        const currentVersion = current.state_version ?? 0;
        const activeSub = effectiveStatus(current) === "active";
        const notExpired = Date.parse(row.expires_at) > now;
        if (row.status === "ready" && row.provider_session_id === sessionId) {
          // Ein verspäteter Aufruf (z. B. nach Lease-Übernahme) darf die
          // bereits gültig gebundene Sitzung weder ablaufen lassen noch eine
          // zweite Sitzung erzeugen.
          if (!activeSub && currentVersion === row.subscription_state_version && notExpired) {
            return { kind: "existing_success", attempt: row };
          }
          const reason = activeSub ? "subscription_active" : "subscription_changed";
          const transition = run(
            `UPDATE checkout_attempts
             SET status = 'expiring', provider_session_id = COALESCE(provider_session_id, ?),
                 close_reason = COALESCE(close_reason, ?),
                 claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
             WHERE id = ? AND status IN ${CHECKOUT_ATTEMPT_ACTIVE_SQL}
               AND (provider_session_id IS NULL OR provider_session_id = ?)`,
            sessionId,
            reason,
            nowText,
            row.id,
            sessionId,
          );
          return {
            kind: "stale_expire",
            reason,
            transitioned: Number(transition.changes ?? 0) === 1,
            attempt: row,
          };
        }
        if (row.status === "creating" && row.claim_owner !== null && row.claim_owner !== owner) {
          // Ein anderer Aufruf besitzt die Lease und verwendet denselben
          // stabilen Schlüssel; dessen Sitzung darf nicht beendet werden.
          return { kind: "deferred_to_owner", attempt: row };
        }
        if (row.status === "creating" && row.claim_owner === null) {
          const claimed = run(
            `UPDATE checkout_attempts
             SET claim_owner = ?, claim_expires_at = ?, updated_at = ?
             WHERE id = ? AND status = 'creating' AND claim_owner IS NULL`,
            owner,
            new Date(now + CHECKOUT_ATTEMPT_LEASE_MS).toISOString(),
            nowText,
            row.id,
          );
          if (Number(claimed.changes ?? 0) === 1) {
            row.claim_owner = owner;
          } else {
            return { kind: "deferred_to_owner", attempt: row };
          }
        }
        const ownsClaim = row.status === "creating" && row.claim_owner === owner;
        const versionOk = !activeSub && currentVersion === row.subscription_state_version;
        if (!ownsClaim || !versionOk || !notExpired) {
          const reason =
            !versionOk
              ? activeSub
                ? "subscription_active"
                : "subscription_changed"
              : !notExpired
                ? "ttl_elapsed"
                : row.status === "expiring" && row.close_reason
                  ? row.close_reason
                  : "claim_lost";
          if (
            row.status === "ready" &&
            row.provider_session_id &&
            row.provider_session_id !== sessionId
          ) {
            // Gebundene fremde Sitzung bleibt unberührt; nur die eigene
            // nicht übernommene Sitzung wird beendet.
            return { kind: "stale_expire", reason, transitioned: false, attempt: row };
          }
          const effectiveReason =
            row.status === "expiring" && row.close_reason ? row.close_reason : reason;
          const transition = run(
            `UPDATE checkout_attempts
             SET status = 'expiring', provider_session_id = COALESCE(provider_session_id, ?),
                 close_reason = COALESCE(close_reason, ?),
                 claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
             WHERE id = ? AND status IN ${CHECKOUT_ATTEMPT_ACTIVE_SQL}
               AND (provider_session_id IS NULL OR provider_session_id = ?)`,
            sessionId,
            effectiveReason,
            nowText,
            row.id,
            sessionId,
          );
          return {
            kind: "stale_expire",
            reason: effectiveReason,
            transitioned: Number(transition.changes ?? 0) === 1,
            attempt: row,
          };
        }
        // Atomare Bindung: Zustand und Version müssen exakt dem Ausgangsstand
        // des Vorgangs entsprechen; parallel bleibt höchstens eine Bindung.
        const updatedSub = run(
          `UPDATE subscriptions
           SET status = 'pending', provider = 'stripe', channel = 'web',
               coupon_id = COALESCE(?, coupon_id), state_version = state_version + 1, updated_at = ?
           WHERE user_id = ? AND state_version = ? AND provider = ?
             AND provider_subscription_id IS ?`,
          row.coupon_id,
          nowText,
          params.userId,
          row.subscription_state_version,
          current.provider,
          current.provider_subscription_id,
        );
        if (Number(updatedSub.changes ?? 0) !== 1) {
          throw new Error("checkout subscription state changed");
        }
        const updatedAttempt = run(
          `UPDATE checkout_attempts
           SET status = 'ready', provider_session_id = ?, provider_session_url = ?,
               claim_owner = NULL, claim_expires_at = NULL,
               subscription_state_version = subscription_state_version + 1,
               provider_result_unknown = 0, next_attempt_at = NULL,
               auto_retry_exhausted = 0, updated_at = ?, last_error = NULL
           WHERE id = ? AND status = 'creating' AND claim_owner = ?`,
          sessionId,
          sessionUrl,
          nowText,
          row.id,
          owner,
        );
        if (Number(updatedAttempt.changes ?? 0) !== 1) {
          throw new Error("checkout attempt claim lost");
        }
        return { kind: "bound", attempt: getCheckoutAttempt(row.id)! };
      });
    } catch (error) {
      console.error("stripe checkout state update failed", error);
      run(
        `UPDATE checkout_attempts
         SET status = 'expiring', provider_session_id = COALESCE(provider_session_id, ?),
             close_reason = COALESCE(close_reason, 'local_state_error'),
             claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
         WHERE id = ? AND status IN ${CHECKOUT_ATTEMPT_ACTIVE_SQL}`,
        sessionId,
        nowText,
        attempt.id,
      );
      const afterError = getCheckoutAttempt(attempt.id);
      if (afterError && isCheckoutAttemptActive(afterError.status)) {
        await performAttemptExpiry(afterError, "local_state_error", now);
      }
      return {
        ok: false,
        code: "provider_error",
        message: "Der Zahlungsdienstleister ist derzeit nicht erreichbar.",
        ...checkoutAttemptMeta(attempt),
      };
    }

    if (final.kind === "bound" || final.kind === "existing_success") {
      return {
        ok: true,
        url: final.attempt.provider_session_url!,
        sessionId: final.attempt.provider_session_id!,
        ...checkoutAttemptMeta(final.attempt),
        expiresAt: final.attempt.expires_at,
        resumed: final.kind === "existing_success",
      };
    }
    if (final.kind === "deferred_to_owner") {
      return {
        ok: false,
        code: "in_progress",
        message: "Ein Checkout wird bereits erstellt. Bitte lade die Seite neu.",
        ...checkoutAttemptMeta(final.attempt),
      };
    }

    // Lokaler Zustand wurde zwischenzeitlich geändert oder die Sitzung ist
    // nicht mehr gültig. Aktuellen Fachzustand bewahren, nur die eigene nicht
    // übernommene Sitzung beenden, niemals eine URL liefern.
    if (final.transitioned) {
      const afterFinal = getCheckoutAttempt(attempt.id);
      if (afterFinal && isCheckoutAttemptActive(afterFinal.status)) {
        await performAttemptExpiry(afterFinal, final.reason, now);
      }
    } else {
      await expireStripeCheckoutSession(sessionId, attempt);
    }
    return {
      ok: false,
      code: "stale",
      message: "Der Abonnementstatus hat sich zwischenzeitlich geändert. Bitte lade die Seite neu.",
      ...checkoutAttemptMeta(attempt),
    };
  }

  return {
    ok: false,
    code: "provider_error",
    message: "Der Zahlungsdienstleister ist derzeit nicht erreichbar.",
  };
}

function stripeLocale(locale: string) {
  const supported = ["de", "en", "fr", "es", "it", "tr", "el", "ar"];
  return supported.includes(locale) ? locale : "auto";
}

/** Verifies the Stripe-Signature header (t=timestamp,v1=signature). */
export function verifyStripeSignature(payload: string, header: string | null, secret: string) {
  if (!header || !secret) return false;
  const parts = header.split(",").map((part) => part.trim());
  const timestampPart = parts.find((part) => part.startsWith("t="));
  const signatures = parts
    .filter((part) => part.startsWith("v1="))
    .map((part) => part.slice(3))
    .filter(Boolean);
  if (!timestampPart || signatures.length === 0) return false;

  const timestamp = Number(timestampPart.slice(2));
  if (!Number.isFinite(timestamp)) return false;
  const toleranceSeconds = 300;
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false;

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  const expectedBuffer = Buffer.from(expected);
  return signatures.some((signature) => {
    if (signature.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(signature), expectedBuffer);
  });
}

/* ------------------------------- webhooks -------------------------------- */

export type StripeEvent = {
  id: string;
  type: string;
  /** Unix-Sekunden des Ereignisses; fehlt der Wert, gilt die Verarbeitungszeit. */
  created?: number;
  data: { object: Record<string, unknown> };
};

/** Lease-Dauer eines Verarbeitungs-Claims; danach darf ein Retry übernehmen. */
export const EVENT_CLAIM_LEASE_MS = 60_000;
/** Obergrenze automatischer Wiederanläufe je Ereignis (R2 8.2). */
export const MAX_EVENT_ATTEMPTS = 5;
/** Zeitliche Staffelung automatischer Ereignis-Wiederholungen (R3). */
export const EVENT_RETRY_BASE_DELAY_MS = 30_000;
export const EVENT_RETRY_MAX_DELAY_MS = 3_600_000;

function eventRetryDelayMs(attempts: number) {
  return Math.min(
    EVENT_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1),
    EVENT_RETRY_MAX_DELAY_MS,
  );
}

const SUPPORTED_STRIPE_EVENTS = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
]);

export type ApplyStripeOptions = {
  /** Nur für Tests: feste Uhrzeit in Millisekunden. */
  now?: number;
  /** Nur für Tests: Verarbeitungsbesitzer. */
  owner?: string;
  /** Nur für Tests: abweichende Lease-Dauer. */
  leaseMs?: number;
  /** Nur für Tests: Prozessabbruch ohne Claim-Freigabe simulieren. */
  simulateCrash?: boolean;
  hooks?: {
    afterClaim?: () => void;
    /** Wird innerhalb der Transaktion nach den Effekten, vor dem Abschlussmarker gerufen. */
    beforeCommit?: () => void;
  };
};

class ClaimLostError extends Error {
  constructor() {
    super("event claim lost");
    this.name = "ClaimLostError";
  }
}

/** Wasserzeichen auf volle Sekunden, passend zu Stripe-`created`. */
export function eventWatermark(now = Date.now()) {
  return new Date(Math.floor(now / 1000) * 1000).toISOString();
}

function eventTimeIso(event: StripeEvent, now: number) {
  if (typeof event.created === "number" && Number.isFinite(event.created)) {
    return new Date(Math.floor(event.created) * 1000).toISOString();
  }
  return eventWatermark(now);
}

/** Setzt das Wasserzeichen nur vorwärts; ältere Ereignisse ändern es nicht. */
export function markSubscriptionWatermark(userId: string, atIso: string) {
  run(
    `UPDATE subscriptions
     SET event_watermark = CASE
       WHEN event_watermark IS NULL OR event_watermark < ? THEN ?
       ELSE event_watermark
     END,
     state_version = state_version + 1
     WHERE user_id = ?`,
    atIso,
    atIso,
    userId,
  );
}

/**
 * Markiert eine Mail innerhalb der Transaktion. Format der Markierung bleibt
 * wie bisher (`mail.sent` in `subscription_events`), damit bestehende
 * Prüfungen und Altbestände kompatibel bleiben.
 */
function claimMailMarkerTx(userId: string, key: string, at = nowIso()) {
  const result = run(
    `INSERT OR IGNORE INTO subscription_events
       (id, user_id, provider, event_type, provider_event_id, payload, processed_at,
        processing_state, claim_owner, claim_expires_at, created_at)
     VALUES (?, ?, 'stripe', 'mail.sent', ?, '{}', ?, 'done', NULL, NULL, ?)`,
    randomUUID(),
    userId,
    key,
    at,
    at,
  );
  return Number(result.changes ?? 0) > 0;
}

function queuePurchaseConfirmationTx(params: {
  userId: string;
  sessionId: string;
  subscriptionId: string | null;
  periodEnd: string | null;
  correlationId?: string | null;
}): string | null {
  const user = userContact(params.userId);
  if (!user) return null;
  const key = `mail:purchase-confirmation:${params.subscriptionId ?? params.sessionId}`;
  if (!claimMailMarkerTx(params.userId, key)) return null;
  const subscription = getSubscription(params.userId);
  const priceCents = subscription?.price_cents ?? cents(PREMIUM_PRICE_EUR);
  const interval = billingIntervalOf(subscription?.plan, subscription?.billing_interval) ?? "month";
  const template = purchaseConfirmationMail({
    name: user.display_name,
    locale: user.locale,
    priceEur: priceCents / 100,
    interval,
    periodEnd: params.periodEnd,
  });
  const queued = enqueueMailSync(
    { to: user.email, ...template, kind: "subscription" },
    { dedupeKey: key, correlationId: params.correlationId ?? null },
  );
  return queued.id;
}

function queueSubscriptionEndedTx(
  userId: string,
  subscriptionId: string | null,
  periodEnd: string | null,
  correlationId?: string | null,
): string | null {
  const user = userContact(userId);
  if (!user) return null;
  const key = `mail:subscription-ended:${subscriptionId ?? userId}:${periodEnd ?? "unknown"}`;
  if (!claimMailMarkerTx(userId, key)) return null;
  const deviceLimit = freeDeviceLimit();
  const devicesRevoked = revokeDevicesOverLimit(userId, nowIso(), deviceLimit, "subscription_ended");
  const template = subscriptionEndedMail({
    name: user.display_name,
    locale: user.locale,
    deviceLimit,
    devicesRevoked,
  });
  const queued = enqueueMailSync(
    { to: user.email, ...template, kind: "subscription" },
    { dedupeKey: key, correlationId: correlationId ?? null },
  );
  return queued.id;
}

/**
 * Store-Abo-Ende innerhalb einer laufenden Transaktion: Marker, Geräte-
 * Abmeldung und Outbox-Auftrag werden atomar mit dem Statuswechsel
 * geschrieben. Die Zustellung erfolgt danach außerhalb der Transaktion.
 */
export function queueStoreSubscriptionEndedTx(input: {
  userId: string;
  store: "apple" | "amazon";
  subscriptionKey: string;
  periodEnd?: string | null;
  reason?: "ended" | "refunded";
  coversPeriodEnd?: string | null;
  correlationId?: string | null;
}): { claimed: boolean; outboxId: string | null } {
  const user = userContact(input.userId);
  if (!user) return { claimed: false, outboxId: null };
  const reason = input.reason ?? "ended";
  const key = `mail:store-subscription-${reason}:${input.subscriptionKey}:${input.periodEnd ?? "unknown"}`;
  const at = nowIso();
  if (!claimMailMarkerTx(input.userId, key, at)) return { claimed: false, outboxId: null };
  if (reason === "refunded" && input.coversPeriodEnd) {
    claimMailMarkerTx(
      input.userId,
      `mail:store-subscription-ended:${input.subscriptionKey}:${input.coversPeriodEnd}`,
      at,
    );
  }
  const deviceLimit = freeDeviceLimit();
  const devicesRevoked = revokeDevicesOverLimit(input.userId, at, deviceLimit, "subscription_ended");
  const template =
    reason === "refunded"
      ? storeSubscriptionRefundedMail({
          name: user.display_name,
          locale: user.locale,
          store: input.store,
          deviceLimit,
          devicesRevoked,
        })
      : storeSubscriptionEndedMail({
          name: user.display_name,
          locale: user.locale,
          store: input.store,
          deviceLimit,
          devicesRevoked,
        });
  const queued = enqueueMailSync(
    { to: user.email, ...template, kind: "subscription" },
    { dedupeKey: key, correlationId: input.correlationId ?? null },
  );
  return { claimed: true, outboxId: queued.id };
}

/**
 * Identität einer Stripe-Rechnung (R2 R1-04). Ohne Rechnungs-ID ist keine
 * belastbare Konfliktlösung möglich; dann bleibt die Zeitstempelprüfung aktiv.
 */
function invoiceIdOf(object: Record<string, unknown>): string | null {
  if (typeof object.id === "string" && object.id.trim()) return object.id.trim();
  if (typeof object.invoice === "string" && object.invoice.trim()) return object.invoice.trim();
  return null;
}

type InvoiceSubscriptionResolution =
  | { kind: "subscription"; subscriptionId: string }
  | { kind: "without_subscription" }
  | { kind: "missing" }
  | { kind: "conflict"; ids: string[] };

/**
 * Einheitliche Rechnungs-Abonnementidentität (R4/R3-01).
 *
 * Unterstützte Stripe-Formate (offizielle API-Versionen):
 * - vor 2025-03-31.basil: invoice.subscription (String oder expandiertes Objekt)
 * - ab 2025-03-31.basil: invoice.parent.subscription_details.subscription
 *   (nur bei parent.type = 'subscription_details'), ebenfalls expandierbar
 * - Rechnungspositionen: line.subscription (älter) sowie
 *   line.parent.subscription_item_details.subscription /
 *   line.parent.invoice_item_details.subscription
 *
 * Fehlende Identität ist kein Treffer auf das aktuelle Abo. Widersprüche und
 * unklare Formate gehen in die Abstimmung; nur eine ausdrücklich belegte
 * Einzelrechnung ohne Abonnement (subscription: null, parent: null oder
 * nicht-auftragsbezogener parent.type) wird wirkungslos ignoriert.
 */
function resolveInvoiceSubscription(object: Record<string, unknown>): InvoiceSubscriptionResolution {
  const ids = new Set<string>();
  let invalid = false;
  let explicitNone = false;
  let nonSubscriptionParent = false;
  let sawField = false;

  const add = (value: unknown) => {
    const id = idOf(value);
    if (id && id.trim()) ids.add(id.trim());
    else invalid = true;
  };
  const consume = (value: unknown) => {
    if (value === null) explicitNone = true;
    else if (value === "" ) invalid = true;
    else add(value);
  };

  if (Object.prototype.hasOwnProperty.call(object, "subscription")) {
    sawField = true;
    consume(object.subscription);
  }
  const legacyDetails = object.subscription_details;
  if (legacyDetails && typeof legacyDetails === "object" && !Array.isArray(legacyDetails)) {
    const details = legacyDetails as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(details, "subscription")) {
      sawField = true;
      consume(details.subscription);
    }
  }
  if (Object.prototype.hasOwnProperty.call(object, "parent")) {
    sawField = true;
    const parent = object.parent;
    if (parent === null) {
      explicitNone = true;
    } else if (parent && typeof parent === "object" && !Array.isArray(parent)) {
      const p = parent as Record<string, unknown>;
      const type = typeof p.type === "string" ? p.type : "";
      const details = p.subscription_details;
      const hasDetails = Boolean(details && typeof details === "object" && !Array.isArray(details));
      if (type === "subscription_details") {
        if (!hasDetails) {
          invalid = true;
        } else {
          const d = details as Record<string, unknown>;
          if (!Object.prototype.hasOwnProperty.call(d, "subscription")) invalid = true;
          else if (d.subscription === null) invalid = true;
          else consume(d.subscription);
        }
      } else if (hasDetails) {
        const d = details as Record<string, unknown>;
        if (d.subscription !== undefined && d.subscription !== null) {
          invalid = true;
          if (type) nonSubscriptionParent = true;
        } else if (type) {
          nonSubscriptionParent = true;
        } else {
          invalid = true;
        }
      } else if (type) {
        nonSubscriptionParent = true;
      } else if (Object.keys(p).length === 0) {
        invalid = true;
      } else {
        nonSubscriptionParent = true;
      }
    } else {
      invalid = true;
    }
  }

  const lines = object.lines;
  if (lines && typeof lines === "object" && !Array.isArray(lines)) {
    const data = (lines as { data?: unknown }).data;
    if (Array.isArray(data)) {
      for (const rawLine of data) {
        if (!rawLine || typeof rawLine !== "object") continue;
        const line = rawLine as Record<string, unknown>;
        if (Object.prototype.hasOwnProperty.call(line, "subscription")) {
          if (line.subscription !== null && line.subscription !== "") add(line.subscription);
        }
        const lineParent = line.parent;
        if (lineParent && typeof lineParent === "object" && !Array.isArray(lineParent)) {
          const p = lineParent as Record<string, unknown>;
          for (const key of ["subscription_item_details", "invoice_item_details"]) {
            const detail = p[key];
            if (detail && typeof detail === "object" && !Array.isArray(detail)) {
              const subscription = (detail as Record<string, unknown>).subscription;
              if (subscription !== undefined && subscription !== null) add(subscription);
            }
          }
        }
      }
    }
  }

  if (ids.size > 1) return { kind: "conflict", ids: [...ids].sort() };
  if (nonSubscriptionParent && ids.size > 0) return { kind: "conflict", ids: [...ids].sort() };
  if (invalid) return { kind: "missing" };
  if (ids.size === 1) return { kind: "subscription", subscriptionId: [...ids][0] };
  if (explicitNone || nonSubscriptionParent) return { kind: "without_subscription" };
  return sawField ? { kind: "without_subscription" } : { kind: "missing" };
}

type InvoiceStateRow = {
  provider: string;
  invoice_id: string;
  user_id: string;
  subscription_id: string | null;
  paid_event_id: string | null;
  paid_created: string | null;
  failed_event_id: string | null;
  failed_created: string | null;
  failed_attempt: number | null;
  state: string;
};

function getInvoiceState(invoiceId: string): InvoiceStateRow | undefined {
  return get<InvoiceStateRow>(
    `SELECT provider, invoice_id, user_id, subscription_id, paid_event_id, paid_created,
            failed_event_id, failed_created, failed_attempt, state
     FROM subscription_invoice_states WHERE provider = 'stripe' AND invoice_id = ?`,
    invoiceId,
  );
}

function saveInvoiceState(row: {
  invoiceId: string;
  userId: string;
  subscriptionId: string | null;
  paidEventId?: string | null;
  paidCreated?: string | null;
  failedEventId?: string | null;
  failedCreated?: string | null;
  failedAttempt?: number | null;
  state: string;
  note?: string | null;
  at: string;
}) {
  run(
    `INSERT INTO subscription_invoice_states
       (provider, invoice_id, user_id, subscription_id, paid_event_id, paid_created, paid_at,
        failed_event_id, failed_created, failed_attempt, state, reconciliation_note, updated_at)
     VALUES ('stripe', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider, invoice_id) DO UPDATE SET
       user_id = excluded.user_id,
       subscription_id = excluded.subscription_id,
       paid_event_id = COALESCE(subscription_invoice_states.paid_event_id, excluded.paid_event_id),
       paid_created = COALESCE(subscription_invoice_states.paid_created, excluded.paid_created),
       paid_at = COALESCE(subscription_invoice_states.paid_at, excluded.paid_at),
       failed_event_id = COALESCE(excluded.failed_event_id, subscription_invoice_states.failed_event_id),
       failed_created = COALESCE(excluded.failed_created, subscription_invoice_states.failed_created),
       failed_attempt = COALESCE(excluded.failed_attempt, subscription_invoice_states.failed_attempt),
       state = excluded.state,
       reconciliation_note = excluded.reconciliation_note,
       updated_at = excluded.updated_at`,
    row.invoiceId,
    row.userId,
    row.subscriptionId,
    row.paidEventId ?? null,
    row.paidCreated ?? null,
    row.paidEventId ? row.at : null,
    row.failedEventId ?? null,
    row.failedCreated ?? null,
    row.failedAttempt ?? null,
    row.state,
    row.note ?? null,
    row.at,
  );
}

export async function applyStripeEvent(event: StripeEvent, options: ApplyStripeOptions = {}) {
  const now = options.now ?? Date.now();
  const owner = options.owner ?? randomUUID();
  const nowText = new Date(now).toISOString();
  const leaseText = new Date(now + (options.leaseMs ?? EVENT_CLAIM_LEASE_MS)).toISOString();
  const eventTime = eventTimeIso(event, now);

  // 1. Ereignis anlegen (Default für Altcode-Inserts bleibt 'legacy') und
  //    exklusiv beanspruchen. Ein paralleler Aufruf verliert den Claim und
  //    antwortet als Duplikat, ohne Nebenwirkungen zu erzeugen.
  const inserted = run(
    `INSERT OR IGNORE INTO subscription_events
       (id, user_id, provider, event_type, provider_event_id, payload, processed_at,
        processing_state, claim_owner, claim_expires_at, event_created,
        processing_attempts, created_at)
     VALUES (?, NULL, 'stripe', ?, ?, ?, NULL, 'pending', NULL, NULL, ?, 1, ?)`,
    randomUUID(),
    event.type,
    event.id,
    JSON.stringify(event.data.object).slice(0, 200_000),
    eventTime,
    nowText,
  );
  let claimed = false;
  if (Number(inserted.changes ?? 0) === 1) {
    const result = run(
      `UPDATE subscription_events
       SET processing_state = 'processing', claim_owner = ?, claim_expires_at = ?
       WHERE provider_event_id = ? AND processing_state = 'pending' AND processed_at IS NULL`,
      owner,
      leaseText,
      event.id,
    );
    claimed = Number(result.changes ?? 0) === 1;
  } else {
    const existing = get<{
      processing_state: string;
      processing_attempts: number;
      user_id: string | null;
      processed_at: string | null;
      claim_expires_at: string | null;
    }>(
      `SELECT processing_state, processing_attempts, user_id, processed_at, claim_expires_at
       FROM subscription_events WHERE provider_event_id = ?`,
      event.id,
    );
    if (!existing) return { handled: true, duplicate: true as const };
    const state = existing.processing_state ?? "legacy";
    if (state === "ambiguous") {
      return { handled: false, reason: "ambiguous" as const, duplicate: true as const };
    }
    if (state === "legacy") {
      // Defensive Absicherung, falls eine Altcode-Zeile vor dem Startup-
      // Abgleich eintrifft: ohne Benutzerzuordnung ist sie nicht erledigt.
      if (!existing.user_id) {
        return { handled: false, reason: "ambiguous" as const, duplicate: true as const };
      }
      return { handled: true, duplicate: true as const };
    }
    if (state === "done" || state === "ignored") {
      return { handled: true, duplicate: true as const };
    }
    const leaseExpired =
      !existing.claim_expires_at || Date.parse(existing.claim_expires_at) <= now;
    if (state === "pending" || (state === "processing" && leaseExpired)) {
      const attempts = existing.processing_attempts ?? 0;
      if (attempts >= MAX_EVENT_ATTEMPTS) {
        run(
          `UPDATE subscription_events
           SET processing_state = 'ambiguous', reconciliation_note = 'retry_exhausted',
               last_error = COALESCE(last_error, 'retry_exhausted'),
               claim_owner = NULL, claim_expires_at = NULL, next_attempt_at = NULL
           WHERE provider_event_id = ? AND processed_at IS NULL`,
          event.id,
        );
        return { handled: false, reason: "retry_exhausted" as const, duplicate: true as const };
      }
      const result = run(
        `UPDATE subscription_events
         SET processing_state = 'processing', claim_owner = ?, claim_expires_at = ?,
             event_created = COALESCE(event_created, ?),
             processing_attempts = processing_attempts + 1, last_error = NULL,
             next_attempt_at = NULL
         WHERE provider_event_id = ? AND processed_at IS NULL
           AND (processing_state = 'pending' OR
                (processing_state = 'processing' AND
                 (claim_expires_at IS NULL OR claim_expires_at <= ?)))`,
        owner,
        leaseText,
        eventTime,
        event.id,
        nowText,
      );
      claimed = Number(result.changes ?? 0) === 1;
    }
    if (!claimed) return { handled: true, duplicate: true as const };
  }

  const releaseClaim = (errorText?: string) => {
    const current = get<{ processing_attempts: number }>(
      `SELECT processing_attempts FROM subscription_events WHERE provider_event_id = ?`,
      event.id,
    );
    const nextAttemptAt = new Date(
      now + eventRetryDelayMs(current?.processing_attempts ?? 1),
    ).toISOString();
    return run(
      `UPDATE subscription_events
       SET processing_state = 'pending', claim_owner = NULL, claim_expires_at = NULL,
           last_error = COALESCE(?, last_error), next_attempt_at = ?
       WHERE provider_event_id = ? AND processing_state = 'processing'
         AND claim_owner = ? AND processed_at IS NULL`,
      errorText ? errorText.slice(0, 500) : null,
      nextAttemptAt,
      event.id,
      owner,
    );
  };

  try {
    options.hooks?.afterClaim?.();

    const object = event.data.object;
    const metadata = (object.metadata as Record<string, string> | undefined) ?? {};
    const metadataUserId = typeof metadata.userId === "string" ? metadata.userId : null;
    const clientReferenceId =
      typeof object.client_reference_id === "string" ? object.client_reference_id : null;
    const checkoutSessionId =
      event.type === "checkout.session.completed" && typeof object.id === "string"
        ? object.id
        : null;
    const invoiceResolution =
      event.type === "invoice.paid" || event.type === "invoice.payment_failed"
        ? resolveInvoiceSubscription(event.data.object)
        : null;
    const baseSubscriptionId =
      event.type === "checkout.session.completed"
        ? idOf(object.subscription)
        : event.type.startsWith("customer.subscription.")
          ? idOf(object)
          : invoiceResolution?.kind === "subscription"
            ? invoiceResolution.subscriptionId
            : null;
    // WP-01 R8: Kontozuordnung vor jeder fachlichen Wirkung und ohne
    // Feldpriorität prüfen. Ein vorläufiger Konflikt wird in der Transaktion
    // sichtbar als Konflikt dokumentiert; eine externe Abfrage ist dann nicht
    // erforderlich.
    const baseBinding = resolvePaymentOwner({
      expectedSessionId: checkoutSessionId,
      observedSessionId: checkoutSessionId,
      metadataUserId,
      clientReferenceId,
      customerId: idOf(object.customer),
      subscriptionId: baseSubscriptionId,
    });
    let userId = baseBinding.ok ? baseBinding.userId : "";

    if (!baseBinding.ok && baseBinding.reason === "no_user") {
      // Für die Abstimmung gespeichert, aber nicht zuordenbar: Claim wieder
      // freigeben, damit ein späterer Retry erneut prüfen kann.
      releaseClaim("no_user");
      return { handled: false, reason: "no_user" as const, duplicate: false as const };
    }

    if (!SUPPORTED_STRIPE_EVENTS.has(event.type)) {
      if (!baseBinding.ok) {
        releaseClaim(baseBinding.reason);
        return { handled: false, reason: baseBinding.reason, duplicate: false as const };
      }
      const ignored = run(
        `UPDATE subscription_events
         SET user_id = ?, processed_at = ?, processing_state = 'ignored',
             claim_owner = NULL, claim_expires_at = NULL, next_attempt_at = NULL
         WHERE provider_event_id = ? AND claim_owner = ? AND processed_at IS NULL`,
        baseBinding.userId,
        nowText,
        event.id,
        owner,
      );
      if (Number(ignored.changes ?? 0) !== 1) throw new ClaimLostError();
      return { handled: false, reason: "ignored" as const, duplicate: false as const };
    }

    // Externe Netzwerkabfrage ausschließlich vor der Transaktion.
    let checkoutInfo: {
      sessionId: string | null;
      subscriptionId: string | null;
      customerId: string | null;
      status: SubscriptionStatus;
      periodEnd: string | null;
      cancelAtPeriodEnd: boolean;
      priceCents: number | undefined;
      priceId: string | undefined;
      plan: ReturnType<typeof planPatch>;
      providerMetadataUserId: string | null;
      providerCustomerId: string | null;
    } | null = null;
    if (event.type === "checkout.session.completed" && baseBinding.ok) {
      const subscriptionId = idOf(object.subscription);
      const customerId = idOf(object.customer);
      const subscription = subscriptionId ? await fetchSubscription(subscriptionId) : null;
      const checkoutPrice = subscription?.items?.data?.[0]?.price;
      checkoutInfo = {
        sessionId: checkoutSessionId,
        subscriptionId,
        customerId,
        status: subscription ? mapStripeStatus(subscription.status) : "pending",
        periodEnd: isoFromSeconds(subscription?.current_period_end) ?? null,
        cancelAtPeriodEnd: Boolean(subscription?.cancel_at_period_end),
        priceCents:
          typeof checkoutPrice?.unit_amount === "number" ? checkoutPrice.unit_amount : undefined,
        priceId: checkoutPrice?.id,
        plan: planPatch(checkoutPrice?.id),
        providerMetadataUserId:
          typeof subscription?.metadata?.userId === "string"
            ? subscription.metadata.userId
            : null,
        providerCustomerId: subscription ? idOf(subscription.customer) : null,
      };
    }

    const outcome = transaction(() => {
      const claim = get<{
        processing_state: string;
        claim_owner: string | null;
        claim_expires_at: string | null;
        processed_at: string | null;
      }>(
        `SELECT processing_state, claim_owner, claim_expires_at, processed_at
         FROM subscription_events WHERE provider_event_id = ?`,
        event.id,
      );
      if (
        !claim ||
        claim.processing_state !== "processing" ||
        claim.claim_owner !== owner ||
        claim.processed_at
      ) {
        throw new ClaimLostError();
      }
      if (!claim.claim_expires_at || Date.parse(claim.claim_expires_at) <= now) {
        throw new ClaimLostError();
      }

      const markIgnored = (note: string, ownerId: string = userId) => {
        const marked = run(
          `UPDATE subscription_events
           SET user_id = ?, processed_at = ?, processing_state = 'ignored',
               claim_owner = NULL, claim_expires_at = NULL, next_attempt_at = NULL,
               reconciliation_note = COALESCE(reconciliation_note, ?)
           WHERE provider_event_id = ? AND claim_owner = ? AND processed_at IS NULL`,
          ownerId,
          nowText,
          note,
          event.id,
          owner,
        );
        if (Number(marked.changes ?? 0) !== 1) throw new ClaimLostError();
        if (event.type === "checkout.session.completed" && typeof object.id === "string") {
          closeCheckoutAttemptBySessionTx(object.id, note, nowText, ownerId);
        }
        return {
          stale: true as const,
          ambiguous: false as const,
          status: null as SubscriptionStatus | null,
          outboxIds: [] as string[],
        };
      };
      const markConflict = (
        note: string,
        conflictUserId: string | null = userId || null,
      ) => {
        const marked = run(
          `UPDATE subscription_events
           SET user_id = ?, processing_state = 'ambiguous', processed_at = NULL,
               claim_owner = NULL, claim_expires_at = NULL, next_attempt_at = NULL,
               reconciliation_note = ?, last_error = ?
           WHERE provider_event_id = ? AND claim_owner = ? AND processed_at IS NULL`,
          conflictUserId,
          note,
          note,
          event.id,
          owner,
        );
        if (Number(marked.changes ?? 0) !== 1) throw new ClaimLostError();
        if (
          event.type === "checkout.session.completed" &&
          typeof object.id === "string" &&
          conflictUserId &&
          note !== "account_identity_conflict" &&
          note !== "session_id_mismatch"
        ) {
          closeCheckoutAttemptBySessionTx(object.id, note, nowText, conflictUserId);
        }
        return {
          stale: false as const,
          ambiguous: true as const,
          ambiguousReason: note,
          status: null as SubscriptionStatus | null,
          outboxIds: [] as string[],
        };
      };

      // WP-01 R8: Kontobindung in der Schreibtransaktion erneut aus dem
      // aktuellen Datenbankstand und den unveränderlichen Anbieterdaten
      // ableiten. Ein paralleler Wechsel darf keine veraltete Zuordnung
      // anwenden.
      const binding = resolvePaymentOwner({
        expectedSessionId: checkoutSessionId,
        observedSessionId: checkoutSessionId,
        metadataUserId,
        clientReferenceId,
        customerId: idOf(object.customer),
        subscriptionId:
          event.type === "checkout.session.completed"
            ? (checkoutInfo?.subscriptionId ?? idOf(object.subscription))
            : event.type.startsWith("customer.subscription.")
              ? idOf(object)
              : invoiceResolution?.kind === "subscription"
                ? invoiceResolution.subscriptionId
                : null,
        providerSubscriptionMetadataUserId:
          event.type === "checkout.session.completed"
            ? (checkoutInfo?.providerMetadataUserId ?? null)
            : event.type.startsWith("customer.subscription.")
              ? metadataUserId
              : null,
        providerSubscriptionCustomerId:
          event.type === "checkout.session.completed"
            ? (checkoutInfo?.providerCustomerId ?? null)
            : event.type.startsWith("customer.subscription.")
              ? idOf(object.customer)
              : null,
      });
      if (!binding.ok) {
        return markConflict(
          binding.reason === "no_user" ? "account_identity_conflict" : binding.reason,
          null,
        );
      }
      if (baseBinding.ok && binding.userId !== baseBinding.userId) {
        return markConflict("account_identity_conflict", null);
      }
      userId = binding.userId;

      // R4/R3-01: Rechnungsidentität vor jeder Fachwirkung prüfen. Eine
      // fehlende oder widersprüchliche Abo-ID ist kein Treffer auf das aktuell
      // gespeicherte Abo; eine belegte Einzelrechnung bleibt wirkungslos.
      if (invoiceResolution) {
        if (invoiceResolution.kind === "conflict") return markConflict("invoice_subscription_conflict");
        if (invoiceResolution.kind === "missing") return markConflict("invoice_subscription_missing");
        if (invoiceResolution.kind === "without_subscription") {
          return markIgnored("invoice_without_subscription");
        }
      }

      // Kundenidentität: Ein Kunde, der bereits einem anderen Konto zugeordnet
      // ist, darf nicht über Metadaten auf dieses Konto wirken.
      const eventCustomerId = idOf(object.customer);
      const customerOwner = eventCustomerId ? findUserByCustomerId(eventCustomerId) : undefined;
      if (customerOwner && customerOwner !== userId) {
        return markConflict("customer_identity_mismatch");
      }

      const previousSub = ensureSubscription(userId);

      // Verspätetes älteres Ereignis: nicht anwenden, aber als ignoriert
      // abschließen, damit Retries nicht endlos erneut laufen.
      if (previousSub.event_watermark && eventTime < previousSub.event_watermark) {
        return markIgnored("older_than_watermark");
      }

      // Abo-Identität des Ereignisses. Rechnungen verwenden ausschließlich die
      // normalisierte Identität; kein Rückfall auf das gespeicherte Abo.
      const eventSubscriptionId =
        event.type === "checkout.session.completed"
          ? checkoutInfo!.subscriptionId
          : invoiceResolution
            ? invoiceResolution.kind === "subscription"
              ? invoiceResolution.subscriptionId
              : null
            : idOf(object.subscription) ??
              (typeof object.id === "string" ? object.id : null);
      const previousSubscriptionId =
        previousSub.provider === "stripe" ? previousSub.provider_subscription_id : null;
      const sameStripeIdentity =
        Boolean(previousSubscriptionId) &&
        Boolean(eventSubscriptionId) &&
        previousSubscriptionId === eventSubscriptionId;

      // R2-03: Ein nachweislich beendeter Stripe-Vorgang derselben Abo-ID
      // bleibt Endzustand. Gleichzeitige späte Erstellung/Änderung wird
      // ignoriert, eine spätere Wiedereröffnung ist ein sichtbarer Konflikt;
      // eine neue Abo-ID bleibt zulässig.
      if (
        previousSub.status === "canceled" &&
        previousSub.provider === "stripe" &&
        sameStripeIdentity &&
        event.type !== "customer.subscription.deleted"
      ) {
        if (previousSub.event_watermark === eventTime) {
          return markIgnored("equal_timestamp_after_cancellation");
        }
        return markConflict("canceled_subscription_identity");
      }

      // R2-02: Aktueller Anbieter und aktuelle Abo-ID werden vor jeder
      // Fachwirkung geprüft. Store-Abos werden nicht von Stripe überschrieben.
      if (previousSub.provider !== "none" && previousSub.provider !== "stripe") {
        return markConflict("provider_identity_mismatch");
      }
      if (
        previousSub.provider === "stripe" &&
        previousSubscriptionId &&
        eventSubscriptionId &&
        previousSubscriptionId !== eventSubscriptionId
      ) {
        const currentStatus = effectiveStatus(previousSub);
        const allowsIdentitySwitch =
          (event.type === "checkout.session.completed" ||
            event.type === "customer.subscription.created" ||
            event.type === "customer.subscription.updated") &&
          currentStatus !== "active" &&
          currentStatus !== "past_due";
        if (!allowsIdentitySwitch) {
          return markConflict("subscription_identity_mismatch");
        }
      }

      const outboxIds: string[] = [];
      const pushOutbox = (id: string | null) => {
        if (id) outboxIds.push(id);
      };
      let status: SubscriptionStatus | null = null;
      const checkoutDecision =
        event.type === "checkout.session.completed" && checkoutInfo
          ? evaluateCheckoutCompletion({
              sessionStatus: "complete",
              paymentStatus: object.payment_status,
              subscriptionStatus: checkoutInfo.status,
            })
          : null;
      let advanceWatermark = true;

      switch (event.type) {
        case "checkout.session.completed": {
          const info = checkoutInfo!;
          const decision = checkoutDecision!;
          // WP-01 R8/R7-02: Eine ungeklärte Zahlung darf weder eine neue
          // Berechtigung noch eine Bestätigung auslösen. Vorhandene legitime
          // Rechte und der bisherige Abo-Zustand bleiben unverändert.
          if (!decision.payment.settled) {
            status = null;
            advanceWatermark = false;
            break;
          }
          const purchaseMarkerKey = `mail:purchase-confirmation:${
            info.subscriptionId ?? info.sessionId
          }`;
          const alreadyConfirmed =
            decision.active &&
            effectiveStatus(previousSub) === "active" &&
            previousSub.provider === "stripe" &&
            info.subscriptionId !== null &&
            previousSub.provider_subscription_id === info.subscriptionId &&
            Boolean(
              get<{ id: string }>(
                `SELECT id FROM subscription_events WHERE provider_event_id = ? LIMIT 1`,
                purchaseMarkerKey,
              ),
            );
          if (alreadyConfirmed) {
            status = info.status;
            advanceWatermark = false;
            break;
          }
          status = info.status;
          patchSubscription(userId, {
            status,
            customerId: info.customerId,
            subscriptionId: info.subscriptionId,
            periodEnd: info.periodEnd ?? undefined,
            cancelAtPeriodEnd: info.cancelAtPeriodEnd,
            priceCents: info.priceCents,
            priceId: info.priceId,
            ...info.plan,
          });
          if (decision.active && info.sessionId) {
            pushOutbox(
              queuePurchaseConfirmationTx({
                userId,
                sessionId: info.sessionId,
                subscriptionId: info.subscriptionId,
                periodEnd: info.periodEnd,
                correlationId: event.id,
              }),
            );
          }
          break;
        }
        case "customer.subscription.created":
        case "customer.subscription.updated": {
          const subscription = object as StripeSubscriptionObject;
          status = mapStripeStatus(subscription.status);
          const price = subscription.items?.data?.[0]?.price;
          patchSubscription(userId, {
            status,
            customerId: idOf(subscription.customer),
            subscriptionId: subscription.id ?? null,
            periodEnd: isoFromSeconds(subscription.current_period_end) ?? undefined,
            cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
            priceCents: typeof price?.unit_amount === "number" ? price.unit_amount : undefined,
            priceId: price?.id ?? undefined,
            ...planPatch(price?.id),
          });
          if (subscription.status === "unpaid") {
            pushOutbox(
              queueSubscriptionEndedTx(
                userId,
                subscription.id ?? null,
                isoFromSeconds(subscription.current_period_end) ?? null,
                event.id,
              ),
            );
          }
          break;
        }
        case "customer.subscription.deleted": {
          const subscription = object as StripeSubscriptionObject;
          const previous = effectiveStatus(previousSub);
          status = "canceled";
          patchSubscription(userId, {
            status,
            customerId: idOf(subscription.customer),
            subscriptionId: subscription.id ?? null,
            cancelAtPeriodEnd: false,
          });
          if (previous === "past_due") {
            pushOutbox(
              queueSubscriptionEndedTx(
                userId,
                subscription.id ?? null,
                previousSub.current_period_end ?? null,
                event.id,
              ),
            );
          }
          break;
        }
        case "invoice.paid": {
          const lines = object.lines as
            | { data?: { period?: { end?: number } }[] }
            | undefined;
          const invoiceId = invoiceIdOf(object);
          const invoiceSubId =
            invoiceResolution!.kind === "subscription" ? invoiceResolution!.subscriptionId : null;
          const fact = invoiceId ? getInvoiceState(invoiceId) : undefined;
          if (fact && fact.user_id !== userId) {
            return markConflict("invoice_user_mismatch");
          }
          const sameSecondFailure =
            fact?.failed_event_id && fact.failed_created === eventTime ? fact : null;
          let suppressRecovery = Boolean(fact?.paid_event_id);
          if (sameSecondFailure?.failed_event_id) {
            // paid und payment_failed derselben Rechnung in derselben Sekunde:
            // Der belegte Zahlungserfolg gewinnt. Noch nicht gesendete
            // Fehlermails dieses Fehlversuchs werden ungültig; eine bereits
            // gesendete Mail kann nicht zurückgeholt werden (dokumentiert).
            const failedAttempt = sameSecondFailure.failed_attempt ?? 1;
            cancelOutboxMailByDedupeKey(
              `mail:payment-failed:${userId}:${sameSecondFailure.failed_event_id}`,
              "superseded by invoice.paid (same timestamp)",
            );
            cancelOutboxMailByDedupeKey(
              `mail:payment-failed:${userId}:${invoiceId ?? event.id}:${failedAttempt}`,
              "superseded by invoice.paid (same timestamp)",
            );
            if (failedAttempt === 2) {
              cancelOutboxMailByDedupeKey(
                `mail:payment-failed-support:${userId}:${sameSecondFailure.failed_event_id}`,
                "superseded by invoice.paid (same timestamp)",
              );
              cancelOutboxMailByDedupeKey(
                `mail:payment-failed-support:${userId}:${invoiceId ?? event.id}:${failedAttempt}`,
                "superseded by invoice.paid (same timestamp)",
              );
            }
            suppressRecovery = true;
          }
          const wasPastDue = effectiveStatus(previousSub) === "past_due";
          status = "active";
          patchSubscription(userId, {
            status,
            customerId: idOf(object.customer),
            subscriptionId: invoiceSubId ?? undefined,
            periodEnd: isoFromSeconds(lines?.data?.[0]?.period?.end) ?? undefined,
            cancelAtPeriodEnd: false,
          });
          if (invoiceId) {
            saveInvoiceState({
              invoiceId,
              userId,
              subscriptionId: invoiceSubId,
              paidEventId: event.id,
              paidCreated: eventTime,
              state: "paid",
              note: sameSecondFailure ? "paid_wins_same_timestamp" : null,
              at: nowText,
            });
          }
          if (wasPastDue && !suppressRecovery) {
            const user = userContact(userId);
            if (user) {
              const key = invoiceId
                ? `mail:payment-recovered:${userId}:${invoiceId}`
                : `mail:payment-recovered:${userId}:${event.id}`;
              if (claimMailMarkerTx(userId, key)) {
                const queued = enqueueMailSync(
                  {
                    to: user.email,
                    ...paymentRecoveredMail({ name: user.display_name, locale: user.locale }),
                    kind: "subscription",
                  },
                  { dedupeKey: key, correlationId: event.id },
                );
                outboxIds.push(queued.id);
              }
            }
          }
          break;
        }
        case "invoice.payment_failed": {
          const invoiceId = invoiceIdOf(object);
          const invoiceSubId = invoiceResolution!.kind === "subscription" ? invoiceResolution!.subscriptionId : null;
          const fact = invoiceId ? getInvoiceState(invoiceId) : undefined;
          if (fact && fact.user_id !== userId) {
            return markConflict("invoice_user_mismatch");
          }
          if (fact?.paid_event_id) {
            // Ein nachweislich bezahlter Rechnungsvorgang wird nicht durch einen
            // verspäteten Fehlversuch derselben Rechnung zurückgesetzt. Bei
            // gleichem oder älterem Zeitstempel ist der Fehlversuch überholt;
            // ein angeblich neuerer Fehlversuch derselben bezahlten Rechnung
            // ist ein unklarer Konflikt und geht in die Abstimmung.
            if (!fact.paid_created || eventTime <= fact.paid_created) {
              return markIgnored("invoice_already_paid");
            }
            return markConflict("invoice_paid_then_failed_later");
          }
          status = "past_due";
          patchSubscription(userId, {
            status,
            customerId: idOf(object.customer),
            subscriptionId: invoiceSubId ?? undefined,
          });
          const attemptCount =
            typeof object.attempt_count === "number" ? object.attempt_count : 1;
          if (invoiceId) {
            saveInvoiceState({
              invoiceId,
              userId,
              subscriptionId: invoiceSubId,
              failedEventId: event.id,
              failedCreated: eventTime,
              failedAttempt: attemptCount,
              state: "failed",
              at: nowText,
            });
          }
          const mailScope = invoiceId
            ? `${userId}:${invoiceId}:${attemptCount}`
            : `${userId}:${event.id}`;
          const user = userContact(userId);
          if (user && attemptCount <= 1) {
            const key = `mail:payment-failed:${mailScope}`;
            if (claimMailMarkerTx(userId, key)) {
              const queued = enqueueMailSync(
                {
                  to: user.email,
                  ...paymentFailedMail({ name: user.display_name, locale: user.locale }),
                  kind: "subscription",
                },
                { dedupeKey: key, correlationId: event.id },
              );
              outboxIds.push(queued.id);
            }
          }
          if (user && attemptCount === 2) {
            const nextAttempt =
              typeof object.next_payment_attempt === "number"
                ? new Date(object.next_payment_attempt * 1000).toLocaleDateString("de-DE", {
                    timeZone: "Europe/Berlin",
                    dateStyle: "long",
                  })
                : null;
            const key = `mail:payment-failed-support:${mailScope}`;
            if (claimMailMarkerTx(userId, key)) {
              const queued = enqueueMailSync(
                {
                  to: env.supportEmail,
                  ...paymentFailedSupportNotice({
                    name: user.display_name,
                    email: user.email,
                    customerId: idOf(object.customer),
                    attemptCount,
                    nextAttemptAt: nextAttempt,
                  }),
                  kind: "system",
                },
                { dedupeKey: key, correlationId: event.id },
              );
              outboxIds.push(queued.id);
            }
          }
          break;
        }
      }

      // WP-01 R8: Ein offener Checkout-Vorgang endet nur mit einer
      // bestätigten, fachlich abgeschlossenen Sitzung (completed), die an
      // Sitzung UND Konto gebunden ist. Bei ungeklärter Zahlung oder unklarer
      // Abo-Wirkung bleibt er blockierend `expiring`.
      const checkoutEvent =
        event.type === "checkout.session.completed" && checkoutSessionId !== null;
      const checkoutCompleted = Boolean(checkoutEvent && checkoutDecision?.active);
      closeCheckoutAttemptsForSubscriptionTx(userId, {
        completedSessionId: checkoutCompleted ? checkoutSessionId : null,
        reason: checkoutEvent && !checkoutCompleted ? "payment_pending" : "subscription_changed",
        at: nowText,
      });

      // Fehler nach fachlicher Änderung/Outbox-Schreiben: alles in dieser
      // Transaktion wird zurückgerollt, auch der Marker.
      options.hooks?.beforeCommit?.();

      if (advanceWatermark) markSubscriptionWatermark(userId, eventTime);
      const finished = run(
        `UPDATE subscription_events
         SET user_id = ?, processed_at = ?, processing_state = 'done',
             claim_owner = NULL, claim_expires_at = NULL, next_attempt_at = NULL
         WHERE provider_event_id = ? AND claim_owner = ? AND processed_at IS NULL`,
        userId,
        nowText,
        event.id,
        owner,
      );
      if (Number(finished.changes ?? 0) !== 1) throw new ClaimLostError();
      return {
        stale: false as const,
        ambiguous: false as const,
        ambiguousReason: null,
        status,
        outboxIds,
      };
    });

    if (outcome.ambiguous) {
      return {
        handled: false,
        duplicate: false as const,
        reason: outcome.ambiguousReason ?? "conflict",
      };
    }

    // Zustellung ausschließlich nach dem Commit und außerhalb der Transaktion.
    for (const id of outcome.outboxIds) {
      await deliverOutboxMail(id, 1, { now });
    }

    if (outcome.stale) {
      return { handled: true, duplicate: false as const, status: null, ignoredStale: true as const };
    }
    return { handled: true, duplicate: false as const, status: outcome.status };
  } catch (error) {
    // Bei einem regerierten Fehler den Claim wieder freigeben; ein simulierter
    // Prozessabbruch lässt die Lease absichtlich stehen.
    if (!options.simulateCrash) {
      try {
        releaseClaim(error instanceof Error ? error.message : String(error));
      } catch {
        // Datenbank nicht erreichbar: Lease läuft ohnehin ab.
      }
    }
    if (error instanceof ClaimLostError) {
      return { handled: true, duplicate: true as const };
    }
    throw error;
  }
}

/**
 * Store-Abschlussmail als eigenständige Funktion (bestehende Aufrufer/Tests).
 * Die eigentlichen Store-Pfade rufen `queueStoreSubscriptionEndedTx` innerhalb
 * ihrer Statustransaktion und stellen den Outbox-Auftrag danach zu.
 */
export async function notifyStoreSubscriptionEnded(input: {
  userId: string;
  store: "apple" | "amazon";
  subscriptionKey: string;
  periodEnd?: string | null;
  reason?: "ended" | "refunded";
  coversPeriodEnd?: string | null;
  correlationId?: string | null;
}) {
  const queued = transaction(() => queueStoreSubscriptionEndedTx(input));
  if (!queued.claimed) return false;
  await deliverOutboxMail(queued.outboxId, 1);
  return true;
}

function userContact(userId: string) {
  return get<{ email: string; display_name: string; locale: string }>(
    `SELECT email, display_name, locale FROM users WHERE id = ?`,
    userId,
  );
}

function findUserByCustomerId(customerId: string | undefined) {
  if (!customerId) return undefined;
  return get<{ user_id: string }>(
    `SELECT user_id FROM subscriptions WHERE provider_customer_id = ?`,
    customerId,
  )?.user_id;
}

/* -------------------------- checkout reconciliation ---------------------- */

export type ReconcileOutcome =
  | { ok: true; status: SubscriptionStatus }
  | {
      ok: false;
      code:
        | "not_configured"
        | "not_found"
        | "forbidden"
        | "not_complete"
        | "provider_error"
        | "stale";
      message: string;
    };

/**
 * Server-side confirmation for the success redirect. The session is fetched
 * from Stripe (never trusted from the browser) and must belong to the signed-in
 * user. State is only advanced when Stripe reports the session as complete.
 */
export async function reconcileCheckoutSession(
  sessionId: string,
  userId: string,
): Promise<ReconcileOutcome> {
  if (!billingConfigured()) {
    return {
      ok: false,
      code: "not_configured",
      message: "Die Zahlungsabwicklung ist nicht konfiguriert.",
    };
  }

  // Vor der ersten externen Abfrage den Ausgangszustand festhalten. Jede
  // Status-/Identitätsänderung während der Wartezeit erhöht state_version und
  // lässt die verspätete Checkout-Antwort scheitern (R1-03).
  const snapshot = ensureSubscription(userId);
  const snapshotVersion = snapshot.state_version ?? 0;
  const snapshotProvider = snapshot.provider;
  const snapshotSubId = snapshot.provider_subscription_id;

  let response: Response;
  try {
    response = await stripeRequest(
      `/v1/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=subscription`,
    );
  } catch {
    return {
      ok: false,
      code: "provider_error",
      message: "Der Zahlungsanbieter ist derzeit nicht erreichbar.",
    };
  }

  if (response.status === 404) {
    return { ok: false, code: "not_found", message: "Die Checkout-Sitzung wurde nicht gefunden." };
  }
  if (!response.ok) {
    return {
      ok: false,
      code: "provider_error",
      message: "Die Zahlung konnte nicht geprüft werden.",
    };
  }

  const session = (await response.json()) as {
    id?: string;
    created?: number;
    status?: string;
    payment_status?: string;
    customer?: unknown;
    subscription?: unknown;
    metadata?: Record<string, string>;
    client_reference_id?: string;
  };

  const observedSessionId = typeof session.id === "string" ? session.id : null;
  const metadataUserId =
    typeof session.metadata?.userId === "string" ? session.metadata.userId : null;
  const clientReferenceId =
    typeof session.client_reference_id === "string" ? session.client_reference_id : null;
  const initialSubscriptionId = idOf(session.subscription);
  const identityEvidence = {
    expectedSessionId: sessionId,
    observedSessionId,
    signedInUserId: userId,
    metadataUserId,
    clientReferenceId,
    customerId: idOf(session.customer),
    subscriptionId: initialSubscriptionId,
  };
  // WP-01 R8/R7-01: Alle verfügbaren Kontobeweise gleichrangig prüfen.
  // Ein Widerspruch wird sichtbar als forbidden abgewiesen und verändert
  // weder Abo noch Vorgang noch Outbox.
  const initialBinding = resolvePaymentOwner(identityEvidence);
  if (!initialBinding.ok || initialBinding.userId !== userId) {
    return {
      ok: false,
      code: "forbidden",
      message: "Die Kontozuordnung der Checkout-Sitzung ist widersprüchlich oder gehört zu einem anderen Konto.",
    };
  }
  if (session.status !== "complete" || !checkoutPaymentRule(session.payment_status).settled) {
    return {
      ok: false,
      code: "not_complete",
      message: "Die Zahlung ist noch nicht abgeschlossen. Der Status wird automatisch aktualisiert.",
    };
  }

  const subscriptionValue = session.subscription;
  const subscription =
    typeof subscriptionValue === "string"
      ? await fetchSubscription(subscriptionValue)
      : ((subscriptionValue as StripeSubscriptionObject | null) ?? null);
  const subscriptionId =
    typeof subscriptionValue === "string" ? subscriptionValue : idOf(subscriptionValue);
  const providerSubscriptionMetadataUserId =
    typeof subscription?.metadata?.userId === "string" ? subscription.metadata.userId : null;
  const providerSubscriptionCustomerId = subscription ? idOf(subscription.customer) : null;
  const fullIdentityEvidence = {
    ...identityEvidence,
    subscriptionId,
    providerSubscriptionMetadataUserId,
    providerSubscriptionCustomerId,
  };
  const fullBinding = resolvePaymentOwner(fullIdentityEvidence);
  if (!fullBinding.ok || fullBinding.userId !== userId) {
    return {
      ok: false,
      code: "forbidden",
      message: "Die Kontozuordnung der Checkout-Sitzung ist widersprüchlich oder gehört zu einem anderen Konto.",
    };
  }

  const status = subscription ? mapStripeStatus(subscription.status) : "pending";
  const completion = evaluateCheckoutCompletion({
    sessionStatus: session.status,
    paymentStatus: session.payment_status,
    subscriptionStatus: status,
  });
  const periodEnd = isoFromSeconds(subscription?.current_period_end) ?? null;
  const outboxIds: string[] = [];
  const watermark =
    typeof session.created === "number" && Number.isFinite(session.created)
      ? new Date(Math.floor(session.created) * 1000).toISOString()
      : eventWatermark();
  let stale = false;
  let identityConflict = false;
  let staleMessage = "Der Abonnementstatus hat sich zwischenzeitlich geändert. Bitte lade die Seite neu.";
  try {
    transaction(() => {
      // WP-01 R8: Kontobindung in der Schreibtransaktion erneut prüfen.
      const transactionBinding = resolvePaymentOwner(fullIdentityEvidence);
      if (!transactionBinding.ok || transactionBinding.userId !== userId) {
        identityConflict = true;
        return;
      }
      const current = ensureSubscription(userId);
      const currentVersion = current.state_version ?? 0;
      const identicalConfirmation =
        status === "active" &&
        effectiveStatus(current) === "active" &&
        current.provider === "stripe" &&
        subscriptionId !== null &&
        current.provider_subscription_id === subscriptionId;
      const changed =
        currentVersion !== snapshotVersion ||
        current.provider !== snapshotProvider ||
        current.provider_subscription_id !== snapshotSubId;
      if (changed) {
        // Zwei parallele Bestätigungen desselben aktiven Checkouts dürfen
        // beide erfolgreich sein, ohne eine zweite Mail zu erzeugen. Jede
        // andere zwischenzeitliche Änderung (Kündigung, Webhook, Admin,
        // Anbieterwechsel) verwirft die verspätete Antwort.
        if (!identicalConfirmation) {
          stale = true;
          return;
        }
        stale = false;
        return;
      }
      if (identicalConfirmation) {
        // Bereits identisch bestätigt: keine weitere Status-/Mailwirkung.
        closeCheckoutAttemptsForSubscriptionTx(userId, {
          completedSessionId: session.id ?? sessionId,
          reason: "subscription_changed",
          at: nowIso(),
        });
        return;
      }
      if (
        current.event_watermark &&
        (watermark < current.event_watermark ||
          (watermark === current.event_watermark &&
            effectiveStatus(current) === "canceled" &&
            current.provider_subscription_id === subscriptionId))
      ) {
        stale = true;
        staleMessage = "Diese Checkout-Antwort ist durch ein neueres Ereignis überholt.";
        return;
      }
      patchSubscription(
        userId,
        {
          status,
          customerId: idOf(session.customer),
          subscriptionId,
          periodEnd: periodEnd ?? undefined,
          cancelAtPeriodEnd: Boolean(subscription?.cancel_at_period_end),
        },
        snapshotVersion,
      );
      if (completion.active && session.id) {
        const id = queuePurchaseConfirmationTx({
          userId,
          sessionId: session.id,
          subscriptionId,
          periodEnd,
          correlationId: `reconcile:${session.id}`,
        });
        if (id) outboxIds.push(id);
        // Erst ein aktiver Abschluss setzt das Wasserzeichen; ein noch
        // ausstehender Checkout darf spätere Stripe-Ereignisse nicht blockieren.
        markSubscriptionWatermark(userId, watermark);
      }
      closeCheckoutAttemptsForSubscriptionTx(userId, {
        completedSessionId: completion.active ? (session.id ?? sessionId) : null,
        reason: completion.active ? "subscription_changed" : "payment_pending",
        at: nowIso(),
      });
    });
  } catch (error) {
    if (error instanceof SubscriptionStateChangedError) return { ok: false, code: "stale", message: staleMessage };
    throw error;
  }
  if (identityConflict) {
    return {
      ok: false,
      code: "forbidden",
      message: "Die Kontozuordnung der Checkout-Sitzung ist widersprüchlich oder gehört zu einem anderen Konto.",
    };
  }
  if (stale) return { ok: false, code: "stale", message: staleMessage };
  for (const id of outboxIds) await deliverOutboxMail(id, 1);

  return { ok: true, status };
}

/* ------------------------------- cancellation ---------------------------- */

export async function cancelSubscription(userId: string) {
  const subscription = getSubscription(userId);
  if (!subscription || effectiveStatus(subscription) !== "active") {
    return {
      ok: false as const,
      message: "Es ist kein aktives Abonnement vorhanden, das gekündigt werden könnte.",
    };
  }
  if (subscription.channel === "amazon") {
    return {
      ok: false as const,
      message:
        "Dieses Abonnement wurde über den Amazon Appstore abgeschlossen und wird dort verwaltet. Bitte kündige es in deinem Amazon-Konto.",
    };
  }
  if (subscription.channel === "apple") {
    return {
      ok: false as const,
      message:
        "Dieses Abonnement wurde über den App Store abgeschlossen und wird dort verwaltet. Bitte kündige es in deinen Apple-Konto-Einstellungen.",
    };
  }
  if (subscription.provider !== "stripe" || !subscription.provider_subscription_id) {
    return {
      ok: false as const,
      message: "Für dieses Abonnement ist kein aktiver Zahlungsanbieter hinterlegt. Bitte kontaktiere den Support.",
    };
  }

  const snapshotVersion = subscription.state_version ?? 0;
  const snapshotSubId = subscription.provider_subscription_id;
  try {
    const response = await stripeRequest(
      `/v1/subscriptions/${encodeURIComponent(subscription.provider_subscription_id)}`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ cancel_at_period_end: "true" }),
      },
    );
    const payload = (await response.json().catch(() => null)) as
      | StripeSubscriptionObject
      | null;
    if (!response.ok) {
      console.error("stripe cancel error", response.status);
      return {
        ok: false as const,
        message: "Die Kündigung konnte nicht übermittelt werden. Bitte kontaktiere den Support.",
      };
    }

    let changed = false;
    transaction(() => {
      const current = ensureSubscription(userId);
      if (
        (current.state_version ?? 0) !== snapshotVersion ||
        current.provider !== "stripe" ||
        current.provider_subscription_id !== snapshotSubId
      ) {
        changed = true;
        return;
      }
      patchSubscription(
        userId,
        {
          status: payload?.status ? mapStripeStatus(payload.status) : undefined,
          cancelAtPeriodEnd: payload?.cancel_at_period_end ?? true,
          periodEnd: isoFromSeconds(payload?.current_period_end) ?? undefined,
        },
        snapshotVersion,
      );
      // Eine ausdrückliche Kündigung ist neuer als ältere Webhook-Ereignisse.
      markSubscriptionWatermark(userId, eventWatermark());
    });
    if (changed) {
      return {
        ok: false as const,
        message: "Der Abonnementstatus hat sich zwischenzeitlich geändert. Bitte lade die Seite neu.",
      };
    }
    return {
      ok: true as const,
      message: "Das Abonnement endet zum Ende des aktuellen Abrechnungszeitraums.",
    };
  } catch (error) {
    if (error instanceof SubscriptionStateChangedError) {
      return {
        ok: false as const,
        message: "Der Abonnementstatus hat sich zwischenzeitlich geändert. Bitte lade die Seite neu.",
      };
    }
    return { ok: false as const, message: "Der Zahlungsanbieter ist derzeit nicht erreichbar." };
  }
}

/**
 * Legt einen Coupon auf ein laufendes Abo (Kündigungs-Rettung).
 *
 * Stripe ersetzt damit einen vorhandenen Rabatt, statt ihn zu stapeln – genau
 * das ist hier gewollt. Erst eine erfolgreiche Antwort wird gespeichert, damit
 * ein Fehlversuch wiederholt werden kann.
 */
export async function applySubscriptionCoupon(
  userId: string,
  couponId: string,
): Promise<{ ok: boolean; message?: string }> {
  const subscription = getSubscription(userId);
  if (!subscription || effectiveStatus(subscription) !== "active") {
    return { ok: false, message: "Es ist kein aktives Abonnement vorhanden." };
  }
  if (subscription.channel !== "web") {
    return {
      ok: false,
      message:
        "Dieses Abonnement wird über den Store verwaltet. Ein Rabatt lässt sich dort nicht setzen.",
    };
  }
  if (subscription.provider !== "stripe" || !subscription.provider_subscription_id) {
    return {
      ok: false,
      message: "Für dieses Abonnement ist kein aktiver Zahlungsanbieter hinterlegt.",
    };
  }

  const snapshotVersion = subscription.state_version ?? 0;
  const snapshotSubId = subscription.provider_subscription_id;
  try {
    const response = await stripeRequest(
      `/v1/subscriptions/${encodeURIComponent(subscription.provider_subscription_id)}`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ coupon: couponId }),
      },
    );
    if (!response.ok) {
      console.error("stripe coupon error", response.status);
      return {
        ok: false,
        message: "Der Rabatt konnte nicht hinterlegt werden. Bitte versuche es später erneut.",
      };
    }

    const result = run(
      `UPDATE subscriptions SET coupon_id = ?, state_version = state_version + 1, updated_at = ?
       WHERE user_id = ? AND state_version = ? AND provider = 'stripe' AND provider_subscription_id = ?`,
      couponId,
      nowIso(),
      userId,
      snapshotVersion,
      snapshotSubId,
    );
    if (Number(result.changes ?? 0) !== 1) {
      return {
        ok: false,
        message: "Der Abonnementstatus hat sich zwischenzeitlich geändert. Bitte lade die Seite neu.",
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, message: "Der Zahlungsanbieter ist derzeit nicht erreichbar." };
  }
}

/* ------------------------ recovery / Wiederanlauf (8.2) ----------------- */

export type PaymentRecoverySummary = {
  expiredClaimsReleased: number;
  ambiguous: number;
  processed: number;
  processedDone: number;
  processedStale: number;
  processedAmbiguous: number;
  failed: number;
  mailsAttempted: number;
  mailsDelivered: number;
  mailsQueued: number;
  mailsFailed: number;
  pendingEventsRemaining: number;
  openMailsRemaining: number;
  checkoutAttemptsClosed: number;
  checkoutAttemptsExpiryFailed: number;
  checkoutAttemptsUnresolved: number;
  openCheckoutAttempts: number;
};

/**
 * Wiederanlauf für verwaiste Zahlungs-Claims und offene Outbox-Aufträge (R2 8.2).
 *
 * - Abgelaufene `processing`-Lease wird freigegeben oder nach Erreichen von
 *   MAX_EVENT_ATTEMPTS sichtbar als `ambiguous` markiert (keine Endlosschleife).
 * - Offene `pending`-Ereignisse werden mit gespeichertem `event_created` erneut
 *   über applyStripeEvent verarbeitet; Fachwirkung und Outbox bleiben atomar.
 * - Offene Zahlungs-/Systemmails werden über die exklusive Delivery-Lease
 *   zugestellt; harte Obergrenze OUTBOX_MAX_TOTAL_ATTEMPTS.
 *
 * Mehrere parallele Recovery-Läufe sind zulässig: Claims und Delivery-Leases
 * verhindern doppelte Fachwirkung und doppelte Zustellung.
 */
export async function runPaymentRecovery(options: {
  now?: number;
  ownerPrefix?: string;
  batchLimit?: number;
  /** Nur für Tests: simulierter Prozessabbruch nach belegtem Recovery-Claim. */
  hooks?: { afterCheckoutExpiryClaim?: (attemptId: string) => void | Promise<void> };
} = {}): Promise<PaymentRecoverySummary> {
  const now = options.now ?? Date.now();
  const nowText = new Date(now).toISOString();
  const prefix = options.ownerPrefix ?? `recovery-${randomUUID()}`;
  const batchLimit = Math.max(1, Math.min(options.batchLimit ?? 50, 200));
  const summary: PaymentRecoverySummary = {
    expiredClaimsReleased: 0,
    ambiguous: 0,
    processed: 0,
    processedDone: 0,
    processedStale: 0,
    processedAmbiguous: 0,
    failed: 0,
    mailsAttempted: 0,
    mailsDelivered: 0,
    mailsQueued: 0,
    mailsFailed: 0,
    pendingEventsRemaining: 0,
    openMailsRemaining: 0,
    checkoutAttemptsClosed: 0,
    checkoutAttemptsExpiryFailed: 0,
    checkoutAttemptsUnresolved: 0,
    openCheckoutAttempts: 0,
  };

  transaction(() => {
    const expired = all<{
      provider_event_id: string;
      processing_attempts: number;
      event_created: string | null;
    }>(
      `SELECT provider_event_id, processing_attempts, event_created
       FROM subscription_events
       WHERE processing_state = 'processing' AND processed_at IS NULL
         AND (claim_expires_at IS NULL OR claim_expires_at <= ?)`,
      nowText,
    );
    for (const row of expired) {
      if ((row.processing_attempts ?? 0) >= MAX_EVENT_ATTEMPTS) {
        run(
          `UPDATE subscription_events
           SET processing_state = 'ambiguous', reconciliation_note = 'retry_exhausted',
               last_error = 'lease_expired_retry_exhausted', claim_owner = NULL,
               claim_expires_at = NULL, next_attempt_at = NULL
           WHERE provider_event_id = ? AND processing_state = 'processing' AND processed_at IS NULL`,
          row.provider_event_id,
        );
        summary.ambiguous++;
      } else if (!row.event_created) {
        run(
          `UPDATE subscription_events
           SET processing_state = 'ambiguous', reconciliation_note = 'missing_event_created',
               last_error = 'missing_event_created', claim_owner = NULL,
               claim_expires_at = NULL, next_attempt_at = NULL
           WHERE provider_event_id = ? AND processing_state = 'processing' AND processed_at IS NULL`,
          row.provider_event_id,
        );
        summary.ambiguous++;
      } else {
        run(
          `UPDATE subscription_events
           SET processing_state = 'pending', claim_owner = NULL, claim_expires_at = NULL,
               last_error = 'lease_expired', next_attempt_at = NULL
           WHERE provider_event_id = ? AND processing_state = 'processing' AND processed_at IS NULL`,
          row.provider_event_id,
        );
        summary.expiredClaimsReleased++;
      }
    }

    // Altbestand ohne gespeicherten Ereigniszeitpunkt (z. B. aus R1) kann
    // nicht sicher geordnet werden und wird sichtbar zur Abstimmung markiert,
    // statt mit erfundenem Zeitstempel automatisch zu laufen.
    const missingCreated = all<{ provider_event_id: string }>(
      `SELECT provider_event_id FROM subscription_events
       WHERE processing_state IN ('pending', 'processing') AND processed_at IS NULL
         AND event_created IS NULL`,
    );
    for (const row of missingCreated) {
      run(
        `UPDATE subscription_events
         SET processing_state = 'ambiguous', reconciliation_note = COALESCE(reconciliation_note, 'missing_event_created'),
             last_error = COALESCE(last_error, 'missing_event_created'),
             claim_owner = NULL, claim_expires_at = NULL, next_attempt_at = NULL
         WHERE provider_event_id = ? AND processed_at IS NULL
           AND processing_state IN ('pending', 'processing')`,
        row.provider_event_id,
      );
      summary.ambiguous++;
    }
  });

  // WP-01 R6: Abgelaufene oder vorgemerkte Checkout-Vorgänge über den Anbieter
  // beenden. Jeder Vorgang hat eine getrennte Expiry-Lease, persistente
  // Fälligkeit und begrenzten Backoff. Die Auswahl ist fair nach Fälligkeit
  // und Alter geordnet; ein dauerhaft fehlerhaftes Konto verdrängt keine
  // anderen fälligen Konten. Unbekannte Ergebnisse bleiben sichtbar blockierend.
  transaction(() => {
    run(
      `UPDATE checkout_attempts
       SET status = 'expiring', close_reason = COALESCE(close_reason, 'ttl_elapsed'),
           claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
       WHERE status IN ('creating', 'ready') AND expires_at <= ?`,
      nowText,
      nowText,
    );
  });
  const seenCheckoutAttemptIds: string[] = [];
  for (let i = 0; i < batchLimit; i++) {
    const exclusion = seenCheckoutAttemptIds.length
      ? ` AND id NOT IN (${seenCheckoutAttemptIds.map(() => "?").join(",")})`
      : "";
    const attempt = get<CheckoutAttemptRow>(
      `SELECT * FROM checkout_attempts
       WHERE status = 'expiring'
         AND auto_retry_exhausted = 0
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         AND (expiry_claim_owner IS NULL OR expiry_claim_expires_at IS NULL OR expiry_claim_expires_at <= ?)${exclusion}
       ORDER BY COALESCE(next_attempt_at, created_at) ASC, created_at ASC, id ASC
       LIMIT 1`,
      nowText,
      nowText,
      ...seenCheckoutAttemptIds,
    );
    if (!attempt) break;
    seenCheckoutAttemptIds.push(attempt.id);
    const result = await performAttemptExpiry(
      attempt,
      attempt.close_reason ?? "ttl_elapsed",
      now,
      {
        hooks: options.hooks?.afterCheckoutExpiryClaim
          ? { afterExpiryClaim: options.hooks.afterCheckoutExpiryClaim }
          : undefined,
      },
    );
    if (result.ok) summary.checkoutAttemptsClosed++;
    else if (!result.busy) summary.checkoutAttemptsExpiryFailed++;
  }

  // Pro Lauf wird jede Ereignis-ID höchstens einmal ausgewählt. Fällige
  // Vorgänge werden nach ihrem nächsten Versuchszeitpunkt und Alter geordnet,
  // damit mehrere offene Vorgänge auch bei kleinem Batch fair vorankommen.
  const seenEventIds: string[] = [];
  for (let i = 0; i < batchLimit; i++) {
    const exclusion = seenEventIds.length
      ? ` AND provider_event_id NOT IN (${seenEventIds.map(() => "?").join(",")})`
      : "";
    const row = get<{
      provider_event_id: string;
      event_type: string;
      payload: string;
      event_created: string;
    }>(
      `SELECT provider_event_id, event_type, payload, event_created
       FROM subscription_events
       WHERE processing_state = 'pending' AND processed_at IS NULL
         AND event_created IS NOT NULL
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)${exclusion}
       ORDER BY COALESCE(next_attempt_at, created_at) ASC, created_at ASC, provider_event_id ASC
       LIMIT 1`,
      nowText,
      ...seenEventIds,
    );
    if (!row) break;
    seenEventIds.push(row.provider_event_id);
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(row.payload) as Record<string, unknown>;
    } catch {
      run(
        `UPDATE subscription_events
         SET processing_state = 'ambiguous', reconciliation_note = 'invalid_payload',
             last_error = 'invalid_payload', next_attempt_at = NULL
         WHERE provider_event_id = ? AND processing_state = 'pending'`,
        row.provider_event_id,
      );
      summary.ambiguous++;
      continue;
    }
    const created = Math.floor(Date.parse(row.event_created) / 1000);
    try {
      const result = await applyStripeEvent(
        {
          id: row.provider_event_id,
          type: row.event_type,
          created: Number.isFinite(created) ? created : undefined,
          data: { object: payload },
        },
        { now, owner: `${prefix}:${i}` },
      );
      summary.processed++;
      if (result.handled && result.ignoredStale) summary.processedStale++;
      else if (result.handled) summary.processedDone++;
      else {
        summary.processedAmbiguous++;
        if (result.reason === "retry_exhausted" || result.reason === "ambiguous") summary.ambiguous++;
      }
    } catch {
      summary.failed++;
    }
  }

  const seenMailIds: string[] = [];
  for (let i = 0; i < batchLimit; i++) {
    const exclusion = seenMailIds.length
      ? ` AND id NOT IN (${seenMailIds.map(() => "?").join(",")})`
      : "";
    const row = get<{ id: string }>(
      `SELECT id FROM outbox_emails
       WHERE status IN ('queued', 'failed')
         AND attempts < ?
         AND kind IN ('subscription', 'system')
         AND (correlation_id IS NOT NULL OR dedupe_key LIKE 'mail:%')
         AND (delivery_expires_at IS NULL OR delivery_expires_at <= ?)
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)${exclusion}
       ORDER BY COALESCE(next_attempt_at, created_at) ASC, created_at ASC, id ASC
       LIMIT 1`,
      OUTBOX_MAX_TOTAL_ATTEMPTS,
      nowText,
      nowText,
      ...seenMailIds,
    );
    if (!row) break;
    seenMailIds.push(row.id);
    summary.mailsAttempted++;
    try {
      const result = await deliverOutboxMail(row.id, 1, { now });
      if (result.delivered) summary.mailsDelivered++;
      else if (result.queued) summary.mailsQueued++;
      else summary.mailsFailed++;
    } catch {
      summary.mailsFailed++;
    }
  }

  // Die Summe der aktuell offenen Zeilen ist die belastbare Überwachungskennzahl.
  summary.ambiguous = Number(
    get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM subscription_events WHERE processing_state = 'ambiguous' AND processed_at IS NULL`,
    )?.count ?? 0,
  );
  summary.pendingEventsRemaining = Number(
    get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM subscription_events WHERE processing_state IN ('pending', 'processing') AND processed_at IS NULL`,
    )?.count ?? 0,
  );
  summary.openMailsRemaining = Number(
    get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM outbox_emails
       WHERE status IN ('queued', 'failed') AND kind IN ('subscription', 'system')
         AND (correlation_id IS NOT NULL OR dedupe_key LIKE 'mail:%')`,
    )?.count ?? 0,
  );
  summary.openCheckoutAttempts = Number(
    get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM checkout_attempts
       WHERE status IN ('creating', 'ready', 'expiring')`,
    )?.count ?? 0,
  );
  summary.checkoutAttemptsUnresolved = Number(
    get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM checkout_attempts
       WHERE status IN ('creating', 'ready', 'expiring')
         AND (provider_result_unknown = 1
              OR auto_retry_exhausted = 1
              OR expiry_attempts > 0
              OR close_reason = 'provider_unresolved')`,
    )?.count ?? 0,
  );
  return summary;
}
