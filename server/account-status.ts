/**
 * Account-status rules, shared by the authenticated API, the login endpoint and
 * the background workers.
 *
 * A sub-agent (`users.parent_user_id` set) owns nothing: no subscription, no
 * plan, no channels. It borrows the owner's entire account through
 * `effectiveUserId()`. Suspending the owner must therefore suspend every agent
 * under it — checking only the user's own row leaves a suspended tenant with a
 * working login.
 *
 * Pure on purpose: `server/account-guard.ts` holds the database lookups, so the
 * decision itself stays unit-testable without a `DATABASE_URL`.
 */

/** Statuses that make an account unusable, on the account itself or on its owner. */
export function isBlockingStatus(status: string | null | undefined): boolean {
  return status === "banned" || status === "suspended";
}

/** The fields this module needs; `User` satisfies it. */
export interface AccountStatusSubject {
  status?: string | null;
  parentUserId?: number | null;
}

export type AccountBlock = "self" | "owner" | null;

/**
 * Why a user may not use the app right now.
 *
 * - `"self"` — the user's own row is banned or suspended.
 * - `"owner"` — the user is an agent and the account it belongs to is banned,
 *   suspended or gone (an orphaned agent has no plan and no data to work on, so
 *   it fails closed).
 * - `null` — the account is usable.
 *
 * `owner` is the parent row for an agent; pass `null` when it could not be
 * loaded. It is ignored for top-level accounts.
 */
export function accountBlockReason(
  user: AccountStatusSubject,
  owner: AccountStatusSubject | null
): AccountBlock {
  if (isBlockingStatus(user.status)) return "self";
  if (user.parentUserId == null) return null;
  if (!owner) return "owner";
  return isBlockingStatus(owner.status) ? "owner" : null;
}
