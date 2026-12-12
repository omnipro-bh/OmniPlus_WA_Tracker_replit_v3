import { eq } from "drizzle-orm";
import { db } from "./db";
import { users } from "@shared/schema";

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
