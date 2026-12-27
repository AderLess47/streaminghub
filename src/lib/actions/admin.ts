"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { randomToken } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { setContractRequestHandled } from "@/lib/contract-requests";
import {
  CONTACT_MESSAGE_STATUSES,
  deleteContactMessage,
  setContactMessageStatus,
  type ContactMessageStatus,
} from "@/lib/contact-messages";
import { all, get, nowIso, run, transaction } from "@/lib/db";
import { FEATURE_FLAGS } from "@/lib/flags";
import { setMaintenanceMode } from "@/lib/maintenance";
import { DEFAULT_TRIAL_DAYS } from "@/lib/trial";
import { generateRecoveryCodes, generateTotpSecret, verifyTotp } from "@/lib/totp";
import { resendMail, sendMail, ticketReplyMail } from "@/lib/mail";
import { eventWatermark } from "@/lib/payments";
import { cleanupOverLimitDevices } from "@/lib/device-cleanup";
import { requireAdmin, requireStaff, getSessionActor, isMfaPending } from "@/lib/session";
import { m3uPlaylistSchema } from "@/lib/validation";

export type MfaState = {
  ok: boolean;
  message: string;
  recoveryCodes?: string[];
} | null;

export type CustomerSearchRow = {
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

const ROLE_VALUES = ["customer", "support", "admin"] as const;
type RoleValue = (typeof ROLE_VALUES)[number];

function adminPath(formData: FormData, fallback: string) {
  const raw = String(formData.get("returnTo") ?? "");
  return raw.startsWith("/admin") ? raw : fallback;
}

/** Erhält den Listenfilter und hängt die Rückmeldung an. */
function withOk(formData: FormData, fallback: string, ok: string) {
  const target = new URL(adminPath(formData, fallback), "https://streaminghub.invalid");
  target.searchParams.set("ok", ok);
  return `${target.pathname}${target.search}`;
}

/**
 * Sucht Konten, die in der geladenen Liste nicht enthalten sind. Die Kundentabelle
 * filtert im Browser; sobald mehr Konten existieren als geladen werden, fehlten
 * ältere Treffer ohne diesen Weg.
 */
export async function searchCustomersAction(query: string): Promise<CustomerSearchRow[]> {
  const staff = await requireStaff();
  const needle = query.trim().slice(0, 80);
  if (needle.length < 2) return [];

  const like = `%${needle}%`;
  const rows = all<{
    id: string;
    email: string;
    display_name: string;
    role: string;
    email_verified: number;
    created_at: string;
    disabled_at: string | null;
    devices: number;
    subscription_status: string;
  }>(
    `SELECT u.id, u.email, u.display_name, u.role, u.email_verified, u.created_at, u.disabled_at,
       (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.status = 'active') AS devices,
       COALESCE((SELECT s.status FROM subscriptions s WHERE s.user_id = u.id), 'none') AS subscription_status
     FROM users u
     WHERE u.email LIKE ? OR u.display_name LIKE ?
     ORDER BY u.created_at DESC LIMIT 100`,
    like,
    like,
  );

  const dateFormat = new Intl.DateTimeFormat(staff.locale === "de" ? "de-DE" : "en-GB", {
    dateStyle: "short",
  });

  return rows.map((row) => ({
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
}

function fail(message: string): never {
  redirect(`/admin?error=${encodeURIComponent(message)}`);
}

function playlistHost(value: string) {
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

export async function updateCustomerRoleAction(formData: FormData) {
  const admin = await requireAdmin();
  const userId = String(formData.get("userId") ?? "");
  const role = String(formData.get("role") ?? "");
  if (!ROLE_VALUES.includes(role as RoleValue)) return;

  const target = get<{ id: string; email: string; role: string }>(
    `SELECT id, email, role FROM users WHERE id = ?`,
    userId,
  );
  if (!target) return;

  if (target.role === "admin" && role !== "admin") {
    const admins = get<{ c: number }>(`SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND disabled_at IS NULL`)?.c ?? 0;
    if (admins <= 1) fail("Der letzte Administrator kann seine Rolle nicht verlieren.");
  }

  transaction(() => {
    run(
      `UPDATE users SET role = ?, credential_version = credential_version + 1, updated_at = ? WHERE id = ?`,
      role,
      nowIso(),
      userId,
    );
    // Rollenwechsel widerruft alle bestehenden Sitzungen des Kontos.
    run(`DELETE FROM sessions WHERE user_id = ?`, userId);
  });
  logAudit({
    action: "admin.role_changed",
    actorId: admin.id,
    actorEmail: admin.email,
    targetType: "user",
    targetId: userId,
    meta: { from: target.role, to: role, targetEmail: target.email },
  });
  revalidatePath("/admin/customers");
  redirect(`${adminPath(formData, "/admin/customers")}?ok=role`);
}

export async function toggleCustomerDisabledAction(formData: FormData) {
  const admin = await requireAdmin();
  const userId = String(formData.get("userId") ?? "");
  const disable = String(formData.get("disable") ?? "") === "1";
  if (userId === admin.id) fail("Das eigene Konto kann nicht deaktiviert werden.");

  const target = get<{ email: string }>(`SELECT email FROM users WHERE id = ?`, userId);
  if (!target) return;

  transaction(() => {
    run(
      `UPDATE users SET disabled_at = ?, credential_version = credential_version + 1, updated_at = ? WHERE id = ?`,
      disable ? nowIso() : null,
      nowIso(),
      userId,
    );
    if (disable) run(`DELETE FROM sessions WHERE user_id = ?`, userId);
  });

  logAudit({
    action: disable ? "admin.customer_disabled" : "admin.customer_enabled",
    actorId: admin.id,
    actorEmail: admin.email,
    targetType: "user",
    targetId: userId,
    meta: { targetEmail: target.email },
  });
  revalidatePath("/admin/customers");
  redirect(`${adminPath(formData, "/admin/customers")}?ok=status`);
}

export async function resetCustomerMfaAction(formData: FormData) {
  const admin = await requireAdmin();
  const userId = String(formData.get("userId") ?? "");
  transaction(() => {
    run(`DELETE FROM mfa_secrets WHERE user_id = ?`, userId);
    run(
      `UPDATE users SET credential_version = credential_version + 1, updated_at = ? WHERE id = ?`,
      nowIso(),
      userId,
    );
    // Faktorwechsel widerruft alle bestehenden Sitzungen des Kontos.
    run(`DELETE FROM sessions WHERE user_id = ?`, userId);
  });
  logAudit({
    action: "admin.mfa_reset",
    actorId: admin.id,
    actorEmail: admin.email,
    targetType: "user",
    targetId: userId,
  });
  revalidatePath("/admin/customers");
  redirect(`${adminPath(formData, "/admin/customers")}?ok=mfa`);
}

export async function saveCustomerPlaylistAction(formData: FormData) {
  const admin = await requireAdmin();
  const userId = String(formData.get("userId") ?? "");
  const returnTo = adminPath(formData, `/admin/customers/${userId}`);
  const target = get<{ email: string }>(`SELECT email FROM users WHERE id = ?`, userId);
  if (!target) return;

  const customerRequested = String(formData.get("customerRequested") ?? "") === "1";
  if (!customerRequested) redirect(`${returnTo}?error=playlist-request`);

  const parsed = m3uPlaylistSchema.safeParse({
    url: formData.get("url"),
    deviceId: formData.get("deviceId"),
  });
  if (!parsed.success) {
    const deviceIssue = parsed.error.issues.some((issue) => issue.path[0] === "deviceId");
    redirect(`${returnTo}?error=${deviceIssue ? "playlist-device" : "playlist"}`);
  }

  const device = get<{ id: string; name: string; status: string }>(
    `SELECT id, name, status FROM devices WHERE id = ? AND user_id = ?`,
    parsed.data.deviceId,
    userId,
  );
  if (!device || device.status !== "active") {
    redirect(`${returnTo}?error=playlist-device`);
  }

  const existing = get<{ user_id: string }>(
    `SELECT user_id FROM customer_playlists WHERE user_id = ?`,
    userId,
  );
  const now = nowIso();
  run(
    `INSERT INTO customer_playlists (user_id, device_id, url, updated_by, customer_requested, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       device_id = excluded.device_id,
       url = excluded.url,
       updated_by = excluded.updated_by,
       customer_requested = 1,
       updated_at = excluded.updated_at`,
    userId,
    parsed.data.deviceId,
    parsed.data.url,
    admin.id,
    now,
    now,
  );

  logAudit({
    action: existing ? "admin.customer_playlist_updated" : "admin.customer_playlist_added",
    actorId: admin.id,
    actorEmail: admin.email,
    targetType: "customer_playlist",
    targetId: userId,
    meta: {
      targetEmail: target.email,
      host: playlistHost(parsed.data.url),
      customerRequested: true,
      deviceId: device.id,
      deviceName: device.name,
    },
  });
  revalidatePath(`/admin/customers/${userId}`);
  redirect(`${returnTo}?ok=playlist`);
}

export async function deleteCustomerPlaylistAction(formData: FormData) {
  const admin = await requireAdmin();
  const userId = String(formData.get("userId") ?? "");
  const returnTo = adminPath(formData, `/admin/customers/${userId}`);
  const target = get<{ email: string }>(`SELECT email FROM users WHERE id = ?`, userId);
  if (!target) return;

  const existing = get<{ url: string }>(
    `SELECT url FROM customer_playlists WHERE user_id = ?`,
    userId,
  );
  if (!existing) return;

  run(`DELETE FROM customer_playlists WHERE user_id = ?`, userId);
  logAudit({
    action: "admin.customer_playlist_deleted",
    actorId: admin.id,
    actorEmail: admin.email,
    targetType: "customer_playlist",
    targetId: userId,
    meta: { targetEmail: target.email, host: playlistHost(existing.url) },
  });
  revalidatePath(`/admin/customers/${userId}`);
  redirect(`${returnTo}?ok=playlist-deleted`);
}

export async function revokeDeviceAction(formData: FormData) {
  const staff = await requireStaff();
  const deviceId = String(formData.get("deviceId") ?? "");
  const device = get<{ name: string; user_id: string | null }>(
    `SELECT name, user_id FROM devices WHERE id = ?`,
    deviceId,
  );
  if (!device) return;

  run(
    `UPDATE devices SET status = 'revoked', revoked_at = ?, revoked_reason = 'admin' WHERE id = ?`,
    nowIso(),
    deviceId,
  );
  run(`UPDATE device_tokens SET revoked_at = ? WHERE device_id = ?`, nowIso(), deviceId);
  logAudit({
    action: "admin.device_revoked",
    actorId: staff.id,
    actorEmail: staff.email,
    targetType: "device",
    targetId: deviceId,
    meta: { name: device.name },
  });
  revalidatePath("/admin/devices");
  redirect(`${adminPath(formData, "/admin/devices")}?ok=revoked`);
}

/**
 * Einmaliger Lauf für den Altbestand: meldet Geräte über dem kostenlosen Limit
 * bei Konten ab, deren Abo schon vor der automatischen Abmeldung ausgelaufen
 * ist. Ohne Mail, mit Audit-Eintrag und der Zahl als Rückmeldung.
 */
export async function cleanupOverLimitDevicesAction(formData: FormData) {
  const staff = await requireAdmin();
  if (String(formData.get("confirm") ?? "") !== "revoke") return;

  const result = cleanupOverLimitDevices();
  logAudit({
    action: "admin.devices_cleanup_over_limit",
    actorId: staff.id,
    actorEmail: staff.email,
    targetType: "devices",
    targetId: "over-limit",
    meta: { accounts: result.accounts, devices: result.devices, limit: result.limit },
  });
  revalidatePath("/admin/trial");
  redirect(
    `/admin/trial?ok=cleanup&accounts=${result.accounts}&devices=${result.devices}`,
  );
}

export async function setSubscriptionStatusAction(formData: FormData) {
  const staff = await requireStaff();
  const userId = String(formData.get("userId") ?? "");
  const status = String(formData.get("status") ?? "");
  const allowed = ["none", "pending", "active", "past_due", "canceled", "incomplete"];
  if (!allowed.includes(status)) return;

  const existing = get<{ id: string; status: string; current_period_end: string | null }>(
    `SELECT id, status, current_period_end FROM subscriptions WHERE user_id = ?`,
    userId,
  );
  if (!existing) return;

  // Beim Aktivieren ohne laufende Periode wird ein Monat gewährt. Ohne diesen
  // Schritt meldet effectiveStatus() sofort wieder "canceled", weil das
  // gespeicherte Periodenende in der Vergangenheit liegt.
  let periodEnd = existing.current_period_end;
  if (status === "active" && (!periodEnd || new Date(periodEnd).getTime() < Date.now())) {
    periodEnd = new Date(Date.now() + 30 * 86_400_000).toISOString();
  }

  run(
    `UPDATE subscriptions SET status = ?, current_period_end = ?, event_watermark = ?, updated_at = ? WHERE user_id = ?`,
    status,
    periodEnd,
    eventWatermark(),
    nowIso(),
    userId,
  );
  logAudit({
    action: "admin.subscription_status_changed",
    actorId: staff.id,
    actorEmail: staff.email,
    targetType: "subscription",
    targetId: userId,
    meta: { from: existing.status, to: status, periodEnd },
  });
  revalidatePath("/admin/subscriptions");
  redirect(`${adminPath(formData, "/admin/subscriptions")}?ok=status`);
}

export async function blockPairingCodeAction(formData: FormData) {
  const staff = await requireStaff();
  const requestId = String(formData.get("requestId") ?? "");
  run(
    `UPDATE pairing_requests SET attempts = 99, expires_at = ? WHERE id = ? AND claimed_at IS NULL`,
    nowIso(),
    requestId,
  );
  logAudit({
    action: "admin.pairing_code_blocked",
    actorId: staff.id,
    actorEmail: staff.email,
    targetType: "pairing_request",
    targetId: requestId,
  });
  revalidatePath("/admin/pairing");
  redirect(`${adminPath(formData, "/admin/pairing")}?ok=blocked`);
}

export async function replyTicketAction(formData: FormData) {
  const staff = await requireStaff();
  const ticketId = String(formData.get("ticketId") ?? "");
  const body = String(formData.get("body") ?? "").trim();
  const status = String(formData.get("status") ?? "pending");
  if (body.length < 2) return;

  const ticket = get<{ id: string; subject: string; email: string; locale: string }>(
    `SELECT t.id, t.subject, t.email, u.locale
     FROM support_tickets t JOIN users u ON u.id = t.user_id
     WHERE t.id = ?`,
    ticketId,
  );
  if (!ticket) return;

  run(
    `INSERT INTO ticket_messages (id, ticket_id, author_type, author_name, body, created_at)
     VALUES (?, ?, 'staff', ?, ?, ?)`,
    randomToken(12),
    ticketId,
    `Support (${staff.displayName || staff.email})`,
    body.slice(0, 5000),
    nowIso(),
  );
  run(`UPDATE support_tickets SET status = ?, updated_at = ? WHERE id = ?`, status, nowIso(), ticketId);
  const mail = ticketReplyMail({
    ticketId,
    subject: ticket.subject,
    body: body.slice(0, 5000),
    locale: ticket.locale,
  });
  await sendMail({ to: ticket.email, ...mail, kind: "ticket_update" });

  logAudit({
    action: "admin.ticket_replied",
    actorId: staff.id,
    actorEmail: staff.email,
    targetType: "ticket",
    targetId: ticketId,
  });
  revalidatePath(`/admin/tickets/${ticketId}`);
  redirect(`/admin/tickets/${ticketId}?ok=reply`);
}

export async function setTicketStatusAction(formData: FormData) {
  const staff = await requireStaff();
  const ticketId = String(formData.get("ticketId") ?? "");
  const status = String(formData.get("status") ?? "");
  if (!["open", "pending", "closed"].includes(status)) return;

  run(`UPDATE support_tickets SET status = ?, updated_at = ? WHERE id = ?`, status, nowIso(), ticketId);
  logAudit({
    action: "admin.ticket_status_changed",
    actorId: staff.id,
    actorEmail: staff.email,
    targetType: "ticket",
    targetId: ticketId,
    meta: { status },
  });
  revalidatePath(`/admin/tickets/${ticketId}`);
  redirect(`/admin/tickets/${ticketId}?ok=status`);
}

/**
 * Erledigt-Vermerk für Widerrufe und Kündigungen. Die Erklärung selbst bleibt
 * unverändert; erfasst wird nur, wer sie wann bearbeitet hat.
 */
export async function setContractRequestHandledAction(formData: FormData) {
  const staff = await requireStaff();
  const id = String(formData.get("id") ?? "");
  const handled = String(formData.get("handled") ?? "") === "1";
  if (!id) return;

  const changed = setContractRequestHandled({ id, handled, by: staff.email });
  if (changed) {
    logAudit({
      action: handled ? "admin.contract_request_handled" : "admin.contract_request_reopened",
      actorId: staff.id,
      actorEmail: staff.email,
      targetType: "contract_request",
      targetId: id,
    });
  }

  revalidatePath("/admin/contracts");
  // Filter aus der Liste erhalten und die Rückmeldung anhängen.
  const target = new URL(adminPath(formData, "/admin/contracts"), "https://streaminghub.invalid");
  target.searchParams.set("ok", handled ? "handled" : "reopened");
  redirect(`${target.pathname}${target.search}`);
}

export async function releaseEmailSuppressionAction(formData: FormData) {
  const admin = await requireAdmin();
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  if (!email) return;
  run(`DELETE FROM email_suppressions WHERE email = ?`, email);
  logAudit({
    action: "admin.email_suppression_released",
    actorId: admin.id,
    actorEmail: admin.email,
    targetType: "email",
    targetId: email,
  });
  revalidatePath("/admin/emails");
  redirect("/admin/emails?ok=suppression");
}

export async function setContactMessageStatusAction(formData: FormData) {
  const staff = await requireStaff();
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "") as ContactMessageStatus;
  if (!CONTACT_MESSAGE_STATUSES.includes(status)) return;
  if (!setContactMessageStatus(id, status)) return;

  logAudit({
    action: "admin.contact_message_status_changed",
    actorId: staff.id,
    actorEmail: staff.email,
    targetType: "contact_message",
    targetId: id,
    meta: { status },
  });
  revalidatePath("/admin/contacts");
  redirect(withOk(formData, "/admin/contacts", "status"));
}

export async function deleteContactMessageAction(formData: FormData) {
  const staff = await requireStaff();
  const id = String(formData.get("id") ?? "");
  const message = deleteContactMessage(id);
  if (!message) return;

  logAudit({
    action: "admin.contact_message_deleted",
    actorId: staff.id,
    actorEmail: staff.email,
    targetType: "contact_message",
    targetId: id,
    meta: { subject: message.subject.slice(0, 120), email: message.email },
  });
  revalidatePath("/admin/contacts");
  redirect(withOk(formData, "/admin/contacts", "deleted"));
}

export async function retryEmailAction(formData: FormData) {
  const admin = await requireAdmin();
  const id = String(formData.get("emailId") ?? "");
  const result = await resendMail(id);
  logAudit({
    action: "admin.email_retry",
    actorId: admin.id,
    actorEmail: admin.email,
    targetType: "outbox_email",
    targetId: id,
    meta: { delivered: result.delivered, reason: result.reason },
  });
  revalidatePath("/admin/emails");
  redirect(`/admin/emails?ok=${result.delivered ? "sent" : "failed"}`);
}

export async function saveSettingsAction(formData: FormData) {
  const admin = await requireAdmin();
  const keys = ["announcement_de", "announcement_en", "product_summary_de", "product_summary_en"];
  for (const key of keys) {
    if (!formData.has(key)) continue;
    const value = String(formData.get(key) ?? "").slice(0, 4000);
    run(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      value,
      nowIso(),
    );
  }
  logAudit({ action: "admin.settings_updated", actorId: admin.id, actorEmail: admin.email });
  revalidatePath("/admin/content");
  revalidatePath("/status");
  redirect("/admin/content?ok=settings");
}

export async function saveFaqAction(formData: FormData) {
  const admin = await requireAdmin();
  const id = String(formData.get("faqId") ?? "");
  const values = {
    category: String(formData.get("category") ?? "account").slice(0, 40),
    question_de: String(formData.get("questionDe") ?? "").slice(0, 300),
    answer_de: String(formData.get("answerDe") ?? "").slice(0, 4000),
    question_en: String(formData.get("questionEn") ?? "").slice(0, 300),
    answer_en: String(formData.get("answerEn") ?? "").slice(0, 4000),
    sort_order: Number(formData.get("sortOrder") ?? 0) || 0,
    published: formData.get("published") === "on" ? 1 : 0,
  };
  if (!values.question_de || !values.answer_de) return;

  if (id) {
    run(
      `UPDATE faq_items SET category = ?, question_de = ?, answer_de = ?, question_en = ?, answer_en = ?,
        sort_order = ?, published = ?, updated_at = ? WHERE id = ?`,
      values.category,
      values.question_de,
      values.answer_de,
      values.question_en,
      values.answer_en,
      values.sort_order,
      values.published,
      nowIso(),
      id,
    );
  } else {
    run(
      `INSERT INTO faq_items (id, category, sort_order, question_de, answer_de, question_en, answer_en, published, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      randomToken(10),
      values.category,
      values.sort_order,
      values.question_de,
      values.answer_de,
      values.question_en,
      values.answer_en,
      values.published,
      nowIso(),
    );
  }

  logAudit({
    action: id ? "admin.faq_updated" : "admin.faq_created",
    actorId: admin.id,
    actorEmail: admin.email,
    targetType: "faq",
    targetId: id || null,
  });
  revalidatePath("/admin/content");
  revalidatePath("/faq");
  redirect("/admin/content?ok=faq");
}

export async function deleteFaqAction(formData: FormData) {
  const admin = await requireAdmin();
  const id = String(formData.get("faqId") ?? "");
  run(`DELETE FROM faq_items WHERE id = ?`, id);
  logAudit({
    action: "admin.faq_deleted",
    actorId: admin.id,
    actorEmail: admin.email,
    targetType: "faq",
    targetId: id,
  });
  revalidatePath("/admin/content");
  revalidatePath("/faq");
  redirect("/admin/content?ok=deleted");
}

/**
 * Öffentliche Website auf die Wartungsseite schalten. Dashboard, Admin,
 * Statusseite und API bleiben erreichbar, damit Support und Betrieb arbeiten
 * können.
 */
export async function setMaintenanceModeAction(formData: FormData) {
  const admin = await requireAdmin();
  const enabled = String(formData.get("enabled") ?? "") === "1";
  setMaintenanceMode(enabled);
  logAudit({
    action: enabled ? "admin.maintenance_enabled" : "admin.maintenance_disabled",
    actorId: admin.id,
    actorEmail: admin.email,
    targetType: "settings",
    targetId: "maintenance_mode",
  });
  revalidatePath("/", "layout");
  revalidatePath("/status");
  redirect(`/admin/content?ok=${enabled ? "maintenance-on" : "maintenance-off"}`);
}

/* ------------------------------ MFA enrollment ----------------------------- */

export async function startMfaSetupAction() {
  const user = await getSessionActor();
  if (!user) redirect("/login?next=/admin");
  if (isMfaPending(user)) redirect("/admin/login?step=mfa");
  if (user.role !== "admin" && user.role !== "support") {
    redirect("/dashboard?error=forbidden");
  }
  const existing = get<{ confirmed_at: string | null }>(
    `SELECT confirmed_at FROM mfa_secrets WHERE user_id = ?`,
    user.id,
  );
  if (existing?.confirmed_at) redirect("/admin");

  if (!existing) {
    run(
      `INSERT INTO mfa_secrets (user_id, secret, recovery_codes, created_at) VALUES (?, ?, '[]', ?)`,
      user.id,
      generateTotpSecret(),
      nowIso(),
    );
  }
  revalidatePath("/admin/mfa");
}

export async function confirmMfaSetupAction(_prev: MfaState, formData: FormData): Promise<MfaState> {
  const user = await getSessionActor();
  if (!user || isMfaPending(user)) {
    return { ok: false, message: "Nicht berechtigt." };
  }
  if (user.role !== "admin" && user.role !== "support") {
    return { ok: false, message: "Nicht berechtigt." };
  }
  const code = String(formData.get("code") ?? "").trim();
  const row = get<{ secret: string; confirmed_at: string | null }>(
    `SELECT secret, confirmed_at FROM mfa_secrets WHERE user_id = ?`,
    user.id,
  );
  if (!row) return { ok: false, message: "Kein Einrichtungsvorgang gefunden. Bitte Seite neu laden." };
  if (row.confirmed_at) return { ok: true, message: "MFA ist bereits aktiv." };

  if (!verifyTotp(row.secret, code)) {
    logAudit({ action: "admin.mfa_setup_failed", actorId: user.id, actorEmail: user.email });
    return { ok: false, message: "Der Code ist ungültig. Bitte prüfe die Uhrzeit deines Geräts." };
  }

  const recoveryCodes = generateRecoveryCodes();
  transaction(() => {
    run(
      `UPDATE mfa_secrets SET confirmed_at = ?, recovery_codes = ? WHERE user_id = ?`,
      nowIso(),
      JSON.stringify(recoveryCodes),
      user.id,
    );
    // Faktorwechsel: alle alten Sitzungen verfallen, auch die aktuelle.
    run(
      `UPDATE users SET credential_version = credential_version + 1, updated_at = ? WHERE id = ?`,
      nowIso(),
      user.id,
    );
    run(`DELETE FROM sessions WHERE user_id = ?`, user.id);
  });
  logAudit({ action: "admin.mfa_enabled", actorId: user.id, actorEmail: user.email });
  revalidatePath("/admin/mfa");
  return { ok: true, message: "MFA ist aktiv.", recoveryCodes };
}


/**
 * Schaltet die Monetarisierungs-Flags und die Testdauer.
 *
 * Die Checkboxen kommen als vollständiges Formular: fehlt ein Feld, ist der
 * Flag aus. Der Vorgang wird auditiert, damit sichtbar bleibt, wer wann welche
 * Funktion aktiviert hat.
 */
export async function saveMonetizationAction(formData: FormData) {
  const admin = await requireAdmin();
  const values: Record<string, string> = {};
  for (const key of Object.values(FEATURE_FLAGS)) {
    values[key] = formData.get(key) === "on" ? "1" : "0";
  }
  const requested = Number(formData.get("trial_days") ?? DEFAULT_TRIAL_DAYS);
  const days = Number.isFinite(requested) ? Math.min(60, Math.max(1, Math.floor(requested))) : DEFAULT_TRIAL_DAYS;
  values.trial_days = String(days);

  const timestamp = nowIso();
  for (const [key, value] of Object.entries(values)) {
    run(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      value,
      timestamp,
    );
  }

  logAudit({
    action: "admin.monetization_updated",
    actorId: admin.id,
    actorEmail: admin.email,
    meta: values,
  });
  revalidatePath("/admin/settings");
  revalidatePath("/premium");
  revalidatePath("/dashboard/subscription");
  redirect("/admin/settings?ok=1");
}
