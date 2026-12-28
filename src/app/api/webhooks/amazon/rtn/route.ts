import { json } from "@/lib/api";
import { receiptState, verifyReceipt } from "@/lib/amazon-iap";
import {
  isAllowedSigningCertUrl,
  isAllowedSubscribeUrl,
  isFreshTimestamp,
  notificationEffect,
  parseRtnMessage,
  parseSnsEnvelope,
  rtnTopicAllowed,
  verifySnsSignature,
} from "@/lib/amazon-rtn";
import {
  applyCanceledReceiptDecision,
  applyVerifiedReceiptDecision,
  captureReceiptBinding,
  getReceipt,
  hasNotificationEvent,
  recordNotificationEvent,
  rtnNotificationKey,
  type ReceiptApplyResult,
} from "@/lib/amazon-subscriptions";
import { transaction } from "@/lib/db";
import { env, isAmazonIapConfigured } from "@/lib/env";
import { BODY_LIMITS, readBodyText } from "@/lib/http-limits";
import { deliverOutboxMail } from "@/lib/mail";

export const runtime = "nodejs";

const MAX_VERIFY_ATTEMPTS = 3;

/**
 * Amazon Real-Time Notifications (SNS) for IAP. The notification only triggers
 * a re-verification – RVS keeps deciding what the customer is entitled to.
 * Deduplication uses the verified SNS identity (Topic + MessageId), not just
 * notification type + receipt, so later renewals are not swallowed (WP03-05).
 */
