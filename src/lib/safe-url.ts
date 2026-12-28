/**
 * Liefert eine echte HTTPS-Zieladresse oder eine leere Zeichenkette.
 * WP03-08: Regex allein akzeptierte z. B. `https://?x` ohne Host. `new URL`
 * parst die Adresse und prüft Protokoll und Hostnamen; eine Hostliste gibt es
 * nur, wenn ein Vertrag sie ausdrücklich verlangt.
 */
export function safeHttpsUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" || !url.hostname) return "";
    return trimmed;
  } catch {
    return "";
  }
}
