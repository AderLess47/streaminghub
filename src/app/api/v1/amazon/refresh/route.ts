import { apiError, json, tooManyRequests } from "@/lib/api";
import { AMAZON_ERROR_MESSAGES, receiptState, verifyReceipt } from "@/lib/amazon-iap";
import {
  applyCanceledReceiptDecision,
  applyVerifiedReceiptDecision,
  captureReceiptBinding,
  getCurrentReceipt,
  subscriptionView,
} from "@/lib/amazon-subscriptions";
import { authenticateDevice } from "@/lib/device-auth";
import { env, isAmazonIapConfigured } from "@/lib/env";
import { deliverOutboxMail } from "@/lib/mail";
import { rateLimit, rateLimitKey } from "@/lib/rate-limit";

export const runtime = "nodejs";

const MAX_VERIFY_ATTEMPTS = 3;

/**
 * Pull model for renewals and cancellations: re-verifies the receipt bound to
 * the account with RVS. A stale historical receipt cannot replace a valid
 * contract, because the write path re-checks the binding atomically (WP03-02).
 * The subscription version is captured before each RVS call so a late answer
 * cannot overwrite a newer state; on a concurrent change RVS is re-verified
 * with the fresh version (WP03-R1-01).
 */
export async function POST(request: Request) {
  if (!isAmazonIapConfigured()) {
    return apiError("not_configured", "Amazon In-App Purchasing ist nicht konfiguriert.");
  }

  const auth = authenticateDevice(request);
  if (!auth.ok) return apiError(auth.code, auth.message);

  const limit = rateLimit(rateLimitKey("amazon:refresh", auth.userId), 30, 600);
  if (!limit.allowed) return tooManyRequests(limit.retryAfterSeconds);

  for (let attempt = 0; attempt < MAX_VERIFY_ATTEMPTS; attempt += 1) {
    const row = getCurrentReceipt(auth.userId);
    if (!row) return json({ ok: true, subscription: subscriptionView(auth.userId) });

    const binding = captureReceiptBinding(auth.userId);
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
        const outcome = applyCanceledReceiptDecision({
          userId: auth.userId,
          receiptId: row.receipt_id,
          appUserId: row.app_user_id,
          binding,
        });
        if (outcome.reason === "stale_binding") continue;
        await deliverOutboxMail(outcome.outboxId, 1);
        return json({ ok: true, subscription: subscriptionView(auth.userId) });
      }
      if (result.code === "misconfigured") {
        console.error("amazon rvs rejected the credentials", result.code);
        return apiError("server_error", AMAZON_ERROR_MESSAGES.misconfigured);
      }
      if (result.code === "provider_busy" || result.code === "provider_error") {
        return json(
          { error: { code: result.code, message: AMAZON_ERROR_MESSAGES[result.code] } },
          { status: 503, headers: { "retry-after": String(result.retryAfterSeconds ?? 30) } },
        );
      }
      // The stored receipt is unknown, not a subscription, or a test purchase:
      // keep the recorded state instead of guessing.
      return json({ ok: true, subscription: subscriptionView(auth.userId) });
    }

    const state = receiptState(result.receipt);
    const outcome = applyVerifiedReceiptDecision({
      userId: auth.userId,
      appUserId: row.app_user_id,
      receipt: result.receipt,
      state,
      rawResponse: null,
      binding,
    });
    if (outcome.reason === "stale_binding") continue;
    await deliverOutboxMail(outcome.outboxId, 1);

    return json({ ok: true, subscription: subscriptionView(auth.userId) });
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
