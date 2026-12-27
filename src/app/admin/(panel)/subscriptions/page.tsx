import { SubscriptionStatusForm } from "@/components/admin/subscription-status-form";
import { Pager } from "@/components/pager";
import { ScrollRegion } from "@/components/scroll-region";
import { Alert, Badge, PageHeader } from "@/components/ui";
import { getI18n } from "@/i18n";
import { all, get } from "@/lib/db";
import { parsePage } from "@/lib/pagination";
import { requireStaff } from "@/lib/session";
import { previewAdminSubscriptionStatus } from "@/lib/subscription-status";

export const dynamic = "force-dynamic";

export default async function AdminSubscriptionsPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; ok?: string; grant?: string; until?: string }>;
}) {
  await requireStaff();
  const { t, locale } = await getI18n();
  const params = await searchParams;
  const total = get<{ c: number }>(`SELECT COUNT(*) AS c FROM subscriptions`)?.c ?? 0;
  const page = parsePage(params.page, total);
  const now = Date.now();
  const messageDate = new Intl.DateTimeFormat(locale === "de" ? "de-DE" : "en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/Berlin",
  });
  const untilParam = params.until ? new Date(params.until) : null;
  const grantedUntilLabel =
    params.ok === "status" && params.grant === "30" && untilParam && Number.isFinite(untilParam.getTime())
      ? messageDate.format(untilParam)
      : null;
  const statusMessage =
    params.ok === "status"
      ? grantedUntilLabel
        ? t.admin.subscriptions.statusUpdatedGranted.replace("{until}", grantedUntilLabel)
        : t.admin.subscriptions.statusUpdated
      : null;

  const rows = all<{
    user_id: string;
    email: string;
    status: string;
    channel: string;
    provider: string;
    current_period_end: string | null;
    updated_at: string;
  }>(
    `SELECT s.user_id, u.email, s.status, s.channel, s.provider, s.current_period_end, s.updated_at
     FROM subscriptions s JOIN users u ON u.id = s.user_id
     ORDER BY s.updated_at DESC LIMIT ? OFFSET ?`,
    page.pageSize,
    page.offset,
  );

  const dateFormat = new Intl.DateTimeFormat(locale === "de" ? "de-DE" : "en-GB", { dateStyle: "short" });

  return (
    <div className="grid gap-5">
      <PageHeader eyebrow={t.admin.nav.subscriptions} title={t.admin.subscriptions.title} description={t.admin.subscriptions.note} />

      {statusMessage ? (
        <Alert tone="success" id="subscriptions-flash" autoFocus>
          {statusMessage}
        </Alert>
      ) : null}
      <p className="text-[0.68rem] leading-relaxed text-muted">{t.admin.subscriptions.grantNote}</p>

      <ScrollRegion label={t.admin.subscriptions.title} className="card hidden overflow-x-auto xl:block">
        <table className="data-table">
          <caption className="sr-only">{t.admin.subscriptions.title}</caption>
          <thead>
            <tr>
              <th>{t.admin.subscriptions.customer}</th>
              <th>{t.admin.subscriptions.status}</th>
              <th>{t.admin.subscriptions.channel}</th>
              <th>{t.admin.subscriptions.provider}</th>
              <th>{t.admin.subscriptions.periodEnd}</th>
              <th>{t.admin.subscriptions.updated}</th>
              <th>{t.admin.subscriptions.setStatus}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const preview = previewAdminSubscriptionStatus(
                "active",
                row.current_period_end,
                now,
              );
              return (
              <tr key={row.user_id}>
                <td className="max-w-[13rem] truncate text-xs" title={row.email}>
                  {row.email}
                </td>
                <td>
                  <Badge tone={row.status === "active" ? "ok" : row.status === "pending" ? "warn" : "neutral"}>{row.status}</Badge>
                </td>
                <td className="text-xs">{row.channel}</td>
                <td className="text-xs">{row.provider}</td>
                <td className="whitespace-nowrap text-xs">{row.current_period_end ? dateFormat.format(new Date(row.current_period_end)) : "—"}</td>
                <td className="whitespace-nowrap text-xs">{dateFormat.format(new Date(row.updated_at))}</td>
                <td>
                  <SubscriptionStatusForm
                    userId={row.user_id}
                    email={row.email}
                    currentStatus={row.status}
                    grantUntilLabel={
                      preview.grants30Days && preview.grantedUntil
                        ? messageDate.format(new Date(preview.grantedUntil))
                        : null
                    }
                    keepUntilLabel={
                      !preview.grants30Days && row.current_period_end
                        ? messageDate.format(new Date(row.current_period_end))
                        : null
                    }
                    labels={{
                      setStatus: t.admin.subscriptions.setStatus,
                      save: t.ui.save,
                      saving: t.ui.saving,
                      confirmStatus: t.admin.subscriptions.confirmStatus,
                      confirmActiveGrant: t.admin.subscriptions.confirmActiveGrant,
                      confirmActiveKeep: t.admin.subscriptions.confirmActiveKeep,
                      grantNote: t.admin.subscriptions.grantNote,
                    }}
                    compact
                  />
                </td>
              </tr>
              );
            })}
            {rows.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-6 text-center text-xs text-muted">
                  {t.admin.subscriptions.empty}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </ScrollRegion>

      <ul className="grid gap-3 md:grid-cols-2 xl:hidden">
        {rows.map((row) => {
          const preview = previewAdminSubscriptionStatus("active", row.current_period_end, now);
          return (
          <li key={row.user_id} className="card p-4">
            <div className="flex items-start justify-between gap-3">
              <p className="min-w-0 truncate text-xs text-slate-200">{row.email}</p>
              <span className="shrink-0">
                <Badge tone={row.status === "active" ? "ok" : row.status === "pending" ? "warn" : "neutral"}>
                  {row.status}
                </Badge>
              </span>
            </div>

            <dl className="mt-3 grid grid-cols-2 gap-2 text-xs">
              <div>
                <dt className="text-muted">{t.admin.subscriptions.channel}</dt>
                <dd>{row.channel}</dd>
              </div>
              <div>
                <dt className="text-muted">{t.admin.subscriptions.provider}</dt>
                <dd>{row.provider}</dd>
              </div>
              <div>
                <dt className="text-muted">{t.admin.subscriptions.periodEnd}</dt>
                <dd className="whitespace-nowrap">
                  {row.current_period_end ? dateFormat.format(new Date(row.current_period_end)) : "—"}
                </dd>
              </div>
              <div>
                <dt className="text-muted">{t.admin.subscriptions.updated}</dt>
                <dd className="whitespace-nowrap">{dateFormat.format(new Date(row.updated_at))}</dd>
              </div>
            </dl>

            <SubscriptionStatusForm
              userId={row.user_id}
              email={row.email}
              currentStatus={row.status}
              grantUntilLabel={
                preview.grants30Days && preview.grantedUntil
                  ? messageDate.format(new Date(preview.grantedUntil))
                  : null
              }
              keepUntilLabel={
                !preview.grants30Days && row.current_period_end
                  ? messageDate.format(new Date(row.current_period_end))
                  : null
              }
              labels={{
                setStatus: t.admin.subscriptions.setStatus,
                save: t.ui.save,
                saving: t.ui.saving,
                confirmStatus: t.admin.subscriptions.confirmStatus,
                confirmActiveGrant: t.admin.subscriptions.confirmActiveGrant,
                confirmActiveKeep: t.admin.subscriptions.confirmActiveKeep,
                grantNote: t.admin.subscriptions.grantNote,
              }}
            />
          </li>
          );
        })}
        {rows.length === 0 ? (
          <li className="card p-6 text-center text-xs text-muted">{t.admin.subscriptions.empty}</li>
        ) : null}
      </ul>

      <Pager
        basePath="/admin/subscriptions"
        params={{}}
        page={page.page}
        pages={page.pages}
        total={page.total}
        previousLabel={t.ui.previous}
        nextLabel={t.ui.next}
        pageLabel={t.ui.pageOf}
      />
    </div>
  );
}
