import { apiError, clientIp, json, parseBody, tooManyRequests } from "@/lib/api";
import {
  AMAZON_ERROR_MESSAGES,
  decideReceiptApplication,
  isReplayableReceipt,
  receiptState,
  verifyReceipt,
} from "@/lib/amazon-iap";
import {
  applyCanceledReceiptDecision,
  applyVerifiedReceiptDecision,
  captureReceiptBinding,
  getReceipt,
  isActiveBoundReceipt,
  subscriptionView,
  type ReceiptApplyReason,
} from "@/lib/amazon-subscriptions";
import { logAudit } from "@/lib/audit";
import { authenticateDevice } from "@/lib/device-auth";
import { env, isAmazonIapConfigured } from "@/lib/env";
import { deliverOutboxMail } from "@/lib/mail";
import { effectiveStatus, getSubscription } from "@/lib/payments";
import { rateLimit, rateLimitKey } from "@/lib/rate-limit";
import { amazonPurchaseSchema } from "@/lib/validation";

export const runtime = "nodejs";

const MAX_VERIFY_ATTEMPTS = 3;

function rejection(reason: ReceiptApplyReason) {
  if (reason === "other_channel_active") {
    return apiError(
      "conflict",
      "Für dieses Konto ist bereits ein Web-Abo aktiv. Bitte beende es zuerst oder wende dich an den Support.",
      { reason },
    );
  }
  if (reason === "amazon_account_conflict") {
    return apiError(
      "conflict",
      "Dieses Amazon-Konto ist bereits mit einem anderen StreamingHub-Konto verknüpft.",
      { reason },
    );
  }
  if (reason === "owner_mismatch" || reason === "foreign_receipt") {
    return apiError("conflict", "Dieser Kaufbeleg gehört bereits zu einem anderen Amazon-Konto.", {
      reason,
    });
  }
  if (
    reason === "another_receipt_active" ||
    reason === "legacy_ambiguous" ||
    reason === "obsolete_receipt"
  ) {
    return apiError("conflict", "Für dieses Konto gilt bereits ein anderer Kaufbeleg.", {
      reason,
    });
  }
  if (reason === "receipt_inactive") {
    return apiError("invalid_request", AMAZON_ERROR_MESSAGES.canceled, { reason });
  }
  if (reason === "stale_binding") {
    return apiError(
      "conflict",
      "Der Abo-Zustand wurde gleichzeitig geändert. Bitte versuche es erneut.",
      { reason },
    );
  }
  return apiError("conflict", "Der Kaufbeleg wurde nicht angenommen.", { reason });
}

/**
 * Called by the Amazon build after a successful IAP purchase. The receipt is
 * verified with Amazon's RVS before anything is granted – the app never unlocks
 * premium on its own. Only this exact receipt may confirm the purchase; general
 * account rights (for example a running trial) never do (WP03-03).
 */
export async function POST(request: Request) {
  if (!isAmazonIapConfigured()) {
    return apiError("not_configured", "Amazon In-App Purchasing ist nicht konfiguriert.");
  }

  const auth = authenticateDevice(request);
  if (!auth.ok) return apiError(auth.code, auth.message);

  const limit = rateLimit(rateLimitKey("amazon:purchase", auth.userId), 10, 600);
  if (!limit.allowed) return tooManyRequests(limit.retryAfterSeconds);

  const parsed = await parseBody(request, amazonPurchaseSchema);
  if (!parsed.ok) return parsed.response;

  const { receiptId, appUserId, productId } = parsed.data;
  if (productId !== env.billing.amazonIapSku) {
    return apiError("invalid_request", AMAZON_ERROR_MESSAGES.invalid_product);
  }

  for (let attempt = 0; attempt < MAX_VERIFY_ATTEMPTS; attempt += 1) {
    const known = getReceipt(receiptId);
    if (known && known.user_id !== auth.userId) {
      return apiError("conflict", "Dieser Kaufbeleg ist bereits mit einem anderen Konto verknüpft.");
    }
    if (known && known.app_user_id !== appUserId) {
      return apiError("conflict", "Dieser Kaufbeleg gehört bereits zu einem anderen Amazon-Konto.");
    }
    if (
      known &&
      isReplayableReceipt(known) &&
      isActiveBoundReceipt({ userId: auth.userId, receiptId, appUserId })
    ) {
      return json({
        ok: true,
        receipt: { receiptId, verified: true, active: true },
        subscription: subscriptionView(auth.userId),
      });
    }

    const binding = captureReceiptBinding(auth.userId);
    const result = await verifyReceipt({
      baseUrl: env.billing.amazonRvsBase,
      sandbox: env.billing.amazonRvsSandbox,
      sharedSecret: env.billing.amazonRvsSharedSecret,
      appUserId,
      receiptId,
      expectedProductId: productId,
    });

    if (!result.ok) {
      if (result.code === "canceled") {
        // Eine echte Kündigung des gebundenen Belegs wird verbucht, aber ein Kauf
        // darf damit niemals bestätigt werden – auch nicht für alte Clients.
        const outcome = applyCanceledReceiptDecision({
          userId: auth.userId,
          receiptId,
          appUserId,
          binding,
        });
        if (outcome.reason === "stale_binding") continue;
        await deliverOutboxMail(outcome.outboxId, 1);
        return apiError("invalid_request", AMAZON_ERROR_MESSAGES.canceled, { reason: "canceled" });
      }
      if (result.code === "misconfigured") {
        // RVS 496/497: wrong shared secret or app user id. Log the code only, the
        // request URL contains the secret.
        console.error("amazon rvs rejected the credentials", result.code);
        return apiError("server_error", AMAZON_ERROR_MESSAGES.misconfigured);
      }
      if (result.code === "provider_busy" || result.code === "provider_error") {
        return json(
          { error: { code: result.code, message: AMAZON_ERROR_MESSAGES[result.code] } },
          { status: 503, headers: { "retry-after": String(result.retryAfterSeconds ?? 30) } },
        );
      }
      return apiError("invalid_request", AMAZON_ERROR_MESSAGES[result.code]);
    }

    const subscription = getSubscription(auth.userId);
    const decision = decideReceiptApplication(
      subscription
        ? {
            channel: subscription.channel,
            status: effectiveStatus(subscription),
            providerCustomerId: subscription.provider_customer_id,
          }
        : null,
      appUserId,
    );
    if (!decision.ok) {
      return apiError(
        "conflict",
        decision.code === "already_active_web"
          ? "Für dieses Konto ist bereits ein Web-Abo aktiv. Bitte beende es zuerst oder wende dich an den Support."
          : "Dieser Kaufbeleg gehört bereits zu einem anderen Amazon-Konto.",
        { reason: decision.code },
      );
    }

    const state = receiptState(result.receipt);
    const outcome = applyVerifiedReceiptDecision({
      userId: auth.userId,
      appUserId,
      receipt: result.receipt,
      state,
      rawResponse: null,
      binding,
    });
    if (outcome.reason === "stale_binding") continue;
    await deliverOutboxMail(outcome.outboxId, 1);

    if (!outcome.confirmed) {
      return rejection(outcome.reason);
    }

    logAudit({
      action: "subscription.amazon_receipt",
      actorId: auth.userId,
      ip: clientIp(request),
      targetType: "subscription",
      targetId: auth.userId,
      meta: {
        productId: result.receipt.productId,
        status: state.status,
        sandbox: env.billing.amazonRvsSandbox,
      },
    });

    return json({
      ok: true,
      receipt: { receiptId: result.receipt.receiptId, verified: true, active: true },
      subscription: subscriptionView(auth.userId),
    });
  }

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
