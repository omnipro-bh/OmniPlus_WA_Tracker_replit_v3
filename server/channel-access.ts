import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "./db";
import { channels, departments, users } from "@shared/schema";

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
