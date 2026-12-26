import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { addDays, get, nowIso, run, transaction } from "./db";
import { env } from "./env";
import { randomToken, sha256 } from "./auth";

export const SESSION_COOKIE = "sh_session";

/** Obergrenze gespeicherter Sitzungen pro Konto; ältere werden verworfen. */
const MAX_SESSIONS_PER_USER = 10;

export type Role = "customer" | "support" | "admin";

export type SessionUser = {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  emailVerified: boolean;
  locale: string;
  mfaOk: boolean;
  createdAt: string;
  mfaEnrolled: boolean;
};

type SessionRow = {
  token_hash: string;
  expires_at: string;
  mfa_ok: number;
  auth_version: number;
  credential_version: number;
  user_id: string;
  email: string;
  display_name: string;
  role: string;
  email_verified: number;
  locale: string;
  created_at: string;
  disabled_at: string | null;
  mfa_secret: string | null;
  mfa_confirmed: string | null;
};

/**
 * Stand der sicherheitsrelevanten Kontodaten. Eine Anmeldung oder
 * Faktorprüfung darf nur gelten, solange Passwort, Sperre, Rolle und MFA
 * unverändert sind.
 */
export type CredentialSnapshot = {
  userId: string;
  passwordHash: string;
  credentialVersion: number;
  role: string;
  disabledAt: string | null;
  mfaSecret: string | null;
  mfaConfirmed: string | null;
  mfaRecoveryCodes: string;
};

export class StaleCredentialError extends Error {
  constructor() {
    super("stale credentials");
    this.name = "StaleCredentialError";
  }
}

export function readCredentialSnapshot(userId: string): CredentialSnapshot | null {
  const row = get<{
    id: string;
    password_hash: string;
    credential_version: number;
    role: string;
    disabled_at: string | null;
    mfa_secret: string | null;
    mfa_confirmed: string | null;
    recovery_codes: string | null;
  }>(
    `SELECT u.id, u.password_hash, u.credential_version, u.role, u.disabled_at,
            m.secret AS mfa_secret, m.confirmed_at AS mfa_confirmed,
            m.recovery_codes AS recovery_codes
     FROM users u LEFT JOIN mfa_secrets m ON m.user_id = u.id
     WHERE u.id = ?`,
    userId,
  );
  if (!row) return null;
  return {
    userId: row.id,
    passwordHash: row.password_hash,
    credentialVersion: Number(row.credential_version ?? 0),
    role: row.role,
    disabledAt: row.disabled_at,
    mfaSecret: row.mfa_secret,
    mfaConfirmed: row.mfa_confirmed,
    mfaRecoveryCodes: row.recovery_codes ?? "[]",
  };
}

function sameSnapshot(current: CredentialSnapshot | null, expected: CredentialSnapshot): boolean {
  return Boolean(
    current &&
      current.passwordHash === expected.passwordHash &&
      current.credentialVersion === expected.credentialVersion &&
      current.role === expected.role &&
      current.disabledAt === expected.disabledAt &&
      current.mfaSecret === expected.mfaSecret &&
      current.mfaConfirmed === expected.mfaConfirmed &&
      current.mfaRecoveryCodes === expected.mfaRecoveryCodes,
  );
}

