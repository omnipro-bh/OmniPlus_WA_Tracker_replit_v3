/**
 * Pure helpers for the WHAPI inbox webhook. Kept free of DB/Express imports so
 * they can be unit-tested with `node --test`.
 */

export interface WhapiMediaFile {
  id?: string;
  link?: string;
  mime_type?: string;
  file_name?: string;
  filename?: string;
  caption?: string;
  seconds?: number;
}

export interface WhapiInboxMessage {
  id?: string;
  from_me?: boolean;
  type?: string;
  status?: string;
  chat_id?: string;
  chat_name?: string;
  from_name?: string;
  from?: string;
  source?: string;
  device_id?: number;
  timestamp?: number | string;
  text?: { body?: string };
  link_preview?: { body?: string };
  reply?: {
    type?: string;
    buttons_reply?: { title?: string; id?: string };
    list_reply?: { title?: string; id?: string };
  };
  image?: WhapiMediaFile;
  video?: WhapiMediaFile;
  short?: WhapiMediaFile;
  gif?: WhapiMediaFile;
  document?: WhapiMediaFile;
  sticker?: WhapiMediaFile;
  audio?: WhapiMediaFile;
  voice?: WhapiMediaFile;
  location?: { latitude?: number; longitude?: number };
  live_location?: { caption?: string; latitude?: number; longitude?: number };
  contact?: { name?: string };
  contact_list?: unknown;
  poll?: { title?: string };
  order?: { title?: string; order_id?: string };
  template?: {
    body?: string;
    name?: string;
    footer?: string;
    header?: { text?: string };
    buttons?: Array<{ type?: string; text?: string; id?: string }>;
  };
  hsm?: {
    body?: string;
    name?: string;
    footer?: string;
    header?: { type?: string; text?: string | { body?: string } };
    buttons?: Array<{ type?: string; text?: string; id?: string }>;
  };
  interactive?: {
    body?: string | { text?: string };
    header?: string;
    footer?: string;
    buttons?: Array<{ type?: string; text?: string; id?: string }>;
  };
  list?: {
    body?: string;
    label?: string;
    header?: string;
    footer?: string;
    sections?: Array<{
      title?: string;
      rows?: Array<{ id?: string; title?: string; description?: string }>;
    }>;
  };
  buttons?: Array<{ type?: string; text?: string; id?: string }>;
  context?: {
    quoted_id?: string;
    quoted_type?: string;
    quoted_content?: Record<string, unknown>;
    quoted_author?: unknown;
  };
  action?: { type?: string; emoji?: string; target?: string; msg_id?: string; message_id?: string };
  reaction?: { emoji?: string; text?: string; msg_id?: string; message_id?: string; target?: string };
  system?: { body?: string };
}

const UNSUPPORTED_CHAT_SUFFIXES = ["@g.us", "@newsletter", "@broadcast", "@lid"];

/**
 * Turn a WHAPI `chat_id` ("97333123456@s.whatsapp.net") into digits only.
 * Groups ("1234567890@g.us") are supported and return their digits.
 * Returns null for status broadcasts, LID chats (privacy identifiers that
 * are not phone numbers) and junk values.
 */
export function normalizeInboxPhone(chatId: unknown): string | null {
  const raw = String(chatId ?? "").trim();
  if (!raw) return null;
  if (raw.startsWith("status@")) return null;
  // @g.us groups are supported: extract digits from the local part.
  // Other unsupported suffixes (@newsletter, @broadcast, @lid) still return null.
  if (
    !raw.endsWith("@g.us") &&
    UNSUPPORTED_CHAT_SUFFIXES.some((suffix) => raw.endsWith(suffix))
  )
    return null;

  const local = raw.split("@")[0];
  const digits = local.replace(/[^0-9]/g, "");
  return digits.length >= 5 ? digits : null;
}

/**
 * Map WHAPI's `source` value to a canonical device type for the contact panel.
 *
 * WHAPI's message `source` enum is `web | mobile | api | system | business_api |
 * unknown`. It distinguishes WhatsApp Web/Desktop ("web") from the phone app
 * ("mobile") but does **not** separate iPhone from Android — both phone clients
 * report "mobile". `api`/`system` are our own sends/system notices, never the
 * customer, so they map to null and never overwrite a real device.
 */
export type DeviceType = "web" | "mobile" | "business_api" | "unknown";

