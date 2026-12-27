#!/usr/bin/env node
/**
 * Stößt den Zahlungs-Wiederanlauf im Server an (verwaiste Claims, offene
 * Ereignisse, offene Zahlungsmails). Die Arbeit passiert in
 * `/api/internal/payment-recovery`; dieses Skript triggert nur und meldet die
 * Zähler. Aus einem Scheduler oder Container-Loop aufrufen:
 *
 * `APP_URL=… TRIAL_JOB_TOKEN=… npm run payments:recover`
 *
 * `INTERNAL_APP_URL` überschreibt die Basis-URL für containerinterne Aufrufe.
 */
const baseUrl = (
  process.env.INTERNAL_APP_URL ??
  process.env.APP_URL ??
  "http://127.0.0.1:3000"
).replace(/\/$/, "");
const token = process.env.TRIAL_JOB_TOKEN ?? "";

if (!token) {
  console.error("TRIAL_JOB_TOKEN ist nicht gesetzt – nichts zu tun.");
  process.exit(2);
}

const url = `${baseUrl}/api/internal/payment-recovery`;

let response;
try {
  response = await fetch(url, {
    method: "POST",
    headers: { "x-trial-job-token": token },
  });
} catch (error) {
  console.error("Payment-Recovery konnte den Server nicht erreichen:", error.message);
  process.exit(1);
}

const body = await response.json().catch(() => null);
if (!response.ok) {
  console.error("Payment-Recovery fehlgeschlagen:", response.status, body?.error?.code ?? "");
  process.exit(1);
}

console.log(
  JSON.stringify({
    expiredClaimsReleased: body.expiredClaimsReleased ?? 0,
    processed: body.processed ?? 0,
    processedDone: body.processedDone ?? 0,
    processedStale: body.processedStale ?? 0,
    processedAmbiguous: body.processedAmbiguous ?? 0,
    failed: body.failed ?? 0,
    mailsAttempted: body.mailsAttempted ?? 0,
    mailsDelivered: body.mailsDelivered ?? 0,
    mailsQueued: body.mailsQueued ?? 0,
    mailsFailed: body.mailsFailed ?? 0,
    ambiguous: body.ambiguous ?? 0,
    pendingEventsRemaining: body.pendingEventsRemaining ?? 0,
    openMailsRemaining: body.openMailsRemaining ?? 0,
    checkoutAttemptsClosed: body.checkoutAttemptsClosed ?? 0,
    checkoutAttemptsExpiryFailed: body.checkoutAttemptsExpiryFailed ?? 0,
    checkoutAttemptsUnresolved: body.checkoutAttemptsUnresolved ?? 0,
    openCheckoutAttempts: body.openCheckoutAttempts ?? 0,
  }),
);
