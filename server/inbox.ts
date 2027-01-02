import type { Express, NextFunction, Request, Response } from "express";
import { Readable } from "node:stream";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "./db";
import { branches, chatContacts, chatLabels, chatMessages, channels, departments, labels, users } from "@shared/schema";
import type { Channel, InsertChatMessage } from "@shared/schema";
import { storage } from "./storage";
import * as messaging from "./messaging";
import type { OutboundMessage } from "./messaging/types";
import { inboxPacer } from "./inbox-pacing";
import {
  fetchWhapiMedia,
  buildVcard,
  getWhapiCatalog,
  getWhapiProduct,
  type WhapiProduct,
} from "./whapi";
import {
  buildProductPayload,
  extractSentProductInfo,
  findCatalogProduct,
  indexCatalogProducts,
  mergeWhapiProduct,
} from "./catalog-products";
import {
  deleteWhapiMessage,
  forwardWhapiMessage,
  getWhapiGroup,
  patchWhapiChat,
  pinWhapiMessage,
  reactToWhapiMessage,
  starWhapiMessage,
  syncWhapiContacts,
  unpinWhapiMessage,
  whapiChatId,
} from "./whapi";
import {
  effectiveUserId,
  identityUserId,
  requireAuth,
  type AuthRequest,
} from "./auth";
import { isSubscriptionExempt } from "./demo-account";
import {
  buildChatMessageRow,
  catalogUnavailableMessage,
  getInboxSyncJob,
  neutralSyncError,
  refreshContactProfile,
  reopenResolvedChat,
  startFullChannelSync,
  syncChatHistory,
} from "./inbox-sync";
import { UPLOADS_ROOT, UPLOADS_URL_PREFIX, resolveUploadPath } from "./uploads";
import {
  EMPTY_INBOX_SEARCH,
  buildGroupMember,
  extractInboxCall,
  extractInboxEventEdit,
  extractInboxEventResponse,
  extractInboxEventUpdate,
  extractInboxPollUpdate,
  extractInboxReaction,
  inboxSendRecipient,
  isGroupChatId,
  isGroupChatPhone,
  isRawContactName,
  normalizeDeviceType,
  normalizeInboxPhone,
  parseChatFilter,
  parseChatStatus,
  parseInboxSearch,
  sortGroupMembers,
  toIsoTimestamp,
  type ChatFilter,
  type InboxConversation,
  type InboxPollUpdate,
  type InboxSearch,
  type WhapiInboxMessage,
} from "./inbox-helpers";
import { applyNewsletterPollUpdates, ingestNewsletterPayload } from "./newsletters";
import { inboundChannelInactiveReason, resolveAllowedChannelIds } from "./channel-access";
import {
  branchHierarchyCondition,
  chatMatchesScope,
  chatScopeForbiddenMessage,
  chatScopeSql,
  loadChatScopeAccess,
  loadChatScopeSubject,
  type ChatScopeAccess,
} from "./chat-scope";
import { resolveOptionalBranch } from "./branches";
import { shedWhenSaturated } from "./health";
import { resolveInboxAccess } from "./plan-access";
import { isTenantBlocked } from "./account-guard";
import { notifyTenant } from "./push";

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
/** WhatsApp lets you edit a sent message for ~15 minutes; mirror that here. */
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 50;
// "Load More" widens the window past the default; cap it so a single request
// never pulls an unbounded number of rows.
const MAX_PAGE_SIZE = 1000;
// Conversation list pagination. The page size stays bounded (200 max) so a
// tenant with thousands of chats still fetches a small first payload.
const DEFAULT_CHATS_PAGE_SIZE = 50;
const MAX_CHATS_PAGE_SIZE = 200;
// WHAPI media ids look like "abc123-1a2b-3c4d"; the pattern also blocks path tricks.
const MEDIA_ID_PATTERN = /^[A-Za-z0-9]+-[0-9a-fA-F-]+$/;

function providerMessageIdOf(result: any): string | null {
  return result?.id || result?.message?.id || result?.messages?.[0]?.id || null;
}

/**
 * Resolve the provider recipient for an Inbox chat. Stored contact keys are
 * digits-only, but WHAPI needs `@g.us` for groups (from `is_group` or the
 * legacy group-id pattern) and plain digits for 1:1 chats.
 */
async function resolveInboxSendRecipient(
  channelId: number,
  contactPhone: string
): Promise<string> {
  const digits = String(contactPhone ?? "").replace(/[^0-9]/g, "");
  const [contact] = await db
    .select({ isGroup: chatContacts.isGroup })
    .from(chatContacts)
    .where(
      and(
        eq(chatContacts.channelId, channelId),
        eq(chatContacts.contactPhone, digits)
      )
    )
    .limit(1);
  return inboxSendRecipient(contactPhone, contact?.isGroup === true);
}

/**
 * Outbound Inbox send with per-channel burst pacing. This wrapper is the ONLY
 * caller of the pacer; workflow/chatbot sends use `messaging.sendMessage`
 * directly and must stay immediate. It also centralises group JID resolution
 * so every Inbox send path (text, media, template, catalog, poll, event,
 * location, contact, edit) addresses groups correctly.
 */
async function sendInboxMessage(channel: Channel, phone: string, message: OutboundMessage) {
  const recipient = await resolveInboxSendRecipient(channel.id, phone);
  return inboxPacer.send(channel.id, () => messaging.sendMessage(channel, recipient, message));
}

function parseOptionalId(value: unknown): number | null {
  const id = parseInt(String(value ?? ""), 10);
  return Number.isFinite(id) && id > 0 ? id : null;
}

function parseChatsLimit(value: unknown): number {
  const limit = parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(limit) || limit <= 0) return DEFAULT_CHATS_PAGE_SIZE;
  return Math.min(limit, MAX_CHATS_PAGE_SIZE);
}

function parseOffset(value: unknown): number {
  const offset = parseInt(String(value ?? ""), 10);
  return Number.isFinite(offset) && offset > 0 ? offset : 0;
}

const INBOX_MEDIA_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/3gpp": "3gp",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/webm": "weba",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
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

/**
 * Resolve a stored media reference to a value WHAPI accepts in the `media`
 * field: a public URL (upload-from-url), or the provider media id (no upload).
 */
function resolveOriginalMedia(
  mediaUrl: string | null | undefined,
  mediaId: string | null | undefined
): string | null {
  if (mediaUrl) {
    if (/^https?:\/\//i.test(mediaUrl)) return mediaUrl;
    if (mediaUrl.startsWith("/")) {
      const origin = process.env.APP_ORIGIN || "https://wt.omniplus-bh.com";
      return `${origin.replace(/\/+$/, "")}${mediaUrl}`;
    }
    return mediaUrl;
  }
  if (mediaId) return mediaId;
  return null;
}

const TEMPLATE_MEDIA_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  mp4: "video/mp4",
  mov: "video/quicktime",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

/** Template buttons stored as `{id, type, text|title, value, url…}`. */
function normalizeTemplateButtons(raw: unknown): Array<{
  id: string;
  type: string;
  title: string;
  url?: string;
  phone_number?: string;
  copy_code?: string;
}> {
  if (!Array.isArray(raw)) return [];
  const buttons: Array<{
    id: string;
    type: string;
    title: string;
    url?: string;
    phone_number?: string;
    copy_code?: string;
  }> = [];
  raw.forEach((entry, index) => {
    if (!entry || typeof entry !== "object") return;
    const button = entry as Record<string, unknown>;
    const title = String(button.title ?? button.text ?? "").trim();
    if (!title) return;
    const normalized: (typeof buttons)[number] = {
      id: String(button.id ?? `btn-${index + 1}`),
      type: String(button.type ?? "quick_reply"),
      title,
    };
    if (button.url) normalized.url = String(button.url);
    if (button.phone_number) normalized.phone_number = String(button.phone_number);
    if (button.copy_code) normalized.copy_code = String(button.copy_code);
    buttons.push(normalized);
  });
  // WhatsApp supports at most three reply buttons.
  return buttons.slice(0, 3);
}

/**
 * Resolve a template's media upload to something WHAPI can send: a base64 data
 * URL for files kept on this server, or the provider media id otherwise.
 */
async function resolveTemplateMedia(
  mediaUploadId: number,
  messageType: string
): Promise<{
  media: string;
  mediaUrl: string | null;
  mediaId: string | null;
  mediaType: "Image" | "Video" | "Document";
  mimeType: string | null;
  fileName: string | null;
} | null> {
  const upload = await storage.getMediaUpload(mediaUploadId);
  if (!upload) return null;

  const fileName = upload.fileName ?? null;
  const extension = (fileName?.split(".").pop() ?? "").toLowerCase();
  const mimeType = TEMPLATE_MEDIA_MIME[extension] ?? null;
  const mediaType: "Image" | "Video" | "Document" = messageType.startsWith("image")
    ? "Image"
    : messageType.startsWith("video")
      ? "Video"
      : upload.fileType === "image"
        ? "Image"
        : upload.fileType === "video"
          ? "Video"
          : "Document";

  if (upload.whapiMediaId?.startsWith("local-") && fileName) {
    const filePath = resolveUploadPath(...fileName.split("/").filter(Boolean));
    if (!filePath || !fs.existsSync(filePath)) {
      console.warn(`[Inbox] Template media missing on disk: ${fileName}`);
      return null;
    }
    const buffer = fs.readFileSync(filePath);
    return {
      media: `data:${mimeType ?? "application/octet-stream"};base64,${buffer.toString("base64")}`,
      mediaUrl: `${UPLOADS_URL_PREFIX}/${fileName}`,
      mediaId: null,
      mediaType,
      mimeType,
      fileName,
    };
  }

  if (upload.whapiMediaId) {
    return {
      media: upload.whapiMediaId,
      mediaUrl: null,
      mediaId: upload.whapiMediaId,
      mediaType,
      mimeType,
      fileName,
    };
  }

  return null;
}

/** Keep the sidebar row in step with whatever the webhook just delivered. */
async function touchChatContact(
  channel: Channel,
  phone: string,
  options: {
    contactName?: string | null;
    lastMessageAt?: Date | null;
    deviceType?: string | null;
    isGroup?: boolean;
  }
): Promise<void> {
  const now = new Date();
  const isGroup = options.isGroup === true || isGroupChatPhone(phone);
  const providedName = options.contactName?.trim() || null;
  // Never store the raw id as a display name; it would hide a real subject/name
  // learned earlier and render as an ugly placeholder in the conversation list.
  const contactName = isRawContactName(providedName, phone) ? null : providedName;
  await db
    .insert(chatContacts)
    .values({
      userId: channel.userId,
      channelId: channel.id,
      provider: "whapi",
      contactPhone: phone,
      contactName,
      isGroup,
      lastMessageAt: options.lastMessageAt ?? null,
      deviceType: options.deviceType ?? null,
      lastSyncedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [chatContacts.channelId, chatContacts.contactPhone],
      set: {
        contactName: sql`COALESCE(excluded.contact_name, ${chatContacts.contactName})`,
        // A group stays a group: a later touch (send, note, call log, or a
        // sync that temporarily lost the group suffix) must never flip it off.
        isGroup: sql`${chatContacts.isGroup} OR excluded.is_group`,
        // A known device is never downgraded to NULL/unknown by a later insert.
        deviceType: sql`COALESCE(excluded.device_type, ${chatContacts.deviceType})`,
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
): Promise<{ stored: number; statuses: number; reactions: number; reason?: string }> {
  const whapiChannelId = String(payload?.channel_id ?? "").trim();
  const messages: WhapiInboxMessage[] = Array.isArray(payload?.messages) ? payload.messages : [];
  const statuses: any[] = Array.isArray(payload?.statuses) ? payload.statuses : [];
  const messageUpdates: any[] = Array.isArray(payload?.messages_updates)
    ? payload.messages_updates
    : [];
  const calls: any[] = Array.isArray(payload?.calls) ? payload.calls : [];

  if (!whapiChannelId) return { stored: 0, statuses: 0, reactions: 0, reason: "missing_channel_id" };
  if (
    messages.length === 0 &&
    statuses.length === 0 &&
    messageUpdates.length === 0 &&
    calls.length === 0
  ) {
    return { stored: 0, statuses: 0, reactions: 0, reason: "no_messages" };
  }

  const [channel] = await db
    .select()
    .from(channels)
    .where(eq(channels.whapiChannelId, whapiChannelId))
    .limit(1);

  if (!channel || channel.provider !== "whapi") {
    console.warn(`[Inbox] WHAPI webhook for unknown channel: ${whapiChannelId}`);
    return { stored: 0, statuses: 0, reactions: 0, reason: "unknown_channel" };
  }

  // An inactive channel (paused/expired/stopped/unauthorized) must not ingest
  // messages or fire push notifications. This sits before every write —
  // newsletter posts included — so the Inbox and push stay consistent.
  const inactiveReason = inboundChannelInactiveReason(channel);
  if (inactiveReason) {
    console.log(
      `[Inbox] Skipped message for inactive channel ${channel.id} (${inactiveReason}).`
    );
    return { stored: 0, statuses: 0, reactions: 0, reason: "inactive_channel" };
  }

  // A suspended (or banned) account stops receiving anything: the channel
  // belongs to the account, so the account's status is the gate. This sits
  // before every write — newsletter posts included — because nothing should be
  // stored for a tenant that cannot use the app.
  if (await isTenantBlocked(channel.userId)) {
    console.log(
      `[Inbox] Skipped ${messages.length} message(s) for channel ${channel.id}: the account is suspended.`
    );
    return { stored: 0, statuses: 0, reactions: 0, reason: "account_suspended" };
  }

  let stored = 0;
  let reactions = 0;
  // Snapshot of the most recent inbound customer message, for the push summary.
  let lastInbound: { name: string; phone: string; snippet: string } | null = null;

  // WhatsApp Channels (newsletters) are broadcast-only: `normalizeInboxPhone`
  // rejects their `@newsletter` chat ids below, so they are ingested first.
  // Failures are logged, never thrown — a malformed channel post must not drop
  // the rest of the batch, and the endpoint must stay 200 for the gateway.
  try {
    const channelPosts = await ingestNewsletterPayload(channel, messages);
    const pollPatches = await applyNewsletterPollUpdates(channel, messageUpdates);
    if (channelPosts > 0 || pollPatches > 0) {
      console.log(
        `[Inbox] Channel posts stored=${channelPosts} pollUpdates=${pollPatches} (channel ${channel.id})`
      );
    }
  } catch (error: any) {
    console.error("[Inbox] Channel post ingestion failed:", error?.message || error);
  }

  // The Inbox is plan-gated: a tenant without `inboxAccess` must not have chat
  // rows written for it. WhatsApp Channels posts above are a separate feature
  // (`newsletterAccess`), which is why this check comes after them.
  if (messages.length > 0 && !(await resolveInboxAccess(channel.userId))) {
    console.log(
      `[Inbox] Skipped ${messages.length} message(s) for channel ${channel.id}: the plan does not include the Inbox.`
    );
    return { stored: 0, statuses: 0, reactions: 0, reason: "inbox_access_denied" };
  }

  for (const message of messages) {
    // Reactions target an existing message; they never become rows of their own.
    const reaction = extractInboxReaction(message);
    if (reaction) {
      if (await applyInboxReaction(channel.id, reaction.targetId, reaction.emoji)) {
        reactions += 1;
      }
      continue;
    }

    // Event RSVPs and edits patch the existing event row.
    const eventResponse = extractInboxEventResponse(message);
    if (eventResponse) {
      if (await applyInboxEventResponse(channel, eventResponse)) {
        reactions += 1;
      }
      continue;
    }
    const eventEdit = extractInboxEventEdit(message);
    if (eventEdit) {
      await applyInboxEventEdit(channel.id, eventEdit);
      continue;
    }

    const phone = normalizeInboxPhone(message?.chat_id);
    if (!phone) continue;

    // Accept both inbound and outbound (from_me) messages. Messages sent via our
    // own API are already inserted by the send endpoint under the same provider
    // id, so the dedupe index below prevents a duplicate; messages sent from the
    // phone/Meta Business app arrive here only as `from_me` echoes and must be
    // stored.
    const fromMe = message?.from_me === true;
    // A group's `chat_contacts.contact_name` must stay the group subject; the
    // sender's `from_name` belongs on the message row (sender attribution), not
    // the chat row. Detect groups from the raw JID and the stored-id heuristic
    // (covers legacy rows and providers that omit the suffix on some events).
    const isGroup = isGroupChatId(message?.chat_id) || isGroupChatPhone(phone);
    const row = buildChatMessageRow(channel, phone, message, {
      readAt: fromMe ? new Date() : null,
    });
    if (!row) continue;

    // Private notes are local-only and never leave via WhatsApp; a stray
    // `direction = 'note'`/private row must never be re-ingested or echoed.
    if (row.isPrivate) continue;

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
      // The customer's device comes from inbound (not from_me) messages; our own
      // echoes report `api`/`system`, which normalizeDeviceType maps to null.
      const deviceType = fromMe ? null : normalizeDeviceType(message?.source);
      await touchChatContact(channel, phone, {
        // Chat row name: the group subject for groups, the contact's own name
        // otherwise. null keeps whatever name is already stored.
        contactName: isGroup ? (message.chat_name?.trim() || null) : row.contactName ?? null,
        lastMessageAt: row.createdAt ?? null,
        deviceType,
        isGroup,
      });
      if (isGroup) {
        // Webhook messages rarely carry the group subject/avatar reliably, and
        // the chat-list sync can be quota-limited. Hydrate via GET /groups/{id}
        // in the background; the 24h TTL inside prevents repeated lookups.
        void refreshContactProfile(channel, phone).catch((error: any) => {
          console.error("[Inbox] Group metadata refresh failed:", error?.message || error);
        });
      }
      // A customer reply reopens a resolved conversation. Outbound/from_me
      // echoes are our own agent (or the phone owner) and never reopen it.
      if (!fromMe) {
        await reopenResolvedChat(channel.id, phone);
        lastInbound = {
          name: row.contactName?.trim() || (isGroup ? (message.chat_name?.trim() || "Group") : `+${phone}`),
          phone,
          snippet: (row.content ?? "").trim().slice(0, 160),
        };
      }
    }
  }

  const statusUpdates = statuses.length > 0 ? await applyWhapiStatuses(channel, statuses) : 0;

  // Call-log events (`calls.post`) become centered system rows. Only the
  // terminal `missed`/`answered` states are stored; the gateway's `id` is stable
  // across a call's lifecycle, so the dedupe index absorbs any re-delivery.
  for (const rawCall of calls) {
    const call = extractInboxCall(rawCall);
    if (!call) continue;

    const providerMessageId = String(rawCall?.id ?? "").trim();
    if (!providerMessageId) continue;

    const chatId = String(rawCall?.chat_id ?? rawCall?.from ?? "");
    const phone = normalizeInboxPhone(chatId);
    if (!phone) continue;

    const createdAt = call.call.timestamp ? new Date(call.call.timestamp) : new Date();
    const inserted = await db
      .insert(chatMessages)
      .values({
        userId: channel.userId,
        channelId: channel.id,
        provider: "whapi",
        providerMessageId,
        contactPhone: phone,
        contactName: null,
        direction: "in",
        content: call.content,
        messageType: "call",
        sender: "system",
        payload: { call: call.call },
        createdAt,
        updatedAt: new Date(),
      })
      .onConflictDoNothing({
        target: [chatMessages.channelId, chatMessages.providerMessageId],
      })
      .returning({ id: chatMessages.id });

    if (inserted.length > 0) {
      stored += 1;
      await touchChatContact(channel, phone, { lastMessageAt: createdAt });
    }
  }

  // `messages.patch` updates carry the full RSVP list for events (with the
  // GOING / NOT_GOING value), which the `action.event_response` trigger omits,
  // and the updated result counts for polls after each vote.
  for (const update of messageUpdates) {
    const eventUpdate = extractInboxEventUpdate(update);
    if (eventUpdate && eventUpdate.responses.length > 0) {
      await applyInboxEventResponses(
        channel.id,
        eventUpdate.targetId,
        eventUpdate.chatId,
        eventUpdate.responses
      );
    }

    const pollUpdate = extractInboxPollUpdate(update);
    if (pollUpdate && pollUpdate.targetId && pollUpdate.poll) {
      if (await applyInboxPollUpdate(channel, pollUpdate.targetId, pollUpdate.poll)) {
        reactions += 1;
      }
    }
  }

  if (stored > 0 && lastInbound) {
    // Fire-and-forget: a push failure must never fail the webhook ack.
    notifyTenant(
      channel.userId,
      {
        title: `New message from ${lastInbound.name}`,
        body: lastInbound.snippet || undefined,
        url: "/inbox",
        tag: `inbox-${channel.id}-${lastInbound.phone}`,
      },
      channel.id
    ).catch((error: any) => {
      console.error("[Inbox] Push notify failed:", error?.message || error);
    });
  }

  return { stored, statuses: statusUpdates, reactions };
}

/** Store the latest reaction on the target message. False when it is not stored yet. */
async function applyInboxReaction(
  channelId: number,
  targetId: string,
  emoji: string
): Promise<boolean> {
  const [updated] = await db
    .update(chatMessages)
    .set({ reaction: emoji || null, updatedAt: new Date() })
    .where(
      and(
        eq(chatMessages.channelId, channelId),
        eq(chatMessages.providerMessageId, targetId)
      )
    )
    .returning({ id: chatMessages.id });
  return Boolean(updated);
}

/** Insert a centered system notification (poll vote / event RSVP) into the chat. */
async function insertInboxSystemMessage(
  channel: Channel,
  phone: string,
  content: string,
  dedupeKey: string
): Promise<void> {
  const inserted = await db
    .insert(chatMessages)
    .values({
      userId: channel.userId,
      channelId: channel.id,
      provider: "whapi",
      providerMessageId: dedupeKey,
      contactPhone: phone,
      contactName: null,
      direction: "in",
      sender: "system",
      content,
      messageType: "system",
      payload: {},
      readAt: null,
    })
    .onConflictDoNothing({
      target: [chatMessages.channelId, chatMessages.providerMessageId],
    })
    .returning({ id: chatMessages.id });

  if (inserted.length > 0) {
    await touchChatContact(channel, phone, { lastMessageAt: new Date() });
  }
}

/** Merge a poll's updated result counts into the target message's `payload.poll`. */
async function applyInboxPollUpdate(
  channel: Channel,
  targetId: string,
  poll: NonNullable<InboxPollUpdate["poll"]>
): Promise<boolean> {
  const [row] = await db
    .select({
      id: chatMessages.id,
      payload: chatMessages.payload,
      contactPhone: chatMessages.contactPhone,
    })
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.channelId, channel.id),
        eq(chatMessages.providerMessageId, targetId)
      )
    )
    .limit(1);

  if (!row) return false;

  const currentPayload = messagePayloadObject(row);
  const currentPoll = (currentPayload.poll ?? {}) as Record<string, any>;
  const currentCounts = Array.isArray(currentPoll.counts)
    ? (currentPoll.counts as number[])
    : [];
  // Preserve the stored question/options when a patch omits them, but always
  // overwrite the counts/total — that is the whole point of the vote update.
  const nextPoll = {
    ...currentPoll,
    question: poll.question ?? currentPoll.question ?? "Poll",
    options:
      Array.isArray(poll.options) && poll.options.length > 0
        ? poll.options
        : currentPoll.options ?? [],
    counts: poll.counts,
    total: poll.total,
    endTime: poll.endTime,
    multiSelect: poll.multiSelect,
    closed: poll.closed,
    correctAnswer: poll.correctAnswer ?? currentPoll.correctAnswer ?? null,
  };

  await db
    .update(chatMessages)
    .set({ payload: { ...currentPayload, poll: nextPoll }, updatedAt: new Date() })
    .where(eq(chatMessages.id, row.id));

  // Notify the agent only when the vote actually changed the counts (a
  // re-delivered patch carries the same numbers and must not re-notify).
  const countsChanged =
    currentCounts.length !== poll.counts.length ||
    currentCounts.some((count, index) => count !== poll.counts[index]);
  if (countsChanged) {
    const breakdown = poll.options
      .map((option, index) => `${option} ${poll.counts[index] ?? 0}`)
      .join(" / ");
    await insertInboxSystemMessage(
      channel,
      row.contactPhone,
      `📊 Poll vote received: ${breakdown}`,
      `system-poll-vote-${targetId}-${Date.now()}`
    );
  }

  return true;
}

