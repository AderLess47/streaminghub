import { all, get } from "./db";
import { LIKE_ESCAPE_SQL, likeTerm, parsePage } from "./pagination";

export type AdminCustomerRow = {
  id: string;
  email: string;
  display_name: string;
  role: string;
  email_verified: number;
  created_at: string;
  last_login_at: string | null;
  disabled_at: string | null;
  devices: number;
  subscription_status: string;
};

export type CustomerListResult = {
  query: string;
  total: number;
  page: ReturnType<typeof parsePage>;
  rows: AdminCustomerRow[];
};

/**
 * Einheitliche serverseitige Kundensuche mit Filter, gefilterter Gesamtzahl,
 * Blätterung und deterministischer Sortierung (created_at DESC, id DESC).
 * Jeder Suchbegriff wird als Literal behandelt; Filterwechsel beginnen auf
 * Seite 1, weil der Aufrufer ohne `page` neu lädt.
 */
export function listCustomers(params: {
  q?: string;
  page?: string;
  pageSize?: number;
}): CustomerListResult {
  const query = (params.q ?? "").trim().slice(0, 80);
  const where = query
    ? `WHERE u.email LIKE ? ${LIKE_ESCAPE_SQL} OR u.display_name LIKE ? ${LIKE_ESCAPE_SQL}`
    : "";
  const filters = query ? [likeTerm(query), likeTerm(query)] : [];

  const total = get<{ c: number }>(`SELECT COUNT(*) AS c FROM users u ${where}`, ...filters)?.c ?? 0;
  const page = parsePage(params.page, total, params.pageSize);

  const rows = all<AdminCustomerRow>(
    `SELECT u.id, u.email, u.display_name, u.role, u.email_verified, u.created_at, u.last_login_at, u.disabled_at,
       (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.status = 'active') AS devices,
       COALESCE((SELECT s.status FROM subscriptions s WHERE s.user_id = u.id), 'none') AS subscription_status
     FROM users u
     ${where}
     ORDER BY u.created_at DESC, u.id DESC
     LIMIT ? OFFSET ?`,
    ...filters,
    page.pageSize,
    page.offset,
  );

  return { query, total, page, rows };
}
