/**
 * Re-exports for API route handlers. Keeping cookie writes in one place makes
 * it obvious which helpers may only be used from Route Handlers / Server Actions.
 */
export {
  activateSessionGuarded,
  applySessionCookie,
  clearSessionCookie,
  createSession,
  createSessionGuarded,
  currentSessionTokenHash,
  discardCurrentSession,
  getFullyAuthenticatedUser,
  getSessionActor,
  getSessionUser,
  invalidateUserSessions,
  isMfaPending,
  markSessionMfaVerified,
  pruneUserSessions,
  readCredentialSnapshot,
  SESSION_COOKIE,
  StaleCredentialError,
} from "./session";
export { get } from "./db";
