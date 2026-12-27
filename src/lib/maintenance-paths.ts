/**
 * Zugangsvertrag für den Wartungsmodus.
 *
 * Öffentliche Marketing- und Informationsseiten sind gesperrt. Erreichbar
 * bleiben Administration (inklusive Anmeldung und MFA), Status, API und
 * Webhooks, App-Download, Kundenbereich, Anmeldung/Registrierung/Passwort-
 * Reset/Aktivierung sowie die Rechtsseiten (Widerruf, Kündigung, Datenschutz,
 * AGB, Impressum, Barrierefreiheit, Kontolöschung).
 *
 * Personal (support/admin) mit vollständig authentifizierter Sitzung ist nie
 * gesperrt. Ausstehende MFA-Sitzungen werden wie Gäste behandelt: Sie dürfen
 * nur die freigestellten Wege (/admin/login, /admin/mfa) erreichen.
 */
export const MAINTENANCE_EXEMPT_PREFIXES = [
  "/admin",
  "/status",
  "/api",
  "/_next",
  "/app.apk",
  "/dashboard",
  "/login",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/activate",
  "/widerruf",
  "/kuendigung",
  "/withdrawal",
  "/privacy",
  "/terms",
  "/imprint",
  "/barrierefreiheit",
  "/subscription-terms",
  "/account-deletion",
] as const;

export function isMaintenanceExemptPath(pathname: string) {
  if (!pathname) return false;
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return MAINTENANCE_EXEMPT_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

/**
 * `isStaffUser` darf nur für eine vollständig authentifizierte Personalsitzung
 * true sein; ausstehende MFA-Sitzungen müssen false liefern.
 */
export function isMaintenanceBlocked(pathname: string, isStaffUser: boolean) {
  return !isStaffUser && !isMaintenanceExemptPath(pathname);
}
