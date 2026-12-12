import type { Express, Response } from "express";
import fs from "fs";
import crypto from "crypto";
import { and, desc, eq, inArray, lt } from "drizzle-orm";
import { db } from "./db";
import { channelPosts, channels, newsletters } from "@shared/schema";
import { effectiveUserId, requireAuth, type AuthRequest } from "./auth";
import { neutralSyncError } from "./inbox-sync";
import { resolveNewsletterAccess } from "./plan-access";
import { UPLOADS_URL_PREFIX, resolveUploadPath } from "./uploads";
import {
  isSamePollOption,
  isTrackingPremiumError,
  newsletterAddress,
  normalizeNewsletterPollPatch,
  normalizeNewsletterPost,
  parseNewsletterPostRequest,
  pollVoterId,
  type NewsletterPollResults,
} from "./newsletter-helpers";
import {
  createWhapiNewsletter,
  deleteWhapiMessage,
  getWhapiNewsletter,
  getWhapiNewsletterMessages,
  listWhapiNewsletters,
  markWhapiPostPaidPartnership,
  sendLinkPreviewMessage,
  sendMediaMessage,
  sendPollMessage,
  sendTextMessage,
  trackWhapiNewsletter,
  updateWhapiNewsletter,
  type WhapiNewsletter,
} from "./whapi";

/**
 * WhatsApp Channels (newsletters).
 *
 * Plan-gated: every route here answers 403 unless `plans.newsletterAccess` is
 * on for the tenant's active subscription. Posts are broadcast-only, so the
 * composer validates hard before anything reaches the gateway.
 *
 * The webhook side (`ingestNewsletterPayload`) is called from
 * `processWhapiInboxPayload` before `@newsletter` chats are dropped by the 1:1
 * parser, and it never throws: a malformed post must not break the rest of the
 * webhook batch.
 */

const DEFAULT_POST_PAGE = 50;
const MAX_POST_PAGE = 100;
/** Generous ceiling for a channel post attachment (WhatsApp allows 16MB video). */
const MAX_POST_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_CHANNEL_NAME = 100;
const MAX_CHANNEL_DESCRIPTION = 512;
/**
 * Shown instead of forwarding the gateway's plan error. Poll tracking is a paid
 * gateway feature; the wording names no provider.
 */
const TRACKING_PREMIUM_MESSAGE =
  "Poll tracking requires a premium WhatsApp API plan. Upgrade to see who voted.";

const MIME_EXTENSION: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "video/quicktime": "mov",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "application/octet-stream": "bin",
};

function appOrigin(): string {
  return (process.env.APP_ORIGIN || "https://wt.omniplus-bh.com").replace(/\/+$/, "");
}

/** Absolute URL for a stored `/uploads/...` path (WHAPI fetches media by URL). */
function absoluteMediaUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  return `${appOrigin()}${url.startsWith("/") ? "" : "/"}${url}`;
}

/**
 * Persist a composer attachment (base64 data URL) under the uploads root and
 * return its public `/uploads/...` path. Public URLs are passed through
 * unchanged so a user can attach media already hosted elsewhere.
 */