/** Read a message's payload as a plain object (jsonb may arrive parsed or string). */
function messagePayloadObject(row: { payload?: unknown } | null | undefined): Record<string, any> {
  const payload = row?.payload;
  if (payload && typeof payload === "object") return payload as Record<string, any>;
  if (typeof payload === "string") {
    try {
      const parsed = JSON.parse(payload);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/** The device-stable stub of a WhatsApp message id (everything before the last `-`). */
function messageIdStub(messageId: string): string {
  const index = messageId.lastIndexOf("-");
  return index > 0 ? messageId.slice(0, index) : messageId;
}

/** Merge one RSVP into the target event's `payload.event.responses` list. */
async function applyInboxEventResponse(
  channel: Channel,
  eventResponse: {
    targetId: string | null;
    chatId: string | null;
    participant: string;
    name: string | null;
    response: "GOING" | "NOT_GOING" | "UNKNOWN";
    timestamp: number | null;
  }
): Promise<boolean> {
  // Row-lock + merge in one transaction so concurrent RSVPs (or an RSVP racing
  // an edit) can never clobber each other's read-modify-write on the payload.
  const result = await db.transaction(async (tx) => {
    let row: any = null;

    // 1. Exact target id, then the device-stable stub (the webhook references
    //    the phone's id, which shares its stub with our stored API id).
    if (eventResponse.targetId) {
      const stub = messageIdStub(eventResponse.targetId);
      const locked = await tx.execute(sql`
        SELECT id, payload, contact_phone FROM chat_messages
        WHERE channel_id = ${channel.id}
          AND message_type = 'event'
          AND (
            provider_message_id = ${eventResponse.targetId}
            OR provider_message_id LIKE ${stub + "-%"}
          )
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
      `);
      row = ((locked as any).rows ?? [])[0];
    }

    // 2. Fall back to the most recent event in the same chat.
    if (!row && eventResponse.chatId) {
      const phone = normalizeInboxPhone(eventResponse.chatId);
      if (phone) {
        const locked = await tx.execute(sql`
          SELECT id, payload, contact_phone FROM chat_messages
          WHERE channel_id = ${channel.id}
            AND contact_phone = ${phone}
            AND message_type = 'event'
          ORDER BY created_at DESC
          LIMIT 1
          FOR UPDATE
        `);
        row = ((locked as any).rows ?? [])[0];
      }
    }

    if (!row) return { changed: false, phone: null as string | null };

    const payload = messagePayloadObject(row);
    const event = (payload.event ?? {}) as Record<string, any>;
    const existing = Array.isArray(event.responses) ? (event.responses as any[]) : [];
    const oldEntry = existing.find(
      (item) => item?.participant === eventResponse.participant
    );
    const oldResponse = oldEntry?.response;
    const next = existing.filter(
      (item) => item?.participant !== eventResponse.participant
    );
    next.push({
      participant: eventResponse.participant,
      name: eventResponse.name,
      response: eventResponse.response,
      timestamp: eventResponse.timestamp,
    });

    await tx
      .update(chatMessages)
      .set({ payload: { ...payload, event: { ...event, responses: next } }, updatedAt: new Date() })
      .where(eq(chatMessages.id, Number(row.id)));
    return {
      changed: oldResponse !== eventResponse.response,
      phone: String(row.contact_phone || ""),
    };
  });

  // Notify the agent on a new or changed RSVP (re-delivery is a no-op).
  if (result.changed && result.phone) {
    const label =
      eventResponse.response === "GOING"
        ? "Going"
        : eventResponse.response === "NOT_GOING"
          ? "Not going"
          : "Maybe";
    const who = eventResponse.name ? ` (${eventResponse.name})` : "";
    await insertInboxSystemMessage(
      channel,
      result.phone,
      `📅 Event RSVP: ${label}${who}`,
      `system-event-rsvp-${eventResponse.targetId ?? "chat"}-${eventResponse.participant}-${Date.now()}`
    );
  }

  return result.changed;
}

/**
 * Replace an event's full RSVP list from a `messages.patch` update. Unlike
 * `applyInboxEventResponse` (which merges one participant), the patch carries
 * the authoritative list including GOING / NOT_GOING, so it overwrites.
 */
async function applyInboxEventResponses(
  channelId: number,
  targetId: string | null,
  chatId: string | null,
  responses: Array<{ participant: string; name: string | null; response: string; timestamp: number | null }>
): Promise<boolean> {
  return db.transaction(async (tx) => {
    let row: any = null;
    if (targetId) {
      const stub = messageIdStub(targetId);
      const locked = await tx.execute(sql`
        SELECT id, payload FROM chat_messages
        WHERE channel_id = ${channelId}
          AND message_type = 'event'
          AND (provider_message_id = ${targetId} OR provider_message_id LIKE ${stub + "-%"})
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
      `);
      row = ((locked as any).rows ?? [])[0];
    }
    if (!row && chatId) {
      const phone = normalizeInboxPhone(chatId);
      if (phone) {
        const locked = await tx.execute(sql`
          SELECT id, payload FROM chat_messages
          WHERE channel_id = ${channelId}
            AND contact_phone = ${phone}
            AND message_type = 'event'
          ORDER BY created_at DESC
          LIMIT 1
          FOR UPDATE
        `);
        row = ((locked as any).rows ?? [])[0];
      }
    }
    if (!row) return false;

    const payload = messagePayloadObject(row);
    const event = (payload.event ?? {}) as Record<string, any>;
    await tx
      .update(chatMessages)
      .set({ payload: { ...payload, event: { ...event, responses } }, updatedAt: new Date() })
      .where(eq(chatMessages.id, Number(row.id)));
    return true;
  });
}

/** Apply an edit action to an existing event row (title/description/time/etc.). */
async function applyInboxEventEdit(
  channelId: number,
  edit: {
    targetId: string;
    title: string | null;
    description: string | null;
    startTime: number | null;
    joinLink: string | null;
    isCanceled: boolean | null;
    responses: Array<{ participant: string; response: string; timestamp: number | null }> | null;
  }
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const locked = await tx.execute(sql`
      SELECT id, payload, content FROM chat_messages
      WHERE channel_id = ${channelId} AND provider_message_id = ${edit.targetId}
      FOR UPDATE
    `);
    const row = ((locked as any).rows ?? [])[0];
    if (!row) return false;

    const payload = messagePayloadObject(row);
    const event = (payload.event ?? {}) as Record<string, any>;
    const merged = { ...event };
    if (edit.title !== null) merged.title = edit.title;
    if (edit.description !== null) merged.description = edit.description;
    if (edit.startTime !== null) merged.startTime = edit.startTime;
    if (edit.joinLink !== null) merged.joinLink = edit.joinLink;
    if (edit.isCanceled !== null) merged.isCanceled = edit.isCanceled;
    if (edit.responses !== null) merged.responses = edit.responses;

    await tx
      .update(chatMessages)
      .set({
        content: edit.title !== null ? edit.title : (row.content as string | null) ?? "",
        payload: { ...payload, event: merged },
        updatedAt: new Date(),
      })
      .where(eq(chatMessages.id, Number(row.id)));
    return true;
  });
}

/** Sidebar counters for the filter tabs (same join as the list). */
export interface InboxChatCounts {
  all: number;
  unread: number;
  mine: number;
  unassigned: number;
  resolved: number;
  groups: number;
  chatbot: number;
}

/**
 * Distinct chats with unread messages, across connected channels only.
 *
 * The sidebar badge is a triage count: one number per conversation that needs
 * attention, not one per message. Two chats with 30 unread messages between
 * them must read "2", matching the Inbox "Unread" tab.
 *
 * Channels that are not currently connected (QR pending, paused) are excluded:
 * their chats cannot be opened to clear the unread, so counting them would
 * leave the badge permanently stuck.
 */
/** Build `AND <column> IN (...)` for a channel access allow-list (null/empty = no filter). */
function allowedChannelsSql(column: string, ids: number[] | null | undefined): SQL {
  if (!ids || ids.length === 0) return sql``;
  return sql`AND ${sql.raw(column)} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`;
}

/**
 * Group classification fallback for legacy rows saved before the webhook set
 * is_group: stored group ids are digits-only and either longer than E.164's
 * 15-digit max or use WhatsApp's `120363…` group prefix.
 *
 * Expects the query aliases `ct` (chat_contacts) and `l` (last message).
 */
function inboxIsGroupSql(resolvedPhone: SQL): SQL {
  return sql`(
    COALESCE(ct.is_group, false) = true
    OR COALESCE(${resolvedPhone}, '') ~ '^[0-9]{16,}$'
    OR COALESCE(${resolvedPhone}, '') ~ '^120363[0-9]{6,}$'
  )`;
}

/**
 * Command-palette search clause shared by the conversation list and the tab
 * counts so a filtered tab badge always matches the list it represents.
 * Expects aliases `ct` (chat_contacts), `l` (last message CTE) and `a`
 * (assigned user); `ct`/`l` must expose contact_name and channel/phone.
 */
function inboxSearchSql(search: InboxSearch, userId: number, identityId: number): SQL {
  const likePattern = (value: string) =>
    `%${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  const clauses: SQL[] = [];
  if (search.text) {
    const term = likePattern(search.text);
    const digits = search.text.replace(/\D/g, "");
    clauses.push(sql`(
      COALESCE(ct.contact_name, l.contact_name) ILIKE ${term}
      ${digits ? sql`OR COALESCE(ct.contact_phone, l.contact_phone) LIKE ${likePattern(digits)}` : sql``}
    )`);
  }
  if (search.name) {
    clauses.push(sql`COALESCE(ct.contact_name, l.contact_name) ILIKE ${likePattern(search.name)}`);
  }
  if (search.label) {
    // Message-only conversations have no `chat_contacts` row, so they cannot
    // carry a label — the EXISTS naturally excludes them.
    clauses.push(sql`EXISTS (
      SELECT 1 FROM chat_labels cl
      JOIN labels lb ON lb.id = cl.label_id
      WHERE cl.chat_contact_id = ct.id
        AND lb.name ILIKE ${likePattern(search.label)}
    )`);
  }
  if (search.agent) {
    clauses.push(
      search.agent.trim().toLowerCase() === "me"
        ? sql`ct.assigned_to = ${identityId}`
        : sql`a.name ILIKE ${likePattern(search.agent)}`
    );
  }
  if (search.message) {
    clauses.push(sql`EXISTS (
      SELECT 1 FROM chat_messages sm
      WHERE sm.user_id = ${userId}
        AND sm.channel_id = COALESCE(ct.channel_id, l.channel_id)
        AND sm.contact_phone = COALESCE(ct.contact_phone, l.contact_phone)
        AND sm.content ILIKE ${likePattern(search.message)}
    )`);
  }
  return clauses.length > 0 ? sql`AND ${sql.join(clauses, sql` AND `)}` : sql``;
}

/**
 * Filter predicate shared by the list query and tab counts.
 * Expects aliases `ct`, `l`, `bl` and `un`.
 */
function inboxFilterSql(filter: ChatFilter | null, identityId: number): SQL {
  if (filter === null) return sql`TRUE`;
  const resolvedPhone = sql`COALESCE(ct.contact_phone, l.contact_phone)`;
  const isGroupExpr = inboxIsGroupSql(resolvedPhone);
  const notGroup = sql`(${isGroupExpr}) = false`;
  const statusExpr = sql`COALESCE(ct.status, 'open')`;
  switch (filter) {
    case "groups":
      return isGroupExpr;
    case "chatbot":
      // Bot is still handling it AND the most recent real message (ignoring
      // private notes and call logs) was sent by the bot — never a human.
      return sql`COALESCE(ct.is_bot_active, false) = true AND ${notGroup} AND COALESCE(bl.sender, '') = 'bot'`;
    case "resolved":
      return sql`${statusExpr} = 'resolved' AND ${notGroup}`;
    case "unassigned":
      return sql`${statusExpr} = 'open' AND ct.assigned_to IS NULL AND ${notGroup}`;
    case "mine":
      return sql`${statusExpr} = 'open' AND ct.assigned_to = ${identityId} AND ${notGroup}`;
    case "unread":
      // Matches the sidebar Unread tab: any conversation with unread inbound
      // messages, regardless of open/resolved or group state.
      return sql`COALESCE(un.unread_count, 0) > 0`;
    case "all":
    default:
      return sql`${statusExpr} = 'open' AND ${notGroup}`;
  }
}

async function loadUnreadTotal(
  userId: number,
  allowedChannelIds?: number[] | null,
  scopeAccess?: ChatScopeAccess | null,
  departmentId: number | null = null,
  branchId: number | null = null
): Promise<number> {
  const scopeSql = scopeAccess ? chatScopeSql(scopeAccess, "ct") : sql``;
  const departmentFilter =
    departmentId != null ? sql`AND ct.department_id = ${departmentId}` : sql``;
  const branchFilter =
    branchId != null
      ? sql`AND ${branchHierarchyCondition(branchId, userId, "ct")}`
      : sql``;
  const result = await db.execute(sql`
    SELECT COUNT(DISTINCT (m.channel_id, m.contact_phone))::int AS count
    FROM chat_messages m
    JOIN channels ch ON ch.id = m.channel_id
    LEFT JOIN chat_contacts ct
      ON ct.user_id = m.user_id
     AND ct.channel_id = m.channel_id
     AND ct.contact_phone = m.contact_phone
    WHERE m.user_id = ${userId}
      AND m.direction = 'in'
      AND m.read_at IS NULL
      AND ch.auth_status = 'AUTHORIZED'
      AND ch.status = 'ACTIVE'
      ${allowedChannelsSql("m.channel_id", allowedChannelIds)}
      ${scopeSql}
      ${departmentFilter}
      ${branchFilter}
  `);
  const row = ((result as any).rows ?? [])[0];
  return Number(row?.count ?? 0);
}

/**
 * Count each filter tab for the current search/routing scope. The counts are
 * computed across every conversation (not just the loaded page) so the tab
 * badges stay accurate while the list is paginated.
 */
async function loadChatCounts(
  userId: number,
  channelId: number | null,
  identityId: number,
  allowedChannelIds?: number[] | null,
  scopeAccess?: ChatScopeAccess | null,
  departmentId: number | null = null,
  branchId: number | null = null,
  search: InboxSearch = EMPTY_INBOX_SEARCH
): Promise<InboxChatCounts> {
  const messageFilter = channelId ? sql`AND m.channel_id = ${channelId}` : sql``;
  const contactFilter = channelId ? sql`AND ct.channel_id = ${channelId}` : sql``;
  const unreadFilter = channelId ? sql`AND u.channel_id = ${channelId}` : sql``;
  const botMessageFilter = channelId ? sql`AND b.channel_id = ${channelId}` : sql``;
  const allowedMsg = allowedChannelsSql("m.channel_id", allowedChannelIds);
  const allowedBotMsg = allowedChannelsSql("b.channel_id", allowedChannelIds);
  const allowedUnread = allowedChannelsSql("u.channel_id", allowedChannelIds);
  const allowedCt = allowedChannelsSql("ct.channel_id", allowedChannelIds);
  const restrictedScope =
    scopeAccess != null && !scopeAccess.unrestricted && scopeAccess.scope !== "all";
  const scopeCt = restrictedScope ? chatScopeSql(scopeAccess!, "ct") : sql``;
  const scopeOuter = restrictedScope ? sql`AND ct.contact_phone IS NOT NULL` : sql``;
  // Applied after the FULL OUTER JOIN so message-only conversations (no contact
  // row, hence no department/branch) are excluded when a routing filter is set.
  const departmentFilter =
    departmentId != null ? sql`AND ct.department_id = ${departmentId}` : sql``;
  const branchFilter =
    branchId != null
      ? sql`AND ${branchHierarchyCondition(branchId, userId, "ct")}`
      : sql``;
  const searchClause = inboxSearchSql(search, userId, identityId);
  const filterSqls: Array<[keyof InboxChatCounts, SQL]> = [
    ["all", inboxFilterSql("all", identityId)],
    ["unread", inboxFilterSql("unread", identityId)],
    ["mine", inboxFilterSql("mine", identityId)],
    ["unassigned", inboxFilterSql("unassigned", identityId)],
    ["resolved", inboxFilterSql("resolved", identityId)],
    ["groups", inboxFilterSql("groups", identityId)],
    ["chatbot", inboxFilterSql("chatbot", identityId)],
  ];

  const result = await db.execute(sql`
    -- MATERIALIZED is intentional: without it PostgreSQL inlines these CTEs
    -- into the FULL OUTER JOIN and re-runs the bot_last sort / unread aggregate
    -- once per conversation (seconds per request on a 240k-message inbox).
    WITH last AS MATERIALIZED (
      SELECT DISTINCT ON (m.channel_id, m.contact_phone)
        m.channel_id,
        m.contact_phone,
        m.contact_name
      FROM chat_messages m
      WHERE m.user_id = ${userId} ${messageFilter} ${allowedMsg}
      ORDER BY m.channel_id, m.contact_phone, m.created_at DESC, m.id DESC
    ),
    -- Mirrors the list query's "bot_last": the last real message per chat,
    -- ignoring private notes and call logs.
    bot_last AS MATERIALIZED (
      SELECT DISTINCT ON (b.channel_id, b.contact_phone)
        b.channel_id,
        b.contact_phone,
        b.sender
      FROM chat_messages b
      WHERE b.user_id = ${userId} ${botMessageFilter} ${allowedBotMsg}
        AND COALESCE(b.is_private, false) = false
        AND COALESCE(b.message_type, '') NOT IN ('call', 'note')
      ORDER BY b.channel_id, b.contact_phone, b.created_at DESC, b.id DESC
    ),
    unread AS MATERIALIZED (
      SELECT
        u.channel_id,
        u.contact_phone,
        COUNT(*)::int AS unread_count
      FROM chat_messages u
      WHERE u.user_id = ${userId} ${unreadFilter} ${allowedUnread}
        AND u.direction = 'in'
        AND u.read_at IS NULL
      GROUP BY u.channel_id, u.contact_phone
    ),
    contacts AS (
      SELECT ct.*
      FROM chat_contacts ct
      WHERE ct.user_id = ${userId} ${contactFilter} ${allowedCt} ${scopeCt}
    )
    SELECT
      ${sql.join(
        filterSqls.map(
          ([key, filterSql]) =>
            sql`COUNT(*) FILTER (WHERE ${filterSql})::int AS ${sql.raw(`"${key}"`)}`
        ),
        sql`, `
      )}
    FROM contacts ct
    FULL OUTER JOIN last l
      ON l.channel_id = ct.channel_id
     AND l.contact_phone = ct.contact_phone
    LEFT JOIN unread un
      ON un.channel_id = COALESCE(l.channel_id, ct.channel_id)
     AND un.contact_phone = COALESCE(l.contact_phone, ct.contact_phone)
    LEFT JOIN bot_last bl
      ON bl.channel_id = COALESCE(l.channel_id, ct.channel_id)
     AND bl.contact_phone = COALESCE(l.contact_phone, ct.contact_phone)
    LEFT JOIN users a ON a.id = ct.assigned_to
    WHERE TRUE ${scopeOuter} ${departmentFilter} ${branchFilter} ${searchClause}
  `);

  const row = (((result as any).rows ?? []) as Array<Record<string, unknown>>)[0] ?? {};
  return {
    all: Number(row.all ?? 0),
    unread: Number(row.unread ?? 0),
    mine: Number(row.mine ?? 0),
    unassigned: Number(row.unassigned ?? 0),
    resolved: Number(row.resolved ?? 0),
    groups: Number(row.groups ?? 0),
    chatbot: Number(row.chatbot ?? 0),
  };
}

/**
 * Conversation list, read straight from the database.
 *
 * `chat_contacts` supplies the contact list (including chats whose messages we
 * have not synced yet); `chat_messages` supplies the last message and unread
 * count. `filter` narrows by assignment/resolution (Stage 2), and
 * `identityId` is the signed-in user for the "mine" tab.
 */
async function loadDbConversations(
  userId: number,
  channelId: number | null,
  filter: ChatFilter | null,
  identityId: number,
  departmentId: number | null = null,
  search: InboxSearch = EMPTY_INBOX_SEARCH,
  allowedChannelIds?: number[] | null,
  branchId: number | null = null,
  scopeAccess?: ChatScopeAccess | null,
  limit: number = DEFAULT_CHATS_PAGE_SIZE,
  offset: number = 0
): Promise<{ conversations: InboxConversation[]; hasMore: boolean }> {
  const messageFilter = channelId ? sql`AND m.channel_id = ${channelId}` : sql``;
  const contactFilter = channelId ? sql`AND ct.channel_id = ${channelId}` : sql``;
  const unreadFilter = channelId ? sql`AND u.channel_id = ${channelId}` : sql``;
  const botMessageFilter = channelId ? sql`AND b.channel_id = ${channelId}` : sql``;
  const allowedMsg = allowedChannelsSql("m.channel_id", allowedChannelIds);
  const allowedCt = allowedChannelsSql("ct.channel_id", allowedChannelIds);
  const allowedUnread = allowedChannelsSql("u.channel_id", allowedChannelIds);
  const allowedBotMsg = allowedChannelsSql("b.channel_id", allowedChannelIds);
  const restrictedScope =
    scopeAccess != null && !scopeAccess.unrestricted && scopeAccess.scope !== "all";
  const scopeCt = restrictedScope ? chatScopeSql(scopeAccess!, "ct") : sql``;
  const scopeOuter = restrictedScope ? sql`AND ct.contact_phone IS NOT NULL` : sql``;
  const resolvedPhone = sql`COALESCE(ct.contact_phone, l.contact_phone)`;
  const isGroupExpr = inboxIsGroupSql(resolvedPhone);
  const departmentFilter =
    departmentId != null ? sql`AND ct.department_id = ${departmentId}` : sql``;
  // Branch filter expands the full Branch -> Department -> Agent hierarchy,
  // matching `chat_scope = 'branch'`.
  const branchFilter =
    branchId != null
      ? sql`AND ${branchHierarchyCondition(branchId, userId, "ct")}`
      : sql``;
  const filterClause = inboxFilterSql(filter, identityId);
  // Command-palette search. Each clause is AND-ed with the tab filter, so
  // `label:VIP` inside the "Mine" tab narrows that tab instead of escaping it.
  // Values are always bound parameters; only the wildcards are escaped.
  const searchClause = inboxSearchSql(search, userId, identityId);

  const result = await db.execute(sql`
    -- See loadChatCounts: keep these CTEs materialized so the bot_last sort and
    -- unread aggregate run once instead of once per conversation.
    WITH last AS MATERIALIZED (
      SELECT DISTINCT ON (m.channel_id, m.contact_phone)
        m.channel_id,
        m.contact_phone,
        m.contact_name,
        m.content,
        m.direction,
        m.is_private,
        m.created_at
      FROM chat_messages m
      WHERE m.user_id = ${userId} ${messageFilter} ${allowedMsg}
      ORDER BY m.channel_id, m.contact_phone, m.created_at DESC, m.id DESC
    ),
    -- Last message that actually represents the conversation: private notes
    -- and call logs are ignored so an internal note after a bot reply does not
    -- drop the chat out of the "Chatbot" filter.
    bot_last AS MATERIALIZED (
      SELECT DISTINCT ON (b.channel_id, b.contact_phone)
        b.channel_id,
        b.contact_phone,
        b.sender
      FROM chat_messages b
      WHERE b.user_id = ${userId} ${botMessageFilter} ${allowedBotMsg}
        AND COALESCE(b.is_private, false) = false
        AND COALESCE(b.message_type, '') NOT IN ('call', 'note')
      ORDER BY b.channel_id, b.contact_phone, b.created_at DESC, b.id DESC
    ),
    unread AS MATERIALIZED (
      SELECT
        u.channel_id,
        u.contact_phone,
        COUNT(*)::int AS unread_count
      FROM chat_messages u
      WHERE u.user_id = ${userId} ${unreadFilter} ${allowedUnread}
        AND u.direction = 'in'
        AND u.read_at IS NULL
      GROUP BY u.channel_id, u.contact_phone
    ),
    contacts AS (
      SELECT ct.*
      FROM chat_contacts ct
      WHERE ct.user_id = ${userId} ${contactFilter} ${allowedCt} ${scopeCt}
    )
    SELECT
      COALESCE(l.channel_id, ct.channel_id) AS "channelId",
      ch.label AS "channelLabel",
      COALESCE(l.contact_phone, ct.contact_phone) AS "contactPhone",
      ${isGroupExpr} AS "isGroup",
      ct.id AS "contactId",
      -- Groups always show their subject; only 1:1 chats fall back to the last
      -- message's sender name (which is the contact's own name there).
      CASE
        WHEN ${isGroupExpr} THEN ct.contact_name
        ELSE COALESCE(ct.contact_name, l.contact_name)
      END AS "contactName",
      COALESCE(l.content, '') AS "lastMessage",
      COALESCE(l.direction, 'in') AS "lastDirection",
      COALESCE(l.is_private, false) AS "lastIsPrivate",
      COALESCE(l.created_at, ct.last_message_at) AS "lastMessageAt",
      COALESCE(un.unread_count, 0) AS "unreadCount",
      ct.notes AS "notes",
      ct.tags AS "tags",
      ct.profile_pic_url AS "profilePicUrl",
      ct.about AS "about",
      ct.assigned_to AS "assignedTo",
      ct.assigned_at AS "assignedAt",
      a.name AS "assignedToName",
      a.color AS "assignedToColor",
      ct.last_assigned_to AS "lastAssignedTo",
      la.name AS "lastAssignedToName",
      ct.device_type AS "deviceType",
      ct.created_at AS "createdAt",
      COALESCE(ct.status, 'open') AS "status",
      COALESCE(ct.pinned, false) AS "pinned",
      ct.muted_until AS "mutedUntil",
      ct.ephemeral AS "ephemeral",
      ct.department_id AS "departmentId",
      d.name AS "departmentName",
      ct.branch_id AS "branchId",
      br.name AS "branchName",
      COALESCE(ct.is_bot_active, false) AS "isBotActive",
      COALESCE(bl.sender, '') AS "lastSender"
    FROM contacts ct
    FULL OUTER JOIN last l
      ON l.channel_id = ct.channel_id
     AND l.contact_phone = ct.contact_phone
    LEFT JOIN unread un
      ON un.channel_id = COALESCE(l.channel_id, ct.channel_id)
     AND un.contact_phone = COALESCE(l.contact_phone, ct.contact_phone)
    LEFT JOIN bot_last bl
      ON bl.channel_id = COALESCE(l.channel_id, ct.channel_id)
     AND bl.contact_phone = COALESCE(l.contact_phone, ct.contact_phone)
    JOIN channels ch ON ch.id = COALESCE(l.channel_id, ct.channel_id)
    LEFT JOIN users a ON a.id = ct.assigned_to
    LEFT JOIN users la ON la.id = ct.last_assigned_to
    LEFT JOIN departments d ON d.id = ct.department_id
    LEFT JOIN branches br ON br.id = ct.branch_id
    WHERE ${filterClause} ${departmentFilter} ${branchFilter} ${searchClause} ${scopeOuter}
    ORDER BY
      COALESCE(ct.pinned, false) DESC,
      COALESCE(l.created_at, ct.last_message_at) DESC NULLS LAST,
      COALESCE(l.channel_id, ct.channel_id) ASC,
      COALESCE(l.contact_phone, ct.contact_phone) ASC
    LIMIT ${limit + 1} OFFSET ${offset}
  `);

  const allRows = ((result as any).rows ?? []) as Array<Record<string, unknown>>;
  const hasMore = allRows.length > limit;
  const rows = allRows.slice(0, limit);

  // Labels are a separate small table; load them in one query for the page.
  const contactIds = rows
    .map((row) => Number(row.contactId))
    .filter((id) => Number.isFinite(id) && id > 0);
  const labelsByContact = new Map<number, Array<{ id: number; name: string; color: string }>>();
  if (contactIds.length > 0) {
    const labelResult = await db.execute(sql`
      SELECT cl.chat_contact_id AS "contactId", l.id, l.name, l.color
      FROM chat_labels cl
      JOIN labels l ON l.id = cl.label_id
      WHERE cl.chat_contact_id IN (${sql.join(
        contactIds.map((id) => sql`${id}`),
        sql`, `
      )})
      ORDER BY l.name
    `);
    for (const row of (((labelResult as any).rows ?? []) as Array<Record<string, unknown>>)) {
      const contactId = Number(row.contactId);
      const list = labelsByContact.get(contactId) ?? [];
      list.push({
        id: Number(row.id),
        name: String(row.name ?? ""),
        color: String(row.color ?? "#6366f1"),
      });
      labelsByContact.set(contactId, list);
    }
  }

  const conversations: InboxConversation[] = rows.map((row) => ({
    channelId: Number(row.channelId),
    channelLabel: String(row.channelLabel ?? ""),
    contactPhone: String(row.contactPhone ?? ""),
    contactName: (row.contactName as string | null) ?? null,
    isGroup: Boolean(row.isGroup),
    lastMessage: String(row.lastMessage ?? ""),
    lastDirection: row.lastDirection === "out" ? "out" : "in",
    lastIsPrivate: Boolean(row.lastIsPrivate),
    lastMessageAt: toIsoTimestamp(row.lastMessageAt),
    unreadCount: Number(row.unreadCount ?? 0),
    notes: (row.notes as string | null) ?? null,
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : null,
    profilePicUrl: (row.profilePicUrl as string | null) ?? null,
    about: (row.about as string | null) ?? null,
    assignedTo: row.assignedTo == null ? null : Number(row.assignedTo),
    assignedAt: toIsoTimestamp(row.assignedAt),
    assignedToName: (row.assignedToName as string | null) ?? null,
    assignedToColor: (row.assignedToColor as string | null) ?? null,
    lastAssignedTo: row.lastAssignedTo == null ? null : Number(row.lastAssignedTo),
    lastAssignedToName: (row.lastAssignedToName as string | null) ?? null,
    deviceType: (row.deviceType as string | null) ?? null,
    createdAt: toIsoTimestamp(row.createdAt),
    status: parseChatStatus(row.status),
    departmentId: row.departmentId == null ? null : Number(row.departmentId),
    departmentName: (row.departmentName as string | null) ?? null,
    branchId: row.branchId == null ? null : Number(row.branchId),
    branchName: (row.branchName as string | null) ?? null,
    isBotActive: Boolean(row.isBotActive),
    lastSender: String(row.lastSender ?? ""),
    contactId: row.contactId == null ? null : Number(row.contactId),
    labels: labelsByContact.get(Number(row.contactId)) ?? [],
    pinned: Boolean(row.pinned),
    mutedUntil: toIsoTimestamp(row.mutedUntil),
    ephemeral: (row.ephemeral as string | null) ?? null,
  }));
  return { conversations, hasMore };
}

function channelSendError(channel: Channel, userEmail?: string | null): string | null {
  if (channel.provider !== "whapi") {
    return "This inbox is only available for QR-connected channels.";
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

/**
 * Plan gate for the whole conversation API.
 *
 * The sidebar already hides the Inbox, but hiding a link is not access control:
 * a tenant without `inboxAccess` could still call `/api/chats` directly and read
 * every stored conversation. Mounted on the `/api/chats` prefix before the
 * routes below, so every endpoint in this module (and the later-registered
 * `/api/chats/:phone/labels`) answers 403 instead. `/api/inbox/activity` uses it
 * inline, because its load-shed check must stay ahead of any database access.
 */
async function requireInboxPlanAccess(
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    // `/api/chats/assignees` is team metadata (the assignment picker and the
    // Handover node's assignee list), not conversation data, so it stays open
    // to tenants whose plan has Workflows but no Inbox.
    if (req.path === "/assignees") {
      next();
      return;
    }
    if (!(await resolveInboxAccess(effectiveUserId(req)))) {
      res.status(403).json({ error: "Your plan does not include the Inbox." });
      return;
    }
    next();
  } catch (error) {
    next(error);
  }
}

async function isChatInScope(
  access: ChatScopeAccess,
  userId: number,
  channelId: number,
  phone: string
): Promise<boolean> {
  if (access.unrestricted) return true;
  const subject = await loadChatScopeSubject(userId, channelId, phone);
  return chatMatchesScope(access, subject);
}

export function registerInboxRoutes(app: Express) {
  // Plan gate first: every conversation endpoint below (and the labels route
  // registered afterwards) is closed to tenants without Inbox access.
  app.use("/api/chats", requireAuth, requireInboxPlanAccess);

  // ---------------------------------------------------------------------------
  // WHAPI webhook receiver (account-wide; routed by the payload's channel_id)
  // ---------------------------------------------------------------------------

  app.post("/webhooks/whapi", (req: Request, res: Response) => {
    // Ack immediately so WHAPI does not retry while we persist the messages.
    res.status(200).json({ success: true });

    const body = req.body ?? {};
    const messageCount = Array.isArray(body?.messages) ? body.messages.length : 0;
    const statusCount = Array.isArray(body?.statuses) ? body.statuses.length : 0;
    console.log(
      `[Inbox] Live webhook: channel=${String(body?.channel_id ?? "?")} ` +
        `messages=${messageCount} statuses=${statusCount}`
    );

    processWhapiInboxPayload(body).catch((error: any) => {
      console.error("[Inbox] WHAPI webhook processing failed:", error?.message || error);
    });
  });

  // Sidebar badge + live toast feed. A cursor keeps the poll cheap and makes
  // missed deliveries safe across clock skew: the server owns the time.
  // Checks prior to auth (and therefore prior to any pool acquire): under full
  // pool saturation this optional poll is shed with a fast 503 so critical
  // endpoints keep their connections.
  app.get(
    "/api/inbox/activity",
    shedWhenSaturated,
    requireAuth,
    // Gated inline (not via `app.use`) so the shed check above still runs before
    // any database access, which is the whole point of `shedWhenSaturated`.
    requireInboxPlanAccess,
    async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const now = new Date();
      // Inbound timestamps are whole seconds (WHAPI sends Unix seconds), so a
      // millisecond-precision cursor can land mid-second and silently skip a
      // message that shares that second. Floor the cursor to the second and
      // compare with `>=` so the feed is inclusive at the boundary.
      const nowSecond = new Date(Math.floor(now.getTime() / 1000) * 1000);
      const cursorRaw = String(req.query.cursor ?? "").trim();
      const cursor = cursorRaw ? new Date(cursorRaw) : null;

      if (cursorRaw && (!cursor || Number.isNaN(cursor.getTime()))) {
        return res.status(400).json({ error: "Invalid cursor" });
      }

      const identityId = identityUserId(req);
      const departmentId = parseOptionalId(req.query.departmentId);
      const branchId = parseOptionalId(req.query.branchId);
      const allowedChannelIds = await resolveAllowedChannelIds(identityId);
      const scopeAccess = await loadChatScopeAccess(identityId, userId);
      const unreadTotal = await loadUnreadTotal(
        userId,
        allowedChannelIds,
        scopeAccess,
        departmentId,
        branchId
      );
      if (!cursor) {
        // First poll seeds the cursor: no backlog toasts for messages that
        // arrived while the tab was closed.
        return res.json({ unreadTotal, cursor: nowSecond.toISOString(), messages: [] });
      }

      const scopeCt = chatScopeSql(scopeAccess, "ct");
      const departmentFilter =
        departmentId != null ? sql`AND ct.department_id = ${departmentId}` : sql``;
      const branchFilter =
        branchId != null
          ? sql`AND ${branchHierarchyCondition(branchId, userId, "ct")}`
          : sql``;
      const result = await db.execute(sql`
        SELECT
          m.id,
          m.channel_id AS "channelId",
          m.contact_phone AS "contactPhone",
          COALESCE(ct.contact_name, m.contact_name) AS "contactName",
          (
            COALESCE(ct.is_group, false) = true
            OR COALESCE(ct.contact_phone, m.contact_phone, '') ~ '^[0-9]{16,}$'
            OR COALESCE(ct.contact_phone, m.contact_phone, '') ~ '^120363[0-9]{6,}$'
          ) AS "isGroup",
          ct.muted_until AS "mutedUntil",
          m.content,
          m.created_at AS "createdAt"
        FROM chat_messages m
        LEFT JOIN chat_contacts ct
          ON ct.channel_id = m.channel_id
         AND ct.contact_phone = m.contact_phone
        WHERE m.user_id = ${userId}
          AND m.direction = 'in'
          AND m.created_at >= ${cursor}
          AND m.created_at <= ${now}
          ${allowedChannelsSql("m.channel_id", allowedChannelIds)}
          ${scopeCt}
          ${departmentFilter}
          ${branchFilter}
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 25
      `);

      const rows = (((result as any).rows ?? []) as Array<Record<string, unknown>>);
      // Chronological for the notifier (oldest toast first).
      const messages = rows.reverse().map((row) => ({
        id: Number(row.id),
        channelId: Number(row.channelId),
        contactPhone: String(row.contactPhone ?? ""),
        contactName: (row.contactName as string | null) ?? null,
        isGroup: Boolean(row.isGroup),
        mutedUntil: row.mutedUntil ? new Date(row.mutedUntil as any).toISOString() : null,
        content: String(row.content ?? ""),
        createdAt: new Date(row.createdAt as any).toISOString(),
      }));

      res.json({ unreadTotal, cursor: nowSecond.toISOString(), messages });
    } catch (error: any) {
      console.error("[Inbox] Activity error:", error);
      res.status(500).json({ error: "Failed to load inbox activity" });
    }
  });

  // ---------------------------------------------------------------------------
  // Conversation APIs (session-authenticated)
  // ---------------------------------------------------------------------------

  app.get("/api/chats", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const channelId = parseOptionalId(req.query.channelId);
      const filter = parseChatFilter(req.query.filter);
      const departmentId = parseOptionalId(req.query.departmentId);
      const branchId = parseOptionalId(req.query.branchId);
      const identityId = identityUserId(req);
      // Command-palette search: `label:VIP agent:me message:invoice Ahmed`.
      const search = parseInboxSearch(req.query.search);
      const limit = parseChatsLimit(req.query.limit);
      const offset = parseOffset(req.query.offset);
      // `scope=full` returns every conversation (open + resolved + groups) in a
      // single query so the client can switch tabs instantly from cache instead
      // of re-fetching per filter. Still paginated: the caller receives one page.
      const fullScope = String(req.query.scope ?? "").trim().toLowerCase() === "full";
      // Channel-level access: an agent only sees their allowed channels' chats.
      const allowedChannelIds = await resolveAllowedChannelIds(identityId);
      // Chat visibility scope: assigned -> department -> branch -> all.
      const scopeAccess = await loadChatScopeAccess(identityId, userId);
      const [conversationPage, counts, unreadTotal] = await Promise.all([
        loadDbConversations(
          userId,
          channelId,
          fullScope ? null : filter,
          identityId,
          departmentId,
          search,
          allowedChannelIds,
          branchId,
          scopeAccess,
          limit,
          offset
        ),
        loadChatCounts(
          userId,
          channelId,
          identityId,
          allowedChannelIds,
          scopeAccess,
          departmentId,
          branchId,
          search
        ),
        // Global across every connected channel: the sidebar badge is not
        // channel-scoped. It counts distinct unread chats, not messages.
        loadUnreadTotal(userId, allowedChannelIds, scopeAccess),
      ]);
      const hasMore = conversationPage.hasMore;
      res.json({
        chats: conversationPage.conversations,
        filter,
        counts,
        unreadTotal,
        identityId,
        limit,
        offset,
        hasMore,
        nextOffset: hasMore ? offset + conversationPage.conversations.length : null,
      });
    } catch (error: any) {
      console.error("[Inbox] List chats error:", error);
      res.status(500).json({ error: "Failed to load conversations" });
    }
  });

  // Assignee picker: the owner ("Super Agent") plus active agents.
  app.get("/api/chats/assignees", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const rows = await db
        .select({
          id: users.id,
          name: users.name,
          email: users.email,
          role: users.role,
          color: users.color,
          departmentId: users.departmentId,
          departmentName: departments.name,
          // Agent branch is derived from the department only.
          branchId: branches.id,
          branchName: branches.name,
        })
        .from(users)
        .leftJoin(departments, eq(departments.id, users.departmentId))
        .leftJoin(
          branches,
          and(eq(branches.id, departments.branchId), eq(branches.userId, userId))
        )
        .where(
          and(
            // An agent stuck "expired" (a legacy side-effect of the daily worker)
            // is still an active team member: treat it like "active" here so it
            // stays assignable and appears in the picker.
            inArray(users.status, ["active", "expired"]),
            or(eq(users.id, userId), eq(users.parentUserId, userId))
          )
        )
        .orderBy(sql`CASE WHEN ${users.id} = ${userId} THEN 0 ELSE 1 END`, users.name);

      // Pending (open) chats per assignee, one GROUP BY for the whole team.
      const pendingRows = await db
        .select({
          assignedTo: chatContacts.assignedTo,
          count: sql<number>`count(*)::int`,
        })
        .from(chatContacts)
        .where(
          and(
            eq(chatContacts.userId, userId),
            isNotNull(chatContacts.assignedTo),
            sql`COALESCE(${chatContacts.status}, 'open') = 'open'`
          )
        )
        .groupBy(chatContacts.assignedTo);
      const pendingByAssignee = new Map<number, number>(
        pendingRows
          .filter((row) => row.assignedTo != null)
          .map((row) => [row.assignedTo as number, row.count])
      );

      res.json({
        assignees: rows.map((row) => ({
          id: row.id,
          name: row.name,
          email: row.email,
          role: row.role,
          isOwner: row.id === userId,
          color: row.color ?? null,
          departmentId: row.departmentId ?? null,
          departmentName: row.departmentName ?? null,
          branchId: row.branchId ?? null,
          branchName: row.branchName ?? null,
          pendingCount: pendingByAssignee.get(row.id) ?? 0,
        })),
      });
    } catch (error: any) {
      console.error("[Inbox] List assignees error:", error);
      res.status(500).json({ error: "Failed to load assignees" });
    }
  });

  // Bulk actions: apply assign / assign_department / assign_branch / resolve /
  // unresolve / unassign / apply_label to many chats at once. `chatIds` are
  // `chat_contacts.id` values (the conversation list's `contactId`), so one
  // transaction updates every selected row atomically and is always scoped to
  // the tenant (`user_id`).
  app.post("/api/chats/bulk-action", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const { chatIds, action, targetId, labelId } = req.body ?? {};

      const ids = Array.isArray(chatIds)
        ? chatIds.map((value: unknown) => Number(value)).filter((n) => Number.isInteger(n) && n > 0)
        : [];
      if (ids.length === 0) {
        return res.status(400).json({ error: "No chats selected" });
      }
      if (ids.length > 500) {
        return res.status(400).json({ error: "Too many chats selected (max 500)" });
      }

      const validActions = [
        "assign",
        "assign_department",
        "assign_branch",
        "resolve",
        "unresolve",
        "unassign",
        "apply_label",
      ] as const;
      if (!validActions.includes(action)) {
        return res.status(400).json({ error: "Invalid action" });
      }

      // Restricted agents may only act on chats inside their visibility scope.
      // Pre-validate every requested id so an out-of-scope/foreign id rejects
      // the whole batch instead of silently skipping it.
      const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
      if (!scopeAccess.unrestricted) {
        const uniqueIds = Array.from(new Set(ids));
        const rows = await db
          .select({
            id: chatContacts.id,
            assignedTo: chatContacts.assignedTo,
            departmentId: chatContacts.departmentId,
            branchId: chatContacts.branchId,
          })
          .from(chatContacts)
          .where(and(inArray(chatContacts.id, uniqueIds), eq(chatContacts.userId, userId)));
        const byId = new Map(rows.map((row) => [row.id, row]));
        const allowed =
          rows.length === uniqueIds.length &&
          uniqueIds.every((id) => chatMatchesScope(scopeAccess, byId.get(id) ?? null));
        if (!allowed) {
          return res.status(403).json({
            error: chatScopeForbiddenMessage(),
            code: "CHAT_OUT_OF_SCOPE",
          });
        }
      }

      const now = new Date();

      // Validate the routing target up front (mirrors the single-chat endpoints).
      let target: number | null = null;
      let labelTarget: number | null = null;
      let departmentChannelId: number | null = null;
      let departmentBranchId: number | null = null;
      let branchChannelId: number | null = null;
      let assigneeDepartmentId: number | null = null;
      let assigneeBranchId: number | null = null;
      if (action === "assign") {
        target = parseOptionalId(targetId);
        if (!target) return res.status(400).json({ error: "Assignee id is required" });
        const [assignee] = await db
          .select({
            id: users.id,
            departmentId: users.departmentId,
            // Derived from the agent's department only.
            branchId: branches.id,
          })
          .from(users)
          .leftJoin(departments, eq(departments.id, users.departmentId))
          .leftJoin(
            branches,
            and(eq(branches.id, departments.branchId), eq(branches.userId, userId))
          )
          .where(
            and(
              eq(users.id, target),
              // An agent stuck "expired" (a legacy side-effect of the daily worker)
              // is still an active team member: treat it like "active" here so it
              // stays assignable and appears in the picker.
              inArray(users.status, ["active", "expired"]),
              or(eq(users.id, userId), eq(users.parentUserId, userId))
            )
          )
          .limit(1);
        if (!assignee) {
          return res.status(400).json({ error: "Assignee is not an active member of this team" });
        }
        assigneeDepartmentId = assignee.departmentId ?? null;
        assigneeBranchId = assignee.branchId ?? null;
      } else if (action === "assign_department") {
        target = parseOptionalId(targetId);
        if (!target) return res.status(400).json({ error: "Department id is required" });
        const [department] = await db
          .select({
            id: departments.id,
            channelId: departments.channelId,
            branchId: departments.branchId,
          })
          .from(departments)
          .where(and(eq(departments.id, target), eq(departments.userId, userId)))
          .limit(1);
        if (!department) return res.status(400).json({ error: "Department not found" });
        departmentChannelId = department.channelId ?? null;
        departmentBranchId = department.branchId ?? null;
      } else if (action === "assign_branch") {
        target = parseOptionalId(targetId);
        if (!target) return res.status(400).json({ error: "Branch id is required" });
        let branch: { id: number; name: string; channelId: number | null } | null = null;
        try {
          branch = await resolveOptionalBranch(userId, target);
        } catch (error: any) {
          return res.status(400).json({ error: error.message });
        }
        if (!branch) return res.status(400).json({ error: "Branch id is required" });
        branchChannelId = branch.channelId;
      } else if (action === "apply_label") {
        labelTarget = parseOptionalId(labelId);
        if (!labelTarget) return res.status(400).json({ error: "Label id is required" });
        const [label] = await db
          .select({ id: labels.id })
          .from(labels)
          .where(and(eq(labels.id, labelTarget), eq(labels.userId, userId)))
          .limit(1);
        if (!label) return res.status(400).json({ error: "Label not found" });
      }

      let updated = 0;

      await db.transaction(async (tx) => {
        const scope = and(inArray(chatContacts.id, ids), eq(chatContacts.userId, userId));

        if (action === "assign") {
          const rows = await tx
            .update(chatContacts)
            .set({
              assignedTo: target,
              assignedAt: now,
              // Selecting an agent implies their department and derived branch.
              departmentId: assigneeDepartmentId,
              branchId: assigneeBranchId,
              // Preserve "who held it before" only when replacing a different owner.
              lastAssignedTo: sql`CASE WHEN ${chatContacts.assignedTo} IS NOT NULL AND ${chatContacts.assignedTo} <> ${target} THEN ${chatContacts.assignedTo} ELSE ${chatContacts.lastAssignedTo} END`,
              updatedAt: now,
            })
            .where(scope)
            .returning({ id: chatContacts.id });
          updated = rows.length;
        } else if (action === "assign_department") {
          // A department scoped to one channel only applies to chats on that
          // channel (null = all channels). Selecting a department clears the
          // assignee and inherits the department's branch.
          const departmentScope =
            departmentChannelId != null
              ? and(scope, eq(chatContacts.channelId, departmentChannelId))
              : scope;
          const rows = await tx
            .update(chatContacts)
            .set({
              departmentId: target,
              branchId: departmentBranchId,
              assignedTo: null,
              assignedAt: null,
              lastAssignedTo: sql`CASE WHEN ${chatContacts.assignedTo} IS NOT NULL THEN ${chatContacts.assignedTo} ELSE ${chatContacts.lastAssignedTo} END`,
              updatedAt: now,
            })
            .where(departmentScope)
            .returning({ id: chatContacts.id });
          updated = rows.length;
        } else if (action === "assign_branch") {
          // Branch-scoped selection applies only to chats on its channel.
          // Selecting a branch clears the department and assignee.
          const branchScope =
            branchChannelId != null
              ? and(scope, eq(chatContacts.channelId, branchChannelId))
              : scope;
          const rows = await tx
            .update(chatContacts)
            .set({
              branchId: target,
              departmentId: null,
              assignedTo: null,
              assignedAt: null,
              lastAssignedTo: sql`CASE WHEN ${chatContacts.assignedTo} IS NOT NULL THEN ${chatContacts.assignedTo} ELSE ${chatContacts.lastAssignedTo} END`,
              updatedAt: now,
            })
            .where(branchScope)
            .returning({ id: chatContacts.id });
          updated = rows.length;
        } else if (action === "unassign") {
          // Unassigning clears the whole routing chain.
          const rows = await tx
            .update(chatContacts)
            .set({
              assignedTo: null,
              assignedAt: null,
              departmentId: null,
              branchId: null,
              updatedAt: now,
            })
            .where(scope)
            .returning({ id: chatContacts.id });
          updated = rows.length;
        } else if (action === "unresolve") {
          const rows = await tx
            .update(chatContacts)
            .set({ status: "open", updatedAt: now })
            .where(scope)
            .returning({ id: chatContacts.id });
          updated = rows.length;
        } else if (action === "apply_label") {
          // Add the label to every selected chat (idempotent via the unique
          // (chat_contact_id, label_id) index).
          const inserted = await tx
            .insert(chatLabels)
            .values(ids.map((id) => ({ chatContactId: id, labelId: labelTarget as number })))
            .onConflictDoNothing({ target: [chatLabels.chatContactId, chatLabels.labelId] })
            .returning({ id: chatLabels.id });
          updated = inserted.length;
        } else {
          // resolve: close the chat and mark its inbound messages read (matches
          // the single-chat PATCH /status behaviour).
          const contacts = await tx
            .select({
              channelId: chatContacts.channelId,
              contactPhone: chatContacts.contactPhone,
            })
            .from(chatContacts)
            .where(scope);

          const rows = await tx
            .update(chatContacts)
            .set({ status: "resolved", updatedAt: now })
            .where(scope)
            .returning({ id: chatContacts.id });
          updated = rows.length;

          for (const contact of contacts) {
            await tx
              .update(chatMessages)
              .set({ readAt: now, updatedAt: now })
              .where(
                and(
                  eq(chatMessages.channelId, contact.channelId),
                  eq(chatMessages.contactPhone, contact.contactPhone),
                  eq(chatMessages.direction, "in"),
                  isNull(chatMessages.readAt)
                )
              );
          }
        }
      });

      res.json({ success: true, updated });
    } catch (error: any) {
      console.error("[Inbox] Bulk action error:", error);
      res.status(500).json({ error: "Failed to apply bulk action" });
    }
  });

  // Manual "Sync": re-sync EVERY chat in the channel, not just the newest 30.
  // Returns a job immediately; the client polls GET /api/chats/sync/:jobId so
  // the UI can show "Syncing X of N chats…" and then the per-chat failures.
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
          .json({ error: "Sync is only available for QR-connected channels." });
      }

      const job = await startFullChannelSync(channel);
      res.status(202).json({ success: true, job });
    } catch (error: any) {
      console.error("[Inbox] Sync error:", error);
      res.status(502).json({
        error: neutralSyncError(error?.message) || "Could not sync history. Please try again.",
      });
    }
  });

  // Progress for a full-channel sync started by POST /api/chats/sync.
  app.get("/api/chats/sync/:jobId", requireAuth, async (req: AuthRequest, res: Response) => {
    const job = getInboxSyncJob(req.params.jobId);
    if (!job || job.userId !== effectiveUserId(req)) {
      return res.status(404).json({ error: "Sync job not found" });
    }
    res.json({ success: true, job });
  });

  // Per-chat "Load More": backfill one conversation's older history from the provider.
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
            .json({ error: "Sync is only available for QR-connected channels." });
        }

        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        if (!(await isChatInScope(scopeAccess, userId, channel.id, phone))) {
          return res.status(403).json({
            error: chatScopeForbiddenMessage(),
            code: "CHAT_OUT_OF_SCOPE",
          });
        }

        const result = await syncChatHistory(channel, phone, { full: true });
        res.json({ success: true, ...result });
      } catch (error: any) {
        console.error("[Inbox] Chat sync error:", error);
        res.status(502).json({
          error: neutralSyncError(error?.message) || "Could not load older messages. Please try again.",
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

        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        if (!(await isChatInScope(scopeAccess, userId, channel.id, phone))) {
          return res.status(403).json({
            error: chatScopeForbiddenMessage(),
            code: "CHAT_OUT_OF_SCOPE",
          });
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

  // Shared-inbox assignment (Stage 2): null unassigns, otherwise an active
  // member of this team (the owner or one of their agents).
  app.patch(
    "/api/chats/:contactPhone/assign",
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

        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        if (!(await isChatInScope(scopeAccess, userId, channel.id, phone))) {
          return res.status(403).json({
            error: chatScopeForbiddenMessage(),
            code: "CHAT_OUT_OF_SCOPE",
          });
        }

        const body = req.body ?? {};
        const now = new Date();

        // Who is performing this action (the owner or an agent on their behalf),
        // for the audit system message.
        const actor = await storage.getUser(identityUserId(req));
        const actorName = actor?.name?.trim() || "System";

        // Read the current routing so a partial update (only assignee, or only
        // department/branch) never clears the other side unless requested.
        const [current] = await db
          .select({
            assignedTo: chatContacts.assignedTo,
            assignedAt: chatContacts.assignedAt,
            departmentId: chatContacts.departmentId,
            branchId: chatContacts.branchId,
          })
          .from(chatContacts)
          .where(
            and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone))
          )
          .limit(1);

        const hasAssignee = Object.prototype.hasOwnProperty.call(body, "assignedTo");
        const hasDepartment = Object.prototype.hasOwnProperty.call(body, "departmentId");
        const hasBranch = Object.prototype.hasOwnProperty.call(body, "branchId");

        // --- Validate the explicit agent selection ---------------------------
        let selectedAssignee: {
          id: number;
          name: string;
          departmentId: number | null;
          departmentName: string | null;
          branchId: number | null;
          branchName: string | null;
        } | null = null;
        if (hasAssignee) {
          const raw = body.assignedTo;
          if (raw !== null && raw !== undefined && raw !== "") {
            const requestedAssignee = parseOptionalId(raw);
            if (!requestedAssignee) {
              return res.status(400).json({ error: "Invalid assignee" });
            }
            const [assignee] = await db
              .select({
                id: users.id,
                name: users.name,
                departmentId: departments.id,
                departmentName: departments.name,
                // Agent branch is derived from the department only.
                branchId: branches.id,
                branchName: branches.name,
              })
              .from(users)
              .leftJoin(
                departments,
                and(eq(departments.id, users.departmentId), eq(departments.userId, userId))
              )
              .leftJoin(
                branches,
                and(eq(branches.id, departments.branchId), eq(branches.userId, userId))
              )
              .where(
                and(
                  eq(users.id, requestedAssignee),
                  // An agent stuck "expired" (a legacy side-effect of the daily worker)
                  // is still an active team member: treat it like "active" here so it
                  // stays assignable and appears in the picker.
                  inArray(users.status, ["active", "expired"]),
                  or(eq(users.id, userId), eq(users.parentUserId, userId))
                )
              )
              .limit(1);
            if (!assignee) {
              return res
                .status(400)
                .json({ error: "Assignee is not an active member of this team" });
            }
            selectedAssignee = {
              id: assignee.id,
              name: assignee.name,
              departmentId: assignee.departmentId ?? null,
              departmentName: assignee.departmentName ?? null,
              branchId: assignee.branchId ?? null,
              branchName: assignee.branchName ?? null,
            };
          }
        }

        // --- Validate the explicit branch selection --------------------------
        let selectedBranch: { id: number; name: string; channelId: number | null } | null = null;
        if (hasBranch) {
          try {
            selectedBranch = await resolveOptionalBranch(userId, body.branchId);
          } catch (error: any) {
            return res.status(400).json({ error: error.message });
          }
          if (
            selectedBranch &&
            selectedBranch.channelId != null &&
            selectedBranch.channelId !== channel.id
          ) {
            return res.status(400).json({ error: "This branch is scoped to a different channel" });
          }
        }

        // --- Validate the explicit department selection ----------------------
        let selectedDepartment: {
          id: number;
          name: string;
          channelId: number | null;
          branchId: number | null;
          branchName: string | null;
        } | null = null;
        if (hasDepartment) {
          const rawDepartment = body.departmentId;
          if (rawDepartment !== null && rawDepartment !== undefined && rawDepartment !== "") {
            const requestedDepartment = parseOptionalId(rawDepartment);
            if (!requestedDepartment) {
              return res.status(400).json({ error: "Invalid department" });
            }
            const [department] = await db
              .select({
                id: departments.id,
                name: departments.name,
                channelId: departments.channelId,
                // Derived branch (tenant-checked through the join).
                branchId: branches.id,
                branchName: branches.name,
              })
              .from(departments)
              .leftJoin(
                branches,
                and(eq(branches.id, departments.branchId), eq(branches.userId, userId))
              )
              .where(and(eq(departments.id, requestedDepartment), eq(departments.userId, userId)))
              .limit(1);
            if (!department) {
              return res.status(400).json({ error: "Department not found" });
            }
            if (department.channelId != null && department.channelId !== channel.id) {
              return res.status(400).json({ error: "This department is scoped to a different channel" });
            }
            selectedDepartment = {
              id: department.id,
              name: department.name,
              channelId: department.channelId ?? null,
              branchId: department.branchId ?? null,
              branchName: department.branchName ?? null,
            };
          }
        }

        const positiveAssignee = selectedAssignee !== null;
        const positiveDepartment = selectedDepartment !== null;
        const positiveBranch = selectedBranch !== null;

        // Reject explicit conflicting combinations; a null / omitted value just
        // means "derive from the more specific selection".
        if (positiveAssignee && positiveDepartment && selectedAssignee!.departmentId !== selectedDepartment!.id) {
          return res
            .status(400)
            .json({ error: "The selected agent does not belong to the selected department" });
        }
        if (positiveAssignee && positiveBranch && selectedAssignee!.branchId !== selectedBranch!.id) {
          return res
            .status(400)
            .json({ error: "This branch conflicts with the selected agent's department" });
        }
        if (positiveDepartment && positiveBranch && selectedDepartment!.branchId !== selectedBranch!.id) {
          return res
            .status(400)
            .json({ error: "This branch conflicts with the selected department" });
        }

        // Routing hierarchy (Agent > Department > Branch):
        // - Selecting an agent implies their department and derived branch.
        // - Selecting a department routes to its agents and inherits its branch.
        // - Selecting a branch routes to its departments/agents and clears the
        //   more specific values.
        // - Unassigning / clearing a target clears every conflicting value.
        let assignedTo: number | null = current?.assignedTo ?? null;
        let assignedToName: string | null = null;
        let departmentId: number | null = current?.departmentId ?? null;
        let departmentName: string | null = null;
        let branchId: number | null = current?.branchId ?? null;
        let branchName: string | null = null;

        if (positiveAssignee) {
          assignedTo = selectedAssignee!.id;
          assignedToName = selectedAssignee!.name;
          departmentId = selectedAssignee!.departmentId;
          departmentName = selectedAssignee!.departmentName;
          branchId = selectedAssignee!.branchId;
          branchName = selectedAssignee!.branchName;
        } else if (positiveDepartment) {
          assignedTo = null;
          departmentId = selectedDepartment!.id;
          departmentName = selectedDepartment!.name;
          branchId = selectedDepartment!.branchId;
          branchName = selectedDepartment!.branchName;
        } else if (positiveBranch) {
          assignedTo = null;
          departmentId = null;
          branchId = selectedBranch!.id;
          branchName = selectedBranch!.name;
        } else if (hasAssignee) {
          // Explicit unassign clears the whole routing chain.
          assignedTo = null;
          departmentId = null;
          branchId = null;
        } else if (hasDepartment) {
          departmentId = null;
          assignedTo = null;
          if (hasBranch) branchId = null;
        } else if (hasBranch) {
          // Clearing the top-level branch clears its dependent routing.
          branchId = null;
          departmentId = null;
          assignedTo = null;
        }

        // Resolve retained target names for the response + audit trail.
        if (departmentId != null && departmentName == null) {
          const [department] = await db
            .select({ name: departments.name })
            .from(departments)
            .where(and(eq(departments.id, departmentId), eq(departments.userId, userId)))
            .limit(1);
          departmentName = department?.name ?? null;
        }
        if (branchId != null && branchName == null) {
          const [branch] = await db
            .select({ name: branches.name })
            .from(branches)
            .where(and(eq(branches.id, branchId), eq(branches.userId, userId)))
            .limit(1);
          branchName = branch?.name ?? null;
        }

        // Track who last held the chat before this reassignment. First assignment
        // (no prior owner) leaves last_assigned_to null; unassigning preserves it.
        const previousOwner = current?.assignedTo ?? null;
        const assignedAt =
          assignedTo == null
            ? null
            : positiveAssignee
              ? now
              : (current?.assignedAt ?? null);
        // Routing to a department/branch implicitly clears the previous owner but
        // still records them in history; an explicit unassign preserves it.
        const implicitClearAssignee =
          !hasAssignee && previousOwner !== null && (positiveDepartment || positiveBranch);
        const lastAssignedTo =
          positiveAssignee && previousOwner !== null && previousOwner !== assignedTo
            ? previousOwner
            : implicitClearAssignee
              ? previousOwner
              : null;

        const contactValues = {
          userId,
          channelId: channel.id,
          provider: "whapi" as const,
          contactPhone: phone,
          contactName: null,
          assignedTo,
          assignedAt,
          departmentId,
          branchId,
          lastSyncedAt: now,
          updatedAt: now,
        };

        await db
          .insert(chatContacts)
          .values(contactValues)
          .onConflictDoUpdate({
            target: [chatContacts.channelId, chatContacts.contactPhone],
            set: {
              assignedTo,
              assignedAt,
              departmentId,
              branchId,
              // Only overwrite last_assigned_to when we actually found a previous
              // owner being replaced; otherwise keep whatever history exists.
              ...(lastAssignedTo !== null ? { lastAssignedTo } : {}),
              updatedAt: now,
            },
          });

        // Audit trail: when the routing actually changes, leave a centered system
        // message so every reassignment is visible in the thread. Clearing stays
        // silent.
        const assignedChanged =
          hasAssignee && assignedTo !== null && assignedTo !== (current?.assignedTo ?? null);
        const departmentChanged =
          hasDepartment && departmentId !== null && departmentId !== (current?.departmentId ?? null);
        const branchChanged =
          hasBranch && branchId !== null && branchId !== (current?.branchId ?? null);
        if (assignedChanged || departmentChanged || branchChanged) {
          const targetName = assignedChanged
            ? assignedToName
            : departmentChanged
              ? departmentName
              : branchName;
          const label =
            targetName ??
            (assignedChanged ? "a teammate" : departmentChanged ? "a department" : "a branch");
          await db.insert(chatMessages).values({
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: `assign-${channel.id}-${phone}-${now.getTime()}-${Math.floor(Math.random() * 1e6)}`,
            contactPhone: phone,
            contactName: null,
            direction: "in",
            sender: "system",
            content: `📋 Assigned to ${label} by ${actorName}`,
            messageType: "system",
            payload: {},
            readAt: now,
          });
        }

        res.json({
          success: true,
          contactPhone: phone,
          assignedTo,
          assignedToName,
          assignedAt: assignedAt ? new Date(assignedAt).toISOString() : null,
          departmentId,
          departmentName,
          branchId,
          branchName,
        });
      } catch (error: any) {
        console.error("[Inbox] Assign error:", error);
        res.status(500).json({ error: "Failed to update assignment" });
      }
    }
  );

  // Resolve / reopen (Stage 2). Resolving also marks inbound messages read and
  // keeps the assignment, so the chat still shows who handled it.
  app.patch(
    "/api/chats/:contactPhone/status",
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

        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        if (!(await isChatInScope(scopeAccess, userId, channel.id, phone))) {
          return res.status(403).json({
            error: chatScopeForbiddenMessage(),
            code: "CHAT_OUT_OF_SCOPE",
          });
        }

        const rawStatus = String(req.body?.status ?? "").trim().toLowerCase();
        if (rawStatus !== "open" && rawStatus !== "resolved") {
          return res.status(400).json({ error: 'status must be "open" or "resolved"' });
        }
        const status = rawStatus as "open" | "resolved";

        const now = new Date();
        await db
          .insert(chatContacts)
          .values({
            userId,
            channelId: channel.id,
            provider: "whapi" as const,
            contactPhone: phone,
            contactName: null,
            status,
            lastSyncedAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [chatContacts.channelId, chatContacts.contactPhone],
            set: { status, updatedAt: now },
          });

        if (status === "resolved") {
          await db
            .update(chatMessages)
            .set({ readAt: now, updatedAt: now })
            .where(
              and(
                eq(chatMessages.channelId, channel.id),
                eq(chatMessages.contactPhone, phone),
                eq(chatMessages.direction, "in"),
                isNull(chatMessages.readAt)
              )
            );
        }

        res.json({ success: true, contactPhone: phone, status });
      } catch (error: any) {
        console.error("[Inbox] Status error:", error);
        res.status(500).json({ error: "Failed to update conversation status" });
      }
    }
  );

  // Manual profile refresh (avatar + About). Fail-soft: WHAPI can answer 402
  // when the trial quota is exhausted, and the UI then keeps the cached data.
  app.post(
    "/api/chats/:contactPhone/profile",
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
            .json({ error: "Profiles are only available for connected channels." });
        }

        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        if (!(await isChatInScope(scopeAccess, userId, channel.id, phone))) {
          return res.status(403).json({
            error: chatScopeForbiddenMessage(),
            code: "CHAT_OUT_OF_SCOPE",
          });
        }

        // The manual "Refresh profile" action can also ask for a full address
        // book re-import first (`POST /contacts/sync`). That restores contacts
        // missing from the channel and updates changed names/LIDs without a
        // reconnect. Background avatar retries omit this flag.
        const wantContactsSync = req.body?.syncContacts === true;
        let contactsSync: {
          ok: boolean;
          received: number;
          created: number;
          updated: number;
          skipped: number;
          status: number | null;
        } | null = null;
        if (wantContactsSync) {
          contactsSync = await syncWhapiContacts(channel.whapiChannelToken);
          if (contactsSync.ok) {
            console.log(
              `[Inbox] Contact sync for channel ${channel.id}: ` +
                `${contactsSync.received} received, ${contactsSync.created} created, ` +
                `${contactsSync.updated} updated, ${contactsSync.skipped} skipped`
            );
          }
        }

        // Groups refresh via `GET /groups/{id}` (subject + icon, resync=true);
        // 1:1 contacts via `GET /contacts/{id}/profile`. The shared helper also
        // repairs a legacy misflagged group before choosing the endpoint.
        const result = await refreshContactProfile(channel, phone, { force: true });

        const [contact] = await db
          .select({
            contactName: chatContacts.contactName,
            profilePicUrl: chatContacts.profilePicUrl,
            about: chatContacts.about,
          })
          .from(chatContacts)
          .where(
            and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone))
          )
          .limit(1);

        // The profile is decorative, so an unavailable provider lookup is not a
        // request error; the response still carries the neutral `message` so
        // the UI can tell the user why nothing changed instead of staying silent.
        res.json({
          success: true,
          refreshed: result.refreshed,
          contactName: contact?.contactName ?? null,
          profilePicUrl: contact?.profilePicUrl ?? null,
          about: contact?.about ?? null,
          message: result.message,
          reason: result.reason,
          status: result.status,
          contactsSync,
        });
      } catch (error: any) {
        console.error("[Inbox] Profile refresh error:", error);
        res.status(502).json({ error: "Failed to refresh the WhatsApp profile" });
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

        // Chat visibility is checked before messages are read/marked read or the
        // profile refresh is queued. Without channelId, restrict to channels
        // where this phone has an in-scope conversation for the agent.
        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        let scopedChannelIds: number[] | null = null;
        if (!scopeAccess.unrestricted) {
          if (channelId) {
            const subject = await loadChatScopeSubject(userId, channelId, phone);
            if (!chatMatchesScope(scopeAccess, subject)) {
              return res.status(403).json({
                error: chatScopeForbiddenMessage(),
                code: "CHAT_OUT_OF_SCOPE",
              });
            }
          } else {
            const contacts = await db
              .select({
                channelId: chatContacts.channelId,
                assignedTo: chatContacts.assignedTo,
                departmentId: chatContacts.departmentId,
                branchId: chatContacts.branchId,
              })
              .from(chatContacts)
              .where(and(eq(chatContacts.userId, userId), eq(chatContacts.contactPhone, phone)));
            scopedChannelIds = contacts
              .filter((contact) => chatMatchesScope(scopeAccess, contact))
              .map((contact) => contact.channelId);
            if (scopedChannelIds.length === 0) {
              return res.status(403).json({
                error: chatScopeForbiddenMessage(),
                code: "CHAT_OUT_OF_SCOPE",
              });
            }
          }
        }

        const conditions = [
          eq(chatMessages.userId, userId),
          eq(chatMessages.contactPhone, phone),
        ];
        if (channelId) conditions.push(eq(chatMessages.channelId, channelId));
        else if (scopedChannelIds) conditions.push(inArray(chatMessages.channelId, scopedChannelIds));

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
        else if (scopedChannelIds) readConditions.push(inArray(chatMessages.channelId, scopedChannelIds));
        await db
          .update(chatMessages)
          .set({ readAt: new Date(), updatedAt: new Date() })
          .where(and(...readConditions));

        // Opening a chat is a good moment to top up its avatar/About (24h TTL
        // is enforced inside). Fire-and-forget so a slow or 402-limited WHAPI
        // never delays the message list.
        if (channelId) {
          const refreshChannelId = channelId;
          void (async () => {
            try {
              const channel = await storage.getChannel(refreshChannelId);
              if (
                channel &&
                channel.userId === userId &&
                channel.provider === "whapi" &&
                channel.whapiChannelToken
              ) {
                await refreshContactProfile(channel, phone);
              }
            } catch {
              // Decorative metadata only.
            }
          })();
        }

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
        // Attribution: record who actually typed this (owner or an agent).
        const sender = await storage.getUser(identityUserId(req));
        const senderName = sender?.name?.trim() || null;
        const phone = normalizeInboxPhone(req.params.contactPhone);
        if (!phone) {
          return res.status(400).json({ error: "Invalid contact phone number" });
        }

        const channelId = parseOptionalId(req.body?.channelId);
        if (!channelId) {
          return res.status(400).json({ error: "channelId is required" });
        }

        const body = String(req.body?.body ?? "").trim();
        const kind = String(req.body?.kind ?? "").toLowerCase();
        const isNote = req.body?.note === true || kind === "note";
        const mediaType = String(req.body?.mediaType ?? "").toLowerCase(); // image | document | video | audio | sticker
        const mediaData = String(req.body?.media ?? "").trim();
        const caption = String(req.body?.caption ?? "").trim();
        const isMedia =
          mediaType === "image" ||
          mediaType === "document" ||
          mediaType === "video" ||
          mediaType === "audio" ||
          mediaType === "sticker";
        const isLocation = kind === "location";
        const isPoll = kind === "poll";
        const isEvent = kind === "event";
        const isContact = kind === "contact";
        const isRich = isLocation || isPoll || isEvent || isContact;
        // Editing in place: `edit` carries the provider id of the message to change.
        const editMessageId = String(req.body?.edit ?? "").trim();
        const isText = !isNote && !isMedia && !isRich;
        if (editMessageId && !(isText || isMedia || isEvent)) {
          return res.status(400).json({ error: "This message type cannot be edited" });
        }

        if (isNote) {
          if (!body) {
            return res.status(400).json({ error: "Note text is required" });
          }
        } else if (!isMedia && !isRich && !body) {
          return res.status(400).json({ error: "Message body is required" });
        }
        if (isMedia && !mediaData && !editMessageId) {
          return res.status(400).json({ error: "Attachment data is required" });
        }
        if (body.length > MAX_MESSAGE_LENGTH) {
          return res
            .status(400)
            .json({ error: `Message is too long (max ${MAX_MESSAGE_LENGTH} characters)` });
        }

        // Location: both coordinates are required and must be on Earth.
        const locationLat = Number(req.body?.location?.latitude);
        const locationLng = Number(req.body?.location?.longitude);
        if (
          isLocation &&
          (!Number.isFinite(locationLat) ||
            locationLat < -90 ||
            locationLat > 90 ||
            !Number.isFinite(locationLng) ||
            locationLng < -180 ||
            locationLng > 180)
        ) {
          return res.status(400).json({ error: "Valid latitude and longitude are required" });
        }
        const locationName = String(req.body?.location?.name ?? "").trim();
        const locationAddress = String(req.body?.location?.address ?? "").trim();

        // Poll: a question and at least two answer options.
        const pollQuestion = String(req.body?.poll?.title ?? req.body?.poll?.question ?? "").trim();
        const pollOptions: string[] = Array.isArray(req.body?.poll?.options)
          ? req.body.poll.options
              .map((option: unknown) =>
                typeof option === "string"
                  ? option.trim()
                  : String((option as any)?.name ?? "").trim()
              )
              .filter((option: string) => option.length > 0)
          : [];
        if (isPoll) {
          if (!pollQuestion) {
            return res.status(400).json({ error: "Poll question is required" });
          }
          if (pollOptions.length < 2) {
            return res.status(400).json({ error: "A poll needs at least two options" });
          }
          if (pollOptions.length > 12) {
            return res.status(400).json({ error: "A poll can have at most 12 options" });
          }
          if (pollQuestion.length > MAX_MESSAGE_LENGTH) {
            return res
              .status(400)
              .json({ error: `Poll question is too long (max ${MAX_MESSAGE_LENGTH} characters)` });
          }
        }
        const pollCount = Math.min(
          Math.max(parseInt(String(req.body?.poll?.count ?? "1"), 10) || 1, 1),
          pollOptions.length
        );

        // Event: a title and a start time (epoch seconds).
        const eventTitle = String(req.body?.event?.title ?? "").trim();
        const eventDescription = String(req.body?.event?.description ?? "").trim();
        const eventStartTime = Number(req.body?.event?.startTime);
        const rawEventEndTime = Number(req.body?.event?.endTime);
        const eventEndTime = Number.isFinite(rawEventEndTime) && rawEventEndTime > 0
          ? rawEventEndTime
          : undefined;
        if (isEvent) {
          if (!eventTitle) {
            return res.status(400).json({ error: "Event title is required" });
          }
          if (!Number.isFinite(eventStartTime) || eventStartTime <= 0) {
            return res.status(400).json({ error: "Event start time is required" });
          }
          if (eventEndTime !== undefined && eventEndTime < eventStartTime) {
            return res.status(400).json({ error: "Event end time must be after the start time" });
          }
          if (eventTitle.length > MAX_MESSAGE_LENGTH) {
            return res
              .status(400)
              .json({ error: `Event title is too long (max ${MAX_MESSAGE_LENGTH} characters)` });
          }
        }
        const eventLat = Number(req.body?.event?.degreesLatitude);
        const eventLng = Number(req.body?.event?.degreesLongitude);
        const eventLocationName = String(req.body?.event?.locationName ?? "").trim();
        const eventLocationAddress = String(req.body?.event?.locationAddress ?? "").trim();

        // Contact: a display name and a phone number.
        const contactName = String(req.body?.contact?.name ?? "").trim();
        const contactPhone = String(req.body?.contact?.phone ?? "").trim();
        if (isContact) {
          if (!contactName) {
            return res.status(400).json({ error: "Contact name is required" });
          }
          if (contactPhone.replace(/\D/g, "").length < 5) {
            return res.status(400).json({ error: "A valid contact phone number is required" });
          }
          if (contactName.length > MAX_MESSAGE_LENGTH) {
            return res
              .status(400)
              .json({ error: `Contact name is too long (max ${MAX_MESSAGE_LENGTH} characters)` });
          }
        }

        const channel = await storage.getChannel(channelId);
        if (!channel || channel.userId !== userId) {
          return res.status(404).json({ error: "Channel not found" });
        }

        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        if (!scopeAccess.unrestricted) {
          const subject = await loadChatScopeSubject(userId, channel.id, phone);
          if (!chatMatchesScope(scopeAccess, subject)) {
            return res.status(403).json({
              error: chatScopeForbiddenMessage(),
              code: "CHAT_OUT_OF_SCOPE",
            });
          }
        }

        // Private note: stored locally, never sent to WhatsApp, and allowed even
        // when the channel is not connected (no send path is involved).
        if (isNote) {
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
          const [saved] = await db
            .insert(chatMessages)
            .values({
              userId,
              channelId: channel.id,
              provider: "whapi",
              providerMessageId: null,
              contactPhone: phone,
              contactName: knownContact?.contactName ?? null,
              direction: "out",
              content: body,
              messageType: "note",
              sender: "agent",
              senderName,
              isPrivate: true,
              status: null,
              readAt: now,
            })
            .returning();

          await touchChatContact(channel, phone, { lastMessageAt: now });
          return res.json({ success: true, message: saved });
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

        // Enforce the provider's edit window server-side too, so a stale client
        // cannot fire an edit that WhatsApp would reject anyway. Events use a
        // different provider flow and are exempt.
        if (editMessageId && !isEvent) {
          const [original] = await db
            .select({
              createdAt: chatMessages.createdAt,
              direction: chatMessages.direction,
              isPrivate: chatMessages.isPrivate,
            })
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.channelId, channel.id),
                eq(chatMessages.providerMessageId, editMessageId)
              )
            )
            .limit(1);

          if (!original) {
            return res.status(404).json({ error: "Original message not found" });
          }
          if (original.direction !== "out" || original.isPrivate) {
            return res.status(400).json({ error: "Only your own messages can be edited" });
          }
          if (now.getTime() - new Date(original.createdAt).getTime() > EDIT_WINDOW_MS) {
            return res
              .status(400)
              .json({ error: "This message is too old to edit (15 minute limit)" });
          }
        }

        // Resolve the outbound message and the row we store for it.
        let result: any;
        let row: InsertChatMessage;

        if (isMedia) {
          let mediaToSend = mediaData;
          let savedMedia: { url: string; mimeType: string; fileName: string } | null = null;

          if (editMessageId) {
            // Caption edit: re-use the original media instead of uploading new data.
            const [original] = await db
              .select({ mediaUrl: chatMessages.mediaUrl, mediaId: chatMessages.mediaId })
              .from(chatMessages)
              .where(
                and(
                  eq(chatMessages.channelId, channel.id),
                  eq(chatMessages.providerMessageId, editMessageId)
                )
              )
              .limit(1);
            mediaToSend = resolveOriginalMedia(original?.mediaUrl, original?.mediaId) ?? "";
            if (!mediaToSend) {
              return res
                .status(400)
                .json({ error: "Cannot edit this attachment: original media is unavailable" });
            }
          } else {
            savedMedia = saveInboxMedia(mediaData);
            if (!savedMedia) {
              return res.status(400).json({ error: "Invalid attachment data" });
            }
          }

          result = await sendInboxMessage(channel, phone, {
            kind: "media",
            media: mediaToSend,
            caption: caption || undefined,
            mediaType:
              mediaType === "image"
                ? "Image"
                : mediaType === "video"
                  ? "Video"
                  : mediaType === "audio"
                    ? "Audio"
                    : mediaType === "sticker"
                      ? "Sticker"
                      : "Document",
            edit: editMessageId || undefined,
          });
          row = {
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: editMessageId || providerMessageIdOf(result),
            contactPhone: phone,
            contactName: knownContact?.contactName ?? null,
            direction: "out",
            content: caption,
            messageType: mediaType,
            mediaUrl: savedMedia ? savedMedia.url : null,
            mediaType: mediaType,
            mediaMimeType: savedMedia ? savedMedia.mimeType : null,
            mediaFileName: savedMedia ? savedMedia.fileName : null,
            caption: caption || null,
            status: "sent",
            readAt: now,
          };
        } else if (isLocation) {
          result = await sendInboxMessage(channel, phone, {
            kind: "location",
            latitude: locationLat,
            longitude: locationLng,
            name: locationName || undefined,
            address: locationAddress || undefined,
          });
          row = {
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: providerMessageIdOf(result),
            contactPhone: phone,
            contactName: knownContact?.contactName ?? null,
            direction: "out",
            content: locationName || locationAddress || "Location",
            messageType: "location",
            payload: {
              location: {
                latitude: locationLat,
                longitude: locationLng,
                name: locationName || null,
                address: locationAddress || null,
              },
            },
            status: "sent",
            readAt: now,
          };
        } else if (isPoll) {
          result = await sendInboxMessage(channel, phone, {
            kind: "poll",
            title: pollQuestion,
            options: pollOptions,
            count: pollCount,
          });
          row = {
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: providerMessageIdOf(result),
            contactPhone: phone,
            contactName: knownContact?.contactName ?? null,
            direction: "out",
            content: pollQuestion,
            messageType: "poll",
            payload: {
              poll: {
                question: pollQuestion,
                options: pollOptions,
                count: pollCount,
              },
            },
            status: "sent",
            readAt: now,
          };
        } else if (isEvent) {
          result = await sendInboxMessage(channel, phone, {
            kind: "event",
            title: eventTitle,
            description: eventDescription || undefined,
            startTime: eventStartTime,
            endTime: eventEndTime,
            degreesLatitude: Number.isFinite(eventLat) ? eventLat : undefined,
            degreesLongitude: Number.isFinite(eventLng) ? eventLng : undefined,
            locationName: eventLocationName || undefined,
            locationAddress: eventLocationAddress || undefined,
            edit: editMessageId || undefined,
          });
          row = {
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: providerMessageIdOf(result),
            contactPhone: phone,
            contactName: knownContact?.contactName ?? null,
            direction: "out",
            content: eventTitle,
            messageType: "event",
            payload: {
              event: {
                title: eventTitle,
                description: eventDescription || null,
                startTime: eventStartTime,
                endTime: eventEndTime ?? null,
                locationName: eventLocationName || null,
                locationAddress: eventLocationAddress || null,
              },
            },
            status: "sent",
            readAt: now,
          };
        } else if (isContact) {
          result = await sendInboxMessage(channel, phone, {
            kind: "contact",
            name: contactName,
            phone: contactPhone,
            vcard: buildVcard(contactName, contactPhone),
          });
          row = {
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: providerMessageIdOf(result),
            contactPhone: phone,
            contactName: knownContact?.contactName ?? null,
            direction: "out",
            content: contactName,
            messageType: "contact",
            payload: {
              contact: {
                name: contactName,
                phone: contactPhone,
              },
            },
            status: "sent",
            readAt: now,
          };
        } else {
          result = await sendInboxMessage(channel, phone, {
            kind: "text",
            body,
            edit: editMessageId || undefined,
          });
          row = {
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: editMessageId || providerMessageIdOf(result),
            contactPhone: phone,
            contactName: knownContact?.contactName ?? null,
            direction: "out",
            content: body,
            messageType: "text",
            status: "sent",
            readAt: now,
          };
        }

        // Every row here is an agent's own outbound message.
        row.sender = "agent";
        row.senderName = senderName;

        let saved: any;
        if (editMessageId) {
          // Editing an existing message in place: update the row and, for
          // events, preserve the RSVP list (responses live on the payload).
          const [existing] = await db
            .select({ id: chatMessages.id, payload: chatMessages.payload })
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.channelId, channel.id),
                eq(chatMessages.providerMessageId, editMessageId)
              )
            )
            .limit(1);

          if (existing) {
            if (isEvent) {
              const prior = messagePayloadObject(existing);
              const responses = Array.isArray(prior.event?.responses)
                ? prior.event.responses
                : [];
              const eventPayload = (row.payload as any)?.event ?? {};
              [saved] = await db
                .update(chatMessages)
                .set({
                  content: row.content,
                  payload: { event: { ...eventPayload, responses } },
                  status: "sent",
                  updatedAt: now,
                })
                .where(eq(chatMessages.id, existing.id))
                .returning();
            } else if (isMedia) {
              [saved] = await db
                .update(chatMessages)
                .set({
                  content: row.content,
                  caption: caption || null,
                  status: "sent",
                  updatedAt: now,
                })
                .where(eq(chatMessages.id, existing.id))
                .returning();
            } else {
              // Text edit: replace the text only.
              [saved] = await db
                .update(chatMessages)
                .set({ content: row.content, status: "sent", updatedAt: now })
                .where(eq(chatMessages.id, existing.id))
                .returning();
            }
          } else {
            [saved] = await db
              .insert(chatMessages)
              .values(row)
              .onConflictDoNothing({ target: [chatMessages.channelId, chatMessages.providerMessageId] })
              .returning();
          }
        } else {
          [saved] = await db
            .insert(chatMessages)
            .values(row)
            // The `from_me` echo may already have landed and inserted this row
            // (same provider id); upsert so we neither duplicate nor throw.
            .onConflictDoUpdate({
              target: [chatMessages.channelId, chatMessages.providerMessageId],
              set: { status: "sent", updatedAt: now },
            })
            .returning();
        }

        await touchChatContact(channel, phone, { lastMessageAt: now });

        // Shared-inbox claiming: the first agent to reply takes the chat, so a
        // second agent does not answer the same customer. Only set when the chat
        // is still unassigned; never steal a chat someone else already claimed.
        const assigneeId = identityUserId(req);
        await db
          .update(chatContacts)
          .set({ assignedTo: assigneeId, assignedAt: now, updatedAt: now })
          .where(
            and(
              eq(chatContacts.channelId, channel.id),
              eq(chatContacts.contactPhone, phone),
              isNull(chatContacts.assignedTo)
            )
          );

        // A human reply hands the chat back to the agent and clears the chatbot
        // flag (drives the Inbox "Chatbot" filter).
        await db
          .update(chatContacts)
          .set({ isBotActive: false, updatedAt: now })
          .where(
            and(
              eq(chatContacts.channelId, channel.id),
              eq(chatContacts.contactPhone, phone)
            )
          );

        res.json({ success: true, message: saved, assignedTo: assigneeId });
      } catch (error: any) {
        const providerMessage = neutralSyncError(error?.message) || "Failed to send message";
        console.error("[Inbox] Send error:", providerMessage, error?.data);
        const status =
          error?.status && error.status >= 400 && error.status < 500 ? 400 : 502;
        res.status(status).json({ success: false, error: providerMessage });
      }
    }
  );

  // Send a saved template as an interactive (buttons) message. Templates come
  // from the Templates tab (`templates` table), never Meta/HSM templates.
  app.post(
    "/api/chats/:contactPhone/send-template",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        // Attribution: record who actually sent this template (owner or an agent).
        const sender = await storage.getUser(identityUserId(req));
        const senderName = sender?.name?.trim() || null;
        const phone = normalizeInboxPhone(req.params.contactPhone);
        if (!phone) {
          return res.status(400).json({ error: "Invalid contact phone number" });
        }

        const channelId = parseOptionalId(req.body?.channelId);
        if (!channelId) {
          return res.status(400).json({ error: "channelId is required" });
        }
        const templateId = parseOptionalId(req.body?.templateId);
        if (!templateId) {
          return res.status(400).json({ error: "templateId is required" });
        }

        const channel = await storage.getChannel(channelId);
        if (!channel || channel.userId !== userId) {
          return res.status(404).json({ error: "Channel not found" });
        }
        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        if (!scopeAccess.unrestricted) {
          const subject = await loadChatScopeSubject(userId, channel.id, phone);
          if (!chatMatchesScope(scopeAccess, subject)) {
            return res.status(403).json({
              error: chatScopeForbiddenMessage(),
              code: "CHAT_OUT_OF_SCOPE",
            });
          }
        }
        if (channel.provider !== "whapi" || !channel.whapiChannelToken) {
          return res
            .status(400)
            .json({ error: "Templates are only available for connected channels." });
        }

        const user = await storage.getUser(userId);
        const sendError = channelSendError(channel, user?.email);
        if (sendError) {
          return res.status(400).json({ error: sendError });
        }

        const template = await storage.getTemplate(templateId);
        if (!template || template.userId !== userId) {
          return res.status(404).json({ error: "Template not found" });
        }

        const bodyText = String(template.body ?? "").trim() || template.title;
        const headerText = String(template.header ?? "").trim() || null;
        const footerText = String(template.footer ?? "").trim() || null;
        const buttons = normalizeTemplateButtons(template.buttons);
        const media = template.mediaUploadId
          ? await resolveTemplateMedia(template.mediaUploadId, template.messageType)
          : null;
        if (template.mediaUploadId && !media) {
          // Never quietly downgrade a media template to a text-only message.
          return res.status(400).json({
            error:
              "This template's media is missing. Please re-upload it in the Templates tab.",
          });
        }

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
        const payload = {
          header: headerText,
          footer: footerText,
          buttons: buttons.length
            ? buttons.map((button) => ({ id: button.id, text: button.title }))
            : null,
          sections: null,
          quoted: null,
        };

        let result: any;
        let row: InsertChatMessage;

        if (media) {
          if (buttons.length > 0) {
            // Media goes at the root level for interactive payloads; the media
            // itself is the header, so a text header is omitted.
            result = await sendInboxMessage(channel, phone, {
              kind: "interactive",
              type: "button",
              media: media.media,
              body: { text: bodyText },
              footer: footerText ? { text: footerText } : undefined,
              action: { buttons },
            });
          } else {
            result = await sendInboxMessage(channel, phone, {
              kind: "media",
              media: media.media,
              caption: bodyText,
              mediaType: media.mediaType,
            });
          }
          row = {
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: providerMessageIdOf(result),
            contactPhone: phone,
            contactName: knownContact?.contactName ?? null,
            direction: "out",
            content: bodyText,
            messageType: buttons.length ? "interactive" : media.mediaType.toLowerCase(),
            mediaUrl: media.mediaUrl,
            mediaId: media.mediaId,
            mediaType: media.mediaType.toLowerCase(),
            mediaMimeType: media.mimeType,
            mediaFileName: media.fileName,
            caption: bodyText || null,
            payload,
            status: "sent",
            readAt: now,
          };
        } else if (buttons.length > 0) {
          result = await sendInboxMessage(channel, phone, {
            kind: "interactive",
            type: "button",
            header: headerText ? { text: headerText } : undefined,
            body: { text: bodyText },
            footer: footerText ? { text: footerText } : undefined,
            action: { buttons },
          });
          row = {
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: providerMessageIdOf(result),
            contactPhone: phone,
            contactName: knownContact?.contactName ?? null,
            direction: "out",
            content: bodyText,
            messageType: "interactive",
            payload,
            status: "sent",
            readAt: now,
          };
        } else {
          result = await sendInboxMessage(channel, phone, {
            kind: "text",
            body: bodyText,
          });
          row = {
            userId,
            channelId: channel.id,
            provider: "whapi",
            providerMessageId: providerMessageIdOf(result),
            contactPhone: phone,
            contactName: knownContact?.contactName ?? null,
            direction: "out",
            content: bodyText,
            messageType: "text",
            payload,
            status: "sent",
            readAt: now,
          };
        }

        // Template sends are agent-initiated.
        row.sender = "agent";
        row.senderName = senderName;

        const [saved] = await db
          .insert(chatMessages)
          .values(row)
          .onConflictDoUpdate({
            target: [chatMessages.channelId, chatMessages.providerMessageId],
            set: { status: "sent", updatedAt: now },
          })
          .returning();

        await touchChatContact(channel, phone, { lastMessageAt: now });

        const assigneeId = identityUserId(req);
        await db
          .update(chatContacts)
          .set({ assignedTo: assigneeId, assignedAt: now, updatedAt: now })
          .where(
            and(
              eq(chatContacts.channelId, channel.id),
              eq(chatContacts.contactPhone, phone),
              isNull(chatContacts.assignedTo)
            )
          );

        console.log(
          `[Inbox] template ${template.id} sent to ${phone}: buttons=${buttons.length} media=${media ? media.mediaType : "none"}`
        );
        res.json({ success: true, message: saved, assignedTo: assigneeId });
      } catch (error: any) {
        const providerMessage =
          neutralSyncError(error?.message) || "Failed to send the template";
        console.error("[Inbox] Send template error:", providerMessage, error?.data);
        const status =
          error?.status && error.status >= 400 && error.status < 500 ? 400 : 502;
        res.status(status).json({ success: false, error: providerMessage });
      }
    }
  );

  // ---------------------------------------------------------------------------
  // Message actions (Stage 4): react, star, pin, delete, forward
  // ---------------------------------------------------------------------------
  app.post(
    "/api/chats/:contactPhone/messages/:messageId/action",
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

        const action = String(req.body?.action ?? "").trim().toLowerCase();
        if (!["react", "star", "pin", "delete", "forward"].includes(action)) {
          return res.status(400).json({ error: "Unsupported message action" });
        }

        const channel = await storage.getChannel(channelId);
        if (!channel || channel.userId !== userId) {
          return res.status(404).json({ error: "Channel not found" });
        }
        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        if (!(await isChatInScope(scopeAccess, userId, channel.id, phone))) {
          return res.status(403).json({
            error: chatScopeForbiddenMessage(),
            code: "CHAT_OUT_OF_SCOPE",
          });
        }
        if (channel.provider !== "whapi" || !channel.whapiChannelToken) {
          return res
            .status(400)
            .json({ error: "Message actions are only available for connected channels." });
        }

        const messageIdParam = String(req.params.messageId ?? "").trim();
        if (!messageIdParam) {
          return res.status(400).json({ error: "messageId is required" });
        }

        // Resolve the local row either by its numeric id or its provider id.
        const numericId = /^\d+$/.test(messageIdParam) ? Number(messageIdParam) : null;
        const conditions = [
          eq(chatMessages.channelId, channel.id),
          eq(chatMessages.contactPhone, phone),
        ];
        const [row] = await db
          .select()
          .from(chatMessages)
          .where(
            and(
              ...conditions,
              numericId !== null
                ? eq(chatMessages.id, numericId)
                : eq(chatMessages.providerMessageId, messageIdParam)
            )
          )
          .limit(1);

        if (!row) {
          return res.status(404).json({ error: "Message not found" });
        }

        const providerId = row.providerMessageId;
        const token = channel.whapiChannelToken;
        const now = new Date();
        let updated = row;

        if (action === "react") {
          const emoji = String(req.body?.emoji ?? "").trim();
          if (!providerId) {
            return res.status(400).json({ error: "This message cannot be reacted to." });
          }
          const providerResult = await reactToWhapiMessage(token, providerId, emoji);
          console.log(`[Inbox] react ${providerId} ->`, JSON.stringify(providerResult));
          [updated] = await db
            .update(chatMessages)
            .set({ reaction: emoji || null, updatedAt: now })
            .where(eq(chatMessages.id, row.id))
            .returning();
        } else if (action === "star") {
          const starred = Boolean(req.body?.value);
          if (!providerId) {
            return res.status(400).json({ error: "This message cannot be starred." });
          }
          const providerResult = await starWhapiMessage(token, providerId, starred);
          console.log(`[Inbox] star ${providerId} (${starred}) ->`, JSON.stringify(providerResult));
          [updated] = await db
            .update(chatMessages)
            .set({ starred, updatedAt: now })
            .where(eq(chatMessages.id, row.id))
            .returning();
          console.log(`[Inbox] star local row ${row.id} -> starred=${updated?.starred}`);
        } else if (action === "pin") {
          const pinned = Boolean(req.body?.value);
          if (!providerId) {
            return res.status(400).json({ error: "This message cannot be pinned." });
          }
          const providerResult = pinned
            ? await pinWhapiMessage(token, providerId, "day")
            : await unpinWhapiMessage(token, providerId);
          console.log(`[Inbox] pin ${providerId} (${pinned}) ->`, JSON.stringify(providerResult));
          [updated] = await db
            .update(chatMessages)
            .set({ pinned, updatedAt: now })
            .where(eq(chatMessages.id, row.id))
            .returning();
          console.log(`[Inbox] pin local row ${row.id} -> pinned=${updated?.pinned}`);
        } else if (action === "delete") {
          if (providerId) {
            try {
              const providerResult = await deleteWhapiMessage(token, providerId);
              console.log(`[Inbox] delete ${providerId} ->`, JSON.stringify(providerResult));
            } catch (error: any) {
              // 404 = already gone on WhatsApp; the local row can still go.
              if (error?.status !== 404) throw error;
            }
          }
          await db.delete(chatMessages).where(eq(chatMessages.id, row.id));
          return res.json({ success: true, deleted: true });
        } else if (action === "forward") {
          const rawTo = String(req.body?.to ?? "").trim();
          const toDigits = rawTo.replace(/[^0-9]/g, "");
          if (toDigits.length < 7) {
            return res.status(400).json({ error: "Enter a valid destination number" });
          }
          if (!providerId) {
            return res.status(400).json({ error: "This message cannot be forwarded." });
          }
          const to = await resolveInboxSendRecipient(channel.id, rawTo);
          const providerResult = await forwardWhapiMessage(token, providerId, to);
          console.log(`[Inbox] forward ${providerId} -> ${to}:`, JSON.stringify(providerResult));
          return res.json({ success: true, forwardedTo: toDigits });
        }

        res.json({ success: true, message: updated });
      } catch (error: any) {
        const providerMessage =
          neutralSyncError(error?.message) || "Could not complete this action.";
        console.error("[Inbox] Message action error:", providerMessage, error?.status);
        const status =
          error?.status && error.status >= 400 && error.status < 500 ? 400 : 502;
        res.status(status).json({ error: providerMessage });
      }
    }
  );

  // ---------------------------------------------------------------------------
  // Chat settings (Stage 4): pin, mute, read/unread, disappearing messages
  // ---------------------------------------------------------------------------

  app.patch(
    "/api/chats/:contactPhone/settings",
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
            .json({ error: "Chat settings are only available for connected channels." });
        }

        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        if (!(await isChatInScope(scopeAccess, userId, channel.id, phone))) {
          return res.status(403).json({
            error: chatScopeForbiddenMessage(),
            code: "CHAT_OUT_OF_SCOPE",
          });
        }

        const [contact] = await db
          .select()
          .from(chatContacts)
          .where(
            and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone))
          )
          .limit(1);
        const isGroup = contact?.isGroup ?? false;

        const body = req.body ?? {};
        const has = (key: string) => body[key] !== undefined;

        const providerPatch: {
          pin?: boolean;
          muteUntil?: number;
          markUnread?: boolean;
          ephemeral?: "none" | "day" | "week" | "quarter";
        } = {};
        const dbPatch: Record<string, unknown> = {};
        const now = new Date();

        if (has("pin")) {
          const pin = Boolean(body.pin);
          providerPatch.pin = pin;
          dbPatch.pinned = pin;
        }
        if (has("muted")) {
          const muted = Boolean(body.muted);
          // WHAPI takes milliseconds; 0 unmutes. We mirror a 1-year mute locally.
          const oneYearMs = 365 * 24 * 60 * 60 * 1000;
          providerPatch.muteUntil = muted ? Date.now() + oneYearMs : 0;
          dbPatch.mutedUntil = muted ? new Date(Date.now() + oneYearMs) : null;
        }
        if (has("markUnread")) {
          providerPatch.markUnread = Boolean(body.markUnread);
        }
        if (has("ephemeral")) {
          const ephemeral = String(body.ephemeral ?? "").trim().toLowerCase();
          if (!["none", "day", "week", "quarter"].includes(ephemeral)) {
            return res.status(400).json({ error: "Invalid disappearing-messages value" });
          }
          providerPatch.ephemeral = ephemeral as "none" | "day" | "week" | "quarter";
          dbPatch.ephemeral = ephemeral;
        }

        if (Object.keys(providerPatch).length === 0) {
          return res.status(400).json({ error: "No settings to update" });
        }

        const providerResult = await patchWhapiChat(
          channel.whapiChannelToken,
          whapiChatId(phone, isGroup),
          providerPatch
        );
        console.log(
          `[Inbox] chat settings ${phone} ->`,
          JSON.stringify({ patch: providerPatch, result: providerResult })
        );

        // Mirror the settings locally so the UI reflects them without a round-trip.
        if (Object.keys(dbPatch).length > 0) {
          dbPatch.updatedAt = now;
          await db
            .insert(chatContacts)
            .values({
              userId,
              channelId: channel.id,
              provider: "whapi" as const,
              contactPhone: phone,
              contactName: contact?.contactName ?? null,
              lastSyncedAt: now,
              updatedAt: now,
              ...dbPatch,
            })
            .onConflictDoUpdate({
              target: [chatContacts.channelId, chatContacts.contactPhone],
              set: dbPatch,
            });
        }

        // Mark read/unread affects the local unread badge.
        if (has("markUnread")) {
          if (Boolean(body.markUnread)) {
            const [lastInbound] = await db
              .select({ id: chatMessages.id })
              .from(chatMessages)
              .where(
                and(
                  eq(chatMessages.channelId, channel.id),
                  eq(chatMessages.contactPhone, phone),
                  eq(chatMessages.direction, "in")
                )
              )
              .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
              .limit(1);
            if (lastInbound) {
              await db
                .update(chatMessages)
                .set({ readAt: null, updatedAt: now })
                .where(eq(chatMessages.id, lastInbound.id));
            }
          } else {
            await db
              .update(chatMessages)
              .set({ readAt: now, updatedAt: now })
              .where(
                and(
                  eq(chatMessages.channelId, channel.id),
                  eq(chatMessages.contactPhone, phone),
                  eq(chatMessages.direction, "in"),
                  isNull(chatMessages.readAt)
                )
              );
          }
        }

        const [updatedContact] = await db
          .select({
            pinned: chatContacts.pinned,
            mutedUntil: chatContacts.mutedUntil,
            ephemeral: chatContacts.ephemeral,
          })
          .from(chatContacts)
          .where(
            and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone))
          )
          .limit(1);

        res.json({
          success: true,
          settings: {
            pinned: Boolean(updatedContact?.pinned),
            mutedUntil: updatedContact?.mutedUntil
              ? updatedContact.mutedUntil.toISOString()
              : null,
            ephemeral: updatedContact?.ephemeral ?? null,
            markUnread: has("markUnread") ? Boolean(body.markUnread) : undefined,
          },
        });
      } catch (error: any) {
        const providerMessage =
          neutralSyncError(error?.message) || "Could not update chat settings.";
        console.error("[Inbox] Chat settings error:", providerMessage, error?.status);
        const status =
          error?.status && error.status >= 400 && error.status < 500 ? 400 : 502;
        res.status(status).json({ error: providerMessage });
      }
    }
  );

  // Group members (`GET /groups/{id}` participants) for the "View Members" modal.
  app.get(
    "/api/chats/:contactPhone/members",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const phone = normalizeInboxPhone(req.params.contactPhone);
        if (!phone) {
          return res.status(400).json({ error: "Invalid contact phone number" });
        }

        const channelId = parseOptionalId(req.query.channelId);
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
            .json({ error: "Group details are only available for connected channels." });
        }

        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        if (!(await isChatInScope(scopeAccess, userId, channel.id, phone))) {
          return res.status(403).json({
            error: chatScopeForbiddenMessage(),
            code: "CHAT_OUT_OF_SCOPE",
          });
        }

        const [contact] = await db
          .select({ isGroup: chatContacts.isGroup })
          .from(chatContacts)
          .where(
            and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone))
          )
          .limit(1);

        if (!contact?.isGroup) {
          return res.json({ members: [], name: null });
        }

        const group = await getWhapiGroup(channel.whapiChannelToken, `${phone}@g.us`);
        if (!group) {
          return res.json({ members: [], name: null, available: false });
        }

        // WhatsApp reports only a rank and an id per participant, so fill the
        // name from the locally saved contact when we have one. A contact may be
        // saved under any of the tenant's channels, so match by phone (or LID)
        // across them rather than just the selected channel.
        const phones = group.participants
          .map((participant) => participant.id.split("@")[0].replace(/\D/g, ""))
          .filter(Boolean);
        const lids = group.participants
          .filter((participant) => participant.id.includes("@lid"))
          .map((participant) => participant.id);

        const [savedByPhone, savedByLid] = await Promise.all([
          phones.length
            ? db
                .select({
                  phone: chatContacts.contactPhone,
                  name: chatContacts.contactName,
                })
                .from(chatContacts)
                .where(
                  and(
                    eq(chatContacts.userId, userId),
                    inArray(chatContacts.contactPhone, phones)
                  )
                )
            : Promise.resolve([]),
          lids.length
            ? db
                .select({
                  lid: chatContacts.whapiLid,
                  phone: chatContacts.contactPhone,
                  name: chatContacts.contactName,
                })
                .from(chatContacts)
                .where(
                  and(eq(chatContacts.userId, userId), inArray(chatContacts.whapiLid, lids))
                )
            : Promise.resolve([]),
        ]);

        const nameByPhone = new Map(
          savedByPhone
            .filter((row) => row.name)
            .map((row) => [row.phone, row.name as string])
        );
        const lidRows = new Map(
          savedByLid.filter((row) => row.lid).map((row) => [row.lid as string, row])
        );

        const members = group.participants.map((participant) => {
          const digits = participant.id.split("@")[0].replace(/\D/g, "");
          const lidRow = lidRows.get(participant.id);
          const member = buildGroupMember(
            participant,
            lidRow?.name ?? nameByPhone.get(digits) ?? null
          );
          // A LID participant is a saved contact whose real number we know.
          if (!member.phone && lidRow?.phone) member.phone = lidRow.phone;
          return member;
        });

        res.json({ members: sortGroupMembers(members), name: group.name, available: true });
      } catch (error: any) {
        console.error("[Inbox] Group members error:", error);
        res.status(502).json({ error: "Could not load group members." });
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
        return res.status(400).json({ error: "Media is only available for connected channels." });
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
              : "Could not load this attachment. Please try again.",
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

  // Catalog product details for an inbound "product" message. Inbound payloads
  // only carry IDs; the card resolves name/price/image lazily. Any provider
  // failure answers `product: null` and the UI keeps an id-only card.
  app.get(
    "/api/catalog/products/:productId",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const productId = String(req.params.productId ?? "").trim();
        if (!productId) {
          return res.status(400).json({ error: "productId is required" });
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
          return res.json({ product: null });
        }

        const channelToken = channel.whapiChannelToken;
        // First try the dedicated endpoint. It can answer empty/404 for an id
        // that still exists in the catalog listing, so backfill from the
        // catalog fetch when name (or the whole product) is missing.
        let product = await getWhapiProduct(channelToken, productId);
        if (!product || !product.name) {
          const catalog = await getWhapiCatalog(channelToken);
          const fromCatalog = findCatalogProduct(
            catalog.products,
            catalog.collections,
            productId
          );
          product = mergeWhapiProduct(product, fromCatalog);
        }
        res.json({ product });
      } catch (error: any) {
        console.error("[Inbox] Product lookup error:", error?.message || error);
        res.json({ product: null });
      }
    }
  );

  // Catalog listing for the Inbox "Share catalog" dialog. The catalog belongs
  // to the channel, not the contact, but the route lives under `/api/chats` so
  // it inherits the Inbox plan gate and session auth.
  app.get(
    "/api/chats/:contactPhone/catalog",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const phone = normalizeInboxPhone(req.params.contactPhone);
        if (!phone) {
          return res.status(400).json({ error: "Invalid contact phone number" });
        }

        const channelId = parseOptionalId(req.query.channelId);
        if (!channelId) {
          return res.status(400).json({ error: "channelId is required" });
        }

        const channel = await storage.getChannel(channelId);
        if (!channel || channel.userId !== userId) {
          return res.status(404).json({ error: "Channel not found" });
        }
        if (channel.provider !== "whapi" || !channel.whapiChannelToken) {
          return res.json({
            products: [],
            collections: [],
            business: null,
            empty: true,
            status: null,
            reason: "unsupported",
            message: "Catalog is not available for this channel.",
          });
        }

        const catalog = await getWhapiCatalog(channel.whapiChannelToken);
        const summary = catalogUnavailableMessage(
          catalog.status,
          catalog.empty,
          Boolean(catalog.error)
        );
        return res.json({
          products: catalog.products,
          collections: catalog.collections,
          business: catalog.business,
          empty: catalog.empty,
          status: catalog.status,
          reason: summary.reason,
          message: summary.message,
        });
      } catch (error: any) {
        console.error("[Inbox] Catalog load error:", error?.message || error);
        res.status(502).json({ error: "Could not load the catalog. Please try again." });
      }
    }
  );

  // Send selected catalog products (and an optional text message) using the
  // provider's product-send endpoint. Inbox pacing stays enforced through
  // `sendInboxMessage`, like every other agent send.
  app.post(
    "/api/chats/:contactPhone/catalog/send",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const sender = await storage.getUser(identityUserId(req));
        const senderName = sender?.name?.trim() || null;
        const phone = normalizeInboxPhone(req.params.contactPhone);
        if (!phone) {
          return res.status(400).json({ error: "Invalid contact phone number" });
        }

        const channelId = parseOptionalId(req.body?.channelId);
        if (!channelId) {
          return res.status(400).json({ error: "channelId is required" });
        }

        const rawIds = Array.isArray(req.body?.productIds) ? req.body.productIds : [];
        const productIds: string[] = Array.from(
          new Set(
            rawIds
              .map((value: unknown) => String(value ?? "").trim())
              .filter((value: string) => value.length > 0)
          )
        );
        if (productIds.length === 0) {
          return res.status(400).json({ error: "Select at least one catalog item" });
        }
        if (productIds.length > 20) {
          return res
            .status(400)
            .json({ error: "Too many catalog items selected (max 20)" });
        }
        if (productIds.some((id) => !/^[A-Za-z0-9._:-]{1,64}$/.test(id))) {
          return res.status(400).json({ error: "Invalid catalog item" });
        }

        const message = String(req.body?.message ?? "").trim();
        if (message.length > MAX_MESSAGE_LENGTH) {
          return res
            .status(400)
            .json({ error: `Message is too long (max ${MAX_MESSAGE_LENGTH} characters)` });
        }

        const channel = await storage.getChannel(channelId);
        if (!channel || channel.userId !== userId) {
          return res.status(404).json({ error: "Channel not found" });
        }
        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        if (!scopeAccess.unrestricted) {
          const subject = await loadChatScopeSubject(userId, channel.id, phone);
          if (!chatMatchesScope(scopeAccess, subject)) {
            return res.status(403).json({
              error: chatScopeForbiddenMessage(),
              code: "CHAT_OUT_OF_SCOPE",
            });
          }
        }
        if (channel.provider !== "whapi" || !channel.whapiChannelToken) {
          return res
            .status(400)
            .json({ error: "Catalog is only available for connected channels." });
        }
        const user = await storage.getUser(userId);
        const sendError = channelSendError(channel, user?.email);
        if (sendError) {
          return res.status(400).json({ error: sendError });
        }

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

        // Resolve product metadata up front from the channel catalog (falling
        // back to a per-product lookup). Send responses often carry only an id,
        // so this is what lets the saved Inbox bubble show the real name/URL.
        const channelToken = channel.whapiChannelToken;
        const catalog = await getWhapiCatalog(channelToken);
        const catalogProducts = indexCatalogProducts(catalog.products, catalog.collections);
        const productInfoById = new Map<string, WhapiProduct | null>();
        const missingProductIds: string[] = [];
        for (const productId of productIds) {
          const info = catalogProducts.get(productId) ?? null;
          productInfoById.set(productId, info);
          if (!info) missingProductIds.push(productId);
        }
        if (missingProductIds.length > 0) {
          const fetched = await Promise.all(
            missingProductIds.map((productId) =>
              getWhapiProduct(channelToken, productId).catch(() => null)
            )
          );
          missingProductIds.forEach((productId, index) => {
            productInfoById.set(productId, fetched[index] ?? null);
          });
        }

        const now = new Date();
        const savedMessages: any[] = [];

        if (message) {
          const result = await sendInboxMessage(channel, phone, {
            kind: "text",
            body: message,
          });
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
              content: message,
              messageType: "text",
              sender: "agent",
              senderName,
              status: "sent",
              readAt: now,
            })
            .onConflictDoUpdate({
              target: [chatMessages.channelId, chatMessages.providerMessageId],
              set: { status: "sent", updatedAt: now },
            })
            .returning();
          if (saved) savedMessages.push(saved);
        }

        for (const productId of productIds) {
          const result = await sendInboxMessage(channel, phone, {
            kind: "product",
            productId,
          });
          const productInfo = mergeWhapiProduct(
            extractSentProductInfo(result, productId),
            productInfoById.get(productId) ?? null
          );
          const productPayload = buildProductPayload(null, productId, productInfo);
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
              content: productInfo?.name || "Product",
              messageType: "product",
              payload: {
                product: productPayload,
              },
              sender: "agent",
              senderName,
              status: "sent",
              readAt: now,
            })
            .onConflictDoUpdate({
              target: [chatMessages.channelId, chatMessages.providerMessageId],
              set: { status: "sent", updatedAt: now },
            })
            .returning();
          if (saved) savedMessages.push(saved);
        }

        await touchChatContact(channel, phone, { lastMessageAt: now });

        const assigneeId = identityUserId(req);
        await db
          .update(chatContacts)
          .set({ assignedTo: assigneeId, assignedAt: now, updatedAt: now })
          .where(
            and(
              eq(chatContacts.channelId, channel.id),
              eq(chatContacts.contactPhone, phone),
              isNull(chatContacts.assignedTo)
            )
          );
        await db
          .update(chatContacts)
          .set({ isBotActive: false, updatedAt: now })
          .where(
            and(
              eq(chatContacts.channelId, channel.id),
              eq(chatContacts.contactPhone, phone)
            )
          );

        res.json({ success: true, sent: savedMessages.length, messages: savedMessages });
      } catch (error: any) {
        const rawStatus = typeof error?.status === "number" ? error.status : null;
        const providerMessage =
          rawStatus === 402
            ? "Could not send the catalog item: plan or quota limit reached."
            : rawStatus === 403
              ? "Could not send the catalog item: permission denied."
              : rawStatus === 401
                ? "Could not send the catalog item: channel authorization failed."
                : rawStatus === 429
                  ? "Could not send the catalog item: too many requests, try again shortly."
                  : neutralSyncError(error?.message) || "Failed to send catalog items";
        console.error(
          "[Inbox] Catalog send error:",
          rawStatus ?? "transport",
          providerMessage,
          error?.message
        );
        const status =
          rawStatus && rawStatus >= 400 && rawStatus < 500 ? 400 : 502;
        res.status(status).json({ success: false, error: providerMessage });
      }
    }
  );
}
