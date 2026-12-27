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

/**
 * Zuletzt bekannter oder frisch geprüfter Wartungszustand für einen Pfad.
 * Der Client-Guard startet mit dem Wert aus dem Server-Render und ersetzt ihn
 * nach jeder Client-Navigation durch den aktuellen Stand der Statusroute.
 */
export type MaintenanceCheck = { pathname: string; active: boolean };

export type MaintenanceNavigationState = "allowed" | "pending" | "blocked";

export function createMaintenanceCheck(pathname: string, active: boolean): MaintenanceCheck {
  return { pathname, active };
}

/**
 * Ergebnis eines Statusabrufs für eine Client-Navigation. Schlägt der Abruf
 * fehl, gelten öffentliche Seiten als gesperrt (fail closed); freigestellte
 * Wege bleiben unabhängig davon erreichbar.
 */
export function applyMaintenanceStatus(
  pathname: string,
  result: { ok: boolean; active?: boolean },
): MaintenanceCheck {
  return { pathname, active: !result.ok || result.active === true };
}

/**
 * Entscheidung für die offene App: Freigestellte Pfade sind sofort erlaubt,
 * für alle anderen Pfade muss der aktuelle Stand geprüft sein. Solange die
 * Prüfung läuft, wird weder Inhalt noch Wartungsseite geraten.
 */
export function maintenanceNavigationState(
  check: MaintenanceCheck,
  pathname: string,
): MaintenanceNavigationState {
  if (isMaintenanceExemptPath(pathname)) return "allowed";
  if (check.pathname !== pathname) return "pending";
  return check.active ? "blocked" : "allowed";
}

/**
 * Beim Wechsel auf einen freigestellten Pfad wird die bisherige Prüfung für
 * einen öffentlichen Pfad ungültig (R3 R2-05). Der freigestellte Pfad bleibt
 * erlaubt; bei der Rückkehr auf einen öffentlichen Pfad ist der Zustand für
 * diesen Pfad unbekannt und muss frisch geprüft werden.
 */
export function invalidateMaintenanceCheck(
  check: MaintenanceCheck,
  pathname: string,
): MaintenanceCheck {
  if (!isMaintenanceExemptPath(pathname)) return check;
  if (check.pathname === pathname) return check;
  return createMaintenanceCheck(pathname, false);
}
