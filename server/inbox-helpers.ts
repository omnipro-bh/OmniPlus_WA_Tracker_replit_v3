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
  /** Sent as a view-once message (disappears after opening on the phone). */
  view_once?: boolean;
  /** Animated sticker. */
  animated?: boolean;
  preview?: string;
}

/** Poll / quiz content (identical shape in WHAPI's schema). */
export interface WhapiPoll {
  title?: string;
  options?: string[];
  vote_limit?: number;
  end_time?: number;
  hide_participant_name?: boolean;
  allow_add_option?: boolean;
  total?: number;
  correct_answer?: string;
  results?: Array<{ id?: string; name?: string; count?: number }>;
}

/** One RSVP on an event: who replied, how, and when. */
export interface WhapiEventResponse {
  participant?: unknown;
  response?: string;
  timestamp?: number;
}

/** WhatsApp "event" message content. */
export interface WhapiEventContent {
  is_canceled?: boolean;
  name?: string;
  description?: string;
  join_link?: string;
  start?: number;
  responses?: WhapiEventResponse[];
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
  location?: {
    latitude?: number;
    longitude?: number;
    name?: string;
    address?: string;
    url?: string;
  };
  live_location?: {
    caption?: string;
    latitude?: number;
    longitude?: number;
    accuracy?: number;
    speed?: number;
    sequence_number?: number;
  };
  contact?: { name?: string; vcard?: string };
  contact_list?: { list?: Array<{ name?: string; vcard?: string }> } | unknown;
  poll?: WhapiPoll;
  order?: { title?: string; order_id?: string; currency?: string; total_price?: number; item_count?: number; status?: string };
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
  buttons?: {
    text?: string;
    footer?: string;
    buttons?: Array<{ type?: string; text?: string; id?: string }>;
  };
  context?: {
    quoted_id?: string;
    quoted_type?: string;
    quoted_content?: Record<string, unknown>;
    quoted_author?: unknown;
  };
  action?: {
    type?: string;
    emoji?: string;
    target?: string;
    msg_id?: string;
    message_id?: string;
    /** RSVP action payload (`action.type === "event_response"`). */
    event_response?: WhapiEventResponse;
    /** Some payloads flatten the RSVP fields onto `action` itself. */
    participant?: unknown;
    response?: string;
    timestamp?: number;
    /** Edited-message action payload (`action.type === "edit"|"edited"`). */
    edited_type?: string;
    edited_content?: { event?: WhapiEventContent } | Record<string, unknown>;
  };
  reaction?: { emoji?: string; text?: string; msg_id?: string; message_id?: string; target?: string };
  system?: { body?: string };
  // Additional message types WHAPI delivers that used to be dropped silently.
  markdown?: { body?: string };
  interactive_response?: {
    type?: string;
    body?: string;
    native_flow?: { name?: string; response?: Record<string, unknown> };
  };
  group_invite?: { body?: string; title?: string; url?: string; invite_code?: string };
  newsletter_invite?: { body?: string; title?: string; url?: string; newsletter_id?: string };
  admin_invite?: { body?: string; title?: string; url?: string; newsletter_id?: string };
  catalog?: { body?: string; title?: string; url?: string; catalog_id?: unknown };
  product?: { catalog_id?: unknown; product_id?: string };
  product_items?: { type?: string };
  quiz?: WhapiPoll;
  question?: { body?: string; total?: number };
  event?: WhapiEventContent;
  album?: { expectedImageCount?: number; expectedVideoCount?: number };
  /** Call events; the display line is whatever text the provider includes. */
  call?: { body?: string; status?: string; duration?: number };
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
 * True when a raw WHAPI chat id addresses a WhatsApp group (`...@g.us`).
 * Checked before `normalizeInboxPhone` strips the suffix.
 */
export function isGroupChatId(chatId: unknown): boolean {
  return typeof chatId === "string" && chatId.trim().endsWith("@g.us");
}

/**
 * True when a stored contact key belongs to a group. Group ids have no phone
 * number and exceed E.164's 15-digit maximum; modern WhatsApp groups start with
 * `120363`. Mirrors the SQL fallback used by the Inbox conversation queries so
 * legacy rows that were saved before group detection existed still classify
 * correctly.
 */
export function isGroupChatPhone(phone: unknown): boolean {
  const digits = String(phone ?? "").replace(/[^0-9]/g, "");
  return digits.length > 15 || /^120363\d{6,}$/.test(digits);
}

/**
 * Resolve the recipient WHAPI expects for an Inbox send. Group chats must use
 * `<digits>@g.us`; 1:1 chats keep the plain digits used by existing send paths.
 * `isGroup` is the stored `chat_contacts.is_group` flag; the pattern check also
 * catches legacy group rows that predate the flag.
 */
export function inboxSendRecipient(
  contactPhone: unknown,
  isGroup?: boolean | null
): string {
  const raw = String(contactPhone ?? "").trim();
  const digits = raw.replace(/[^0-9]/g, "");
  if (isGroup === true || raw.endsWith("@g.us") || isGroupChatPhone(digits)) {
    return `${digits}@g.us`;
  }
  return digits;
}

/** True when a stored/fresh display name is just the raw phone/group id. */
export function isRawContactName(name: unknown, phone: unknown): boolean {
  const text = typeof name === "string" ? name.trim() : "";
  if (!text) return false;
  const digits = text.replace(/[^0-9]/g, "");
  const phoneDigits = String(phone ?? "").replace(/[^0-9]/g, "");
  return digits.length > 0 && digits === phoneDigits;
}

export interface StoredProfileFields {
  contactName: string | null;
  profilePicUrl: string | null;
  about: string | null;
}

export interface FreshProfileFields {
  name?: string | null;
  profilePicUrl?: string | null;
  about?: string | null;
}

function freshProfileText(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text : null;
}

/**
 * Merge freshly fetched provider metadata into a stored chat-contact profile.
 * Non-empty fresh values always win, so a stale raw id placeholder can be
 * replaced by the real subject/name; empty or missing fresh values keep what is
 * already stored instead of wiping it.
 */
export function mergeProfileFields(
  existing: StoredProfileFields,
  fresh: FreshProfileFields
): StoredProfileFields {
  return {
    contactName: freshProfileText(fresh.name) ?? existing.contactName ?? null,
    profilePicUrl: freshProfileText(fresh.profilePicUrl) ?? existing.profilePicUrl ?? null,
    about: freshProfileText(fresh.about) ?? existing.about ?? null,
  };
}

/**
 * Identifier for `GET /contacts/{id}/profile`: the stored `<digits>@lid` when
 * known, otherwise the plain phone digits (WHAPI accepts both; the phone JID
 * form is not its contact id convention).
 */
export function contactProfileLookupId(phone: string, lid?: string | null): string {
  const lidValue = typeof lid === "string" ? lid.trim() : "";
  if (/^[0-9]+@lid$/.test(lidValue)) return lidValue;
  return String(phone ?? "").replace(/[^0-9]/g, "");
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

/** Read an identity that may be a bare string or `{ id | phone }`. */
function identityText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object") {
    const candidate = (value as any).id ?? (value as any).phone ?? (value as any).wa_id;
    if (typeof candidate === "string") return candidate.trim();
  }
  return "";
}