export async function POST(request: Request) {
  if (!isAmazonIapConfigured()) {
    return json(
      { error: { code: "not_configured", message: "Amazon-Benachrichtigungen sind nicht konfiguriert." } },
      { status: 503 },
    );
  }

  let rawBody: string;
  try {
    // Rohe Bytes einmal lesen; die SNS-Signatur bezieht sich auf exakt diesen Text.
    rawBody = await readBodyText(request, BODY_LIMITS.WEBHOOK_SNS);
  } catch {
    return json({ error: { code: "invalid_request", message: "Ungültige SNS-Nachricht." } }, { status: 400 });
  }
  const parsed = parseSnsEnvelope(rawBody);
  if (!parsed.ok) {
    return json({ error: { code: "invalid_request", message: "Ungültige SNS-Nachricht." } }, { status: 400 });
  }
  const envelope = parsed.envelope;

  if (!isFreshTimestamp(envelope.timestamp)) {
    return json({ error: { code: "forbidden", message: "Nachricht ist zu alt." } }, { status: 403 });
  }

  const certificate = await fetchSigningCertificate(envelope.signingCertUrl);
  if (!certificate || !verifySnsSignature(envelope, certificate)) {
    return json({ error: { code: "forbidden", message: "Signatur ungültig." } }, { status: 403 });
  }
  const topic = rtnTopicAllowed({
    configuredTopic: env.billing.amazonRtnTopicArn,
    messageType: envelope.type,
    topicArn: envelope.topicArn,
  });
  if (topic === "forbidden") {
    return json({ error: { code: "forbidden", message: "Unbekanntes Topic." } }, { status: 403 });
  }

  if (envelope.type === "SubscriptionConfirmation") {
    if (!envelope.subscribeUrl || !isAllowedSubscribeUrl(envelope.subscribeUrl)) {
      return json({ error: { code: "forbidden", message: "Ungültige Bestätigungs-URL." } }, { status: 403 });
    }
    try {
      await fetch(envelope.subscribeUrl, { signal: AbortSignal.timeout(5000) });
    } catch {
      return json(
        { error: { code: "provider_error", message: "Bestätigung konnte nicht gesendet werden." } },
        { status: 503 },
      );
    }
    if (topic === "bootstrap") {
      // Registration bootstrap: log the ARN so it can be configured, it is not
      // a secret. Notifications stay rejected until the env var is set.
      console.info("amazon rtn subscription confirmed for topic", envelope.topicArn);
    }
    return json({ ok: true, confirmed: true, topicArn: envelope.topicArn });
  }

  if (envelope.type !== "Notification") return json({ ok: true, ignored: true });

  const message = parseRtnMessage(envelope.message);
  if (!message || notificationEffect(message.notificationType) === "ignore") {
    return json({ ok: true, ignored: true });
  }

  const eventId = rtnNotificationKey(envelope.topicArn, envelope.messageId);
  // SNS retries, so the same signed message must not be processed twice.
  if (hasNotificationEvent(eventId)) {
    return json({ ok: true, duplicate: true });
  }

  for (let attempt = 0; attempt < MAX_VERIFY_ATTEMPTS; attempt += 1) {
    if (hasNotificationEvent(eventId)) return json({ ok: true, duplicate: true });
    const row = getReceipt(message.receiptId);
    if (!row) {
      console.warn("amazon rtn for an unknown receipt");
      return json({ ok: true, ignored: true });
    }

    const binding = captureReceiptBinding(row.user_id);
    const result = await verifyReceipt({
      baseUrl: env.billing.amazonRvsBase,
      sandbox: env.billing.amazonRvsSandbox,
      sharedSecret: env.billing.amazonRvsSharedSecret,
      appUserId: row.app_user_id,
      receiptId: row.receipt_id,
      expectedProductId: row.product_id,
    });

    if (!result.ok) {
      if (result.code === "canceled") {
        const committed = transaction(
          ():
            | { kind: "duplicate" }
            | { kind: "stale" }
            | { kind: "applied"; outcome: ReceiptApplyResult } => {
            if (hasNotificationEvent(eventId)) return { kind: "duplicate" };
            const outcome = applyCanceledReceiptDecision({
              userId: row.user_id,
              receiptId: row.receipt_id,
              appUserId: row.app_user_id,
              binding,
            });
            if (outcome.reason === "stale_binding") return { kind: "stale" };
            recordNotificationEvent(row.user_id, eventId, {
              notificationType: message.notificationType,
              receiptId: row.receipt_id,
              messageId: envelope.messageId,
              topicArn: envelope.topicArn,
            });
            return { kind: "applied", outcome };
          },
        );
        if (committed.kind === "duplicate") return json({ ok: true, duplicate: true });
        if (committed.kind === "stale") continue;
        await deliverOutboxMail(committed.outcome.outboxId, 1);
        return json({ ok: true, status: "canceled" });
      }
      // 200 on purpose: a permanently invalid receipt must not make SNS retry for
      // hours. A temporary provider error stays unrecorded so the retry can work.
      console.warn("amazon rtn could not be verified", result.code);
      return json({ ok: true, ignored: true, reason: result.code });
    }

    const state = receiptState(result.receipt);
    const committed = transaction(
      ():
        | { kind: "duplicate" }
        | { kind: "stale" }
        | { kind: "applied"; outcome: ReceiptApplyResult } => {
        if (hasNotificationEvent(eventId)) return { kind: "duplicate" };
        const outcome = applyVerifiedReceiptDecision({
          userId: row.user_id,
          appUserId: row.app_user_id,
          receipt: result.receipt,
          state,
          rawResponse: null,
          binding,
        });
        if (outcome.reason === "stale_binding") return { kind: "stale" };
        recordNotificationEvent(row.user_id, eventId, {
          notificationType: message.notificationType,
          receiptId: row.receipt_id,
          messageId: envelope.messageId,
          topicArn: envelope.topicArn,
        });
        return { kind: "applied", outcome };
      },
    );
    if (committed.kind === "duplicate") return json({ ok: true, duplicate: true });
    if (committed.kind === "stale") continue;
    await deliverOutboxMail(committed.outcome.outboxId, 1);

    return json({ ok: true, status: state.status });
  }

  // Ungeklaert: kein Erledigt-Marker, damit SNS die Nachricht erneut zustellen kann.
  return json(
    {
      error: {
        code: "provider_busy",
        message: "Der Abo-Zustand wurde gleichzeitig geändert. Bitte versuche es erneut.",
      },
    },
    { status: 503, headers: { "retry-after": "2" } },
  );
}

async function fetchSigningCertificate(url: string): Promise<string | null> {
  if (!isAllowedSigningCertUrl(url)) return null;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}
