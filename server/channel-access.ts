import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "./db";
import { branches, channels, chatContacts, departments, users } from "@shared/schema";

/**
 * Resolve the channel ids a signed-in agent may access, or `null` when the user
 * is unrestricted (owner, or no `channelIds` set).
 *
 * `users.channelIds` is a JSON array of integers; `null` and `[]` both mean
 * "all channels". Returns a non-empty array only when access is actually
 * restricted.
 */
export async function resolveAllowedChannelIds(userId: number): Promise<number[] | null> {
  const [row] = await db
    .select({ channelIds: users.channelIds })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  const raw = row?.channelIds;
  if (!Array.isArray(raw) || raw.length === 0) return null;

  const ids = raw.map((value) => Number(value)).filter((n) => Number.isInteger(n) && n > 0);
  return ids.length > 0 ? ids : null;
}

/**
 * Return the filtered allow-list when one or more stored entries should be
 * removed, or `undefined` when nothing changes. `null`, `[]` and malformed
 * non-array values are left alone because `null`/`[]` mean "all channels".
 */
function filterChannelAllowList(
  raw: unknown,
  keep: (id: number) => boolean
): number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const remaining: number[] = [];
  let changed = false;
  for (const value of raw) {
    const id =
      typeof value === "number"
        ? value
        : typeof value === "string" && /^\d+$/.test(value.trim())
          ? Number(value.trim())
          : NaN;
    if (!Number.isInteger(id) || id <= 0 || !keep(id)) {
      changed = true;
      continue;
    }
    if (!remaining.includes(id)) remaining.push(id);
    else changed = true;
  }
  return changed ? remaining : undefined;
}

/** Pure helper: drop a single channel id from an agent's allow-list. */
export function removeChannelIdFromAllowList(
  raw: unknown,
  channelId: number
): number[] | undefined {
  return filterChannelAllowList(raw, (id) => id !== channelId);
}

/** Pure helper: keep only ids that are still assignable to agents. */
export function filterAssignableChannelIds(
  raw: unknown,
  assignableIds: Set<number> | Iterable<number>
): number[] | undefined {
  const allowed = assignableIds instanceof Set ? assignableIds : new Set(assignableIds);
  return filterChannelAllowList(raw, (id) => allowed.has(id));
}

/**
 * Remove a channel id from every agent's `channelIds` allow-list for one
 * tenant. Called when a channel is deleted or becomes unassignable (paused,
 * logged out, unauthorized). Returns the number of agent rows updated.
 */
export async function pruneChannelFromAgents(
  ownerId: number,
  channelId: number
): Promise<number> {
  const rows = await db
    .select({ id: users.id, channelIds: users.channelIds })
    .from(users)
    .where(eq(users.parentUserId, ownerId));

  let updated = 0;
  for (const row of rows) {
    const next = removeChannelIdFromAllowList(row.channelIds, channelId);
    if (next === undefined) continue;
    await db
      .update(users)
      .set({ channelIds: next, updatedAt: new Date() })
      .where(eq(users.id, row.id));
    updated++;
  }
  return updated;
}

/**
 * One-time/lazy cleanup for older rows: strip channel ids from every agent of
 * the tenant when the channel no longer exists or is not currently assignable
 * (must be ACTIVE + AUTHORIZED). Returns the number of agent rows updated.
 */
export async function pruneStaleChannelIdsForAgents(ownerId: number): Promise<number> {
  const assignableRows = await db
    .select({ id: channels.id })
    .from(channels)
    .where(
      and(
        eq(channels.userId, ownerId),
        eq(channels.status, "ACTIVE"),
        eq(channels.authStatus, "AUTHORIZED")
      )
    );
  const assignableIds = new Set(assignableRows.map((row) => row.id));

  const rows = await db
    .select({ id: users.id, channelIds: users.channelIds })
    .from(users)
    .where(eq(users.parentUserId, ownerId));

  let updated = 0;
  for (const row of rows) {
    const next = filterAssignableChannelIds(row.channelIds, assignableIds);
    if (next === undefined) continue;
    await db
      .update(users)
      .set({ channelIds: next, updatedAt: new Date() })
      .where(eq(users.id, row.id));
    updated++;
  }
  return updated;
}

/** A channel can be used as a scope/allow-list only while ACTIVE + AUTHORIZED. */
export function isAssignableChannel(
  channel: { status?: string | null; authStatus?: string | null } | null | undefined
): boolean {
  return !!channel && channel.status === "ACTIVE" && channel.authStatus === "AUTHORIZED";
}

export type InboundChannelState = {
  status?: string | null;
  authStatus?: string | null;
  expiresAt?: Date | string | null;
  stopped?: boolean | null;
  whapiStatus?: string | null;
};

/**
 * Why an inbound webhook channel should not ingest messages / push, or `null`
 * when it is active. A channel is active only while ACTIVE + AUTHORIZED, not
 * stopped, and not past its expiry timestamp. Shared by the Inbox and workflow
 * webhook handlers so both fail closed for the same channel states.
 */
export function inboundChannelInactiveReason(
  channel: InboundChannelState | null | undefined,
  now: Date = new Date()
): string | null {
  if (!channel) return "missing";
  if (channel.status !== "ACTIVE") return "not_active";
  if (channel.authStatus !== "AUTHORIZED") return "not_authorized";
  if (channel.stopped === true) return "stopped";
  if (String(channel.whapiStatus ?? "").trim().toLowerCase() === "stopped") return "stopped";
  if (channel.expiresAt != null) {
    const expiresAt =
      channel.expiresAt instanceof Date
        ? channel.expiresAt
        : new Date(channel.expiresAt);
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) {
      return "expired";
    }
  }
  return null;
}

