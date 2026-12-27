import { verifyPasswordAsync } from "@/lib/auth";
import { apiError, clientIp, isSameOrigin, json, parseBody, tooManyRequests } from "@/lib/api";
import { logAudit } from "@/lib/audit";
import { get, nowIso, run } from "@/lib/db";
import { verifyTotp } from "@/lib/totp";
import { rateLimit, rateLimitKey } from "@/lib/rate-limit";
import {
  applySessionCookie,
  createSessionGuarded,
  discardCurrentSession,
  readCredentialSnapshot,
  StaleCredentialError,
} from "@/lib/session-helpers";
import { loginSchema } from "@/lib/validation";

export const runtime = "nodejs";

const STALE_MESSAGE =
  "Die Anmeldedaten oder der Kontostand haben sich während der Anmeldung geändert. Bitte melde dich erneut an.";

export async function POST(request: Request) {
  if (!isSameOrigin(request)) return apiError("forbidden", "Ungültige Herkunft der Anfrage.");

  const ip = clientIp(request);
  const ipLimit = rateLimit(rateLimitKey("login:ip", ip), 20, 900);
  if (!ipLimit.allowed) return tooManyRequests(ipLimit.retryAfterSeconds);

  const parsed = await parseBody(request, loginSchema);
  if (!parsed.ok) return parsed.response;
  const email = parsed.data.email.toLowerCase();

  const emailLimit = rateLimit(rateLimitKey("login:email", email), 8, 900);
  if (!emailLimit.allowed) return tooManyRequests(emailLimit.retryAfterSeconds);

  const found = get<{ id: string; email: string }>(
    `SELECT id, email FROM users WHERE email = ?`,
    email,
  );
  const snapshot = found ? readCredentialSnapshot(found.id) : null;

  if (!snapshot || !(await verifyPasswordAsync(parsed.data.password, snapshot.passwordHash))) {
    logAudit({ action: "auth.login_failed", actorEmail: email, ip });
    return apiError("invalid_request", "E-Mail-Adresse oder Passwort ist falsch.");
  }
  if (snapshot.disabledAt) {
    return apiError("forbidden", "Dieses Konto ist deaktiviert. Bitte kontaktiere den Support.");
  }

  const staffRole = snapshot.role === "admin" || snapshot.role === "support";
  const mfaRequired = Boolean(snapshot.mfaConfirmed && snapshot.mfaSecret) && staffRole;
  const userAgent = request.headers.get("user-agent");

  let recoveryCode: string | null = null;
  if (mfaRequired && parsed.data.mfaCode) {
    const code = parsed.data.mfaCode.trim();
    const validTotp = snapshot.mfaSecret ? verifyTotp(snapshot.mfaSecret, code) : false;
    if (!validTotp) {
      const normalized = code.toUpperCase();
      let codes: string[] = [];
      try {
        codes = JSON.parse(snapshot.mfaRecoveryCodes) as string[];
      } catch {
        codes = [];
      }
      if (!Array.isArray(codes) || !codes.includes(normalized)) {
        logAudit({ action: "auth.mfa_failed", actorId: snapshot.userId, actorEmail: found!.email, ip });
        return apiError("invalid_request", "Der Code ist ungültig.");
      }
      recoveryCode = normalized;
    }
  }

  if (mfaRequired && !parsed.data.mfaCode) {
    // Nur eine Sitzung für den MFA-Schritt: Sie darf weder Dashboard noch
    // Kontodaten erreichen (siehe isMfaPending in session.ts).
    const issued = createSessionGuarded({
      userId: snapshot.userId,
      expected: snapshot,
      meta: { ip, userAgent, mfaOk: false },
    });
    if (!issued.ok) {
      logAudit({ action: "auth.login_stale", actorId: snapshot.userId, actorEmail: found!.email, ip });
      return apiError("invalid_request", STALE_MESSAGE);
    }
    await discardCurrentSession();
    await applySessionCookie(issued.token);
    return json({ ok: true, mfaRequired: true });
  }

  const expectedCodes = snapshot.mfaRecoveryCodes;
  const issued = createSessionGuarded({
    userId: snapshot.userId,
    expected: snapshot,
    meta: { ip, userAgent, mfaOk: true },
    beforeCommit:
      recoveryCode === null
        ? undefined
        : () => {
            const remaining = (JSON.parse(expectedCodes) as string[]).filter(
              (candidate) => candidate !== recoveryCode,
            );
            const changed = run(
              `UPDATE mfa_secrets SET recovery_codes = ? WHERE user_id = ? AND recovery_codes = ?`,
              JSON.stringify(remaining),
              snapshot.userId,
              expectedCodes,
            );
            if (Number(changed.changes ?? 0) !== 1) throw new StaleCredentialError();
          },
  });
  if (!issued.ok) {
    logAudit({ action: "auth.login_stale", actorId: snapshot.userId, actorEmail: found!.email, ip });
    return apiError("invalid_request", STALE_MESSAGE);
  }

  await discardCurrentSession();
  await applySessionCookie(issued.token);
  run(`UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?`, nowIso(), nowIso(), snapshot.userId);

  logAudit({ action: "auth.login", actorId: snapshot.userId, actorEmail: found!.email, ip });

  return json({
    ok: true,
    redirectTo: staffRole ? "/admin" : "/dashboard",
    emailVerified: Boolean(get<{ email_verified: number }>(`SELECT email_verified FROM users WHERE id = ?`, snapshot.userId)?.email_verified),
  });
}
