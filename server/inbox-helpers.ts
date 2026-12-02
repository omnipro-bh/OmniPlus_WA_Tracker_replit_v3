/**
 * Pure helpers for the WHAPI inbox webhook. Kept free of DB/Express imports so
 * they can be unit-tested with `node --test`.
 */

export interface WhapiInboxMessage {
  id?: string;
  from_me?: boolean;
  type?: string;
  chat_id?: string;
  chat_name?: string;
  from_name?: string;
  from?: string;
  timestamp?: number | string;
  text?: { body?: string };
  link_preview?: { body?: string };
  reply?: {
    type?: string;
    buttons_reply?: { title?: string; id?: string };
    list_reply?: { title?: string; id?: string };
  };
  image?: { caption?: string };
  video?: { caption?: string };
  document?: { caption?: string; file_name?: string; filename?: string };
  sticker?: unknown;
  audio?: unknown;
  voice?: unknown;
  location?: { latitude?: number; longitude?: number };
  live_location?: { caption?: string; latitude?: number; longitude?: number };
  contact?: { name?: string };
  contact_list?: unknown;
  poll?: { title?: string };
  order?: { title?: string; order_id?: string };
  template?: { body?: string };
  interactive?: { body?: { text?: string } };
  action?: { type?: string; emoji?: string };
  system?: { body?: string };
}

const UNSUPPORTED_CHAT_SUFFIXES = ["@g.us", "@newsletter", "@broadcast", "@lid"];

/**
 * Turn a WHAPI `chat_id` ("97333123456@s.whatsapp.net") into digits only.
 * Returns null for groups, channels, status broadcasts, LID chats (privacy
 * identifiers that are not phone numbers) and junk values.
 */
export function normalizeInboxPhone(chatId: unknown): string | null {
  const raw = String(chatId ?? "").trim();
  if (!raw) return null;
  if (raw.startsWith("status@")) return null;
  if (UNSUPPORTED_CHAT_SUFFIXES.some((suffix) => raw.endsWith(suffix))) return null;

  const local = raw.split("@")[0];
  const digits = local.replace(/[^0-9]/g, "");
  return digits.length >= 5 ? digits : null;
}

