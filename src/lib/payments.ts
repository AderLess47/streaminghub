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
  | { ok: true; url: string; sessionId: string }
  | {
      ok: false;
      code: "not_configured" | "already_active" | "unsupported_channel" | "provider_error" | "stale";
      message: string;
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
}): Promise<CheckoutOutcome> {
  const subscription = ensureSubscription(params.userId);
  const status = effectiveStatus(subscription);
  if (status === "active") {
    return {
      ok: false,
      code: "already_active",
      message: "Für dieses Konto ist bereits ein aktives Premium-Abonnement hinterlegt.",
    };
  }
  // R4/R3-02: Relevanten Ausgangszustand vor der externen Abfrage festhalten.
  // Jede Status-, Anbieter- oder Identitätsänderung erhöht state_version; die
  // verspätete Checkout-Antwort darf diese Änderung nicht überschreiben.
  const snapshotVersion = subscription.state_version ?? 0;
  const snapshotProvider = subscription.provider;
  const snapshotSubscriptionId = subscription.provider_subscription_id;
  if (!billingConfigured()) {
    return {
      ok: false,
      code: "not_configured",
      message:
        "Die Zahlungsabwicklung ist noch nicht mit einem Zahlungsanbieter verbunden. Es wurde keine Zahlung ausgelöst.",
    };
  }

  const interval = params.interval === "year" ? "year" : "month";
  const priceId = interval === "year" ? env.billing.stripeAnnualPriceId : env.billing.stripePriceId;
  if (!priceId) {
    return {
      ok: false,
      code: "not_configured",
      message: "Der Jahresabschluss ist derzeit nicht verfügbar.",
    };
  }

  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": "1",
    customer_email: params.email,
    client_reference_id: params.userId,
    "metadata[userId]": params.userId,
    "subscription_data[metadata][userId]": params.userId,
    "subscription_data[metadata][interval]": interval,
    locale: stripeLocale(params.locale),
    success_url: `${env.appUrl}/dashboard/subscription?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${env.appUrl}/premium?checkout=canceled`,
    allow_promotion_codes: "false",
  });
  if (params.couponId) {
    // Rabatte kommen ausschließlich von hier: kein frei eintippbarer Code im
    // Checkout, und der Betrag wird erst nach serverseitiger Prüfung gesetzt.
    body.set("discounts[0][coupon]", params.couponId);
    body.set("metadata[coupon]", params.couponId);
  }
  if (params.consentAcceptedAt) {
    // Nachweis der Zustimmung aus dem Checkout; bleibt beim Zahlungsanbieter
    // erhalten, auch wenn das lokale Audit-Log später gelöscht wird.
    body.set("metadata[consentAcceptedAt]", params.consentAcceptedAt);
    body.set("metadata[consentWithdrawalLoss]", "true");
    if (params.consentVersion) body.set("metadata[consentVersion]", params.consentVersion);
  }

  let response: Response;
  let payload: { id?: string; url?: string; error?: { message?: string } };
  try {
    response = await stripeRequest("/v1/checkout/sessions", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        // R4/R3-02: Eigene Idempotenz-ID je Aufruf. Parallele Aufrufe erhalten
        // getrennte Sitzungen; die Verlierer-Sitzung wird unten gezielt beendet,
        // statt die bereits freigegebene Gewinner-Sitzung zu treffen.
        "idempotency-key": `checkout-${params.userId}-${randomUUID()}`,
      },
      // Stripe replaces the literal placeholder; keep its braces unescaped.
      body: body.toString().replace(/%7BCHECKOUT_SESSION_ID%7D/g, "{CHECKOUT_SESSION_ID}"),
    });
    payload = (await response.json()) as {
      id?: string;
      url?: string;
      error?: { message?: string };
    };
  } catch (error) {
    console.error("stripe checkout failed", error);
    return {
      ok: false,
      code: "provider_error",
      message: "Der Zahlungsdienstleister ist derzeit nicht erreichbar.",
    };
  }
  if (!response.ok || !payload.url || !payload.id) {
    console.error("stripe checkout error", response.status, payload.error?.message);
    return {
      ok: false,
      code: "provider_error",
      message: "Der Zahlungsdienstleister hat die Sitzung nicht erstellt. Bitte später erneut versuchen.",
    };
  }

  const sessionId = payload.id;
  const sessionUrl = payload.url;
  let stale = false;
  try {
    transaction(() => {
      const current = ensureSubscription(params.userId);
      const changed =
        (current.state_version ?? 0) !== snapshotVersion ||
        current.provider !== snapshotProvider ||
        current.provider_subscription_id !== snapshotSubscriptionId ||
        effectiveStatus(current) === "active";
      if (changed) {
        stale = true;
        return;
      }
      const updated = run(
        `UPDATE subscriptions
         SET status = 'pending', provider = 'stripe', channel = 'web',
             coupon_id = COALESCE(?, coupon_id), state_version = state_version + 1, updated_at = ?
         WHERE user_id = ? AND state_version = ? AND provider = ?
           AND provider_subscription_id IS ?`,
        params.couponId ?? null,
        nowIso(),
        params.userId,
        snapshotVersion,
        snapshotProvider,
        snapshotSubscriptionId,
      );
      if (Number(updated.changes ?? 0) !== 1) stale = true;
    });
  } catch (error) {
    console.error("stripe checkout state update failed", error);
    // Die Sitzung wurde beim Anbieter bereits erzeugt, lokal aber nicht
    // übernommen. Sie darf nicht als veralteter Link beim Kunden landen.
    await expireStripeCheckoutSession(sessionId);
    return {
      ok: false,
      code: "provider_error",
      message: "Der Zahlungsdienstleister ist derzeit nicht erreichbar.",
    };
  }

  if (stale) {
    // Lokaler Zustand wurde zwischenzeitlich geändert (Abo aktiviert,
    // gekündigt, Admin-/Anbieter-/Trial-Wechsel oder paralleler Checkout).
    // Aktuellen Zustand bewahren, die fremde Sitzung beim Anbieter beenden und
    // niemals eine URL oder Bestätigungsmail für den veralteten Versuch liefern.
    await expireStripeCheckoutSession(sessionId);
    return {
      ok: false,
      code: "stale",
      message: "Der Abonnementstatus hat sich zwischenzeitlich geändert. Bitte lade die Seite neu.",
    };
  }
  return { ok: true, url: sessionUrl, sessionId };
}