export function normalizeDeviceType(raw: unknown): DeviceType | null {
  const value = String(raw ?? "").trim().toLowerCase();
  switch (value) {
    case "web":
      return "web";
    case "mobile":
      return "mobile";
    case "business_api":
    case "business":
      return "business_api";
    case "unknown":
      return "unknown";
    default:
      // api, system, device, and anything else are not the customer's device.
      return null;
  }
}

/**
 * The chat ids to ask WHAPI for, in order, when reading one conversation.
 *
 * A contact migrated to a LID is still listed in `GET /chats` under its phone
 * JID, but `/messages/list/<phone>@s.whatsapp.net` answers `total: 0`; the
 * history only exists under `<lid>@lid`. Returns the phone JID first (the
 * common case) and the LID second, deduplicated and only when the LID is a
 * plausible `<digits>@lid` value.
 */
export function inboxMessageChatIds(phone: string, lid?: string | null): string[] {
  const digits = String(phone ?? "").replace(/[^0-9]/g, "");
  const ids: string[] = [];
  if (digits) ids.push(`${digits}@s.whatsapp.net`);

  const lidValue = typeof lid === "string" ? lid.trim() : "";
  if (/^[0-9]+@lid$/.test(lidValue) && !ids.includes(lidValue)) ids.push(lidValue);

  return ids;
}

function firstText(...values: Array<unknown>): string {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

// Interactive bodies arrive as a plain string OR { text: "..." }; normalize both.
function textOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.text === "string") return record.text.trim();
    if (typeof record.body === "string") return record.body.trim();
  }
  return "";
}

// Button/label text for interactive, list and buttons payloads.
function buttonsText(
  buttons: Array<{ text?: string }> | undefined
): string {
  if (!Array.isArray(buttons)) return "";
  return buttons
    .map((button) => firstText(button?.text))
    .filter(Boolean)
    .join(", ");
}

/**
 * Extract a displayable line plus attachment details for a WHAPI message.
 * Returns null for events that should not appear in the inbox (reactions,
 * system notices, unknown types).
 */
export interface InboxMedia {
  id: string | null;
  url: string | null;
  mimeType: string | null;
  fileName: string | null;
  caption: string | null;
}

export interface InboxContent {
  content: string;
  messageType: string;
  caption: string | null;
  media: InboxMedia | null;
}

/** Structured rich-message payload kept in the `chat_messages.payload` column. */
export interface InboxPayload {
  header: string | null;
  footer: string | null;
  buttons: Array<{ id: string; text: string }> | null;
  sections: Array<{
    title: string;
    rows: Array<{ id: string; title: string; description: string | null }>;
  }> | null;
  quoted: {
    id: string;
    type: string;
    text: string;
  } | null;
}

// Message type → payload key holding the media descriptor.
const MEDIA_PAYLOAD_KEYS: Record<string, keyof WhapiInboxMessage> = {
  image: "image",
  video: "video",
  short: "short",
  gif: "gif",
  audio: "audio",
  voice: "voice",
  document: "document",
  documentwithcaption: "document",
  sticker: "sticker",
};

function extractMedia(message: WhapiInboxMessage, messageType: string): InboxMedia | null {
  const key = MEDIA_PAYLOAD_KEYS[messageType];
  if (!key) return null;

  const file = message[key] as WhapiMediaFile | undefined;
  if (!file || typeof file !== "object") return null;

  const media: InboxMedia = {
    id: firstText(file.id) || null,
    url: firstText(file.link) || null,
    mimeType: firstText(file.mime_type) || null,
    fileName: firstText(file.file_name, file.filename) || null,
    caption: firstText(file.caption) || null,
  };

  return media.id || media.url ? media : null;
}

// Caption survives even when auto-download is off (no id/link yet); the caption
// is still the message text.
function extractMediaCaption(message: WhapiInboxMessage, messageType: string): string | null {
  const key = MEDIA_PAYLOAD_KEYS[messageType];
  if (!key) return null;
  const file = message[key] as WhapiMediaFile | undefined;
  if (!file || typeof file !== "object") return null;
  return firstText(file.caption) || null;
}

// A media type with a filename but no id/link (e.g. a webhook preview) renders
// as a document-style placeholder rather than a bare "[Image]".
function mediaPlaceholder(
  messageType: string,
  caption: string | null,
  fileName: string | null
): string {
  if (caption) return caption;
  if (messageType === "document" || messageType === "documentwithcaption") {
    return fileName ? `[Document] ${fileName}` : "[Document]";
  }
  if (messageType === "gif") return "[GIF]";
  if (messageType === "voice") return "[Voice message]";
  if (messageType === "audio") return "[Audio]";
  if (messageType === "sticker") return "[Sticker]";
  if (messageType === "video") return "[Video]";
  return `[${messageType.charAt(0).toUpperCase()}${messageType.slice(1)}]`;
}

