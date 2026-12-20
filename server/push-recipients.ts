/**
 * Pure recipient-selection rules for channel-scoped web push.
 *
 * Kept free of DB imports so the targeting rules can be unit-tested without a
 * database connection.
 */
export type PushRecipientCandidate = {
  id: number;
  status?: string | null;
  channelIds?: unknown;
};

/**
 * Channel access for a push recipient. Owners are always included by
 * `selectPushRecipients`; agents with `null`/`[]` `channelIds` have access to
 * every channel, otherwise the channel id must be listed.
 */
export function isChannelRecipient(channelIds: unknown, channelId?: number | null): boolean {
  if (channelId == null) return true;
  if (!Array.isArray(channelIds) || channelIds.length === 0) return true;
  return channelIds.some((value) => Number(value) === channelId);
}

/**
 * Pick the users on a tenant account that should receive a push for a
 * channel: the owner, plus active agents whose `channelIds` allow the channel.
 */
export function selectPushRecipients(
  candidates: PushRecipientCandidate[],
  tenantUserId: number,
  channelId?: number | null
): number[] {
  return candidates
    .filter((candidate) => {
      if (candidate.id === tenantUserId) return true;
      if (candidate.status !== "active" && candidate.status !== "expired") return false;
      return isChannelRecipient(candidate.channelIds, channelId);
    })
    .map((candidate) => candidate.id);
}
