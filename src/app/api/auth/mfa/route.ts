import { z } from "zod";
import { apiError, clientIp, isSameOrigin, json, parseBody, tooManyRequests } from "@/lib/api";
import { logAudit } from "@/lib/audit";
import { run } from "@/lib/db";
import {
  activateSessionGuarded,
  currentSessionTokenHash,
  getSessionActor,
  readCredentialSnapshot,
  StaleCredentialError,
} from "@/lib/session";
import { rateLimit, rateLimitKey } from "@/lib/rate-limit";
import { verifyTotp } from "@/lib/totp";

export const runtime = "nodejs";

const schema = z.object({ code: z.string().trim().min(6).max(20) });

export async function POST(request: Request) {
  if (!isSameOrigin(request)) return apiError("forbidden", "Ungültige Herkunft der Anfrage.");

  const actor = await getSessionActor();
  if (!actor) return apiError("unauthorized", "Bitte melde dich erneut an.");
  const tokenHash = await currentSessionTokenHash();
  if (!tokenHash) return apiError("unauthorized", "Bitte melde dich erneut an.");

  const ip = clientIp(request);
  const limit = rateLimit(rateLimitKey("mfa:user", actor.id), 8, 600);
  if (!limit.allowed) return tooManyRequests(limit.retryAfterSeconds);

  const parsed = await parseBody(request, schema);
  if (!parsed.ok) return parsed.response;

  const snapshot = readCredentialSnapshot(actor.id);
  if (!snapshot?.mfaConfirmed || !snapshot.mfaSecret) {
    return apiError("invalid_request", "Für dieses Konto ist keine MFA eingerichtet.");
  }

  const token = parsed.data.code.trim();
  let valid = verifyTotp(snapshot.mfaSecret, token);
  let recoveryCode: string | null = null;

  if (!valid) {
    const normalized = token.toUpperCase();
    let codes: string[] = [];
    try {
      codes = JSON.parse(snapshot.mfaRecoveryCodes) as string[];
    } catch {
      codes = [];
    }
    if (Array.isArray(codes) && codes.includes(normalized)) {
      recoveryCode = normalized;
      valid = true;
    }
  }

  if (!valid) {
    logAudit({ action: "auth.mfa_failed", actorId: snapshot.userId, actorEmail: actor.email, ip });
    return apiError("invalid_request", "Der Code ist ungültig.");
  }

  const expectedCodes = snapshot.mfaRecoveryCodes;
  const activated = activateSessionGuarded({
    tokenHash,
    expected: snapshot,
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
  if (!activated.ok) {
    logAudit({ action: "auth.mfa_failed", actorId: snapshot.userId, actorEmail: actor.email, ip });
    return apiError("unauthorized", "Bitte melde dich erneut an.");
  }

  logAudit({ action: "auth.mfa_success", actorId: snapshot.userId, actorEmail: actor.email, ip });

  return json({
    ok: true,
    redirectTo: snapshot.role === "admin" || snapshot.role === "support" ? "/admin" : "/dashboard",
  });
}