function storePostMedia(media: string): { stored: string | null; error?: string } {
  if (/^https?:\/\//i.test(media)) return { stored: media };

  const match = /^data:([^;,]+);base64,(.+)$/i.exec(media);
  if (!match) return { stored: null, error: "Attachment must be a data URL or a public URL" };

  const [, mimeType, base64] = match;
  let buffer: Buffer;
  try {
    buffer = Buffer.from(base64, "base64");
  } catch {
    return { stored: null, error: "Attachment could not be decoded" };
  }
  if (buffer.length === 0) return { stored: null, error: "Attachment is empty" };
  if (buffer.length > MAX_POST_MEDIA_BYTES) {
    return { stored: null, error: "Attachment is too large (max 20 MB)" };
  }

  const extension = MIME_EXTENSION[mimeType.toLowerCase()] ?? "bin";
  const fileName = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${extension}`;
  const dir = resolveUploadPath("newsletters");
  const filePath = resolveUploadPath("newsletters", fileName);
  if (!dir || !filePath) return { stored: null, error: "Attachment path is invalid" };

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, buffer);
  } catch (error: any) {
    console.error("[Newsletters] Could not store attachment:", error?.message || error);
    return { stored: null, error: "Attachment could not be saved" };
  }

  return { stored: `${UPLOADS_URL_PREFIX}/newsletters/${fileName}` };
}

/* -------------------------------------------------------------------------- */
/* Webhook ingestion (called from server/inbox.ts)                             */
/* -------------------------------------------------------------------------- */

/**
 * Find or create the local newsletter row for an inbound channel address.
 *
 * Deduplication is per tenant, not per device: the same WhatsApp channel
 * followed by two QR channels is still one channel. Scoping the lookup to
 * `channelId` used to insert a second row — named after its id, because the
 * webhook payload carried no `chat_name` — whenever the post arrived on another
 * device than the one that synced the channel. An existing row is reused as-is:
 * its `channelId` is the account we send through, so it is never overwritten.
 */
async function ensureNewsletterForPost(
  channel: { id: number; userId: number },
  address: string,
  chatName?: string | null
) {
  const [existing] = await db
    .select()
    .from(newsletters)
    .where(
      and(
        eq(newsletters.userId, channel.userId),
        eq(newsletters.whapiNewsletterId, address)
      )
    )
    .limit(1);
  if (existing) return existing;

  const [created] = await db
    .insert(newsletters)
    .values({
      userId: channel.userId,
      channelId: channel.id,
      whapiNewsletterId: address,
      // The address is only a placeholder; the next sync replaces it with the
      // channel's real name.
      name: String(chatName ?? "").trim() || address,
    })
    .onConflictDoNothing({
      target: [newsletters.userId, newsletters.whapiNewsletterId],
    })
    .returning();
  if (created) return created;

  // Lost a race with a parallel webhook: read the row the winner inserted.
  const [raced] = await db
    .select()
    .from(newsletters)
    .where(
      and(
        eq(newsletters.userId, channel.userId),
        eq(newsletters.whapiNewsletterId, address)
      )
    )
    .limit(1);
  return raced;
}

/**
 * Store `messages.post` entries whose chat is a channel.
 * Returns the number of posts newly inserted.
 */
export async function ingestNewsletterPayload(
  channel: { id: number; userId: number },
  messages: any[]
): Promise<number> {
  let stored = 0;

  for (const message of messages) {
    const address = newsletterAddress(message?.chat_id);
    if (!address) continue;

    const row = normalizeNewsletterPost(message);
    if (!row) continue;

    const newsletter = await ensureNewsletterForPost(channel, address, message?.chat_name);
    if (!newsletter) continue;

    const inserted = await db
      .insert(channelPosts)
      .values({
        userId: newsletter.userId,
        newsletterId: newsletter.id,
        providerMessageId: row.providerMessageId,
        content: row.content,
        messageType: row.messageType,
        mediaType: row.mediaType,
        mediaUrl: row.mediaUrl,
        pollResults: row.pollResults,
        isPaidPartnership: row.isPaidPartnership,
        fromMe: row.fromMe,
        createdAt: row.createdAt,
      })
      // Retried deliveries are ignored by the (newsletter, provider id) index.
      .onConflictDoNothing({
        target: [channelPosts.newsletterId, channelPosts.providerMessageId],
      })
      .returning({ id: channelPosts.id });

    if (inserted.length > 0) stored += 1;
  }

  return stored;
}

/** Channel shape the webhook delivers (the token is needed for history reads). */
type IngestChannel = {
  id: number;
  userId: number;
  whapiChannelToken?: string | null;
};

/** Minimum gap between two gateway history reads for the same channel. */
const HISTORY_REFRESH_INTERVAL_MS = 15_000;
/** Do not retry a failing gateway read on every page load. */
const HISTORY_FAILURE_COOLDOWN_MS = 60_000;
const historyRefreshedAt = new Map<number, number>();
const historyFailedAt = new Map<number, number>();

/**
 * Rate limiter for history reads: a vote burst arrives once per configured
 * webhook, so the first callback refreshes and the rest ride along. A read that
 * just failed (expired subscription, gateway error) is not retried immediately.
 */
function historyRefreshDue(newsletterId: number, force = false): boolean {
  const failedAt = historyFailedAt.get(newsletterId) ?? 0;
  if (Date.now() - failedAt < HISTORY_FAILURE_COOLDOWN_MS) return false;

  const last = historyRefreshedAt.get(newsletterId) ?? 0;
  if (!force && Date.now() - last < HISTORY_REFRESH_INTERVAL_MS) return false;
  historyRefreshedAt.set(newsletterId, Date.now());
  return true;
}

/** Remember a failed read so the next page load does not wait on it again. */
function historyRefreshFailed(newsletterId: number) {
  historyFailedAt.set(newsletterId, Date.now());
}

/**
 * Pull a channel's post history from the gateway and persist it.
 *
 * This is the authoritative source for poll counts: `GET /newsletters/{id}/
 * messages` returns the live `poll.total`/`results` for every poll, including
 * votes that were cast before the channel was tracked. Missing posts are
 * inserted, existing ones get their poll results and partnership label updated.
 */
async function syncPostsFromHistory(
  newsletter: NewsletterRow,
  channel: typeof channels.$inferSelect,
  limit = DEFAULT_POST_PAGE
): Promise<number> {
  if (!channel.whapiChannelToken) return 0;

  const remote = await getWhapiNewsletterMessages(
    channel.whapiChannelToken,
    newsletter.whapiNewsletterId,
    limit
  );

  let touched = 0;
  for (const message of remote) {
    const row = normalizeNewsletterPost(message);
    if (!row) continue;
    await db
      .insert(channelPosts)
      .values({
        userId: newsletter.userId,
        newsletterId: newsletter.id,
        providerMessageId: row.providerMessageId,
        content: row.content,
        messageType: row.messageType,
        mediaType: row.mediaType,
        mediaUrl: row.mediaUrl,
        pollResults: row.pollResults,
        isPaidPartnership: row.isPaidPartnership,
        fromMe: row.fromMe,
        createdAt: row.createdAt,
      })
      .onConflictDoUpdate({
        target: [channelPosts.newsletterId, channelPosts.providerMessageId],
        // A refresh may bring newer poll counts or the partnership label.
        set: {
          pollResults: row.pollResults,
          isPaidPartnership: row.isPaidPartnership,
        },
      });
    touched += 1;
  }
  return touched;
}

/** Channel + newsletter row by newsletter id, or null. */
async function newsletterWithChannel(
  newsletterId: number
): Promise<{ newsletter: NewsletterRow; channel: typeof channels.$inferSelect } | null> {
  const rows = await db
    .select({ newsletter: newsletters, channel: channels })
    .from(newsletters)
    .innerJoin(channels, eq(channels.id, newsletters.channelId))
    .where(eq(newsletters.id, newsletterId))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Apply a single vote to stored poll results.
 *
 * Counts move with the voter: the vote is removed from every option and added
 * to the chosen one(s), so the same patch delivered once per webhook cannot
 * inflate the total. Options whose voter list the gateway hides keep their
 * count and are adjusted by one instead of being reset to the visible list.
 */
function applyPollVote(
  current: NewsletterPollResults | null,
  voter: string | null,
  optionIds: string[]
): NewsletterPollResults | null {
  if (!current || !voter) return null;
  const voterId = pollVoterId(voter);
  if (!voterId) return null;

  const options = current.options.map((option) => {
    const hadVoter = option.voters.includes(voterId);
    const voters = option.voters.filter((entry) => entry !== voterId);
    const selected = optionIds.some((id) => isSamePollOption(option.id, id));
    if (selected) voters.push(voterId);

    const delta = (selected ? 1 : 0) - (hadVoter ? 1 : 0);
    return {
      ...option,
      voters,
      count: Math.max(0, option.count + delta),
    };
  });

  return {
    ...current,
    options,
    total: options.reduce((sum, option) => sum + option.count, 0),
  };
}

/**
 * Keep the ids and voter lists we learned earlier when a snapshot omits them,
 * and never let an out-of-order snapshot roll the counts back.
 */
function mergePollSnapshot(
  current: NewsletterPollResults | null,
  incoming: NewsletterPollResults
): NewsletterPollResults | null {
  if (!current) return incoming;
  const currentTotal = Number(current.total) || 0;
  if (incoming.total < currentTotal) return null;

  const options = incoming.options.map((option) => {
    const previous = current.options.find((entry) => entry.name === option.name);
    if (!previous) return option;
    return {
      ...option,
      id: option.id ?? previous.id,
      voters: option.voters.length > 0 ? option.voters : previous.voters,
    };
  });

  return { ...incoming, options };
}

/** True when two poll snapshots differ in a way worth writing. */
function pollResultsChanged(
  current: NewsletterPollResults | null,
  next: NewsletterPollResults
): boolean {
  if (!current) return true;
  return JSON.stringify(current) !== JSON.stringify(next);
}

/**
 * Apply `messages.patch` poll updates.
 *
 * A patch is either a poll snapshot (first vote, poll edit) or a single vote.
 * Snapshots are written straight to the matching post; votes are applied to the
 * stored results and also trigger a throttled history read, which is the only
 * way to learn who voted when the gateway hides voter lists.
 */
export async function applyNewsletterPollUpdates(
  channel: IngestChannel,
  updates: any[]
): Promise<number> {
  let applied = 0;
  const refresh = new Set<number>();

  for (const update of updates) {
    const patch = normalizeNewsletterPollPatch(update);
    if (!patch) continue;

    const address =
      newsletterAddress(update?.chat_id) ??
      newsletterAddress(update?.after_update?.chat_id) ??
      newsletterAddress(update?.trigger?.chat_id);

    // Scope by user (not device): a channel may be stored against either QR
    // account when both follow it. Tracking must be on for votes to arrive.
    const conditions = [
      eq(newsletters.userId, channel.userId),
      eq(newsletters.trackingEnabled, true),
    ];
    if (address) conditions.push(eq(newsletters.whapiNewsletterId, address));

    const targets = await db
      .select({ id: newsletters.id })
      .from(newsletters)
      .where(and(...conditions));
    if (targets.length === 0) continue;

    const [post] = await db
      .select()
      .from(channelPosts)
      .where(
        and(
          inArray(
            channelPosts.newsletterId,
            targets.map((target) => target.id)
          ),
          eq(channelPosts.providerMessageId, patch.providerMessageId)
        )
      )
      .limit(1);

    // A vote patch may describe a poll we have not stored yet; the history read
    // below inserts it with its current results.
    if (!post) {
      for (const target of targets) refresh.add(target.id);
      continue;
    }

    const next =
      patch.kind === "snapshot"
        ? mergePollSnapshot(post.pollResults as NewsletterPollResults | null, patch.pollResults)
        : applyPollVote(
            post.pollResults as NewsletterPollResults | null,
            patch.voter,
            patch.optionIds
          );

    if (next && pollResultsChanged(post.pollResults as NewsletterPollResults | null, next)) {
      await db
        .update(channelPosts)
        .set({ pollResults: next })
        .where(eq(channelPosts.id, post.id));
      applied += 1;
    }

    // Votes carry no counts of their own, and a vote we could not attribute
    // (voter hidden, poll not stored yet) needs the gateway's view anyway.
    if (patch.kind === "vote") {
      for (const target of targets) refresh.add(target.id);
    }
  }

  for (const newsletterId of Array.from(refresh)) {
    if (!historyRefreshDue(newsletterId)) continue;
    void (async () => {
      try {
        const loaded = await newsletterWithChannel(newsletterId);
        if (!loaded) return;
        // An expired subscription makes the gateway answer 404 for every call.
        if (loaded.channel.expiresAt && new Date(loaded.channel.expiresAt) <= new Date()) {
          return;
        }
        await syncPostsFromHistory(loaded.newsletter, loaded.channel);
      } catch (error: any) {
        historyRefreshFailed(newsletterId);
        console.warn(
          `[Newsletters] Poll refresh failed for ${newsletterId}:`,
          error?.message || error
        );
      }
    })();
  }

  return applied;
}

/**
 * Never let a slow gateway hold the post list open: a refresh that outlives the
 * window keeps running and lands in the database for the next load.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    (timer as any).unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        // Handled here so a late rejection never becomes unhandled.
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/* -------------------------------------------------------------------------- */
/* Channel metadata (share link, follower count, reactions)                    */
/* -------------------------------------------------------------------------- */

/** Channels are asked for their metadata at most this often. */
const NEWSLETTER_META_TTL_MS = 5 * 60_000;
const newsletterMetaCache = new Map<number, { at: number; data: ChannelMeta }>();

export type ChannelMeta = {
  available: boolean;
  inviteCode: string | null;
  inviteLink: string | null;
  subscriberCount: number | null;
  role: string | null;
  reactions: string | null;
};

const EMPTY_CHANNEL_META: ChannelMeta = {
  available: false,
  inviteCode: null,
  inviteLink: null,
  subscriberCount: null,
  role: null,
  reactions: null,
};

/** `0029Va…` -> `https://whatsapp.com/channel/0029Va…`. */
function channelShareLink(inviteCode: string | null): string | null {
  if (!inviteCode) return null;
  return `https://whatsapp.com/channel/${inviteCode}`;
}

function channelMetaFrom(remote: WhapiNewsletter | null): ChannelMeta {
  if (!remote) return { ...EMPTY_CHANNEL_META };
  return {
    available: true,
    inviteCode: remote.inviteCode,
    inviteLink: channelShareLink(remote.inviteCode),
    subscriberCount: Number.isFinite(remote.subscribers) ? remote.subscribers : null,
    role: remote.role,
    reactions: remote.reactions,
  };
}

/* -------------------------------------------------------------------------- */
/* HTTP routes                                                                */
/* -------------------------------------------------------------------------- */

type NewsletterRow = typeof newsletters.$inferSelect;

/** Newsletter owned by this tenant, plus its channel; null when not found. */
async function loadNewsletter(
  userId: number,
  id: number
): Promise<{ newsletter: NewsletterRow; channel: typeof channels.$inferSelect } | null> {
  const [newsletter] = await db
    .select()
    .from(newsletters)
    .where(and(eq(newsletters.id, id), eq(newsletters.userId, userId)))
    .limit(1);
  if (!newsletter) return null;

  const [channel] = await db
    .select()
    .from(channels)
    .where(eq(channels.id, newsletter.channelId))
    .limit(1);
  if (!channel) return null;
  return { newsletter, channel };
}

function channelSendError(channel: typeof channels.$inferSelect): string | null {
  if (channel.provider !== "whapi") {
    return "WhatsApp Channels need a QR-connected channel.";
  }
  if (!channel.whapiChannelToken) {
    return "This channel has no gateway token yet.";
  }
  if (channel.status !== "ACTIVE" || channel.authStatus !== "AUTHORIZED") {
    return "Channel must be active and authorized.";
  }
  if (channel.expiresAt && new Date(channel.expiresAt) <= new Date()) {
    return "Channel has expired. Extend it before posting.";
  }
  return null;
}

/**
 * The QR channel a new WhatsApp Channel would be created from: the oldest
 * usable one, or the first channel so its specific error can be reported.
 */
async function resolveOwnedChannel(
  userId: number
): Promise<typeof channels.$inferSelect | null> {
  const rows = await db
    .select()
    .from(channels)
    .where(and(eq(channels.userId, userId), eq(channels.provider, "whapi")))
    .orderBy(channels.id);
  if (rows.length === 0) return null;
  return rows.find((row) => channelSendError(row) === null) ?? rows[0];
}

/** Message id from a WHAPI send response (shape varies by endpoint). */
function sentMessageId(result: any): string | null {
  const id =
    result?.sent_message?.id ??
    result?.message?.id ??
    result?.id ??
    (Array.isArray(result?.messages) ? result.messages[0]?.id : null);
  const value = String(id ?? "").trim();
  return value || null;
}

function parseLimit(value: unknown, fallback: number, max: number): number {
  const parsed = parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

function serializePost(row: typeof channelPosts.$inferSelect) {
  return {
    id: row.id,
    newsletterId: row.newsletterId,
    providerMessageId: row.providerMessageId,
    content: row.content,
    messageType: row.messageType,
    mediaType: row.mediaType,
    mediaUrl: row.mediaUrl,
    pollResults: row.pollResults ?? null,
    isPaidPartnership: row.isPaidPartnership,
    fromMe: row.fromMe,
    createdAt: row.createdAt?.toISOString?.() ?? null,
  };
}

function serializeNewsletter(
  row: NewsletterRow,
  channelLabel?: string | null,
  trackingAvailable = true
) {
  return {
    id: row.id,
    channelId: row.channelId,
    channelLabel: channelLabel ?? null,
    whapiNewsletterId: row.whapiNewsletterId,
    name: row.name,
    description: row.description,
    subscriberCount: row.subscriberCount,
    trackingEnabled: row.trackingEnabled,
    // False when the gateway account's plan has no poll tracking (trial).
    trackingAvailable,
    createdAt: row.createdAt?.toISOString?.() ?? null,
  };
}

/** Pull the account's channels from the gateway and upsert them. */
async function syncNewsletters(userId: number): Promise<number> {
  const rows = await db
    .select()
    .from(channels)
    .where(and(eq(channels.userId, userId), eq(channels.provider, "whapi")));

  let synced = 0;

  for (const channel of rows) {
    if (!channel.whapiChannelToken) continue;
    if (channel.status !== "ACTIVE" || channel.authStatus !== "AUTHORIZED") continue;

    let remote;
    try {
      remote = await listWhapiNewsletters(channel.whapiChannelToken);
    } catch (error: any) {
      // A single unreachable channel must not blank the whole list.
      console.warn(
        `[Newsletters] Could not list channels for channel ${channel.id}:`,
        error?.message || error
      );
      continue;
    }

    for (const entry of remote) {
      const address = newsletterAddress(entry.id);
      if (!address) {
        // Never materialise a channel from a malformed id.
        console.warn(`[Newsletters] Ignoring channel with an invalid id: ${entry.id}`);
        continue;
      }

      await db
        .insert(newsletters)
        .values({
          userId,
          channelId: channel.id,
          whapiNewsletterId: address,
          name: entry.name,
          description: entry.description,
          subscriberCount: entry.subscribers,
        })
        .onConflictDoUpdate({
          // One row per tenant: a second device following the same channel
          // updates the existing row instead of inserting a duplicate.
          target: [newsletters.userId, newsletters.whapiNewsletterId],
          set: {
            // Sync only walks usable devices, so this is the account posts can
            // be sent through from now on.
            channelId: channel.id,
            name: entry.name,
            description: entry.description,
            subscriberCount: entry.subscribers,
            updatedAt: new Date(),
          },
        });
      synced += 1;
    }
  }

  return synced;
}

export function registerNewsletterRoutes(app: Express) {
  /** Plan gate for every newsletter route (403 when the plan lacks access). */
  const requireNewsletterAccess = async (req: AuthRequest, res: Response, next: () => void) => {
    try {
      const ownerId = effectiveUserId(req);
      if (!(await resolveNewsletterAccess(ownerId))) {
        return res.status(403).json({
          error: "Your plan does not include WhatsApp Channels.",
          code: "newsletter_access_required",
        });
      }
      next();
    } catch (error: any) {
      console.error("[Newsletters] Access check failed:", error?.message || error);
      res.status(500).json({ error: "Could not verify plan access" });
    }
  };

  app.get("/api/newsletters", requireAuth, requireNewsletterAccess, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);

      if (String(req.query.refresh ?? "") === "1") {
        await syncNewsletters(userId);
      }

      const rows = await db
        .select({
          newsletter: newsletters,
          channelLabel: channels.label,
          trackingAvailable: channels.newsletterTrackingAvailable,
        })
        .from(newsletters)
        .leftJoin(channels, eq(channels.id, newsletters.channelId))
        .where(eq(newsletters.userId, userId))
        // The gateway never reports subscriber counts (always 0), so sorting by
        // them would be arbitrary. Alphabetical is stable and predictable.
        .orderBy(newsletters.name);

      res.json({
        newsletters: rows.map((row) =>
          serializeNewsletter(row.newsletter, row.channelLabel, row.trackingAvailable ?? true)
        ),
      });
    } catch (error: any) {
      console.error("[Newsletters] List failed:", error?.message || error);
      res.status(500).json({ error: "Failed to load channels" });
    }
  });

  app.post("/api/newsletters/sync", requireAuth, requireNewsletterAccess, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const synced = await syncNewsletters(userId);
      res.json({ synced });
    } catch (error: any) {
      console.error("[Newsletters] Sync failed:", error?.message || error);
      res.status(500).json({ error: "Failed to refresh channels" });
    }
  });

  /** Create a channel from a connected WhatsApp account. */
  app.post("/api/newsletters", requireAuth, requireNewsletterAccess, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const name = String(req.body?.name ?? "").trim();
      const description = String(req.body?.description ?? "").trim();

      if (!name) return res.status(400).json({ error: "Channel name is required" });
      if (name.length > MAX_CHANNEL_NAME) {
        return res
          .status(400)
          .json({ error: `Channel name is too long (max ${MAX_CHANNEL_NAME} characters)` });
      }
      if (description.length > MAX_CHANNEL_DESCRIPTION) {
        return res.status(400).json({
          error: `Description is too long (max ${MAX_CHANNEL_DESCRIPTION} characters)`,
        });
      }

      const channel = await resolveOwnedChannel(userId);
      if (!channel) {
        return res.status(400).json({ error: "Connect a WhatsApp QR channel first." });
      }
      const blocked = channelSendError(channel);
      if (blocked) return res.status(400).json({ error: blocked });

      const created = await createWhapiNewsletter(channel.whapiChannelToken!, {
        name,
        ...(description ? { description } : {}),
      });
      const address = newsletterAddress(created.id);
      if (!address) {
        return res.status(502).json({ error: "The gateway returned an invalid channel id" });
      }

      const values = {
        userId,
        channelId: channel.id,
        whapiNewsletterId: address,
        name: created.name || name,
        description: created.description ?? (description || null),
        subscriberCount: created.subscribers,
      };
      const [row] = await db
        .insert(newsletters)
        .values(values)
        .onConflictDoUpdate({
          target: [newsletters.userId, newsletters.whapiNewsletterId],
          set: {
            channelId: channel.id,
            name: values.name,
            description: values.description,
            subscriberCount: values.subscriberCount,
            updatedAt: new Date(),
          },
        })
        .returning();

      res.status(201).json({
        newsletter: serializeNewsletter(
          row,
          channel.label,
          channel.newsletterTrackingAvailable
        ),
      });
    } catch (error: any) {
      const message = error?.message || "Failed to create the channel";
      console.error("[Newsletters] Create failed:", message);
      res.status(502).json({ error: neutralSyncError(message) });
    }
  });

  /** Rename a channel or change its description (gateway first, then local). */
  app.patch("/api/newsletters/:id", requireAuth, requireNewsletterAccess, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid channel id" });

      const hasName = req.body?.name !== undefined;
      const hasDescription = req.body?.description !== undefined;
      const hasReactions = req.body?.reactions !== undefined;
      if (!hasName && !hasDescription && !hasReactions) {
        return res.status(400).json({ error: "Nothing to update" });
      }
      const name = hasName ? String(req.body?.name ?? "").trim() : undefined;
      const description = hasDescription ? String(req.body?.description ?? "").trim() : undefined;
      if (hasName && !name) return res.status(400).json({ error: "Channel name is required" });
      if (name && name.length > MAX_CHANNEL_NAME) {
        return res
          .status(400)
          .json({ error: `Channel name is too long (max ${MAX_CHANNEL_NAME} characters)` });
      }
      if (description && description.length > MAX_CHANNEL_DESCRIPTION) {
        return res.status(400).json({
          error: `Description is too long (max ${MAX_CHANNEL_DESCRIPTION} characters)`,
        });
      }

      // Which reactions followers may send. The gateway names the middle option
      // `basic` ("Default only"); `blocklist` only survives a round trip.
      const REACTION_SETTINGS = ["all", "basic", "blocklist", "none"] as const;
      let reactions: (typeof REACTION_SETTINGS)[number] | undefined;
      if (hasReactions) {
        const value = String(req.body?.reactions ?? "").trim().toLowerCase();
        if (!REACTION_SETTINGS.includes(value as (typeof REACTION_SETTINGS)[number])) {
          return res.status(400).json({ error: "Invalid reactions setting" });
        }
        reactions = value as (typeof REACTION_SETTINGS)[number];
      }

      const loaded = await loadNewsletter(userId, id);
      if (!loaded) return res.status(404).json({ error: "Channel not found" });
      if (!loaded.channel.whapiChannelToken) {
        return res.status(400).json({ error: "This channel has no gateway token yet." });
      }

      const remote = await updateWhapiNewsletter(
        loaded.channel.whapiChannelToken,
        loaded.newsletter.whapiNewsletterId,
        {
          ...(name !== undefined ? { name } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(reactions !== undefined ? { reactions } : {}),
        }
      );

      const [row] = await db
        .update(newsletters)
        .set({
          name: remote?.name || name || loaded.newsletter.name,
          description:
            remote?.description ?? (description === undefined ? loaded.newsletter.description : description || null),
          subscriberCount: remote?.subscribers ?? loaded.newsletter.subscriberCount,
          updatedAt: new Date(),
        })
        .where(eq(newsletters.id, loaded.newsletter.id))
        .returning();

      // The edit reply is the only place the gateway reports the reactions
      // setting, so feed it back into the metadata cache (and keep the invite
      // code we may have learned earlier).
      const cachedMeta = newsletterMetaCache.get(loaded.newsletter.id)?.data;
      const nextMeta: ChannelMeta = {
        ...(remote ? channelMetaFrom(remote) : cachedMeta ?? EMPTY_CHANNEL_META),
        reactions: remote?.reactions ?? reactions ?? cachedMeta?.reactions ?? null,
        inviteCode: remote?.inviteCode ?? cachedMeta?.inviteCode ?? null,
      };
      nextMeta.inviteLink = channelShareLink(nextMeta.inviteCode);
      nextMeta.available = nextMeta.available || Boolean(nextMeta.inviteCode);
      newsletterMetaCache.set(loaded.newsletter.id, { at: Date.now(), data: nextMeta });

      res.json({
        newsletter: serializeNewsletter(
          row,
          loaded.channel.label,
          loaded.channel.newsletterTrackingAvailable
        ),
        reactions: nextMeta.reactions,
      });
    } catch (error: any) {
      const message = error?.message || "Failed to update the channel";
      console.error("[Newsletters] Update failed:", message);
      res.status(502).json({ error: neutralSyncError(message) });
    }
  });

  /**
   * Channel metadata for the Share panel and Channel info: public link, follower
   * count and the reactions setting. Cached briefly because it is stable and the
   * gateway is external.
   */
  app.get(
    "/api/newsletters/:id/meta",
    requireAuth,
    requireNewsletterAccess,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid channel id" });

        const loaded = await loadNewsletter(userId, id);
        if (!loaded) return res.status(404).json({ error: "Channel not found" });

        const cached = newsletterMetaCache.get(id);
        if (cached && Date.now() - cached.at < NEWSLETTER_META_TTL_MS) {
          return res.json(cached.data);
        }

        const expired = loaded.channel.expiresAt
          ? new Date(loaded.channel.expiresAt) <= new Date()
          : false;
        if (!loaded.channel.whapiChannelToken || expired) {
          return res.json({ ...EMPTY_CHANNEL_META });
        }

        let remote: WhapiNewsletter | null = null;
        try {
          remote = await withTimeout(
            getWhapiNewsletter(
              loaded.channel.whapiChannelToken,
              loaded.newsletter.whapiNewsletterId
            ),
            6000
          );
        } catch (error: any) {
          console.warn(
            `[Newsletters] Metadata read failed for ${loaded.newsletter.whapiNewsletterId}:`,
            error?.message || error
          );
        }

        const meta = channelMetaFrom(remote);
        if (meta.available) {
          newsletterMetaCache.set(id, { at: Date.now(), data: meta });
        }
        res.json(meta);
      } catch (error: any) {
        console.error("[Newsletters] Metadata route failed:", error?.message || error);
        res.status(502).json({ error: neutralSyncError(error?.message) });
      }
    }
  );

  app.get(
    "/api/newsletters/:id/messages",
    requireAuth,
    requireNewsletterAccess,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid channel id" });

        const loaded = await loadNewsletter(userId, id);
        if (!loaded) return res.status(404).json({ error: "Channel not found" });

        const limit = parseLimit(req.query.limit, DEFAULT_POST_PAGE, MAX_POST_PAGE);
        const beforeId = parseInt(String(req.query.before ?? ""), 10);

        // Poll counts live on the gateway and change as people vote; the post
        // history is the only place they can be read. Refresh when the channel
        // is tracked (that is when polls are shown with results), and always on
        // an explicit refresh, at most once per interval per channel.
        const forceRefresh = String(req.query.refresh ?? "") === "1";
        const channelExpired = loaded.channel.expiresAt
          ? new Date(loaded.channel.expiresAt) <= new Date()
          : false;
        if (
          loaded.channel.whapiChannelToken &&
          !channelExpired &&
          (forceRefresh || loaded.newsletter.trackingEnabled) &&
          historyRefreshDue(loaded.newsletter.id, forceRefresh)
        ) {
          try {
            await withTimeout(
              syncPostsFromHistory(loaded.newsletter, loaded.channel, limit),
              6000
            );
          } catch (error: any) {
            historyRefreshFailed(loaded.newsletter.id);
            console.warn(
              `[Newsletters] History refresh failed for ${loaded.newsletter.whapiNewsletterId}:`,
              error?.message || error
            );
          }
        }

        const conditions = [eq(channelPosts.newsletterId, loaded.newsletter.id)];
        if (Number.isFinite(beforeId)) conditions.push(lt(channelPosts.id, beforeId));

        const posts = await db
          .select()
          .from(channelPosts)
          .where(and(...conditions))
          .orderBy(desc(channelPosts.createdAt), desc(channelPosts.id))
          .limit(limit);

        res.json({
          newsletter: serializeNewsletter(
            loaded.newsletter,
            loaded.channel.label,
            loaded.channel.newsletterTrackingAvailable
          ),
          posts: posts.map(serializePost),
        });
      } catch (error: any) {
        console.error("[Newsletters] Messages failed:", error?.message || error);
        res.status(500).json({ error: "Failed to load posts" });
      }
    }
  );

  app.post(
    "/api/newsletters/:id/post",
    requireAuth,
    requireNewsletterAccess,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid channel id" });

        const loaded = await loadNewsletter(userId, id);
        if (!loaded) return res.status(404).json({ error: "Channel not found" });

        const blocked = channelSendError(loaded.channel);
        if (blocked) return res.status(400).json({ error: blocked });

        const parsed = parseNewsletterPostRequest(req.body);
        if (!parsed.ok) return res.status(400).json({ error: parsed.error });
        const input = parsed.value;

        let storedMedia: string | null = null;
        if (input.media) {
          const saved = storePostMedia(input.media);
          if (!saved.stored) {
            return res.status(400).json({ error: saved.error ?? "Attachment could not be stored" });
          }
          storedMedia = saved.stored;
        }

        const to = loaded.newsletter.whapiNewsletterId;
        const token = loaded.channel.whapiChannelToken!;
        const mediaReference = storedMedia ? absoluteMediaUrl(storedMedia) : null;

        let result: any;
        if (input.type === "poll" && input.poll) {
          result = await sendPollMessage(token, {
            to,
            title: input.poll.title,
            options: input.poll.options,
            // WHAPI: count 1 = single choice, 0 = multiple answers allowed.
            count: input.poll.multi ? 0 : 1,
          });
        } else if (mediaReference) {
          const mediaType =
            input.type === "image"
              ? "Image"
              : input.type === "video"
                ? "Video"
                : input.type === "voice"
                  ? "Voice"
                  : "Sticker";
          result = await sendMediaMessage(token, {
            to,
            media: mediaReference,
            caption: input.text || undefined,
            mediaType,
          });
        } else if (input.type === "link") {
          result = await sendLinkPreviewMessage(token, { to, body: input.text });
        } else {
          result = await sendTextMessage(token, { to, body: input.text });
        }

        const providerMessageId = sentMessageId(result);

        // The webhook echo inserts the post when the gateway omits the id, so a
        // missing id is not fatal — it only delays the row by one delivery.
        let post = null;
        if (providerMessageId) {
          const [inserted] = await db
            .insert(channelPosts)
            .values({
              userId,
              newsletterId: loaded.newsletter.id,
              providerMessageId,
              content:
                input.type === "poll" ? input.poll?.title ?? input.text : input.text,
              messageType: input.type,
              mediaType: storedMedia ? input.type : null,
              mediaUrl: storedMedia,
              pollResults:
                input.type === "poll" && input.poll
                  ? {
                      title: input.poll.title,
                      options: input.poll.options.map((name) => ({
                        id: null,
                        name,
                        count: 0,
                      })),
                      total: 0,
                    }
                  : null,
              isPaidPartnership: false,
              fromMe: true,
            })
            .onConflictDoUpdate({
              target: [channelPosts.newsletterId, channelPosts.providerMessageId],
              set: {
                content: input.type === "poll" ? input.poll?.title ?? input.text : input.text,
                messageType: input.type,
                mediaType: storedMedia ? input.type : null,
                mediaUrl: storedMedia,
              },
            })
            .returning();
          post = inserted ?? null;
        }

        // Paid partnership is a second call: the gateway labels a message id, so
        // it can only run once the post exists.
        let paidPartnershipError: string | null = null;
        if (input.paidPartnership && providerMessageId) {
          try {
            await markWhapiPostPaidPartnership(
              token,
              loaded.newsletter.whapiNewsletterId,
              providerMessageId
            );
            const [labeled] = await db
              .update(channelPosts)
              .set({ isPaidPartnership: true })
              .where(
                and(
                  eq(channelPosts.newsletterId, loaded.newsletter.id),
                  eq(channelPosts.providerMessageId, providerMessageId)
                )
              )
              .returning();
            if (labeled) post = labeled;
          } catch (error: any) {
            paidPartnershipError = error?.message || "Could not apply the paid partnership label";
            console.warn("[Newsletters] Paid partnership failed:", paidPartnershipError);
          }
        }

        res.json({
          success: true,
          providerMessageId,
          post: post ? serializePost(post) : null,
          paidPartnershipError,
        });
      } catch (error: any) {
        const message = error?.message || "Failed to publish the post";
        console.error("[Newsletters] Post failed:", message);
        res.status(502).json({ error: message });
      }
    }
  );

  /** Delete a post for everyone, then drop the local row. */
  app.delete(
    "/api/newsletters/:id/messages/:messageId",
    requireAuth,
    requireNewsletterAccess,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const id = parseInt(req.params.id, 10);
        const messageId = String(req.params.messageId ?? "").trim();
        if (!Number.isFinite(id) || !messageId) {
          return res.status(400).json({ error: "Invalid channel or message id" });
        }

        const loaded = await loadNewsletter(userId, id);
        if (!loaded) return res.status(404).json({ error: "Channel not found" });
        if (!loaded.channel.whapiChannelToken) {
          return res.status(400).json({ error: "This channel has no gateway token yet." });
        }

        const [existing] = await db
          .select()
          .from(channelPosts)
          .where(
            and(
              eq(channelPosts.newsletterId, loaded.newsletter.id),
              eq(channelPosts.providerMessageId, messageId)
            )
          )
          .limit(1);
        if (!existing) return res.status(404).json({ error: "Post not found" });

        try {
          await deleteWhapiMessage(loaded.channel.whapiChannelToken, messageId);
        } catch (error: any) {
          // Already gone on WhatsApp: still remove the local copy. Anything else
          // (not the author, unauthorized) is reported and the row is kept.
          if (error?.status !== 404) throw error;
        }

        await db.delete(channelPosts).where(eq(channelPosts.id, existing.id));
        res.json({ success: true, messageId });
      } catch (error: any) {
        const message = error?.message || "Failed to delete the post";
        console.error("[Newsletters] Delete failed:", message);
        res.status(502).json({ error: neutralSyncError(message) });
      }
    }
  );

  app.post(
    "/api/newsletters/:id/track",
    requireAuth,
    requireNewsletterAccess,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid channel id" });

        const loaded = await loadNewsletter(userId, id);
        if (!loaded) return res.status(404).json({ error: "Channel not found" });
        if (!loaded.channel.whapiChannelToken) {
          return res.status(400).json({ error: "This channel has no gateway token yet." });
        }

        // The plan is known not to include tracking: never call the gateway.
        if (!loaded.channel.newsletterTrackingAvailable) {
          return res.status(409).json({
            error: TRACKING_PREMIUM_MESSAGE,
            code: "tracking_requires_premium",
          });
        }

        try {
          await trackWhapiNewsletter(
            loaded.channel.whapiChannelToken,
            loaded.newsletter.whapiNewsletterId
          );
        } catch (error: any) {
          if (isTrackingPremiumError(error?.message)) {
            // Remember the limitation so the UI stops offering tracking and we
            // stop retrying the endpoint on every click.
            await db
              .update(channels)
              .set({ newsletterTrackingAvailable: false, updatedAt: new Date() })
              .where(eq(channels.id, loaded.channel.id));
            console.warn(
              `[Newsletters] Poll tracking needs a paid plan (channel ${loaded.channel.id})`
            );
            return res.status(409).json({
              error: TRACKING_PREMIUM_MESSAGE,
              code: "tracking_requires_premium",
            });
          }
          throw error;
        }

        // WHAPI tracks one channel per account: the previous one stops reporting.
        const stopped = await db
          .update(newsletters)
          .set({ trackingEnabled: false, updatedAt: new Date() })
          .where(
            and(
              eq(newsletters.channelId, loaded.newsletter.channelId),
              eq(newsletters.trackingEnabled, true)
            )
          )
          .returning({ id: newsletters.id, name: newsletters.name });

        await db
          .update(newsletters)
          .set({ trackingEnabled: true, updatedAt: new Date() })
          .where(eq(newsletters.id, loaded.newsletter.id));

        res.json({
          trackingEnabled: true,
          // Channels that were tracking before this switch (UI warns about it).
          stoppedTracking: stopped
            .filter((row) => row.id !== loaded.newsletter.id)
            .map((row) => row.name),
        });
      } catch (error: any) {
        const message = error?.message || "Failed to enable poll tracking";
        console.error("[Newsletters] Tracking failed:", message);
        res.status(502).json({ error: message });
      }
    }
  );

  app.post(
    "/api/newsletters/:id/messages/:messageId/paid-partnership",
    requireAuth,
    requireNewsletterAccess,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const id = parseInt(req.params.id, 10);
        const messageId = String(req.params.messageId ?? "").trim();
        if (!Number.isFinite(id) || !messageId) {
          return res.status(400).json({ error: "Invalid channel or message id" });
        }

        const loaded = await loadNewsletter(userId, id);
        if (!loaded) return res.status(404).json({ error: "Channel not found" });
        if (!loaded.channel.whapiChannelToken) {
          return res.status(400).json({ error: "This channel has no gateway token yet." });
        }

        await markWhapiPostPaidPartnership(
          loaded.channel.whapiChannelToken,
          loaded.newsletter.whapiNewsletterId,
          messageId
        );

        const [updated] = await db
          .update(channelPosts)
          .set({ isPaidPartnership: true })
          .where(
            and(
              eq(channelPosts.newsletterId, loaded.newsletter.id),
              eq(channelPosts.providerMessageId, messageId)
            )
          )
          .returning();

        res.json({ success: true, post: updated ? serializePost(updated) : null });
      } catch (error: any) {
        const message = error?.message || "Failed to mark the post";
        console.error("[Newsletters] Paid partnership failed:", message);
        res.status(502).json({ error: message });
      }
    }
  );
}
