/**
 * Outbound channel selection for workflow replies.
 *
 * A workflow's webhook URL is shared by every channel a tenant points at it, so
 * several numbers can feed the same workflow. The message that triggered the
 * flow therefore carries the id of the channel that received it, and replies
 * must go back out on that same number — a customer must never receive a reply
 * from a number they never messaged.
 *
 * Only when the inbound channel is unknown (sandbox/test runs, or legacy
 * payloads with no `channel_id`) do we fall back to the tenant's first active,
 * authorized channel, which is the pre-existing behaviour.
 */

/** The subset of a `channels` row this decision depends on. */
export type SendChannelLike = {
  id: number;
  status?: string | null;
  authStatus?: string | null;
  whapiChannelToken?: string | null;
  waiaConnectionId?: string | null;
};

/** A channel can send when it has credentials for some provider. */
export function isSendableChannel(channel: SendChannelLike | null | undefined): boolean {
  if (!channel) return false;
  return !!(channel.whapiChannelToken || channel.waiaConnectionId);
}

/**
 * Pick the channel that should deliver a workflow reply.
 *
 * 1. The channel that received the inbound message, when it is known and still
 *    has credentials (it may have been disconnected between delivery and reply).
 * 2. Otherwise the first ACTIVE + AUTHORIZED channel with credentials.
 */
export function pickSendChannel<T extends SendChannelLike>(
  channels: readonly T[],
  preferredChannelId?: number | null
): T | undefined {
  if (preferredChannelId != null) {
    const preferred = channels.find(
      (channel) => channel.id === preferredChannelId && isSendableChannel(channel)
    );
    if (preferred) return preferred;
  }

  return channels.find(
    (channel) =>
      channel.status === "ACTIVE" &&
      channel.authStatus === "AUTHORIZED" &&
      isSendableChannel(channel)
  );
}
