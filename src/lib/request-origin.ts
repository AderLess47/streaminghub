/**
 * Herkunftsprüfung für zustandsändernde Browser-Aufrufe.
 *
 * Vertrauensmodell (siehe WP01_R2_ORIGIN_INTEGRATION.md):
 * - Die öffentliche Herkunft kommt ausschließlich aus der festen Konfiguration
 *   `APP_URL` (Schema, Host, Port). Sie gilt auch dann, wenn ein Reverse-Proxy
 *   intern mit anderem Host/Port und HTTP spricht oder TLS terminiert.
 * - Forwarded-Header (`X-Forwarded-Host`, `-Proto`, `-Port`) werden nie als
 *   Vertrauensquelle verwendet. Sie sind vom Client beeinflussbar und dienen
 *   hier höchstens als Information für Logs.
 * - Ohne nutzbare `APP_URL` ist zusätzlich die direkte Same-Origin-Herkunft
 *   erlaubt: Origin, Host-Header und Request-URL müssen exakt übereinstimmen.
 * - Browser senden bei POST den Origin-Header. Native Clients senden weder
 *   Origin noch Sec-Fetch-Site; sie sind durch Bearer-Tokens geschützt und
 *   fallen unter den headerlosen Vertrag. Sobald ein Browser-Kontext erkennbar
 *   ist (Origin oder Sec-Fetch-Site vorhanden), muss die Herkunft exakt
 *   Schema, Host und Port einer vertrauenswürdigen Herkunft entsprechen.
 */

function parseHostHeader(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || /[\s/\\?#@]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return null;
    }
    // Der kanonische Host enthält die Portangabe genau dann, wenn sie nötig ist.
    if (parsed.host !== trimmed) return null;
    return parsed.host;
  } catch {
    return null;
  }
}

function parseOriginHeader(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null") return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // Keine Pfade, Abfragen oder Anmeldeinformationen im Origin-Header.
    if (trimmed.toLowerCase() !== url.origin) return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Leitet die eine vertrauenswürdige öffentliche Herkunft aus `APP_URL` ab.
 * Ungültige Werte, Pfade, Zugangsdaten oder Wildcards erweitern nichts.
 */
export function configuredPublicOrigin(): string | null {
  const raw = process.env.APP_URL;
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    if (url.pathname !== "/" || url.search || url.hash) return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const value = hostname.toLowerCase();
  return value === "localhost" || value === "127.0.0.1" || value === "[::1]";
}

function directOrigin(requestUrl: URL, host: string): string | null {
  if (requestUrl.host.toLowerCase() === host) return requestUrl.origin.toLowerCase();
  // Der Next.js-Standalone-Server bildet `request.url` intern mit
  // `http://localhost:<port>` (unabhängig vom Host-Header). Ein direkter
  // lokaler Zugriff über 127.0.0.1/[::1] mit passendem Host-Header und
  // gleichem Port ist deshalb derselbe lokale Ursprung. Öffentliche Hosts
  // bleiben ausschließlich über APP_URL vertrauenswürdig; ein manipulierter
  // Host-Header mit fremdem Namen erzeugt weiterhin keine Herkunft.
  let hostUrl: URL;
  try {
    hostUrl = new URL(`http://${host}`);
  } catch {
    return null;
  }
  if (
    requestUrl.protocol === "http:" &&
    isLoopbackHostname(requestUrl.hostname) &&
    isLoopbackHostname(hostUrl.hostname) &&
    requestUrl.port === hostUrl.port
  ) {
    return new URL(`${requestUrl.protocol}//${host}`).origin.toLowerCase();
  }
  return null;
}

export function isSameOrigin(request: Request): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null) {
    // "same-site" (Subdomain) und "cross-site" bleiben fremd; ein browserartiger
    // Aufruf ohne Origin ist nicht vertrauenswürdig.
    if (fetchSite.trim().toLowerCase() !== "same-origin") return false;
  }

  const originHeader = request.headers.get("origin");
  if (originHeader === null) {
    // Headerlose Aufrufer (native App ohne Browser-Header) sind erlaubt.
    // Sobald Sec-Fetch-Site vorhanden ist, fehlt mit Origin ein Pflichtfeld.
    return fetchSite === null;
  }

  const origin = parseOriginHeader(originHeader);
  if (!origin) return false;

  // Bei vorhandenem Origin muss der Host-Header kanonisch sein. Er beweist
  // nicht die öffentliche Herkunft, verhindert aber mehrdeutige Anfragen.
  const host = parseHostHeader(request.headers.get("host"));
  if (!host) return false;

  let requestUrl: URL;
  try {
    requestUrl = new URL(request.url);
  } catch {
    return false;
  }
  if (requestUrl.protocol !== "http:" && requestUrl.protocol !== "https:") return false;

  // 1. Die konfigurierte öffentliche Herkunft ist maßgeblich. Sie bleibt
  //    gültig, wenn der Proxy intern einen anderen Host/Port oder HTTP nutzt.
  const configured = configuredPublicOrigin();
  if (configured && origin === configured) return true;

  // 2. Direkte Same-Origin-Aufrufe (lokaler Zugriff, Entwicklung) sind nur
  //    erlaubt, wenn Request-URL und Host-Header übereinstimmen. Damit kann
  //    ein manipulierter Host- oder Forwarded-Header keine neue Herkunft
  //    erzeugen.
  return directOrigin(requestUrl, host) === origin;
}
