import { apiError, json } from "@/lib/api";
import { env } from "@/lib/env";
import { runPaymentRecovery } from "@/lib/payments";
import { authorizeJob } from "@/lib/trial-jobs";

export const runtime = "nodejs";

/**
 * Wiederanlauf für verwaiste Zahlungs-Claims und offene Zahlungsmails (R2 8.2).
 * Aufruf durch Scheduler/Container-Loop mit gemeinsamem Job-Token, nie aus dem
 * Browser. Mehrfachaufrufe sind idempotent: Claims, Fachtransaktionen und
 * Delivery-Leases verhindern doppelte Wirkung; Versuche sind hart begrenzt.
 */
export async function POST(request: Request) {
  const auth = authorizeJob(request.headers.get("x-trial-job-token"), env.trialJobToken);
  if (auth === "not_configured") {
    return apiError("not_configured", "Payment-Recovery ist nicht konfiguriert.");
  }
  if (auth === "forbidden") return apiError("forbidden", "Ungültiges Job-Token.");

  const summary = await runPaymentRecovery();
  return json({ ok: true, ...summary });
}