function firstText(...values: Array<unknown>): string {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

/**
 * Extract a displayable line for a WHAPI message. Returns null for events that
 * should not appear in the inbox (reactions, system notices, unknown types).
 */
export function extractInboxContent(
  message: WhapiInboxMessage
): { content: string; messageType: string } | null {
  const messageType = String(message.type ?? "text").toLowerCase();

  const direct = firstText(
    message.text?.body,
    message.link_preview?.body,
    message.reply?.buttons_reply?.title,
    message.reply?.list_reply?.title,
    message.template?.body,
    message.interactive?.body?.text
  );
  if (direct) return { content: direct, messageType };

  switch (messageType) {
    case "image":
    case "video":
    case "document":
    case "gif": {
      const caption = firstText(
        message.image?.caption,
        message.video?.caption,
        message.document?.caption
      );
      if (caption) return { content: caption, messageType };
      if (messageType === "document") {
        const name = firstText(message.document?.file_name, message.document?.filename);
        return { content: name ? `[Document] ${name}` : "[Document]", messageType };
      }
      return {
        content: messageType === "gif" ? "[GIF]" : `[${messageType === "image" ? "Image" : "Video"}]`,
        messageType,
      };
    }

    case "voice":
      return { content: "[Voice message]", messageType };
    case "audio":
      return { content: "[Audio]", messageType };
    case "sticker":
      return { content: "[Sticker]", messageType };
    case "location": {
      const lat = message.location?.latitude;
      const lng = message.location?.longitude;
      return {
        content:
          Number.isFinite(lat) && Number.isFinite(lng)
            ? `[Location] ${lat}, ${lng}`
            : "[Location]",
        messageType,
      };
    }
    case "live_location": {
      const caption = firstText(message.live_location?.caption);
      return { content: caption ? `[Live location] ${caption}` : "[Live location]", messageType };
    }
    case "contact":
      return {
        content: message.contact?.name ? `[Contact] ${message.contact.name}` : "[Contact]",
        messageType,
      };
    case "contact_list":
      return { content: "[Contacts]", messageType };
    case "poll": {
      const title = firstText(message.poll?.title);
      return { content: title ? `[Poll] ${title}` : "[Poll]", messageType };
    }
    case "order": {
      const title = firstText(message.order?.title, message.order?.order_id);
      return { content: title ? `[Order] ${title}` : "[Order]", messageType };
    }

    // Reactions, system notices, calls and unknown events are not inbox rows.
    case "action":
    case "system":
    case "call":
    case "unknown":
      return null;

    default:
      return null;
  }
}

/** WHAPI timestamps are Unix seconds; fall back to now for bad values. */
export function inboxTimestampDate(timestamp: unknown): Date {
  const seconds = Number(timestamp);
  if (Number.isFinite(seconds) && seconds > 0) {
    const date = new Date(seconds * 1000);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return new Date();
}

/**
 * Raw `db.execute` rows bypass the pg driver's date parser, so timestamp
 * columns arrive as naive "YYYY-MM-DD HH:mm:ss" strings. The columns store UTC
 * (the container runs Etc/UTC and drizzle's timestamp mapping assumes UTC), so
 * mark the value as UTC before parsing; otherwise the browser treats it as
 * local time and every conversation clock is shifted.
 */
export function toIsoTimestamp(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const candidate = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)
    ? `${raw.replace(" ", "T")}Z`
    : raw;
  const date = new Date(candidate);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** WHAPI chat metadata is Unix seconds; null when absent/invalid. */
export function secondsToIso(value: unknown): string | null {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** One row of the Inbox conversation list. */
export interface InboxConversation {
  channelId: number;
  channelLabel: string;
  contactPhone: string;
  contactName: string | null;
  lastMessage: string;
  lastDirection: "in" | "out";
  lastMessageAt: string | null;
  unreadCount: number;
}

/** The subset of `GET /chats` we rely on. */
export interface WhapiChatSummary {
  id?: string;
  name?: string;
  timestamp?: number;
  last_message?: WhapiInboxMessage;
}

function laterIso(a: string | null, b: string | null): boolean {
  if (!b) return false;
  if (!a) return true;
  return b > a;
}

/**
 * Merge DB conversations with WHAPI's chat list.
 *
 * The DB only knows chats that produced a webhook message (or a reply we sent),
 * so the sidebar would stay empty on a freshly connected channel. WHAPI's
 * `/chats` supplies the full contact list plus a `last_message` preview; the DB
 * stays authoritative for unread counts and for anything newer than WHAPI's
 * preview.
 */
export function mergeWhapiChats(
  conversations: InboxConversation[],
  remoteChats: WhapiChatSummary[],
  channel: { id: number; label: string }
): InboxConversation[] {
  const merged = new Map<string, InboxConversation>();
  for (const conversation of conversations) {
    merged.set(conversation.contactPhone, { ...conversation });
  }

  for (const chat of remoteChats) {
    const phone = normalizeInboxPhone(chat?.id);
    if (!phone) continue;

    const name = typeof chat.name === "string" ? chat.name.trim() : "";
    const last = chat.last_message;
    const extracted = last ? extractInboxContent(last) : null;
    const remoteIso = secondsToIso(last?.timestamp ?? chat.timestamp);
    const existing = merged.get(phone);

    if (!existing) {
      merged.set(phone, {
        channelId: channel.id,
        channelLabel: channel.label,
        contactPhone: phone,
        contactName: name || null,
        lastMessage: extracted?.content ?? "",
        lastDirection: last?.from_me === true ? "out" : "in",
        lastMessageAt: remoteIso,
        unreadCount: 0,
      });
      continue;
    }

    if (!existing.contactName && name) existing.contactName = name;
    if (laterIso(existing.lastMessageAt, remoteIso)) {
      existing.lastMessageAt = remoteIso;
      existing.lastDirection = last?.from_me === true ? "out" : "in";
      if (extracted?.content) existing.lastMessage = extracted.content;
    }
  }

  return Array.from(merged.values()).sort((a, b) => {
    if (a.lastMessageAt === b.lastMessageAt) return a.contactPhone.localeCompare(b.contactPhone);
    if (!a.lastMessageAt) return 1;
    if (!b.lastMessageAt) return -1;
    return b.lastMessageAt.localeCompare(a.lastMessageAt);
  });
}
