import { hashPasswordAsync, sha256 } from "@/lib/auth";
import { apiError, clientIp, isSameOrigin, json, parseBody, tooManyRequests } from "@/lib/api";
import { logAudit } from "@/lib/audit";
import { get, nowIso, run, transaction } from "@/lib/db";
import { rateLimit, rateLimitKey } from "@/lib/rate-limit";
import { resetPasswordSchema } from "@/lib/validation";

export const runtime = "nodejs";

export async function POST(request: Request) {
  if (!isSameOrigin(request)) return apiError("forbidden", "Ungültige Herkunft der Anfrage.");

  const ip = clientIp(request);
  const limit = rateLimit(rateLimitKey("reset:ip", ip), 10, 3600);
  if (!limit.allowed) return tooManyRequests(limit.retryAfterSeconds);

  const parsed = await parseBody(request, resetPasswordSchema);
  if (!parsed.ok) return parsed.response;

  const newHash = await hashPasswordAsync(parsed.data.password);
  const tokenHash = sha256(parsed.data.token);

  const result = transaction(() => {
    const row = get<{ id: string; user_id: string; expires_at: string; used_at: string | null }>(
      `SELECT id, user_id, expires_at, used_at FROM auth_tokens
       WHERE token_hash = ? AND kind = 'reset_password'`,
      tokenHash,
    );
    if (!row || row.used_at) return null;
    if (new Date(row.expires_at).getTime() < Date.now()) return null;

    const user = get<{ disabled_at: string | null }>(
      `SELECT disabled_at FROM users WHERE id = ?`,
      row.user_id,
    );
    if (!user || user.disabled_at) return null;

    const used = run(
      `UPDATE auth_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL`,
      nowIso(),
      row.id,
    );
    if (Number(used.changes ?? 0) !== 1) return null;

    const now = nowIso();
    run(
      `UPDATE users
       SET password_hash = ?, credential_version = credential_version + 1, updated_at = ?
       WHERE id = ?`,
      newHash,
      now,
      row.user_id,
    );
    // Force re-authentication everywhere; pending and full sessions alike.
    run(`DELETE FROM sessions WHERE user_id = ?`, row.user_id);
    run(
      `DELETE FROM auth_tokens WHERE user_id = ? AND kind = 'reset_password' AND used_at IS NULL`,
      row.user_id,
    );
    return { userId: row.user_id };
  });

  if (!result) {
    return apiError(
      "invalid_request",
      "Der Link ist ungültig oder abgelaufen. Bitte fordere einen neuen an.",
    );
  }

  logAudit({ action: "auth.password_reset", actorId: result.userId, ip });

  return json({ ok: true });
}
