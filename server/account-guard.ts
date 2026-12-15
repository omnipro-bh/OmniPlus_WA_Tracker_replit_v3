/**
 * Database-backed account-status checks.
 *
 * Thin I/O layer over `server/account-status.ts`: the API middleware, the login
 * endpoint, the Inbox webhook and the sync job all ask the same question ("is
 * this account allowed to work right now?") and must all get the same answer.
 */
import { eq, or, sql } from "drizzle-orm";
import { users } from "@shared/schema";
import { db } from "./db";
import { storage } from "./storage";
import { accountBlockReason, isBlockingStatus, type AccountBlock } from "./account-status";

export type { AccountBlock } from "./account-status";

/**
 * Why this user cannot use the app, corporate suspension included.
 *
 * The owner row is fetched only for sub-agents, so a top-level account still
 * costs the single lookup it cost before.
 */
export async function resolveAccountBlock(user: {
  status?: string | null;
  parentUserId?: number | null;
}): Promise<AccountBlock> {
  if (isBlockingStatus(user.status)) return "self";
  if (user.parentUserId == null) return null;
  const owner = await storage.getUser(user.parentUserId);
  return accountBlockReason(user, owner ?? null);
}

/**
 * Tenant-level twin, for background work that only knows the account that owns
 * the channel (sync job, inbound webhooks). A missing account counts as
 * suspended: there is nothing left to work for, and failing closed is the safe
 * direction for a job that writes rows and calls the provider.
 *
 * `tenantUserId` is the owner id stored on the channel. If a channel is ever
 * owned by an agent, its owner is still resolved through `resolveAccountBlock`.
 */
export async function isTenantBlocked(tenantUserId: number): Promise<boolean> {
  const user = await storage.getUser(tenantUserId);
  if (!user) return true;
  return (await resolveAccountBlock(user)) !== null;
}

/**
 * Invalidate every session on an account: the owner's own token and each
 * sub-agent's.
 *
 * Suspension is already enforced on every request, but bumping
 * `sessionVersion` makes the issued tokens themselves unusable. That is the
 * backstop: a suspended account cannot keep a live session through a code path
 * that forgot the owner check (and the agent's browser is logged out on its
 * next request instead of retrying silently).
 */
export async function revokeAccountSessions(ownerUserId: number): Promise<number> {
  const rows = await db
    .update(users)
    .set({ sessionVersion: sql`${users.sessionVersion} + 1` })
    .where(or(eq(users.id, ownerUserId), eq(users.parentUserId, ownerUserId)))
    .returning({ id: users.id });
  return rows.length;
}
