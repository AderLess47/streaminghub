/**
 * Herkunftsprüfung für zustandsändernde Browser-Aufrufe.
 *
 * Browser senden bei POST den Origin-Header. Native Clients senden weder
 * Origin noch Sec-Fetch-Site; sie sind durch Bearer-Tokens geschützt und
 * fallen unter den headerlosen Vertrag. Sobald ein Browser-Kontext erkennbar
 * ist (Origin oder Sec-Fetch-Site vorhanden), muss die Herkunft exakt
 * Schema, Host und Port der vertrauenswürdigen Anwendung entsprechen.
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

function parseOriginHeader(value: string): URL | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null") return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // Keine Pfade, Abfragen oder Anmeldeinformationen im Origin-Header.
    if (trimmed.toLowerCase() !== url.origin) return null;
    return url;
  } catch {
    return null;
  }
}

function trustedOrigins(requestUrl: URL, host: string): Set<string> {
  const trusted = new Set<string>();
  if (requestUrl.host.toLowerCase() === host) {
    trusted.add(requestUrl.origin);
  }
  const configuredRaw = process.env.APP_URL;
  if (configuredRaw) {
    try {
      const configured = new URL(configuredRaw);
      if (
        (configured.protocol === "http:" || configured.protocol === "https:") &&
        configured.host.toLowerCase() === host
      ) {
        trusted.add(configured.origin);
      }
    } catch {
      // Ungültige Konfiguration erweitert die erlaubten Ursprünge nicht.
    }
  }
  return trusted;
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

  const host = parseHostHeader(request.headers.get("host"));
  if (!host) return false;

  let requestUrl: URL;
  try {
    requestUrl = new URL(request.url);
  } catch {
    return false;
  }
  if (requestUrl.protocol !== "http:" && requestUrl.protocol !== "https:") return false;
  // Host-Header und Aufruf-URL dürfen sich nicht widersprechen.
  if (requestUrl.host.toLowerCase() !== host) return false;

  return trustedOrigins(requestUrl, host).has(origin.origin);
}
