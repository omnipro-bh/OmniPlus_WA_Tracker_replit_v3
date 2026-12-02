import type { Express, Request, Response } from "express";
import { and, desc, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { db } from "./db";
import { chatMessages, channels } from "@shared/schema";
import type { Channel } from "@shared/schema";
import { storage } from "./storage";
import * as messaging from "./messaging";
import { listWhapiChatMessages, listWhapiChats } from "./whapi";
import { requireAuth, type AuthRequest } from "./auth";
import { isSubscriptionExempt } from "./demo-account";
import {
  extractInboxContent,
  inboxTimestampDate,
  mergeWhapiChats,
  normalizeInboxPhone,
  toIsoTimestamp,
  type InboxConversation,
  type WhapiInboxMessage,
} from "./inbox-helpers";

/**
 * WHAPI inbox: webhook ingestion + conversation APIs.
 *
 * Inbound rows land in `chat_messages` (separate from campaign `messages`,
 * which requires a job). Only WHAPI is supported for now; WAIA channels are
 * rejected by the send endpoint and never reach the webhook because their
 * payloads have no `channel_id`.
 */

const MAX_MESSAGE_LENGTH = 4096;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

function providerMessageIdOf(result: any): string | null {
  return result?.id || result?.message?.id || result?.messages?.[0]?.id || null;
}

function effectiveUserId(req: AuthRequest): number {
  return req.impersonatedUser?.id || req.userId!;
}

/** Store every new inbound message from a WHAPI webhook payload. */
export async function processWhapiInboxPayload(
  payload: any
): Promise<{ stored: number; reason?: string }> {
  const whapiChannelId = String(payload?.channel_id ?? "").trim();
  const messages: WhapiInboxMessage[] = Array.isArray(payload?.messages) ? payload.messages : [];

  if (!whapiChannelId) return { stored: 0, reason: "missing_channel_id" };
  if (messages.length === 0) return { stored: 0, reason: "no_messages" };

  const [channel] = await db
    .select()
    .from(channels)
    .where(eq(channels.whapiChannelId, whapiChannelId))
    .limit(1);

  if (!channel || channel.provider !== "whapi") {
    console.warn(`[Inbox] WHAPI webhook for unknown channel: ${whapiChannelId}`);
    return { stored: 0, reason: "unknown_channel" };
  }

  let stored = 0;

  for (const message of messages) {
    if (!message || message.from_me === true) continue;

    const phone = normalizeInboxPhone(message.chat_id);
    if (!phone) continue;

    const providerMessageId = String(message.id ?? "").trim();
    if (!providerMessageId) continue;

    const extracted = extractInboxContent(message);
    if (!extracted) continue;

    const inserted = await db
      .insert(chatMessages)
      .values({
        userId: channel.userId,
        channelId: channel.id,
        provider: "whapi",
        providerMessageId,
        contactPhone: phone,
        contactName: message.from_name?.trim() || message.chat_name?.trim() || null,
        direction: "in",
        content: extracted.content,
        messageType: extracted.messageType.slice(0, 50),
        createdAt: inboxTimestampDate(message.timestamp),
      })
      // Duplicate deliveries are ignored by the (channel, provider id) index.
      .onConflictDoNothing({
        target: [chatMessages.channelId, chatMessages.providerMessageId],
      })
      .returning({ id: chatMessages.id });

    if (inserted.length > 0) stored += 1;
  }

  return { stored };
}

/** Conversations the DB already knows about (webhook + outbound rows). */
async function loadDbConversations(
  userId: number,
  channelId: number | null
): Promise<InboxConversation[]> {
  const channelFilter = channelId ? sql`AND m.channel_id = ${channelId}` : sql``;

  const result = await db.execute(sql`
    SELECT
      t."channelId",
      t."channelLabel",
      t."contactPhone",
      t."contactName",
      t."lastMessage",
      t."lastDirection",
      t."lastMessageAt",
      t."unreadCount"
    FROM (
      SELECT DISTINCT ON (m.channel_id, m.contact_phone)
        m.channel_id AS "channelId",
        c.label AS "channelLabel",
        m.contact_phone AS "contactPhone",
        COALESCE(
          m.contact_name,
          (
            SELECT n.contact_name
            FROM chat_messages n
            WHERE n.channel_id = m.channel_id
              AND n.contact_phone = m.contact_phone
              AND n.contact_name IS NOT NULL
            ORDER BY n.created_at DESC
            LIMIT 1
          )
        ) AS "contactName",
        m.content AS "lastMessage",
        m.direction AS "lastDirection",
        m.created_at AS "lastMessageAt",
        (
          SELECT COUNT(*)::int
          FROM chat_messages u
          WHERE u.channel_id = m.channel_id
            AND u.contact_phone = m.contact_phone
            AND u.direction = 'in'
            AND u.read_at IS NULL
        ) AS "unreadCount"
      FROM chat_messages m
      JOIN channels c ON c.id = m.channel_id
      WHERE m.user_id = ${userId} ${channelFilter}
      ORDER BY m.channel_id, m.contact_phone, m.created_at DESC, m.id DESC
    ) t
    ORDER BY t."lastMessageAt" DESC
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
  }));
}

const CHAT_LIST_TTL_MS = 20_000;
const MESSAGE_SYNC_TTL_MS = 15_000;
const SYNC_MESSAGE_COUNT = 100;

// Small in-process caches: the Inbox polls every 5-7s and each poll would
// otherwise cost a WHAPI request per open conversation.
const chatListCache = new Map<number, { at: number; chats: any[] }>();
const messageSyncCache = new Map<string, number>();

async function getWhapiChatsCached(channel: Channel, force = false): Promise<any[]> {
  const cached = chatListCache.get(channel.id);
  const now = Date.now();
  if (!force && cached && now - cached.at < CHAT_LIST_TTL_MS) return cached.chats;

  const chats = await listWhapiChats(channel.whapiChannelToken!, 100);
  chatListCache.set(channel.id, { at: now, chats });
  return chats;
}

/**
 * Pull a chat's recent history from WHAPI and cache it in `chat_messages`.
 *
 * Backfilled rows are stored as already read: they are history, not new
 * traffic, and counting them as unread would inflate every badge. Messages
 * delivered by the webhook stay unread until the conversation is opened.
 */
async function syncWhapiMessages(
  channel: Channel,
  phone: string,
  force = false
): Promise<void> {
  const token = channel.whapiChannelToken;
  if (!token) return;

  const cacheKey = `${channel.id}:${phone}`;
  const now = Date.now();
  if (!force && now - (messageSyncCache.get(cacheKey) ?? 0) < MESSAGE_SYNC_TTL_MS) return;
  messageSyncCache.set(cacheKey, now);

  const remote = await listWhapiChatMessages(token, `${phone}@s.whatsapp.net`, {
    count: SYNC_MESSAGE_COUNT,
  });

  const readAt = new Date();
  const rows = remote.flatMap((message: any) => {
    const providerMessageId = String(message?.id ?? "").trim();
    if (!providerMessageId) return [];
    const extracted = extractInboxContent(message);
    if (!extracted) return [];

    const fromMe = message?.from_me === true;
    return [
      {
        userId: channel.userId,
        channelId: channel.id,
        provider: "whapi" as const,
        providerMessageId,
        contactPhone: phone,
        contactName: fromMe ? null : message?.from_name?.trim() || null,
        direction: (fromMe ? "out" : "in") as "in" | "out",
        content: extracted.content,
        messageType: extracted.messageType.slice(0, 50),
        readAt,
        createdAt: inboxTimestampDate(message?.timestamp),
      },
    ];
  });

  if (rows.length === 0) return;

  await db
    .insert(chatMessages)
    .values(rows)
    .onConflictDoNothing({
      target: [chatMessages.channelId, chatMessages.providerMessageId],
    });
}

function parseOptionalId(value: unknown): number | null {
  const id = parseInt(String(value ?? ""), 10);
  return Number.isFinite(id) && id > 0 ? id : null;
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
      const forceSync = req.query.sync === "1" || req.query.sync === "true";

      const conversations = await loadDbConversations(userId, channelId);

      // Merge WHAPI's own chat list so contacts with no webhook traffic yet
      // still show up in the sidebar. Any WHAPI failure degrades to DB-only.
      if (channelId) {
        const channel = await storage.getChannel(channelId);
        if (
          channel &&
          channel.userId === userId &&
          channel.provider === "whapi" &&
          channel.whapiChannelToken
        ) {
          try {
            const remoteChats = await getWhapiChatsCached(channel, forceSync);
            return res.json({
              chats: mergeWhapiChats(conversations, remoteChats, {
                id: channel.id,
                label: channel.label,
              }),
            });
          } catch (error: any) {
            console.warn(
              `[Inbox] WHAPI chat list failed for channel ${channel.id}:`,
              error?.message || error
            );
          }
        }
      }

      res.json({ chats: conversations });
    } catch (error: any) {
      console.error("[Inbox] List chats error:", error);
      res.status(500).json({ error: "Failed to load conversations" });
    }
  });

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
        const beforeId = parseOptionalId(req.query.before);

        // Cache the newest history from WHAPI before reading from the DB. The
        // sync is best-effort: a WHAPI outage must not break the inbox.
        if (channelId) {
          const channel = await storage.getChannel(channelId);
          if (
            channel &&
            channel.userId === userId &&
            channel.provider === "whapi" &&
            channel.whapiChannelToken
          ) {
            try {
              await syncWhapiMessages(
                channel,
                phone,
                req.query.sync === "1" || req.query.sync === "true"
              );
            } catch (error: any) {
              console.warn(
                `[Inbox] WHAPI history sync failed for ${phone}:`,
                error?.message || error
              );
            }
          }
        }

        const conditions = [
          eq(chatMessages.userId, userId),
          eq(chatMessages.contactPhone, phone),
        ];
        if (channelId) conditions.push(eq(chatMessages.channelId, channelId));
        if (beforeId) conditions.push(lt(chatMessages.id, beforeId));

        const rows = await db
          .select()
          .from(chatMessages)
          .where(and(...conditions))
          .orderBy(desc(chatMessages.id))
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
        if (!body) {
          return res.status(400).json({ error: "Message body is required" });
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

        const result = await messaging.sendMessage(channel, phone, {
          kind: "text",
          body,
        });

        // Keep the conversation's display name: outbound rows have no name of
        // their own, so carry over the last name we learned from this contact.
        const [knownContact] = await db
          .select({ contactName: chatMessages.contactName })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.channelId, channel.id),
              eq(chatMessages.contactPhone, phone),
              isNotNull(chatMessages.contactName)
            )
          )
          .orderBy(desc(chatMessages.createdAt))
          .limit(1);

        const [saved] = await db
          .insert(chatMessages)
          .values({
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: providerMessageIdOf(result),
            contactPhone: phone,
            contactName: knownContact?.contactName ?? null,
            direction: "out",
            content: body,
            messageType: "text",
            readAt: new Date(),
          })
          .returning();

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
}
