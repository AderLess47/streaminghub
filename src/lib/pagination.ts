/** Serverseitige Blätterung für die Admin-Listen. */

export const DEFAULT_PAGE_SIZE = 50;

export type Page = {
  page: number;
  pageSize: number;
  offset: number;
  pages: number;
  total: number;
};

/**
 * Liest `?page=` robust: ungültige, negative oder zu große Werte werden auf
 * den gültigen Bereich geklemmt, statt eine leere Liste zu zeigen.
 */
export function parsePage(
  raw: string | undefined,
  total: number,
  pageSize = DEFAULT_PAGE_SIZE,
): Page {
  const parsed = Number(raw);
  const requested = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requested, pages);
  return { page, pageSize, offset: (page - 1) * pageSize, pages, total };
}

/**
 * Baut ein LIKE-Muster mit ESCAPE '\\'. Platzhalter aus der Eingabe werden
 * maskiert statt entfernt, damit "100%", "a_b" und Backslashes als Literale
 * gesucht werden. Die Abfragen müssen `LIKE ? ESCAPE '\\'` verwenden.
 */
export function likeTerm(query: string) {
  const escaped = query.replace(/[\\%_]/g, "\\$&");
  return `%${escaped}%`;
}

export const LIKE_ESCAPE_SQL = "ESCAPE '\\'";
