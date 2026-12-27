/**
 * Fachliche Wirkung manueller Abonnement-Statusänderungen im Admin (N01).
 *
 * Belegt durch Rollenmatrix (`admin/roles`), i18n-Hinweis und
 * `docs/DEPLOYMENT.md`: support und admin dürfen den Status setzen. Wird
 * `active` gesetzt, obwohl keine gültige laufende Periode existiert (fehlend,
 * abgelaufen oder unlesbar), gewährt die Aktion 30 Tage ab jetzt. Diese Regel
 * gilt für alle Kanäle/Anbieter (auch Apple/Amazon-Store-Abos), weil der
 * manuelle Status dieselbe Laufzeit-Wahrheit (`subscriptions.status` und
 * `current_period_end`) ist.
 */
export const ADMIN_ACTIVE_GRANT_DAYS = 30;

export type AdminStatusPreview = {
  periodEnd: string | null;
  grants30Days: boolean;
  grantedUntil: string | null;
};

export function previewAdminSubscriptionStatus(
  status: string,
  currentPeriodEnd: string | null,
  now = Date.now(),
): AdminStatusPreview {
  const parsedEnd = currentPeriodEnd ? Date.parse(currentPeriodEnd) : Number.NaN;
  const hasValidCurrentPeriod = Number.isFinite(parsedEnd) && parsedEnd >= now;
  if (status === "active" && !hasValidCurrentPeriod) {
    const grantedUntil = new Date(now + ADMIN_ACTIVE_GRANT_DAYS * 86_400_000).toISOString();
    return { periodEnd: grantedUntil, grants30Days: true, grantedUntil };
  }
  return { periodEnd: currentPeriodEnd, grants30Days: false, grantedUntil: null };
}
