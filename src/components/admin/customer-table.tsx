import Link from "next/link";
import { ConfirmSubmitButton } from "@/components/confirm-submit-button";
import { Icon } from "@/components/icons";
import { Pager } from "@/components/pager";
import { ScrollRegion } from "@/components/scroll-region";
import { Badge } from "@/components/ui";
import type { Dictionary } from "@/i18n/de";
import {
  resetCustomerMfaAction,
  toggleCustomerDisabledAction,
  updateCustomerRoleAction,
} from "@/lib/actions/admin";

export type CustomerRow = {
  id: string;
  email: string;
  displayName: string;
  role: string;
  verified: boolean;
  devices: number;
  subscriptionStatus: string;
  created: string;
  disabled: boolean;
};

/**
 * Kundentabelle: Filterung, Trefferzahl, Sortierung und Blätterung kommen
 * vollständig vom Server. Das Suchformular ist ein normaler GET-Aufruf ohne
 * `page`, damit ein Filterwechsel immer auf Seite 1 beginnt.
 */
export function CustomerTable({
  rows,
  dictionary,
  initialQuery,
  total,
  locale,
  pager,
}: {
  rows: CustomerRow[];
  dictionary: Dictionary;
  initialQuery: string;
  /** Gefilterte Gesamtzahl der Treffer. */
  total: number;
  locale: string;
  pager: {
    page: number;
    pages: number;
    total: number;
    previousLabel: string;
    nextLabel: string;
    pageLabel: string;
  };
}) {
  const t = dictionary;
  const de = locale !== "en";

  const summary = initialQuery
    ? t.ui.resultsFor.replace("{count}", String(total)).replace("{query}", initialQuery)
    : total > rows.length
      ? t.ui.resultsOfTotal.replace("{count}", String(rows.length)).replace("{total}", String(total))
      : t.ui.resultsAll.replace("{count}", String(total));

  return (
    <>
      <form
        role="search"
        aria-label={t.admin.customers.search}
        action="/admin/customers"
        method="get"
        className="flex flex-wrap items-center gap-2"
      >
        <input
          type="search"
          name="q"
          defaultValue={initialQuery}
          placeholder={t.admin.customers.search}
          className="field max-w-sm"
          aria-label={t.admin.customers.search}
          aria-describedby="customers-result-summary"
        />
        <button type="submit" className="btn btn-outline btn-sm">
          {t.admin.customers.search}
        </button>
        {initialQuery ? (
          <Link href="/admin/customers" className="btn btn-ghost btn-sm">
            {t.admin.customers.clearFilter}
          </Link>
        ) : null}
      </form>

      <p id="customers-result-summary" role="status" className="text-[0.7rem] text-muted">
        {summary}
      </p>

      <ScrollRegion
        label={t.admin.customers.title}
        describedBy="customers-result-summary"
        className="card hidden overflow-x-auto xl:block"
      >
        <table className="data-table">
          <caption className="sr-only">{t.admin.customers.title}</caption>
          <thead>
            <tr>
              <th>{t.admin.customers.email}</th>
              <th>{t.admin.customers.role}</th>
              <th>{t.admin.customers.devices}</th>
              <th>{t.admin.customers.subscription}</th>
              <th>{t.admin.customers.created}</th>
              <th>{t.ui.actions}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td className="max-w-[14rem]">
                  <Link
                    href={`/admin/customers/${row.id}`}
                    className="link inline-flex min-h-9 max-w-full items-center text-[0.82rem]"
                    title={row.email}
                  >
                    <span className="truncate">{row.email}</span>
                  </Link>
                  <p className="flex items-center gap-1.5 text-[0.68rem] text-muted">
                    <span className="truncate">
                      {row.displayName || "—"}
                      {row.disabled ? " · deaktiviert" : ""}
                    </span>
                    <span
                      title={row.verified ? t.admin.customers.verified : t.admin.customers.notVerified}
                    >
                      <Badge tone={row.verified ? "ok" : "warn"}>
                        <span aria-hidden="true">{row.verified ? "✓" : "—"}</span>
                        <span className="sr-only">
                          {row.verified ? t.admin.customers.verified : t.admin.customers.notVerified}
                        </span>
                      </Badge>
                    </span>
                  </p>
                </td>
                <td>
                  <form action={updateCustomerRoleAction} className="flex items-center gap-1.5">
                    <input type="hidden" name="userId" value={row.id} />
                    <input type="hidden" name="returnTo" value="/admin/customers" />
                    <select
                      name="role"
                      defaultValue={row.role}
                      className="field !w-auto !py-1 !text-xs"
                      aria-label={`${t.admin.customers.role}: ${row.email}`}
                    >
                      <option value="customer">customer</option>
                      <option value="support">support</option>
                      <option value="admin">admin</option>
                    </select>
                    <ConfirmSubmitButton
                      className="btn btn-ghost btn-sm !min-w-11 !px-2"
                      title={t.ui.save}
                      ariaLabel={`${t.admin.customers.role}: ${row.email}`}
                      message={
                        de
                          ? "Rolle dieses Kontos ändern? Adminrechte umfassen alle Bereiche."
                          : "Change this account's role? Admin grants full access."
                      }
                    >
                      <Icon name="check" size={13} />
                    </ConfirmSubmitButton>
                  </form>
                </td>
                <td>{row.devices}</td>
                <td>
                  <Badge tone={row.subscriptionStatus === "active" ? "ok" : "neutral"}>
                    {row.subscriptionStatus}
                  </Badge>
                </td>
                <td className="whitespace-nowrap text-xs">{row.created}</td>
                <td>
                  <div className="flex items-center gap-1">
                    <form action={toggleCustomerDisabledAction}>
                      <input type="hidden" name="userId" value={row.id} />
                      <input type="hidden" name="disable" value={row.disabled ? "0" : "1"} />
                      <input type="hidden" name="returnTo" value="/admin/customers" />
                      <ConfirmSubmitButton
                        className="btn btn-ghost btn-sm !min-w-11 !px-2"
                        title={row.disabled ? t.admin.customers.enable : t.admin.customers.disable}
                        ariaLabel={`${row.disabled ? t.admin.customers.enable : t.admin.customers.disable}: ${row.email}`}
                        message={
                          row.disabled
                            ? de
                              ? "Konto wieder aktivieren?"
                              : "Re-enable this account?"
                            : de
                              ? "Konto deaktivieren? Der Kunde wird sofort abgemeldet."
                              : "Disable this account? The customer is signed out immediately."
                        }
                      >
                        <Icon name={row.disabled ? "check" : "close"} size={13} />
                      </ConfirmSubmitButton>
                    </form>
                    <form action={resetCustomerMfaAction}>
                      <input type="hidden" name="userId" value={row.id} />
                      <input type="hidden" name="returnTo" value="/admin/customers" />
                      <ConfirmSubmitButton
                        className="btn btn-ghost btn-sm !min-w-11 !px-2"
                        title={t.admin.customers.resetMfa}
                        ariaLabel={`${t.admin.customers.resetMfa}: ${row.email}`}
                        message={
                          de
                            ? "MFA für dieses Konto zurücksetzen? Der Nutzer muss sie neu einrichten."
                            : "Reset MFA for this account? The user must enrol again."
                        }
                      >
                        <Icon name="shield" size={13} />
                      </ConfirmSubmitButton>
                    </form>
                    <Link
                      href={`/admin/customers/${row.id}`}
                      className="btn btn-ghost btn-sm !min-w-11 !px-2"
                      title={t.ui.details}
                      aria-label={t.ui.details}
                    >
                      <Icon name="arrow-right" size={13} />
                    </Link>
                  </div>
                </td>
              </tr>
            ))}
            {rows.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-6 text-center text-xs text-muted">
                  {t.ui.noResults}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </ScrollRegion>

      {/* Bis 1280px passt die Tabelle nicht in den Inhaltsbereich; dort stehen die Konten als Karten. */}
      <ul className="grid gap-3 md:grid-cols-2 xl:hidden">
        {rows.map((row) => (
          <li key={row.id} className="card p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <Link
                  href={`/admin/customers/${row.id}`}
                  className="link inline-flex min-h-9 max-w-full items-center text-[0.82rem]"
                >
                  <span className="truncate">{row.email}</span>
                </Link>
                <p className="truncate text-[0.68rem] text-muted">
                  {row.displayName || "—"}
                  {row.disabled ? " · deaktiviert" : ""}
                </p>
              </div>
              <span className="shrink-0">
                <Badge tone={row.subscriptionStatus === "active" ? "ok" : "neutral"}>
                  {row.subscriptionStatus}
                </Badge>
              </span>
            </div>

            <dl className="mt-3 grid grid-cols-3 gap-2 text-xs">
              <div>
                <dt className="text-muted">{t.admin.customers.devices}</dt>
                <dd>{row.devices}</dd>
              </div>
              <div>
                <dt className="text-muted">{t.admin.customers.verified}</dt>
                <dd>{row.verified ? <Badge tone="ok">✓</Badge> : <Badge tone="warn">—</Badge>}</dd>
              </div>
              <div>
                <dt className="text-muted">{t.admin.customers.created}</dt>
                <dd className="whitespace-nowrap">{row.created}</dd>
              </div>
            </dl>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <form action={updateCustomerRoleAction} className="flex items-center gap-1.5">
                <input type="hidden" name="userId" value={row.id} />
                <input type="hidden" name="returnTo" value="/admin/customers" />
                <select
                  name="role"
                  defaultValue={row.role}
                  className="field min-h-11 !w-auto !text-xs"
                  aria-label={`${t.admin.customers.role}: ${row.email}`}
                >
                  <option value="customer">customer</option>
                  <option value="support">support</option>
                  <option value="admin">admin</option>
                </select>
                <ConfirmSubmitButton
                  className="btn btn-ghost btn-sm !min-w-11 !px-2"
                  title={t.ui.save}
                  ariaLabel={`${t.admin.customers.role}: ${row.email}`}
                  message={
                    de
                      ? "Rolle dieses Kontos ändern? Adminrechte umfassen alle Bereiche."
                      : "Change this account's role? Admin grants full access."
                  }
                >
                  <Icon name="check" size={13} />
                </ConfirmSubmitButton>
              </form>

              <div className="flex items-center gap-1">
                <form action={toggleCustomerDisabledAction}>
                  <input type="hidden" name="userId" value={row.id} />
                  <input type="hidden" name="disable" value={row.disabled ? "0" : "1"} />
                  <input type="hidden" name="returnTo" value="/admin/customers" />
                  <ConfirmSubmitButton
                    className="btn btn-ghost btn-sm !min-w-11 !px-2"
                    title={row.disabled ? t.admin.customers.enable : t.admin.customers.disable}
                    ariaLabel={`${row.disabled ? t.admin.customers.enable : t.admin.customers.disable}: ${row.email}`}
                    message={
                      row.disabled
                        ? de
                          ? "Konto wieder aktivieren?"
                          : "Re-enable this account?"
                        : de
                          ? "Konto deaktivieren? Der Kunde wird sofort abgemeldet."
                          : "Disable this account? The customer is signed out immediately."
                    }
                  >
                    <Icon name={row.disabled ? "check" : "close"} size={13} />
                  </ConfirmSubmitButton>
                </form>
                <form action={resetCustomerMfaAction}>
                  <input type="hidden" name="userId" value={row.id} />
                  <input type="hidden" name="returnTo" value="/admin/customers" />
                  <ConfirmSubmitButton
                    className="btn btn-ghost btn-sm !min-w-11 !px-2"
                    title={t.admin.customers.resetMfa}
                    ariaLabel={`${t.admin.customers.resetMfa}: ${row.email}`}
                    message={
                      de
                        ? "MFA für dieses Konto zurücksetzen? Der Nutzer muss sie neu einrichten."
                        : "Reset MFA for this account? The user must enrol again."
                    }
                  >
                    <Icon name="shield" size={13} />
                  </ConfirmSubmitButton>
                </form>
                <Link
                  href={`/admin/customers/${row.id}`}
                  className="btn btn-ghost btn-sm !min-w-11 !px-2"
                  title={t.ui.details}
                >
                  <Icon name="arrow-right" size={13} />
                </Link>
              </div>
            </div>
          </li>
        ))}
        {rows.length === 0 ? (
          <li className="card p-6 text-center text-xs text-muted">{t.ui.noResults}</li>
        ) : null}
      </ul>

      <Pager
        basePath="/admin/customers"
        params={{ q: initialQuery || undefined }}
        page={pager.page}
        pages={pager.pages}
        total={pager.total}
        previousLabel={pager.previousLabel}
        nextLabel={pager.nextLabel}
        pageLabel={pager.pageLabel}
      />
    </>
  );
}
