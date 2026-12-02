import type { Express, Request, Response } from "express";
import { Readable } from "node:stream";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "./db";
import { chatContacts, chatMessages, channels } from "@shared/schema";
import type { Channel, InsertChatMessage } from "@shared/schema";
import { storage } from "./storage";
import * as messaging from "./messaging";
import { fetchWhapiMedia } from "./whapi";
import { requireAuth, type AuthRequest } from "./auth";
import { isSubscriptionExempt } from "./demo-account";
import { buildChatMessageRow, syncChannelHistory, syncChatHistory } from "./inbox-sync";
import { UPLOADS_ROOT, UPLOADS_URL_PREFIX } from "./uploads";
import {
  normalizeInboxPhone,
  toIsoTimestamp,
  type InboxConversation,
  type WhapiInboxMessage,
} from "./inbox-helpers";

/**
 * WHAPI inbox: webhook ingestion + conversation APIs.
 *
 * Inbound rows land in `chat_messages` (separate from campaign `messages`,
 * which requires a job). `chat_contacts` holds the conversation list and is
 * kept current by the webhook and the sync job (server/inbox-sync.ts). Reads are
 * always served from the database — no WHAPI call in a request path except the
 * media proxy.
 *
 * Only WHAPI is supported for now; WAIA channels are rejected by the send
 * endpoint and never reach the webhook because their payloads have no
 * `channel_id`.
 */

const MAX_MESSAGE_LENGTH = 4096;
const DEFAULT_PAGE_SIZE = 50;
// "Load More" widens the window past the default; cap it so a single request
// never pulls an unbounded number of rows.
const MAX_PAGE_SIZE = 1000;
// WHAPI media ids look like "abc123-1a2b-3c4d"; the pattern also blocks path tricks.
const MEDIA_ID_PATTERN = /^[A-Za-z0-9]+-[0-9a-fA-F-]+$/;

function providerMessageIdOf(result: any): string | null {
  return result?.id || result?.message?.id || result?.messages?.[0]?.id || null;
}

function effectiveUserId(req: AuthRequest): number {
  return req.impersonatedUser?.id || req.userId!;
}

function parseOptionalId(value: unknown): number | null {
  const id = parseInt(String(value ?? ""), 10);
  return Number.isFinite(id) && id > 0 ? id : null;
}

const INBOX_MEDIA_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "text/plain": "txt",
  "application/zip": "zip",
};

/**
 * Persist an inbound attachment (base64 data URL) to the uploads root so the
 * outbound bubble can render it. Returns the served URL + metadata.
 */
