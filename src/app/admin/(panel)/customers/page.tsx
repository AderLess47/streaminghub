import { CustomerTable } from "@/components/admin/customer-table";
import { Alert, PageHeader } from "@/components/ui";
import { getI18n } from "@/i18n";
import { listCustomers } from "@/lib/admin-customers";
import { requireStaff } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function AdminCustomersPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; ok?: string; page?: string }>;
}) {
  await requireStaff();
  const { t, locale } = await getI18n();
  const params = await searchParams;
  // Eine einzige serverseitige Suche inklusive gefilterter Gesamtzahl und
  // Blätterung; die Tabelle filtert nicht mehr lokal nach.
  const { query: q, total, page, rows } = listCustomers({ q: params.q, page: params.page });

  const dateFormat = new Intl.DateTimeFormat(locale === "de" ? "de-DE" : "en-GB", { dateStyle: "short" });
  const okMessage =
    params.ok === "role"
      ? "Rolle aktualisiert."
      : params.ok === "status"
        ? "Kontostatus aktualisiert."
        : params.ok === "mfa"
          ? "MFA wurde zurückgesetzt."
          : null;

  const tableRows = rows.map((row) => ({
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    verified: Boolean(row.email_verified),
    devices: row.devices,
    subscriptionStatus: row.subscription_status,
    created: dateFormat.format(new Date(row.created_at)),
    disabled: Boolean(row.disabled_at),
  }));

  return (
    <div className="grid gap-5">
      <PageHeader eyebrow={t.admin.nav.customers} title={t.admin.customers.title} description={t.admin.subtitle} />

      {okMessage ? (
        <Alert tone="success" id="customers-flash" autoFocus>
          {okMessage}
        </Alert>
      ) : null}

      <CustomerTable
        rows={tableRows}
        dictionary={t}
        initialQuery={q}
        total={total}
        locale={locale}
        pager={{
          page: page.page,
          pages: page.pages,
          total: page.total,
          previousLabel: t.ui.previous,
          nextLabel: t.ui.next,
          pageLabel: t.ui.pageOf,
        }}
      />
      <p className="text-[0.68rem] leading-relaxed text-muted">
        {t.admin.roles.note}
      </p>
    </div>
  );
}