function unescapeVcardText(value: string): string {
  return value
    .replace(/\\n/gi, " ")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .trim();
}

/**
 * Parse a vCard 3.0 block into a display name and a digits-only phone.
 *
 * WHAPI sends shared contacts as `{ name, vcard }`; the number only exists
 * inside the vCard (`TEL;...;waid=<digits>:+<digits>`). Handles CRLF/LF,
 * RFC 6350 line folding, and the `N:` fallback when `FN:` is absent.
 */
export function parseVcard(raw: unknown): { name: string; phone: string } | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return null;

  const unfolded = text.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "");
  const lines = unfolded.split(/\r\n|\n|\r/);
  let name = "";
  let phone = "";

  for (const line of lines) {
    const upper = line.toUpperCase();
    if (!name && upper.startsWith("FN:")) {
      name = unescapeVcardText(line.slice(3));
      continue;
    }
    if (!name && upper.startsWith("N:")) {
      const parts = line.slice(2).split(";").map(unescapeVcardText).filter(Boolean);
      // N:family;given;additional;prefix;suffix → "given family"
      name = [parts[1], parts[0]].filter(Boolean).join(" ").trim();
      continue;
    }
    if (!phone && upper.startsWith("TEL")) {
      const waid = /[;:]waid=([0-9]+)/i.exec(line)?.[1];
      const colon = line.indexOf(":");
      const afterColon = colon >= 0 ? line.slice(colon + 1) : "";
      const digits = (waid || afterColon).replace(/\D/g, "");
      if (digits) phone = digits;
    }
  }

  if (!name && !phone) return null;
  return { name: name || (phone ? `+${phone}` : ""), phone };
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
  /** Sender attribution for group chats (from the message's `from`). */
  sender?: {
    /** Digits of a phone JID; null for LID-addressed senders. */
    phone: string | null;
  } | null;
  /** Static location shared in the chat. */
  location?: {
    latitude: number;
    longitude: number;
    name: string | null;
    address: string | null;
    url: string | null;
  } | null;
  /** Moving live location; every provider update carries fresh coordinates. */
  liveLocation?: {
    latitude: number;
    longitude: number;
    caption: string | null;
    accuracy: number | null;
    sequenceNumber: number | null;
  } | null;
  /** Poll / quiz with optional result counts. `count` mirrors `total`. */
  poll?: {
    question: string;
    options: string[];
    counts: number[];
    total: number;
    endTime: number | null;
    multiSelect: boolean;
    closed: boolean;
    correctAnswer?: string | null;
  } | null;
  /** One shared contact card. */
  contact?: { name: string; phone: string } | null;
  /** A shared contact list. */
  contacts?: Array<{ name: string; phone: string }> | null;
  event?: {
    title: string;
    description: string | null;
    startTime: number;
    endTime: number | null;
    locationName: string | null;
    locationAddress: string | null;
    joinLink?: string | null;
    isCanceled?: boolean;
    /** RSVPs: who replied GOING / NOT_GOING and when. */
    responses?: Array<{
      participant: string;
      name: string | null;
      response: "GOING" | "NOT_GOING" | "UNKNOWN";
      timestamp: number | null;
    }> | null;
  } | null;
  /** A product from the business catalog (provider sends IDs only). Outbound
   * rows saved by the Inbox also carry catalog metadata for display. */
  product?: {
    catalogId: string | null;
    productId: string;
    name?: string | null;
    description?: string | null;
    price?: number | null;
    currency?: string | null;
    imageUrl?: string | null;
    url?: string | null;
    availability?: string | null;
  } | null;
  /** A catalog link. */
  catalog?: { title: string | null; body: string | null; url: string | null } | null;
  order?: {
    orderId: string | null;
    title: string | null;
    currency: string | null;
    totalPrice: number | null;
    itemCount: number | null;
    status: string | null;
  } | null;
  /** Media flags that have no dedicated column (view once / animated / length). */
  media?: { viewOnce: boolean; animated: boolean; seconds: number | null } | null;
  /** Call-log event (from a `calls.post` webhook). */
  call?: {
    /** `missed` | `answered` — intermediate `initiated`/`ringing` are not stored. */
    status: string;
    videoCall: boolean;
    groupCall: boolean;
    offlineCall: boolean;
    /** Unix milliseconds; null when the gateway omitted it. */
    timestamp: number | null;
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
    message.markdown?.body,
    message.interactive_response?.body,
    message.reply?.buttons_reply?.title,
    message.reply?.list_reply?.title,
    message.template?.body,
    message.hsm?.body,
    textOf(message.interactive?.body),
    message.list?.body,
    message.list?.label,
    message.group_invite?.body,
    message.newsletter_invite?.body,
    message.admin_invite?.body,
    message.catalog?.body,
    message.question?.body,
    message.call?.body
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
    case "short":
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
    case "contact_list": {
      const list = Array.isArray((message.contact_list as any)?.list)
        ? ((message.contact_list as any).list as unknown[])
        : [];
      return {
        content: list.length > 0 ? `[Contacts] ${list.length}` : "[Contacts]",
        messageType,
        caption: null,
        media: null,
      };
    }
    case "poll": {
      const title = firstText(message.poll?.title);
      return {
        content: title ? `[Poll] ${title}` : "[Poll]",
        messageType,
        caption: null,
        media: null,
      };
    }
    case "quiz": {
      const title = firstText(message.quiz?.title);
      return {
        content: title ? `[Quiz] ${title}` : "[Quiz]",
        messageType,
        caption: null,
        media: null,
      };
    }
    case "question": {
      const body = firstText(message.question?.body);
      return {
        content: body ? `[Question] ${body}` : "[Question]",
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
    case "event": {
      const title = firstText(message.event?.name);
      return {
        content: title ? `[Event] ${title}` : "[Event]",
        messageType,
        caption: null,
        media: null,
      };
    }
    case "product": {
      const id = firstText(message.product?.product_id);
      return {
        content: id ? `[Product] ${id}` : "[Product]",
        messageType,
        caption: null,
        media: null,
      };
    }
    case "product_items":
      return { content: "[Products]", messageType, caption: null, media: null };
    case "catalog": {
      const title = firstText(message.catalog?.title, message.catalog?.body);
      return {
        content: title ? `[Catalog] ${title}` : "[Catalog]",
        messageType,
        caption: null,
        media: null,
      };
    }
    case "group_invite":
    case "newsletter_invite":
    case "admin_invite": {
      const body = firstText(
        message.group_invite?.title,
        message.newsletter_invite?.title,
        message.admin_invite?.title
      );
      return {
        content: body ? `[Invite] ${body}` : "[Invite link]",
        messageType,
        caption: null,
        media: null,
      };
    }
    case "call": {
      const body = firstText(message.call?.body, message.system?.body);
      return { content: body || "[Call]", messageType, caption: null, media: null };
    }
    case "story":
      return { content: "[Story]", messageType, caption: null, media: null };
    case "pin":
      return { content: "[Pinned message]", messageType, caption: null, media: null };
    case "carousel":
      return { content: "[Carousel]", messageType, caption: null, media: null };
    case "album": {
      const images = Number(message.album?.expectedImageCount ?? 0) || 0;
      const videos = Number(message.album?.expectedVideoCount ?? 0) || 0;
      const total = images + videos;
      return {
        content: total > 0 ? `[Album] ${total} item${total === 1 ? "" : "s"}` : "[Album]",
        messageType,
        caption: null,
        media: null,
      };
    }
    case "interactive_response": {
      const body = firstText(message.interactive_response?.body);
      return { content: body || "[Response]", messageType, caption: null, media: null };
    }
    case "markdown": {
      const body = firstText(message.markdown?.body);
      return { content: body || "[Message]", messageType, caption: null, media: null };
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

    case "link_preview":
      return { content: "[Link]", messageType, caption: null, media: null };
    case "reply":
      return { content: "[Reply]", messageType, caption: null, media: null };

    case "buttons": {
      const buttons = buttonsText(message.buttons?.buttons);
      return {
        content: buttons || "[Buttons]",
        messageType,
        caption: null,
        media: null,
      };
    }

    // Reactions and system notices are not inbox rows; everything else is
    // stored (with a neutral placeholder) so a conversation never silently
    // loses a message.
    case "action":
    case "system":
      return null;

    case "unknown":
      return { content: "[Unsupported message]", messageType, caption: null, media: null };

    default: {
      // Never drop a message the CRM cannot classify: keep a visible marker.
      const declared = String(message.type ?? "").trim().toLowerCase();
      if (!declared) return null;
      return {
        content: "[Unsupported message]",
        messageType: declared.slice(0, 50),
        caption: null,
        media: null,
      };
    }
  }
}

/**
 * Map one `calls.post` entry to a call-log row.
 *
 * WhatsApp only fires `calls.post` for `initiated`, `ringing`, `missed` and
 * `answered` (there is no "ended" event, so call duration is unavailable). The
 * two intermediate states are dropped — a missed call fires
 * initiated → ringing → missed, and storing all three would spam the thread —
 * so only the terminal `missed`/`answered` states become rows.
 */
export function extractInboxCall(raw: unknown): {
  content: string;
  call: NonNullable<InboxPayload["call"]>;
} | null {
  if (!raw || typeof raw !== "object") return null;
  const call = raw as Record<string, unknown>;
  const status = String(call.status ?? "").trim().toLowerCase();
  if (status !== "missed" && status !== "answered") return null;

  const videoCall = call.video_call === true;
  const groupCall = call.group_call === true;
  const offlineCall = call.offline_call === true;
  const timestamp = Number(call.timestamp);

  const content =
    status === "answered"
      ? "Incoming call (answered)"
      : videoCall
        ? "Video call (missed)"
        : "Missed call";

  return {
    content,
    call: {
      status,
      videoCall,
      groupCall,
      offlineCall,
      timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null,
    },
  };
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

type EventResponseValue = "GOING" | "NOT_GOING" | "UNKNOWN";

function normalizeEventResponseValue(raw: unknown): EventResponseValue {
  const value = String(raw ?? "").toUpperCase();
  // WHAPI's example uses the misspelling "JOING"; accept it defensively.
  if (value === "GOING" || value === "JOING") return "GOING";
  if (value === "NOT_GOING" || value === "NOT GOING" || value === "NOTGOING") return "NOT_GOING";
  return "UNKNOWN";
}

/** Reduce a participant identity (JID, phone, or { id, phone, username }) to a clean string. */
function normalizeParticipantIdentity(value: unknown): string {
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const phone = record.phone;
    const username = record.username;
    const id = record.id;
    if (typeof phone === "string") {
      const digits = phone.replace(/\D/g, "");
      if (digits.length >= 7) return digits;
    }
    if (typeof username === "string" && username.trim()) return username.trim();
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  const text = identityText(value);
  if (!text) return "";
  const local = text.split("@")[0];
  const digits = local.replace(/\D/g, "");
  return digits.length >= 7 ? digits : text;
}

export interface InboxEventResponse {
  participant: string;
  name: string | null;
  response: EventResponseValue;
  timestamp: number | null;
}

/** Normalise an event's RSVP list, keeping the latest reply per participant. */
export function normalizeEventResponses(raw: unknown): InboxEventResponse[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const byParticipant = new Map<string, InboxEventResponse>();
  for (const entry of raw) {
    const record = entry as Record<string, unknown> | null;
    const participant = normalizeParticipantIdentity(record?.participant);
    if (!participant) continue;
    const timestamp = Number(record?.timestamp);
    byParticipant.set(participant, {
      participant,
      name: firstText(record?.name) || null,
      response: normalizeEventResponseValue(record?.response),
      timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null,
    });
  }
  return byParticipant.size > 0 ? Array.from(byParticipant.values()) : null;
}

/** An RSVP action: a participant replied to an event. */
export function extractInboxEventResponse(
  message: WhapiInboxMessage
): {
  targetId: string | null;
  chatId: string | null;
  participant: string;
  name: string | null;
  response: EventResponseValue;
  timestamp: number | null;
} | null {
  const type = String(message?.type ?? "").toLowerCase();
  if (type !== "action") return null;
  const action = message.action;
  if (!action || String(action.type ?? "").toLowerCase() !== "event_response") return null;

  // WHAPI ships two shapes: `event_response: { participant, response, timestamp }`
  // nested under `action`, or the same fields flattened onto `action` itself.
  const nested = action.event_response ?? {};
  const participant = normalizeParticipantIdentity(nested.participant ?? action.participant);
  if (!participant) return null;

  const timestamp = Number(nested.timestamp ?? action.timestamp);
  return {
    // `target` may be a device-local id that does not equal our stored API id;
    // the caller falls back to matching by chat when it does not resolve.
    targetId: firstText(action.target, action.msg_id, action.message_id) || null,
    chatId: firstText(message.chat_id) || null,
    participant,
    name: firstText(message.from_name) || null,
    response: normalizeEventResponseValue(nested.response ?? action.response),
    timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null,
  };
}

/** An edit action targeting an existing event message. */
export function extractInboxEventEdit(
  message: WhapiInboxMessage
): {
  targetId: string;
  title: string | null;
  description: string | null;
  startTime: number | null;
  joinLink: string | null;
  isCanceled: boolean | null;
  responses: InboxEventResponse[] | null;
} | null {
  const type = String(message?.type ?? "").toLowerCase();
  if (type !== "action") return null;
  const action = message.action;
  if (!action) return null;
  const actionType = String(action.type ?? "").toLowerCase();
  if (actionType !== "edit" && actionType !== "edited") return null;
  const targetId = firstText(action.target, action.msg_id, action.message_id);
  if (!targetId) return null;
  const edited = action.edited_content;
  const event = (edited && typeof edited === "object" && (edited as any)?.event) || undefined;
  if (!event) return null;
  const editedType = String(action.edited_type ?? "").toLowerCase();
  if (editedType && editedType !== "event") return null;
  const start = Number(event.start);
  return {
    targetId,
    title: firstText(event.name) || null,
    description: firstText(event.description) || null,
    startTime: Number.isFinite(start) && start > 0 ? start : null,
    joinLink: firstText(event.join_link) || null,
    isCanceled: typeof event.is_canceled === "boolean" ? event.is_canceled : null,
    responses: normalizeEventResponses(event.responses),
  };
}

/** A `messages.patch` update to an event message (carries the full RSVP list). */
export interface InboxEventUpdate {
  targetId: string | null;
  chatId: string | null;
  responses: InboxEventResponse[];
}

/**
 * Extract an event's updated RSVP list from a `messages_updates` entry (WHAPI's
 * `messages.patch` webhook). This is the only payload that carries the GOING /
 * NOT_GOING value — it arrives under `after_update.event.responses`.
 */
export function extractInboxEventUpdate(update: unknown): InboxEventUpdate | null {
  if (!update || typeof update !== "object") return null;
  const record = update as Record<string, any>;
  const after = record.after_update;
  if (!after || typeof after !== "object") return null;
  if (String(after.type ?? "").toLowerCase() !== "event") return null;

  const responses =
    normalizeEventResponses(after.event?.responses) ??
    normalizeEventResponses(after.content?.responses);
  if (!responses) return null;

  const trigger = record.trigger;
  return {
    targetId: firstText(record.id, trigger?.action?.target) || null,
    chatId: firstText(after.chat_id) || null,
    responses,
  };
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
 * Normalize a WHAPI poll/quiz object into the `payload.poll` card shape. Used
 * for both the initial inbound message and `messages.patch` poll-vote updates,
 * so the two can never drift apart.
 */
export function normalizePollPayload(poll: unknown): InboxPayload["poll"] {
  if (!poll || typeof poll !== "object") return null;
  const source = poll as WhapiPoll;
  if (!Array.isArray(source.options) || source.options.length === 0) return null;

  const options = source.options.map((option) => String(option));
  const results = Array.isArray(source.results) ? source.results : [];
  const counts = options.map((option, index) => {
    const byName = results.find((result) => String(result?.name ?? "") === option);
    if (byName && Number.isFinite(Number(byName.count))) return Number(byName.count);
    const byIndex = results[index];
    return byIndex && Number.isFinite(Number(byIndex.count)) ? Number(byIndex.count) : 0;
  });
  const computedTotal = counts.reduce((sum, value) => sum + value, 0);
  const total = Number.isFinite(Number(source.total)) ? Number(source.total) : computedTotal;
  const rawEnd = Number(source.end_time);
  const endTime = Number.isFinite(rawEnd) && rawEnd > 0 ? rawEnd : null;
  return {
    question: firstText(source.title) || "Poll",
    options,
    counts,
    total,
    endTime,
    multiSelect: Number(source.vote_limit) === 0,
    closed: endTime !== null && endTime * 1000 < Date.now(),
    correctAnswer: firstText(source.correct_answer) || null,
  };
}

/** A `messages.patch` poll-vote update (carries the updated result counts). */
export interface InboxPollUpdate {
  targetId: string | null;
  poll: InboxPayload["poll"];
}

/**
 * Extract a poll's updated result counts from a `messages_updates` entry
 * (WHAPI's `messages.patch` webhook). The `after_update` is the poll message
 * itself and carries the full `poll.results` counts keyed by option name.
 */
export function extractInboxPollUpdate(update: unknown): InboxPollUpdate | null {
  if (!update || typeof update !== "object") return null;
  const record = update as Record<string, any>;
  const after = record.after_update ?? record.after;
  if (!after || typeof after !== "object") return null;
  const type = String(after.type ?? "").toLowerCase();
  if (type !== "poll" && type !== "quiz") return null;

  const poll = normalizePollPayload(after.poll ?? after.quiz);
  if (!poll) return null;

  const targetId =
    firstText(after.id, record.id, record.trigger?.action?.target) || null;
  return { targetId, poll };
}

/**
 * Extract the structured payload for a message: header/footer/buttons/sections,
 * the quoted reply, and the rich cards for location, live location, poll,
 * contact, event, catalog, product and order. Null when there is nothing
 * structured to render.
 */
export function extractInboxPayload(message: WhapiInboxMessage): InboxPayload | null {
  const type = String(message.type ?? "").toLowerCase();
  const payload: InboxPayload = {
    header: null,
    footer: null,
    buttons: null,
    sections: null,
    quoted: quotedPayload(message),
  };

  // Group chats need sender attribution: the sender name is already stored as
  // `contact_name` (from_name), and this keeps the phone for the fallback.
  const senderPhone = groupMemberPhone(message.from);
  if (senderPhone) {
    payload.sender = { phone: senderPhone };
  }

  if (type === "hsm" || type === "template") {
    payload.header =
      hsmHeaderText(message.hsm) || firstText(message.template?.header?.text) || null;
    payload.footer = firstText(message.hsm?.footer, (message.template as any)?.footer) || null;
    payload.buttons = normalizeButtons(
      message.hsm?.buttons ?? (message.template as any)?.buttons
    );
  } else if (type === "interactive") {
    payload.header = firstText(message.interactive?.header) || null;
    payload.footer = firstText(message.interactive?.footer) || null;
    payload.buttons = normalizeButtons(message.interactive?.buttons);
  } else if (type === "list") {
    payload.header = firstText(message.list?.header) || null;
    payload.footer = firstText(message.list?.footer) || null;
    payload.sections = normalizeSections((message.list as any)?.sections);
  } else if (type === "buttons") {
    payload.header = firstText(message.buttons?.text) || null;
    payload.footer = firstText(message.buttons?.footer) || null;
    payload.buttons = normalizeButtons(message.buttons?.buttons);
  }

  // Static location.
  const location = message.location;
  if (location && Number.isFinite(location.latitude) && Number.isFinite(location.longitude)) {
    payload.location = {
      latitude: Number(location.latitude),
      longitude: Number(location.longitude),
      name: firstText(location.name) || null,
      address: firstText(location.address) || null,
      url: firstText(location.url) || null,
    };
  }

  // Moving live location (each provider update is a separate message).
  const live = message.live_location;
  if (live && Number.isFinite(live.latitude) && Number.isFinite(live.longitude)) {
    const accuracy = Number(live.accuracy);
    const sequence = Number(live.sequence_number);
    payload.liveLocation = {
      latitude: Number(live.latitude),
      longitude: Number(live.longitude),
      caption: firstText(live.caption) || null,
      accuracy: Number.isFinite(accuracy) ? accuracy : null,
      sequenceNumber: Number.isFinite(sequence) ? sequence : null,
    };
  }

  // Poll / quiz, with result counts when the provider includes them.
  const poll = normalizePollPayload(message.poll ?? message.quiz);
  if (poll) payload.poll = poll;

  // Contact card(s). The number only exists inside the vCard.
  const single = parseVcard(message.contact?.vcard);
  const singleName = firstText(message.contact?.name);
  if (single || singleName) {
    payload.contact = {
      name: singleName || single?.name || "",
      phone: single?.phone || "",
    };
  }
  const rawList = (message.contact_list as any)?.list;
  if (Array.isArray(rawList)) {
    const contacts: Array<{ name: string; phone: string }> = [];
    for (const entry of rawList as any[]) {
      const parsed = parseVcard(entry?.vcard);
      const name = firstText(entry?.name) || parsed?.name || "";
      const phone = parsed?.phone || "";
      if (name || phone) contacts.push({ name, phone });
    }
    if (contacts.length > 0) payload.contacts = contacts;
  }

  // Event / appointment invitation.
  const event = message.event;
  if (event) {
    const start = Number(event.start);
    const responses = normalizeEventResponses(event.responses);
    payload.event = {
      title: firstText(event.name) || "Event",
      description: firstText(event.description) || null,
      startTime: Number.isFinite(start) && start > 0 ? start : 0,
      endTime: null,
      locationName: null,
      locationAddress: null,
      joinLink: firstText(event.join_link) || null,
      isCanceled: event.is_canceled === true,
      responses,
    };
  }

  // Product shared from the business catalog (provider sends IDs only).
  if (message.product) {
    const productId = firstText(message.product.product_id);
    if (productId) {
      payload.product = {
        catalogId: identityText(message.product.catalog_id) || null,
        productId,
      };
    }
  }

  // Catalog link.
  if (message.catalog) {
    const title = firstText(message.catalog.title) || null;
    const body = firstText(message.catalog.body) || null;
    const url = firstText(message.catalog.url) || null;
    if (title || body || url) payload.catalog = { title, body, url };
  }

  // Order placed in the chat.
  if (message.order) {
    const totalPrice = Number(message.order.total_price);
    const itemCount = Number(message.order.item_count);
    payload.order = {
      orderId: firstText(message.order.order_id) || null,
      title: firstText(message.order.title) || null,
      currency: firstText(message.order.currency) || null,
      totalPrice: Number.isFinite(totalPrice) ? totalPrice : null,
      itemCount: Number.isFinite(itemCount) ? itemCount : null,
      status: firstText(message.order.status) || null,
    };
  }

  // Media flags that have no dedicated column.
  const mediaKey = MEDIA_PAYLOAD_KEYS[type];
  if (mediaKey) {
    const file = message[mediaKey] as WhapiMediaFile | undefined;
    if (file && typeof file === "object") {
      const seconds = Number(file.seconds);
      const flags = {
        viewOnce: file.view_once === true,
        animated: file.animated === true,
        seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : null,
      };
      if (flags.viewOnce || flags.animated || flags.seconds !== null) payload.media = flags;
    }
  }

  const isEmpty =
    !payload.header &&
    !payload.footer &&
    !payload.buttons &&
    !payload.sections &&
    !payload.quoted &&
    !payload.location &&
    !payload.liveLocation &&
    !payload.poll &&
    !payload.contact &&
    !payload.contacts &&
    !payload.event &&
    !payload.product &&
    !payload.catalog &&
    !payload.order &&
    !payload.media;

  return isEmpty ? null : payload;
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
  assignedToColor: string | null;
  lastAssignedTo: number | null;
  lastAssignedToName: string | null;
  deviceType: string | null;
  createdAt: string | null;
  status: ChatStatus;
  // Stage 2 (Departments): routed department of the conversation.
  departmentId: number | null;
  departmentName: string | null;
  // Optional routed branch (top of the routing hierarchy).
  branchId: number | null;
  branchName: string | null;
  // True while a chatbot/workflow is actively handling this conversation.
  isBotActive: boolean;
  // Author of the most recent real message (ignoring private notes and call
  // logs): 'contact' | 'agent' | 'bot' | 'system' | ''. Drives the Chatbot
  // filter together with isBotActive, so a human reply drops the chat even
  // while the bot flag is still set.
  lastSender: string;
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
 * - unread:     conversations with at least one unread inbound message (any status)
 * - mine:       open 1:1 conversations assigned to the signed-in user
 * - unassigned: open 1:1 conversations with no assignee
 * - resolved:   resolved 1:1 conversations
 * - groups:     group chats (isolated from the 1:1 tabs)
 * - chatbot:    conversations where the bot is active and sent the last real message
 */
export type ChatFilter =
  | "all"
  | "unread"
  | "mine"
  | "unassigned"
  | "resolved"
  | "groups"
  | "chatbot";

export const CHAT_FILTERS: readonly ChatFilter[] = [
  "all",
  "unread",
  "mine",
  "unassigned",
  "resolved",
  "groups",
  "chatbot",
];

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
 * Command-style inbox search (`label:VIP agent:me message:invoice Ahmed`).
 *
 * Each whitespace-separated token may carry a `prefix:value` for a specific
 * field; anything else is free text matched against the contact name and phone.
 * Double quotes keep a value together, so `label:"VIP customers"` works.
 * Unknown prefixes (`https://…`, `10:30`) stay free text rather than being
 * silently swallowed.
 */
export type InboxSearch = {
  /** Everything without a recognised prefix. */
  text: string | null;
  /** `name:` — contact name only. */
  name: string | null;
  /** `label:` — label name (case-insensitive contains). */
  label: string | null;
  /** `agent:` — agent name, or `me` for the signed-in user. */
  agent: string | null;
  /** `message:` — substring inside the message body. */
  message: string | null;
};

export const EMPTY_INBOX_SEARCH: InboxSearch = {
  text: null,
  name: null,
  label: null,
  agent: null,
  message: null,
};

const INBOX_SEARCH_PREFIXES = ["name", "label", "agent", "message"] as const;

/** Split on whitespace, keeping "quoted phrases" together. */
function tokenizeInboxSearch(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of raw) {
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/.test(char)) {
      if (current) tokens.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

export function parseInboxSearch(value: unknown): InboxSearch {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return { ...EMPTY_INBOX_SEARCH };

  const buckets: InboxSearch = { ...EMPTY_INBOX_SEARCH };
  const free: string[] = [];

  for (const token of tokenizeInboxSearch(raw)) {
    const match = /^([a-z]+):(.*)$/i.exec(token);
    const prefix = match?.[1]?.toLowerCase();
    const term = match?.[2]?.trim() ?? "";
    if (
      match &&
      term &&
      (INBOX_SEARCH_PREFIXES as readonly string[]).includes(prefix as string)
    ) {
      const key = prefix as (typeof INBOX_SEARCH_PREFIXES)[number];
      buckets[key] = buckets[key] ? `${buckets[key]} ${term}` : term;
      continue;
    }
    free.push(token);
  }

  if (free.length > 0) buckets.text = free.join(" ");
  return buckets;
}

/** True when a search would actually narrow the list. */
export function hasInboxSearch(search: InboxSearch): boolean {
  return Boolean(
    search.text || search.name || search.label || search.agent || search.message
  );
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

/* -------------------------------------------------------------------------- */
/* Group participants                                                         */
/* -------------------------------------------------------------------------- */

/** One member of a group as rendered in the Inbox "Members" dialog. */
export type GroupMember = {
  /** Full participant id (`<digits>@s.whatsapp.net`, `<id>@lid`, …). */
  id: string;
  /** WhatsApp push name or the locally saved contact name; null when unknown. */
  name: string | null;
  /** Digits of a phone JID; null for LID-addressed participants. */
  phone: string | null;
  isAdmin: boolean;
  /** Admin vs regular member, for the role column. */
  role: "admin" | "member";
};

/**
 * Phone digits for a participant JID. WhatsApp moved some accounts to LIDs
 * (`<digits>@lid`), which are privacy identifiers rather than numbers — those
 * must not be rendered as `+…` phone numbers.
 */
export function groupMemberPhone(jid: unknown): string | null {
  const value = String(jid ?? "").trim();
  const match = /^([0-9]{6,20})@(?:s\.whatsapp\.net|c\.us)$/i.exec(value);
  return match ? match[1] : null;
}

/**
 * Shape one participant for the UI. The gateway only reports a rank and an id
 * for most groups, so a locally saved contact name is used when it exists; the
 * client falls back to the phone number when both are missing.
 */
export function buildGroupMember(
  participant: { id: string; name: string | null; isAdmin: boolean },
  savedName?: string | null
): GroupMember {
  const gatewayName = String(participant.name ?? "").trim();
  const localName = String(savedName ?? "").trim();
  return {
    id: participant.id,
    name: gatewayName || localName || null,
    phone: groupMemberPhone(participant.id),
    isAdmin: participant.isAdmin,
    role: participant.isAdmin ? "admin" : "member",
  };
}

/** Admins first, then by display label (name, else phone, else raw id). */
export function sortGroupMembers(members: GroupMember[]): GroupMember[] {
  const label = (member: GroupMember) =>
    (member.name || member.phone || member.id).toLowerCase();
  return [...members].sort((a, b) => {
    if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1;
    return label(a).localeCompare(label(b), undefined, { numeric: true });
  });
}

// The conversation list is built in SQL (see loadDbConversations in
// server/inbox.ts) from `chat_contacts` + `chat_messages`; there is no
// in-memory merge with WHAPI any more.