function insertSessionSync(
  userId: string,
  meta: { ip?: string | null; userAgent?: string | null; mfaOk?: boolean; issuedAt?: number },
) {
  const token = randomToken(32);
  const issued = meta.issuedAt ?? Date.now();
  const user = get<{ credential_version: number }>(
    `SELECT credential_version FROM users WHERE id = ?`,
    userId,
  );
  run(
    `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, mfa_ok, auth_version, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    sha256(token),
    userId,
    new Date(issued).toISOString(),
    addDays(env.sessionDays, issued),
    new Date(issued).toISOString(),
    meta.mfaOk === false ? 0 : 1,
    Number(user?.credential_version ?? 0),
    meta.ip ?? null,
    (meta.userAgent ?? "").slice(0, 300),
  );
  pruneUserSessions(userId, MAX_SESSIONS_PER_USER, issued);
  return token;
}

export async function createSession(
  userId: string,
  meta: { ip?: string | null; userAgent?: string | null; mfaOk?: boolean; issuedAt?: number } = {},
) {
  return transaction(() => insertSessionSync(userId, meta));
}

/**
 * Stellt eine Sitzung nur aus, wenn der geprüfte Kontostand (Passwort,
 * Version, Sperre, Rolle, MFA) im selben Schreibvorgang noch gilt. Ein
 * paralleler Reset oder Rollenwechsel verwirft die Entscheidung.
 */
export function createSessionGuarded(input: {
  userId: string;
  expected: CredentialSnapshot;
  meta?: { ip?: string | null; userAgent?: string | null; mfaOk?: boolean; issuedAt?: number };
  beforeCommit?: () => void;
}): { ok: true; token: string } | { ok: false; reason: "stale" } {
  try {
    return transaction(() => {
      const current = readCredentialSnapshot(input.userId);
      if (!current || current.disabledAt || !sameSnapshot(current, input.expected)) {
        throw new StaleCredentialError();
      }
      input.beforeCommit?.();
      return { ok: true as const, token: insertSessionSync(input.userId, input.meta ?? {}) };
    });
  } catch (error) {
    if (error instanceof StaleCredentialError) return { ok: false, reason: "stale" };
    throw error;
  }
}

/**
 * Hebt eine ausstehende Sitzung nach gültigem zweitem Faktor nur dann auf 1,
 * wenn der Kontostand unverändert ist. Wird auch für Recovery-Codes genutzt,
 * damit Verbrauch und Freigabe atomar sind.
 */
export function activateSessionGuarded(input: {
  tokenHash: string;
  expected: CredentialSnapshot;
  beforeCommit?: () => void;
}): { ok: true } | { ok: false; reason: "stale" } {
  try {
    return transaction(() => {
      const session = get<{ user_id: string; mfa_ok: number; auth_version: number }>(
        `SELECT user_id, mfa_ok, auth_version FROM sessions WHERE token_hash = ?`,
        input.tokenHash,
      );
      const current = readCredentialSnapshot(input.expected.userId);
      if (
        !session ||
        session.user_id !== input.expected.userId ||
        Number(session.auth_version) !== Number(current?.credentialVersion ?? -1) ||
        !current ||
        current.disabledAt ||
        !sameSnapshot(current, input.expected)
      ) {
        throw new StaleCredentialError();
      }
      if (Number(session.mfa_ok) === 1) return { ok: true as const };
      input.beforeCommit?.();
      const changed = run(
        `UPDATE sessions SET mfa_ok = 1 WHERE token_hash = ? AND mfa_ok = 0`,
        input.tokenHash,
      );
      if (Number(changed.changes ?? 0) !== 1) throw new StaleCredentialError();
      return { ok: true as const };
    });
  } catch (error) {
    if (error instanceof StaleCredentialError) return { ok: false, reason: "stale" };
    throw error;
  }
}

/** Hält die Sitzungstabelle je Konto beschränkt (älteste Einträge zuerst). */
export function pruneUserSessions(userId: string, keep = MAX_SESSIONS_PER_USER, now = Date.now()) {
  // Abgelaufene Einträge zuerst, damit ein Ablauf keine gültige Sitzung
  // verdrängt. rowid bricht gleiche Zeitstempel deterministisch auf.
  run(`DELETE FROM sessions WHERE user_id = ? AND expires_at < ?`, userId, new Date(now).toISOString());
  run(
    `DELETE FROM sessions WHERE user_id = ? AND token_hash NOT IN (
       SELECT token_hash FROM sessions WHERE user_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?
     )`,
    userId,
    userId,
    keep,
  );
}

export async function applySessionCookie(token: string) {
  const store = await cookies();
  store.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: env.isProduction,
    path: "/",
    maxAge: env.sessionDays * 86_400,
  });
}

export async function clearSessionCookie() {
  const store = await cookies();
  store.set(SESSION_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
}

/**
 * Verwirft die Sitzung des aktuellen Cookies, bevor eine neue ausgestellt wird.
 * Verhindert, dass wiederholte Anmeldeversuche (auch mit falschem MFA-Code)
 * beliebig viele gültige Sitzungszeilen hinterlassen.
 */
export async function discardCurrentSession() {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!token) return;
  run(`DELETE FROM sessions WHERE token_hash = ?`, sha256(token));
}

async function readActor(): Promise<SessionUser | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!token) return null;

  const row = get<SessionRow>(
    `SELECT s.token_hash, s.expires_at, s.mfa_ok, s.auth_version, u.credential_version,
            u.id AS user_id, u.email, u.display_name,
            u.role, u.email_verified, u.locale, u.created_at, u.disabled_at,
            m.secret AS mfa_secret, m.confirmed_at AS mfa_confirmed
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     LEFT JOIN mfa_secrets m ON m.user_id = u.id
     WHERE s.token_hash = ?`,
    sha256(token),
  );
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    run(`DELETE FROM sessions WHERE token_hash = ?`, row.token_hash);
    return null;
  }
  if (row.disabled_at) return null;
  // Ein Rollen-, Faktor- oder Passwortwechsel erhöht die Kontoversion; ältere
  // Sitzungen gelten dann nicht mehr, selbst wenn ihre Zeile noch existiert.
  if (Number(row.auth_version ?? 0) !== Number(row.credential_version ?? 0)) {
    run(`DELETE FROM sessions WHERE token_hash = ?`, row.token_hash);
    return null;
  }

  return {
    id: row.user_id,
    email: row.email,
    displayName: row.display_name,
    role: (row.role as Role) ?? "customer",
    emailVerified: Boolean(row.email_verified),
    locale: row.locale || "de",
    mfaOk: Boolean(row.mfa_ok),
    createdAt: row.created_at,
    mfaEnrolled: Boolean(row.mfa_confirmed),
  };
}

/**
 * Vollzugriff auf Kontodaten. Unvollständige Sitzungen (zweiter Faktor
 * ausstehend) werden hier bewusst abgelehnt.
 */
export async function getSessionUser(): Promise<SessionUser | null> {
  const user = await readActor();
  if (!user || isMfaPending(user)) return null;
  return user;
}

/**
 * Nur für die MFA-Schritte, die Anmeldeseite und die Sitzungsverwaltung.
 * Jeder andere Aufrufer muss `getSessionUser` / `requireUser` verwenden.
 */
export async function getSessionActor(): Promise<SessionUser | null> {
  return readActor();
}

/**
 * Eine Sitzung, die nur bis zur zweiten Faktorprüfung reicht. Sie darf weder
 * das Dashboard noch Kontodaten oder Geräte erreichen – ausschließlich den
 * MFA-Schritt. Die Prüfung hängt nur am Sitzungszustand, nicht an der Rolle:
 * ein nachträglicher Rollenwechsel macht eine ausstehende Sitzung nicht gültig.
 */
export function isMfaPending(user: SessionUser) {
  return !user.mfaOk;
}

/** Wie `getSessionUser`, lehnt aber unvollständig authentifizierte Sitzungen ab. */
export async function getFullyAuthenticatedUser(): Promise<SessionUser | null> {
  return getSessionUser();
}

export async function touchSession() {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!token) return;
  run(`UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?`, nowIso(), sha256(token));
}

export async function currentSessionTokenHash(): Promise<string | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  return token ? sha256(token) : null;
}

export async function markSessionMfaVerified() {
  const hash = await currentSessionTokenHash();
  if (hash) run(`UPDATE sessions SET mfa_ok = 1 WHERE token_hash = ?`, hash);
}

export async function destroySession() {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (token) run(`DELETE FROM sessions WHERE token_hash = ?`, sha256(token));
  await clearSessionCookie();
}

export function invalidateUserSessions(userId: string, exceptTokenHash?: string) {
  if (exceptTokenHash) {
    run(`DELETE FROM sessions WHERE user_id = ? AND token_hash != ?`, userId, exceptTokenHash);
  } else {
    run(`DELETE FROM sessions WHERE user_id = ?`, userId);
  }
}

/**
 * Ein fehlender Sitzungszustand hat zwei Ursachen: Es hat sich niemand
 * angemeldet, oder die Sitzung ist abgelaufen bzw. wurde beendet. Der
 * Unterschied gehört in die Adresse – sonst landet die Person ohne Erklärung
 * auf der Anmeldeseite und hält den Rauswurf für einen Fehler.
 */
async function loginUrl(nextPath: string) {
  const store = await cookies();
  const params = new URLSearchParams({ next: nextPath });
  if (store.get(SESSION_COOKIE)?.value) params.set("expired", "1");
  return `/login?${params.toString()}`;
}

export async function requireUser(nextPath = "/dashboard"): Promise<SessionUser> {
  const user = await getSessionActor();
  if (!user) redirect(await loginUrl(nextPath));
  if (isMfaPending(user)) redirect("/admin/login?step=mfa");
  return user;
}

/**
 * Für Routen und Server Actions, die ohne die zweite Faktorprüfung nicht
 * laufen dürfen. Semantisch identisch zu `requireUser`, nur explizit benannt.
 */
export async function requireFullyAuthenticated(nextPath = "/dashboard"): Promise<SessionUser> {
  return requireUser(nextPath);
}

const STAFF_ROLES: Role[] = ["support", "admin"];

export function isStaff(role: Role) {
  return STAFF_ROLES.includes(role);
}

export async function requireStaff(nextPath = "/admin"): Promise<SessionUser> {
  const user = await getSessionActor();
  if (!user) redirect(await loginUrl(nextPath));
  // Ausstehende Sitzungen werden vor jeder Rollenprüfung abgewiesen.
  if (isMfaPending(user)) redirect("/admin/login?step=mfa");
  if (!isStaff(user.role)) redirect("/dashboard?error=forbidden");
  if (!user.mfaEnrolled) redirect("/admin/mfa");
  return user;
}

export async function requireAdmin(nextPath = "/admin"): Promise<SessionUser> {
  const user = await requireStaff(nextPath);
  if (user.role !== "admin") redirect("/admin?error=forbidden");
  return user;
}