function saveInboxMedia(dataUrl: string): { url: string; mimeType: string; fileName: string } | null {
  const match = dataUrl.match(/^data:([^;]+);base64,([\s\S]+)$/);
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length === 0) return null;

  const extension = INBOX_MEDIA_EXTENSIONS[mimeType] || "bin";
  const fileName = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}.${extension}`;

  if (!fs.existsSync(UPLOADS_ROOT)) fs.mkdirSync(UPLOADS_ROOT, { recursive: true });
  const filePath = path.join(UPLOADS_ROOT, fileName);
  fs.writeFileSync(filePath, buffer);

  return { url: `${UPLOADS_URL_PREFIX}/${fileName}`, mimeType, fileName };
}

/** Keep the sidebar row in step with whatever the webhook just delivered. */
async function touchChatContact(
  channel: Channel,
  phone: string,
  options: { contactName?: string | null; lastMessageAt?: Date | null }
): Promise<void> {
  const now = new Date();
  await db
    .insert(chatContacts)
    .values({
      userId: channel.userId,
      channelId: channel.id,
      provider: "whapi",
      contactPhone: phone,
      contactName: options.contactName?.trim() || null,
      lastMessageAt: options.lastMessageAt ?? null,
      lastSyncedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [chatContacts.channelId, chatContacts.contactPhone],
      set: {
        contactName: sql`COALESCE(excluded.contact_name, ${chatContacts.contactName})`,
        // GREATEST returns NULL if either side is NULL, so COALESCE each side to
        // the other first — keeps the newest non-NULL timestamp in every case.
        lastMessageAt: sql`GREATEST(COALESCE(${chatContacts.lastMessageAt}, excluded.last_message_at), COALESCE(excluded.last_message_at, ${chatContacts.lastMessageAt}))`,
        updatedAt: now,
      },
    });
}

/** Apply WHAPI delivery/read receipts to the outbound rows we stored. */
async function applyWhapiStatuses(channel: Channel, statuses: any[]): Promise<number> {
  let updated = 0;

  for (const status of statuses) {
    const providerMessageId = String(status?.id ?? "").trim();
    const value = String(status?.status ?? "").trim();
    if (!providerMessageId || !value) continue;

    const rows = await db
      .update(chatMessages)
      .set({ status: value.slice(0, 20), updatedAt: new Date() })
      .where(
        and(
          eq(chatMessages.channelId, channel.id),
          eq(chatMessages.providerMessageId, providerMessageId)
        )
      )
      .returning({ id: chatMessages.id });

    updated += rows.length;
  }

  return updated;
}

/**
 * Store every new message from a WHAPI webhook payload (text, media, stickers,
 * locations, …) plus any delivery statuses that arrive with it.
 */
export async function processWhapiInboxPayload(
  payload: any
): Promise<{ stored: number; statuses: number; reason?: string }> {
  const whapiChannelId = String(payload?.channel_id ?? "").trim();
  const messages: WhapiInboxMessage[] = Array.isArray(payload?.messages) ? payload.messages : [];
  const statuses: any[] = Array.isArray(payload?.statuses) ? payload.statuses : [];

  if (!whapiChannelId) return { stored: 0, statuses: 0, reason: "missing_channel_id" };
  if (messages.length === 0 && statuses.length === 0) {
    return { stored: 0, statuses: 0, reason: "no_messages" };
  }

  const [channel] = await db
    .select()
    .from(channels)
    .where(eq(channels.whapiChannelId, whapiChannelId))
    .limit(1);

  if (!channel || channel.provider !== "whapi") {
    console.warn(`[Inbox] WHAPI webhook for unknown channel: ${whapiChannelId}`);
    return { stored: 0, statuses: 0, reason: "unknown_channel" };
  }

  let stored = 0;

  for (const message of messages) {
    const phone = normalizeInboxPhone(message?.chat_id);
    if (!phone) continue;

    // Accept both inbound and outbound (from_me) messages. Messages sent via our
    // own API are already inserted by the send endpoint under the same provider
    // id, so the dedupe index below prevents a duplicate; messages sent from the
    // phone/Meta Business app arrive here only as `from_me` echoes and must be
    // stored.
    const fromMe = message?.from_me === true;
    const row = buildChatMessageRow(channel, phone, message, {
      readAt: fromMe ? new Date() : null,
    });
    if (!row) continue;

    if (!row.contactName) {
      row.contactName = message.chat_name?.trim() || null;
    }

    const inserted = await db
      .insert(chatMessages)
      .values(row)
      // Duplicate deliveries are ignored by the (channel, provider id) index.
      .onConflictDoNothing({
        target: [chatMessages.channelId, chatMessages.providerMessageId],
      })
      .returning({ id: chatMessages.id });

    if (inserted.length > 0) {
      stored += 1;
      await touchChatContact(channel, phone, {
        contactName: row.contactName ?? null,
        lastMessageAt: row.createdAt ?? null,
      });
    }
  }

  const statusUpdates = statuses.length > 0 ? await applyWhapiStatuses(channel, statuses) : 0;

  return { stored, statuses: statusUpdates };
}

/**
 * Conversation list, read straight from the database.
 *
 * `chat_contacts` supplies the contact list (including chats whose messages we
 * have not synced yet); `chat_messages` supplies the last message and unread
 * count.
 */
async function loadDbConversations(
  userId: number,
  channelId: number | null
): Promise<InboxConversation[]> {
  const messageFilter = channelId ? sql`AND m.channel_id = ${channelId}` : sql``;
  const contactFilter = channelId ? sql`AND ct.channel_id = ${channelId}` : sql``;

  const result = await db.execute(sql`
    WITH last AS (
      SELECT DISTINCT ON (m.channel_id, m.contact_phone)
        m.channel_id,
        m.contact_phone,
        m.contact_name,
        m.content,
        m.direction,
        m.created_at,
        (
          SELECT COUNT(*)::int
          FROM chat_messages u
          WHERE u.channel_id = m.channel_id
            AND u.contact_phone = m.contact_phone
            AND u.direction = 'in'
            AND u.read_at IS NULL
        ) AS unread_count
      FROM chat_messages m
      WHERE m.user_id = ${userId} ${messageFilter}
      ORDER BY m.channel_id, m.contact_phone, m.created_at DESC, m.id DESC
    ),
    contacts AS (
      SELECT ct.*
      FROM chat_contacts ct
      WHERE ct.user_id = ${userId} ${contactFilter}
    )
    SELECT
      COALESCE(l.channel_id, ct.channel_id) AS "channelId",
      ch.label AS "channelLabel",
      COALESCE(l.contact_phone, ct.contact_phone) AS "contactPhone",
      COALESCE(
        ct.contact_name,
        l.contact_name,
        (
          SELECT n.contact_name
          FROM chat_messages n
          WHERE n.channel_id = COALESCE(l.channel_id, ct.channel_id)
            AND n.contact_phone = COALESCE(l.contact_phone, ct.contact_phone)
            AND n.contact_name IS NOT NULL
          ORDER BY n.created_at DESC
          LIMIT 1
        )
      ) AS "contactName",
      COALESCE(l.content, '') AS "lastMessage",
      COALESCE(l.direction, 'in') AS "lastDirection",
      COALESCE(l.created_at, ct.last_message_at) AS "lastMessageAt",
      COALESCE(l.unread_count, 0) AS "unreadCount",
      ct.notes AS "notes",
      ct.tags AS "tags"
    FROM contacts ct
    FULL OUTER JOIN last l
      ON l.channel_id = ct.channel_id
     AND l.contact_phone = ct.contact_phone
    JOIN channels ch ON ch.id = COALESCE(l.channel_id, ct.channel_id)
    ORDER BY COALESCE(l.created_at, ct.last_message_at) DESC NULLS LAST
    LIMIT 200
  `);

  const rows = ((result as any).rows ?? []) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    channelId: Number(row.channelId),
    channelLabel: String(row.channelLabel ?? ""),
    contactPhone: String(row.contactPhone ?? ""),
    contactName: (row.contactName as string | null) ?? null,
    lastMessage: String(row.lastMessage ?? ""),
    lastDirection: row.lastDirection === "out" ? "out" : "in",
    lastMessageAt: toIsoTimestamp(row.lastMessageAt),
    unreadCount: Number(row.unreadCount ?? 0),
    notes: (row.notes as string | null) ?? null,
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : null,
  }));
}

function channelSendError(channel: Channel, userEmail?: string | null): string | null {
  if (channel.provider !== "whapi") {
    return "Inbox currently supports QR (WHAPI) channels only.";
  }
  if (channel.status !== "ACTIVE" || channel.authStatus !== "AUTHORIZED") {
    return "Channel must be active and authorized.";
  }
  if (
    channel.expiresAt &&
    new Date(channel.expiresAt) <= new Date() &&
    !isSubscriptionExempt(userEmail)
  ) {
    return "Channel has expired. Extend it before sending.";
  }
  return null;
}

export function registerInboxRoutes(app: Express) {
  // ---------------------------------------------------------------------------
  // WHAPI webhook receiver (account-wide; routed by the payload's channel_id)
  // ---------------------------------------------------------------------------

  app.post("/webhooks/whapi", (req: Request, res: Response) => {
    // Ack immediately so WHAPI does not retry while we persist the messages.
    res.status(200).json({ success: true });

    processWhapiInboxPayload(req.body).catch((error: any) => {
      console.error("[Inbox] WHAPI webhook processing failed:", error?.message || error);
    });
  });

  // ---------------------------------------------------------------------------
  // Conversation APIs (session-authenticated)
  // ---------------------------------------------------------------------------

  app.get("/api/chats", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const channelId = parseOptionalId(req.query.channelId);
      const conversations = await loadDbConversations(userId, channelId);
      res.json({ chats: conversations });
    } catch (error: any) {
      console.error("[Inbox] List chats error:", error);
      res.status(500).json({ error: "Failed to load conversations" });
    }
  });

  // Manual "Sync History": pull the chat list + newest messages from WHAPI.
  app.post("/api/chats/sync", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const channelId = parseOptionalId(req.body?.channelId);
      if (!channelId) {
        return res.status(400).json({ error: "channelId is required" });
      }

      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== userId) {
        return res.status(404).json({ error: "Channel not found" });
      }
      if (channel.provider !== "whapi" || !channel.whapiChannelToken) {
        return res
          .status(400)
          .json({ error: "Inbox sync currently supports QR (WHAPI) channels only." });
      }

      const result = await syncChannelHistory(channel, { full: true });
      res.json({ success: true, ...result });
    } catch (error: any) {
      console.error("[Inbox] Sync error:", error);
      res.status(502).json({
        error: error?.message || "Failed to sync history from WHAPI",
      });
    }
  });

  // Per-chat "Load More": backfill one conversation's older history from WHAPI.
  app.post(
    "/api/chats/:contactPhone/sync",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const phone = normalizeInboxPhone(req.params.contactPhone);
        if (!phone) {
          return res.status(400).json({ error: "Invalid contact phone number" });
        }

        const channelId = parseOptionalId(req.body?.channelId);
        if (!channelId) {
          return res.status(400).json({ error: "channelId is required" });
        }

        const channel = await storage.getChannel(channelId);
        if (!channel || channel.userId !== userId) {
          return res.status(404).json({ error: "Channel not found" });
        }
        if (channel.provider !== "whapi" || !channel.whapiChannelToken) {
          return res
            .status(400)
            .json({ error: "Inbox sync currently supports QR (WHAPI) channels only." });
        }

        const result = await syncChatHistory(channel, phone, { full: true });
        res.json({ success: true, ...result });
      } catch (error: any) {
        console.error("[Inbox] Chat sync error:", error);
        res.status(502).json({
          error: error?.message || "Failed to sync chat history from WHAPI",
        });
      }
    }
  );

  // Contact profile: update notes/tags for a conversation.
  app.patch(
    "/api/chats/:contactPhone/contact",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const phone = normalizeInboxPhone(req.params.contactPhone);
        if (!phone) {
          return res.status(400).json({ error: "Invalid contact phone number" });
        }

        const channelId = parseOptionalId(req.body?.channelId);
        if (!channelId) {
          return res.status(400).json({ error: "channelId is required" });
        }

        const channel = await storage.getChannel(channelId);
        if (!channel || channel.userId !== userId) {
          return res.status(404).json({ error: "Channel not found" });
        }

        const { notes, tags } = req.body ?? {};
        const patch: Record<string, unknown> = { updatedAt: new Date() };
        if (typeof notes === "string") patch.notes = notes;
        if (Array.isArray(tags)) {
          patch.tags = tags
            .filter((tag: unknown) => typeof tag === "string")
            .map((tag: string) => tag.trim())
            .filter(Boolean)
            .slice(0, 50);
        }

        const now = new Date();
        await db
          .insert(chatContacts)
          .values({
            userId,
            channelId: channel.id,
            provider: "whapi",
            contactPhone: phone,
            contactName: null,
            lastMessageAt: null,
            lastSyncedAt: now,
            updatedAt: now,
            ...patch,
          })
          .onConflictDoUpdate({
            target: [chatContacts.channelId, chatContacts.contactPhone],
            set: {
              notes: sql`COALESCE(excluded.notes, ${chatContacts.notes})`,
              tags: sql`COALESCE(excluded.tags, ${chatContacts.tags})`,
              updatedAt: now,
            },
          });

        res.json({ success: true, contactPhone: phone, notes, tags });
      } catch (error: any) {
        console.error("[Inbox] Update contact error:", error);
        res.status(500).json({ error: error?.message || "Failed to update contact" });
      }
    }
  );

  app.get(
    "/api/chats/:contactPhone/messages",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const phone = normalizeInboxPhone(req.params.contactPhone);
        if (!phone) {
          return res.status(400).json({ error: "Invalid contact phone number" });
        }

        const channelId = parseOptionalId(req.query.channelId);
        const limit = Math.min(
          Math.max(parseInt(String(req.query.limit ?? ""), 10) || DEFAULT_PAGE_SIZE, 1),
          MAX_PAGE_SIZE
        );

        const conditions = [
          eq(chatMessages.userId, userId),
          eq(chatMessages.contactPhone, phone),
        ];
        if (channelId) conditions.push(eq(chatMessages.channelId, channelId));

        const rows = await db
          .select()
          .from(chatMessages)
          .where(and(...conditions))
          // Order by message time, not insertion id: the sync backfill inserts
          // older history after live webhook rows, so id order is not
          // chronological. id breaks ties for a stable order.
          .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
          .limit(limit + 1);

        const hasMore = rows.length > limit;
        const messages = rows.slice(0, limit).reverse();

        // Opening a conversation marks its inbound messages as read.
        const readConditions = [
          eq(chatMessages.userId, userId),
          eq(chatMessages.contactPhone, phone),
          eq(chatMessages.direction, "in"),
          isNull(chatMessages.readAt),
        ];
        if (channelId) readConditions.push(eq(chatMessages.channelId, channelId));
        await db
          .update(chatMessages)
          .set({ readAt: new Date(), updatedAt: new Date() })
          .where(and(...readConditions));

        res.json({ messages, hasMore });
      } catch (error: any) {
        console.error("[Inbox] Load messages error:", error);
        res.status(500).json({ error: "Failed to load messages" });
      }
    }
  );

  app.post(
    "/api/chats/:contactPhone/send",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const phone = normalizeInboxPhone(req.params.contactPhone);
        if (!phone) {
          return res.status(400).json({ error: "Invalid contact phone number" });
        }

        const channelId = parseOptionalId(req.body?.channelId);
        if (!channelId) {
          return res.status(400).json({ error: "channelId is required" });
        }

        const body = String(req.body?.body ?? "").trim();
        const mediaType = String(req.body?.mediaType ?? "").toLowerCase(); // image | document
        const mediaData = String(req.body?.media ?? "").trim();
        const caption = String(req.body?.caption ?? "").trim();
        const isMedia = mediaType === "image" || mediaType === "document";

        if (!isMedia && !body) {
          return res.status(400).json({ error: "Message body is required" });
        }
        if (isMedia && !mediaData) {
          return res.status(400).json({ error: "Attachment data is required" });
        }
        if (body.length > MAX_MESSAGE_LENGTH) {
          return res
            .status(400)
            .json({ error: `Message is too long (max ${MAX_MESSAGE_LENGTH} characters)` });
        }

        const channel = await storage.getChannel(channelId);
        if (!channel || channel.userId !== userId) {
          return res.status(404).json({ error: "Channel not found" });
        }

        const user = await storage.getUser(userId);
        const sendError = channelSendError(channel, user?.email);
        if (sendError) {
          return res.status(400).json({ error: sendError });
        }

        // Keep the conversation's display name: outbound rows have no name of
        // their own, so carry over the last name we learned from this contact.
        const [knownContact] = await db
          .select({ contactName: chatMessages.contactName })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.channelId, channel.id),
              eq(chatMessages.contactPhone, phone),
              sql`${chatMessages.contactName} IS NOT NULL`
            )
          )
          .orderBy(desc(chatMessages.createdAt))
          .limit(1);

        const now = new Date();

        // Resolve the outbound message and the row we store for it.
        let result: any;
        let row: InsertChatMessage;

        if (isMedia) {
          const savedMedia = saveInboxMedia(mediaData);
          if (!savedMedia) {
            return res.status(400).json({ error: "Invalid attachment data" });
          }
          result = await messaging.sendMessage(channel, phone, {
            kind: "media",
            media: mediaData,
            caption: caption || undefined,
            mediaType: mediaType === "image" ? "Image" : "Document",
          });
          row = {
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: providerMessageIdOf(result),
            contactPhone: phone,
            contactName: knownContact?.contactName ?? null,
            direction: "out",
            content: caption,
            messageType: mediaType,
            mediaUrl: savedMedia.url,
            mediaType: mediaType,
            mediaMimeType: savedMedia.mimeType,
            mediaFileName: savedMedia.fileName,
            caption: caption || null,
            status: "sent",
            readAt: now,
          };
        } else {
          result = await messaging.sendMessage(channel, phone, { kind: "text", body });
          row = {
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: providerMessageIdOf(result),
            contactPhone: phone,
            contactName: knownContact?.contactName ?? null,
            direction: "out",
            content: body,
            messageType: "text",
            status: "sent",
            readAt: now,
          };
        }

        const [saved] = await db
          .insert(chatMessages)
          .values(row)
          // The `from_me` echo may already have landed and inserted this row
          // (same provider id); upsert so we neither duplicate nor throw.
          .onConflictDoUpdate({
            target: [chatMessages.channelId, chatMessages.providerMessageId],
            set: { status: "sent", updatedAt: now },
          })
          .returning();

        await touchChatContact(channel, phone, { lastMessageAt: now });

        res.json({ success: true, message: saved });
      } catch (error: any) {
        const providerMessage = error?.message ? String(error.message) : "Failed to send message";
        console.error("[Inbox] Send error:", providerMessage, error?.data);
        const status =
          error?.status && error.status >= 400 && error.status < 500 ? 400 : 502;
        res.status(status).json({ success: false, error: providerMessage });
      }
    }
  );

  // ---------------------------------------------------------------------------
  // Media proxy
  // ---------------------------------------------------------------------------

  /**
   * Stream a WHAPI-stored file to the browser. Needed when the webhook payload
   * carried only a media id (auto-download off), and it also keeps the channel
   * token out of the client.
   */
  app.get("/api/media/:mediaId", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const mediaId = String(req.params.mediaId ?? "").trim();
      if (!MEDIA_ID_PATTERN.test(mediaId)) {
        return res.status(400).json({ error: "Invalid media id" });
      }

      const channelId = parseOptionalId(req.query.channelId);
      if (!channelId) {
        return res.status(400).json({ error: "channelId is required" });
      }

      const userId = effectiveUserId(req);
      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== userId) {
        return res.status(404).json({ error: "Channel not found" });
      }
      if (channel.provider !== "whapi" || !channel.whapiChannelToken) {
        return res.status(400).json({ error: "Media is only available for WHAPI channels." });
      }

      const upstream = await fetchWhapiMedia(channel.whapiChannelToken, mediaId);
      if (!upstream.ok || !upstream.body) {
        const status = upstream.status === 404 ? 404 : 502;
        console.warn(
          `[Inbox] Media ${mediaId} fetch failed (${upstream.status}) for channel ${channel.id}`
        );
        return res.status(status).json({
          error:
            upstream.status === 404
              ? "Media not found or expired"
              : "Failed to fetch media from WHAPI",
        });
      }

      res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/octet-stream");
      const contentLength = upstream.headers.get("content-length");
      if (contentLength) res.setHeader("Content-Length", contentLength);
      res.setHeader("Cache-Control", "private, max-age=3600");

      Readable.fromWeb(upstream.body as any).pipe(res);
    } catch (error: any) {
      console.error("[Inbox] Media proxy error:", error?.message || error);
      if (!res.headersSent) {
        res.status(502).json({ error: "Failed to fetch media" });
      } else {
        res.end();
      }
    }
  });
}