/** True when an inbound webhook channel is active and allowed to store/push. */
export function isInboundChannelActive(
  channel: InboundChannelState | null | undefined,
  now: Date = new Date()
): boolean {
  return inboundChannelInactiveReason(channel, now) === null;
}

/** Pure helper: department ids whose stored channel is not in the assignable set. */
export function filterStaleDepartmentIds(
  rows: Array<{ id: number; channelId: number | null | undefined }>,
  assignableIds: Set<number> | Iterable<number>
): number[] {
  const allowed = assignableIds instanceof Set ? assignableIds : new Set(assignableIds);
  return rows
    .filter((row) => row.channelId != null && !allowed.has(row.channelId))
    .map((row) => row.id);
}

/** Pure helper: branch ids whose stored channel is not in the assignable set. */
export function filterStaleBranchIds(
  rows: Array<{ id: number; channelId: number | null | undefined }>,
  assignableIds: Set<number> | Iterable<number>
): number[] {
  const allowed = assignableIds instanceof Set ? assignableIds : new Set(assignableIds);
  return rows
    .filter((row) => row.channelId != null && !allowed.has(row.channelId))
    .map((row) => row.id);
}

/**
 * Clear a deleted/unassignable channel from every department of one tenant.
 * `channelId = null` means "All channels". Returns the number of rows updated.
 */
export async function clearDepartmentChannel(
  ownerId: number,
  channelId: number
): Promise<number> {
  const rows = await db
    .update(departments)
    .set({ channelId: null, updatedAt: new Date() })
    .where(and(eq(departments.userId, ownerId), eq(departments.channelId, channelId)))
    .returning({ id: departments.id });
  return rows.length;
}

/**
 * Clear a deleted/unassignable channel from every branch of one tenant.
 * `channelId = null` means "All channels". Returns the number of rows updated.
 */
export async function clearBranchChannel(
  ownerId: number,
  channelId: number
): Promise<number> {
  const rows = await db
    .update(branches)
    .set({ channelId: null, updatedAt: new Date() })
    .where(and(eq(branches.userId, ownerId), eq(branches.channelId, channelId)))
    .returning({ id: branches.id });
  return rows.length;
}

/**
 * Clear routed branches from chats on a deleted/unassignable channel so no
 * conversation keeps a branch scope that may now be invalid.
 */
export async function clearChatContactBranch(
  ownerId: number,
  channelId: number
): Promise<number> {
  const rows = await db
    .update(chatContacts)
    .set({ branchId: null, updatedAt: new Date() })
    .where(
      and(
        eq(chatContacts.userId, ownerId),
        eq(chatContacts.channelId, channelId),
        isNotNull(chatContacts.branchId)
      )
    )
    .returning({ id: chatContacts.id });
  return rows.length;
}

/**
 * One-time/lazy cleanup for departments: any department pointing at a missing,
 * foreign, paused or unauthorized channel is reset to "All channels".
 * Returns the number of rows updated.
 */
export async function pruneStaleDepartmentChannels(ownerId: number): Promise<number> {
  const assignableRows = await db
    .select({ id: channels.id })
    .from(channels)
    .where(
      and(
        eq(channels.userId, ownerId),
        eq(channels.status, "ACTIVE"),
        eq(channels.authStatus, "AUTHORIZED")
      )
    );
  const assignableIds = new Set(assignableRows.map((row) => row.id));

  const rows = await db
    .select({ id: departments.id, channelId: departments.channelId })
    .from(departments)
    .where(and(eq(departments.userId, ownerId), isNotNull(departments.channelId)));
  const staleIds = filterStaleDepartmentIds(rows, assignableIds);
  if (staleIds.length === 0) return 0;

  let updated = 0;
  for (const id of staleIds) {
    const result = await db
      .update(departments)
      .set({ channelId: null, updatedAt: new Date() })
      .where(and(eq(departments.id, id), eq(departments.userId, ownerId)))
      .returning({ id: departments.id });
    updated += result.length;
  }
  return updated;
}

/**
 * One-time/lazy cleanup for branches: any branch pointing at a missing,
 * foreign, paused or unauthorized channel is reset to "All channels" and
 * chats on that channel lose their branch assignment. Returns branches updated.
 */
export async function pruneStaleBranchChannels(ownerId: number): Promise<number> {
  const assignableRows = await db
    .select({ id: channels.id })
    .from(channels)
    .where(
      and(
        eq(channels.userId, ownerId),
        eq(channels.status, "ACTIVE"),
        eq(channels.authStatus, "AUTHORIZED")
      )
    );
  const assignableIds = new Set(assignableRows.map((row) => row.id));

  const rows = await db
    .select({ id: branches.id, channelId: branches.channelId })
    .from(branches)
    .where(and(eq(branches.userId, ownerId), isNotNull(branches.channelId)));
  const staleIds = filterStaleBranchIds(rows, assignableIds);
  if (staleIds.length === 0) return 0;
  const staleIdSet = new Set(staleIds);

  let updated = 0;
  const staleChannelIds = new Set<number>();
  for (const row of rows) {
    if (!staleIdSet.has(row.id)) continue;
    const result = await db
      .update(branches)
      .set({ channelId: null, updatedAt: new Date() })
      .where(and(eq(branches.id, row.id), eq(branches.userId, ownerId)))
      .returning({ id: branches.id });
    updated += result.length;
    if (row.channelId != null) staleChannelIds.add(row.channelId);
  }
  for (const channelId of Array.from(staleChannelIds)) {
    await clearChatContactBranch(ownerId, channelId);
  }
  return updated;
}
