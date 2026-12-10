import type { Express, Response } from "express";
import fs from "fs";
import crypto from "crypto";
import { and, desc, eq, inArray, lt } from "drizzle-orm";
import { db } from "./db";
import { channelPosts, channels, newsletters } from "@shared/schema";
import { effectiveUserId, requireAuth, type AuthRequest } from "./auth";
import { resolveNewsletterAccess } from "./plan-access";
import { UPLOADS_URL_PREFIX, resolveUploadPath } from "./uploads";
import {
  newsletterAddress,
  normalizeNewsletterPollPatch,
  normalizeNewsletterPost,
  parseNewsletterPostRequest,
} from "./newsletter-helpers";
import {
  getWhapiNewsletterMessages,
  listWhapiNewsletters,
  markWhapiPostPaidPartnership,
  sendLinkPreviewMessage,
  sendMediaMessage,
  sendPollMessage,
  sendTextMessage,
  trackWhapiNewsletter,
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

/** Find or create the local newsletter row for an inbound channel address. */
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
        eq(newsletters.channelId, channel.id),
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
      name: String(chatName ?? "").trim() || address,
    })
    .onConflictDoNothing({
      target: [newsletters.channelId, newsletters.whapiNewsletterId],
    })
    .returning();
  if (created) return created;

  // Lost a race with a parallel webhook: read the row the winner inserted.
  const [raced] = await db
    .select()
    .from(newsletters)
    .where(
      and(
        eq(newsletters.channelId, channel.id),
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

/**
 * Apply `messages.patch` poll snapshots — only for channels with tracking on,
 * because that is the only time WHAPI delivers vote callbacks.
 */
export async function applyNewsletterPollUpdates(
  channel: { id: number; userId: number },
  updates: any[]
): Promise<number> {
  let applied = 0;

  for (const update of updates) {
    const poll = normalizeNewsletterPollPatch(update);
    if (!poll) continue;

    // The patch may or may not carry the chat id; when it does, use it to scope
    // the update, otherwise match on the message id alone for this channel.
    const address = newsletterAddress(update?.chat_id);
    const conditions = [
      eq(newsletters.channelId, channel.id),
      eq(newsletters.trackingEnabled, true),
    ];
    if (address) conditions.push(eq(newsletters.whapiNewsletterId, address));

    const targets = await db
      .select({ id: newsletters.id })
      .from(newsletters)
      .where(and(...conditions));
    if (targets.length === 0) continue;

    const updated = await db
      .update(channelPosts)
      .set({ pollResults: poll.pollResults })
      .where(
        and(
          inArray(
            channelPosts.newsletterId,
            targets.map((target) => target.id)
          ),
          eq(channelPosts.providerMessageId, poll.providerMessageId)
        )
      )
      .returning({ id: channelPosts.id });

    applied += updated.length;
  }

  return applied;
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

function serializeNewsletter(row: NewsletterRow, channelLabel?: string | null) {
  return {
    id: row.id,
    channelId: row.channelId,
    channelLabel: channelLabel ?? null,
    whapiNewsletterId: row.whapiNewsletterId,
    name: row.name,
    description: row.description,
    subscriberCount: row.subscriberCount,
    trackingEnabled: row.trackingEnabled,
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
      await db
        .insert(newsletters)
        .values({
          userId,
          channelId: channel.id,
          whapiNewsletterId: entry.id,
          name: entry.name,
          description: entry.description,
          subscriberCount: entry.subscribers,
        })
        .onConflictDoUpdate({
          target: [newsletters.channelId, newsletters.whapiNewsletterId],
          set: {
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
        })
        .from(newsletters)
        .leftJoin(channels, eq(channels.id, newsletters.channelId))
        .where(eq(newsletters.userId, userId))
        .orderBy(desc(newsletters.subscriberCount), newsletters.name);

      res.json({
        newsletters: rows.map((row) => serializeNewsletter(row.newsletter, row.channelLabel)),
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

        if (String(req.query.refresh ?? "") === "1" && loaded.channel.whapiChannelToken) {
          try {
            const remote = await getWhapiNewsletterMessages(
              loaded.channel.whapiChannelToken,
              loaded.newsletter.whapiNewsletterId,
              limit
            );
            for (const message of remote) {
              const row = normalizeNewsletterPost(message);
              if (!row) continue;
              await db
                .insert(channelPosts)
                .values({
                  userId,
                  newsletterId: loaded.newsletter.id,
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
            }
          } catch (error: any) {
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
          newsletter: serializeNewsletter(loaded.newsletter, loaded.channel.label),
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

        await trackWhapiNewsletter(
          loaded.channel.whapiChannelToken,
          loaded.newsletter.whapiNewsletterId
        );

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