/** Beendet eine beim Anbieter erzeugte, lokal nicht übernommene Checkout-Sitzung. */
async function expireStripeCheckoutSession(sessionId: string) {
  try {
    const response = await stripeRequest(
      `/v1/checkout/sessions/${encodeURIComponent(sessionId)}/expire`,
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } },
    );
    if (!response.ok) {
      console.error("stripe checkout expire error", response.status);
    }
  } catch (error) {
    console.error("stripe checkout expire failed", error);
  }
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
    const userId =
      metadata.userId ??
      (typeof object.client_reference_id === "string" ? object.client_reference_id : undefined) ??
      findUserByCustomerId(idOf(object.customer) ?? undefined);

    if (!userId) {
      // Für die Abstimmung gespeichert, aber nicht zuordenbar: Claim wieder
      // freigeben, damit ein späterer Retry erneut prüfen kann.
      releaseClaim("no_user");
      return { handled: false, reason: "no_user" as const, duplicate: false as const };
    }

    if (!SUPPORTED_STRIPE_EVENTS.has(event.type)) {
      const ignored = run(
        `UPDATE subscription_events
         SET user_id = ?, processed_at = ?, processing_state = 'ignored',
             claim_owner = NULL, claim_expires_at = NULL, next_attempt_at = NULL
         WHERE provider_event_id = ? AND claim_owner = ? AND processed_at IS NULL`,
        userId,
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
    } | null = null;
    if (event.type === "checkout.session.completed") {
      const sessionId = typeof object.id === "string" ? object.id : null;
      const subscriptionId = idOf(object.subscription);
      const customerId = idOf(object.customer);
      const subscription = subscriptionId ? await fetchSubscription(subscriptionId) : null;
      const checkoutPrice = subscription?.items?.data?.[0]?.price;
      checkoutInfo = {
        sessionId,
        subscriptionId,
        customerId,
        status: subscription ? mapStripeStatus(subscription.status) : "pending",
        periodEnd: isoFromSeconds(subscription?.current_period_end) ?? null,
        cancelAtPeriodEnd: Boolean(subscription?.cancel_at_period_end),
        priceCents:
          typeof checkoutPrice?.unit_amount === "number" ? checkoutPrice.unit_amount : undefined,
        priceId: checkoutPrice?.id,
        plan: planPatch(checkoutPrice?.id),
      };
    }

    const invoiceResolution =
      event.type === "invoice.paid" || event.type === "invoice.payment_failed"
        ? resolveInvoiceSubscription(event.data.object)
        : null;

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

      const markIgnored = (note: string) => {
        const marked = run(
          `UPDATE subscription_events
           SET user_id = ?, processed_at = ?, processing_state = 'ignored',
               claim_owner = NULL, claim_expires_at = NULL, next_attempt_at = NULL,
               reconciliation_note = COALESCE(reconciliation_note, ?)
           WHERE provider_event_id = ? AND claim_owner = ? AND processed_at IS NULL`,
          userId,
          nowText,
          note,
          event.id,
          owner,
        );
        if (Number(marked.changes ?? 0) !== 1) throw new ClaimLostError();
        return {
          stale: true as const,
          ambiguous: false as const,
          status: null as SubscriptionStatus | null,
          outboxIds: [] as string[],
        };
      };
      const markConflict = (note: string) => {
        const marked = run(
          `UPDATE subscription_events
           SET user_id = ?, processing_state = 'ambiguous', processed_at = NULL,
               claim_owner = NULL, claim_expires_at = NULL, next_attempt_at = NULL,
               reconciliation_note = ?, last_error = ?
           WHERE provider_event_id = ? AND claim_owner = ? AND processed_at IS NULL`,
          userId,
          note,
          note,
          event.id,
          owner,
        );
        if (Number(marked.changes ?? 0) !== 1) throw new ClaimLostError();
        return {
          stale: false as const,
          ambiguous: true as const,
          ambiguousReason: note,
          status: null as SubscriptionStatus | null,
          outboxIds: [] as string[],
        };
      };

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

      switch (event.type) {
        case "checkout.session.completed": {
          const info = checkoutInfo!;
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
          if (status === "active" && info.sessionId) {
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

      // Fehler nach fachlicher Änderung/Outbox-Schreiben: alles in dieser
      // Transaktion wird zurückgerollt, auch der Marker.
      options.hooks?.beforeCommit?.();

      markSubscriptionWatermark(userId, eventTime);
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

  const owner = session.metadata?.userId ?? session.client_reference_id;
  if (owner !== userId) {
    return { ok: false, code: "forbidden", message: "Diese Sitzung gehört zu einem anderen Konto." };
  }
  if (session.status !== "complete") {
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

  const status = subscription ? mapStripeStatus(subscription.status) : "pending";
  const periodEnd = isoFromSeconds(subscription?.current_period_end) ?? null;
  const outboxIds: string[] = [];
  const watermark =
    typeof session.created === "number" && Number.isFinite(session.created)
      ? new Date(Math.floor(session.created) * 1000).toISOString()
      : eventWatermark();
  let stale = false;
  let staleMessage = "Der Abonnementstatus hat sich zwischenzeitlich geändert. Bitte lade die Seite neu.";
  try {
    transaction(() => {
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
      if (status === "active" && session.id) {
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
    });
  } catch (error) {
    if (error instanceof SubscriptionStateChangedError) return { ok: false, code: "stale", message: staleMessage };
    throw error;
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
  return summary;
}
