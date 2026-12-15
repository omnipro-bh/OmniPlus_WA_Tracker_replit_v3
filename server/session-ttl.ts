/**
 * Login session lifetimes.
 *
 * A "Remember me" login keeps the user signed in for 30 days; without it the
 * session lasts a single day. The JWT and the cookie must always agree, so both
 * lengths come from this one module: `generateToken` uses `tokenLifetime()` and
 * the login route sets `maxAge` from `sessionCookieMaxAgeMs()`.
 *
 * The register and impersonation flows pass no `rememberMe` at all and keep the
 * original 7-day session.
 */

/** Session lengths in milliseconds. */
export const SESSION_COOKIE_MAX_AGE = {
  remembered: 30 * 24 * 60 * 60 * 1000,
  short: 24 * 60 * 60 * 1000,
  standard: 7 * 24 * 60 * 60 * 1000,
} as const;

/** The JWT lifetime for a "Remember me" choice. */
export function tokenLifetime(rememberMe?: boolean): "30d" | "1d" | "7d" {
  if (rememberMe === true) return "30d";
  if (rememberMe === false) return "1d";
  return "7d";
}

/** The cookie lifetime that matches `tokenLifetime()`. */
export function sessionCookieMaxAgeMs(rememberMe?: boolean): number {
  if (rememberMe === true) return SESSION_COOKIE_MAX_AGE.remembered;
  if (rememberMe === false) return SESSION_COOKIE_MAX_AGE.short;
  return SESSION_COOKIE_MAX_AGE.standard;
}