export function extractInboxContent(message: WhapiInboxMessage): InboxContent | null {
  const messageType = String(message.type ?? "text").toLowerCase();
  const media = extractMedia(message, messageType);
  const caption = media?.caption ?? extractMediaCaption(message, messageType);

  const direct = firstText(
    message.text?.body,
    message.link_preview?.body,
    message.reply?.buttons_reply?.title,
    message.reply?.list_reply?.title,
    message.template?.body,
    message.hsm?.body,
    textOf(message.interactive?.body),
    message.list?.body,
    message.list?.label
  );
  if (direct) return { content: direct, messageType, caption: null, media };

  // A media message: the caption is the text; a placeholder otherwise so the
  // conversation list still has a preview line.
  if (media) {
    return {
      content: mediaPlaceholder(messageType, caption, media.fileName),
      messageType,
      caption,
      media,
    };
  }

  switch (messageType) {
    case "image":
    case "video":
    case "gif":
    case "voice":
    case "audio":
    case "sticker":
    case "document":
    case "documentwithcaption": {
      const fileName =
        messageType === "document" || messageType === "documentwithcaption"
          ? firstText(message.document?.file_name, message.document?.filename) || null
          : null;
      return {
        content: mediaPlaceholder(messageType, caption, fileName),
        messageType,
        caption: caption ?? null,
        media: null,
      };
    }

    case "location": {
      const lat = message.location?.latitude;
      const lng = message.location?.longitude;
      return {
        content:
          Number.isFinite(lat) && Number.isFinite(lng)
            ? `[Location] ${lat}, ${lng}`
            : "[Location]",
        messageType,
        caption: null,
        media: null,
      };
    }
    case "live_location": {
      const caption = firstText(message.live_location?.caption);
      return {
        content: caption ? `[Live location] ${caption}` : "[Live location]",
        messageType,
        caption: null,
        media: null,
      };
    }
    case "contact":
      return {
        content: message.contact?.name ? `[Contact] ${message.contact.name}` : "[Contact]",
        messageType,
        caption: null,
        media: null,
      };
    case "contact_list":
      return { content: "[Contacts]", messageType, caption: null, media: null };
    case "poll": {
      const title = firstText(message.poll?.title);
      return {
        content: title ? `[Poll] ${title}` : "[Poll]",
        messageType,
        caption: null,
        media: null,
      };
    }
    case "order": {
      const title = firstText(message.order?.title, message.order?.order_id);
      return {
        content: title ? `[Order] ${title}` : "[Order]",
        messageType,
        caption: null,
        media: null,
      };
    }

    // Templates (WHAPI calls these "hsm" or "template"): prefer the body, then
    // the header text, then a placeholder so the bubble is never empty.
    case "hsm":
    case "template": {
      const header = firstText(
        message.hsm?.name,
        message.template?.name,
        textOf(message.hsm?.header?.text),
        message.template?.header?.text
      );
      return {
        content: header || "[Template]",
        messageType,
        caption: null,
        media: null,
      };
    }

    case "interactive": {
      const buttons = buttonsText(message.interactive?.buttons);
      const header = firstText(message.interactive?.header);
      return {
        content: buttons || header || "[Interactive]",
        messageType,
        caption: null,
        media: null,
      };
    }

    case "list":
      return {
        content: "[List]",
        messageType,
        caption: null,
        media: null,
      };

    case "buttons": {
      const buttons = buttonsText(message.buttons);
      return {
        content: buttons || "[Buttons]",
        messageType,
        caption: null,
        media: null,
      };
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

/**
 * Reaction events are not inbox rows: they target an existing message. WHAPI
 * has shipped two shapes, so accept both:
 *   1. { type: "action", action: { type: "reaction", target, emoji } }
 *   2. { type: "reaction", reaction: { emoji|text, msg_id|message_id } }
 * An empty emoji means the reaction was removed.
 */
export function extractInboxReaction(
  message: WhapiInboxMessage
): { targetId: string; emoji: string } | null {
  const type = String(message?.type ?? "").toLowerCase();

  if (type === "action") {
    const action = message.action;
    if (!action || String(action.type ?? "").toLowerCase() !== "reaction") return null;
    const targetId = firstText(action.target, action.msg_id, action.message_id);
    if (!targetId) return null;
    return { targetId, emoji: firstText(action.emoji) };
  }

  if (type === "reaction") {
    const reaction = message.reaction;
    const targetId = firstText(
      reaction?.msg_id,
      reaction?.message_id,
      reaction?.target,
      (message as any)?.target
    );
    if (!targetId) return null;
    return {
      targetId,
      emoji: firstText(reaction?.emoji, reaction?.text, (message as any)?.emoji),
    };
  }

  return null;
}

function normalizeButtons(buttons: unknown): InboxPayload["buttons"] {  if (!Array.isArray(buttons)) return null;
  const normalized: Array<{ id: string; text: string }> = [];
  for (const button of buttons) {
    const record = button as Record<string, unknown> | null;
    const text = firstText(record?.text, record?.title);
    if (!text) continue;
    normalized.push({ id: String(record?.id ?? "").trim(), text });
  }
  return normalized.length > 0 ? normalized : null;
}

function normalizeSections(sections: unknown): InboxPayload["sections"] {
  if (!Array.isArray(sections)) return null;
  const normalized: NonNullable<InboxPayload["sections"]> = [];
  for (const section of sections) {
    const record = section as Record<string, unknown> | null;
    const title = firstText(record?.title);
    const rows: Array<{ id: string; title: string; description: string | null }> = [];
    if (Array.isArray(record?.rows)) {
      for (const row of record.rows as Array<unknown>) {
        const rowRecord = row as Record<string, unknown> | null;
        const rowTitle = firstText(rowRecord?.title);
        if (!rowTitle) continue;
        rows.push({
          id: String(rowRecord?.id ?? "").trim(),
          title: rowTitle,
          description: firstText(rowRecord?.description) || null,
        });
      }
    }
    if (title || rows.length > 0) normalized.push({ title, rows });
  }
  return normalized.length > 0 ? normalized : null;
}

// hsm headers are `{ type, text: { body } }` (or `text` as a plain string).
function hsmHeaderText(hsm: WhapiInboxMessage["hsm"]): string | null {
  const text = hsm?.header?.text;
  if (typeof text === "string") return text.trim() || null;
  if (text && typeof text === "object" && typeof text.body === "string") {
    return text.body.trim() || null;
  }
  return null;
}

// Quoted message preview from `context.quoted_content` (a MessageContent union).
function quotedPayload(message: WhapiInboxMessage): InboxPayload["quoted"] {
  const ctx = message.context;
  const content = ctx?.quoted_content as Record<string, unknown> | undefined;
  const quotedId = firstText(ctx?.quoted_id);
  if (!quotedId && !content) return null;

  const headerText =
    textOf((content?.header as Record<string, unknown> | undefined)?.text) ||
    firstText(content?.header);
  const bodyText = firstText(
    (content?.text as Record<string, unknown> | undefined)?.body,
    content?.body,
    content?.caption,
    content?.label
  );
  const text = [headerText, bodyText].filter(Boolean).join("\n") || "[Quoted message]";

  return {
    id: quotedId,
    type: firstText(ctx?.quoted_type) || "text",
    text,
  };
}

/**
 * Extract the structured rich-message payload (header, footer, buttons, list
 * sections, quoted reply) for template/interactive/list/quote messages. Null
 * when there is nothing structured to render.
 */
export function extractInboxPayload(message: WhapiInboxMessage): InboxPayload | null {
  const type = String(message.type ?? "").toLowerCase();
  const quoted = quotedPayload(message);

  let header: string | null = null;
  let footer: string | null = null;
  let buttons: InboxPayload["buttons"] = null;
  let sections: InboxPayload["sections"] = null;

  if (type === "hsm" || type === "template") {
    header = hsmHeaderText(message.hsm) || firstText(message.template?.header?.text) || null;
    footer = firstText(message.hsm?.footer, (message.template as any)?.footer) || null;
    buttons = normalizeButtons(message.hsm?.buttons ?? (message.template as any)?.buttons);
  } else if (type === "interactive") {
    header = firstText(message.interactive?.header) || null;
    footer = firstText(message.interactive?.footer) || null;
    buttons = normalizeButtons(message.interactive?.buttons);
  } else if (type === "list") {
    header = firstText(message.list?.header) || null;
    footer = firstText(message.list?.footer) || null;
    sections = normalizeSections((message.list as any)?.sections);
  }

  if (!header && !footer && !buttons && !sections && !quoted) {
    return null;
  }

  return { header, footer, buttons, sections, quoted };
}

/**
 * WHAPI timestamps are Unix seconds; fall back to now for bad values. Tolerates
 * millisecond timestamps (>= 1e12) defensively so a unit change can never make
 * a message show a bogus far-future date.
 */
export function inboxTimestampDate(timestamp: unknown): Date {
  const value = Number(timestamp);
  if (Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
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
  isGroup: boolean;
  lastMessage: string;
  lastDirection: "in" | "out";
  lastIsPrivate: boolean;
  lastMessageAt: string | null;
  unreadCount: number;
  notes: string | null;
  tags: string[] | null;
  // Stage 2 (CRM basics): WhatsApp avatar/about + shared-inbox assignment and status.
  profilePicUrl: string | null;
  about: string | null;
  assignedTo: number | null;
  assignedAt: string | null;
  assignedToName: string | null;
  lastAssignedTo: number | null;
  lastAssignedToName: string | null;
  deviceType: string | null;
  createdAt: string | null;
  status: ChatStatus;
  // Stage 2 (Departments): routed department of the conversation.
  departmentId: number | null;
  departmentName: string | null;
  // Stage 3: the `chat_contacts` row (null when the chat only exists as
  // messages) and the labels applied to this conversation.
  contactId: number | null;
  labels: InboxLabel[];
  // Stage 4 chat-level settings (mirrored locally from WhatsApp).
  pinned: boolean;
  mutedUntil: string | null;
  ephemeral: string | null;
}

/** A CRM label applied to a conversation (Stage 3). */
export interface InboxLabel {
  id: number;
  name: string;
  color: string;
}

/** Resolved state of a conversation (Stage 2). */
export type ChatStatus = "open" | "resolved";

/**
 * Sidebar filter (Stage 2):
 * - all:        every open 1:1 conversation (resolved chats live in their own tab)
 * - mine:       open 1:1 conversations assigned to the signed-in user
 * - unassigned: open 1:1 conversations with no assignee
 * - resolved:   resolved 1:1 conversations
 * - groups:     group chats (isolated from the 1:1 tabs)
 */
export type ChatFilter = "all" | "mine" | "unassigned" | "resolved" | "groups";

export const CHAT_FILTERS: readonly ChatFilter[] = ["all", "mine", "unassigned", "resolved", "groups"];

/** Normalise the `?filter=` query string; unknown/missing values fall back to "all". */
export function parseChatFilter(value: unknown): ChatFilter {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (CHAT_FILTERS as readonly string[]).includes(raw) ? (raw as ChatFilter) : "all";
}

/** Normalise a stored status value; anything but "resolved" is "open". */
export function parseChatStatus(value: unknown): ChatStatus {
  return typeof value === "string" && value.trim().toLowerCase() === "resolved"
    ? "resolved"
    : "open";
}

/**
 * Normalise one group participant: keep a JID verbatim (digits + domain) or
 * accept a bare phone number of 7–20 digits. Anything else returns null.
 */
export function normalizeGroupParticipant(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  if (value.includes("@")) {
    const [local, domain] = value.split("@");
    const digits = local.replace(/\D/g, "");
    return digits && domain ? `${digits}@${domain}` : null;
  }
  const digits = value.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 20 ? digits : null;
}

/** Deduplicate a raw participant list through `normalizeGroupParticipant`. */
export function normalizeGroupParticipants(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : [];
  const unique = new Set<string>();
  for (const entry of list) {
    const normalized = normalizeGroupParticipant(entry);
    if (normalized) unique.add(normalized);
  }
  return Array.from(unique);
}

/** Accept `1203…@g.us` or bare digits; return a canonical group JID or null. */
export function normalizeGroupId(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  const digits = value.split("@")[0].replace(/\D/g, "");
  if (digits.length < 10) return null;
  return `${digits}@g.us`;
}

/** Digits-only chat key used by `chat_contacts.contact_phone` for a group. */
export function groupChatPhone(groupJid: string): string {
  return groupJid.split("@")[0].replace(/\D/g, "");
}

// The conversation list is built in SQL (see loadDbConversations in
// server/inbox.ts) from `chat_contacts` + `chat_messages`; there is no
// in-memory merge with WHAPI any more.
