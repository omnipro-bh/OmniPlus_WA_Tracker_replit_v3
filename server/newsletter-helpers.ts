import { extractInboxContent, inboxTimestampDate } from "./inbox-helpers";

/**
 * Pure helpers for WhatsApp Channels (newsletters).
 *
 * Kept free of DB/HTTP so the webhook mappers and the composer validator can be
 * unit-tested without a database — `inbox-helpers.ts` already owns the payload
 * shapes, and channel posts share almost all of them.
 */

export const NEWSLETTER_CHAT_SUFFIX = "@newsletter";

/** Message kinds WhatsApp Channels accept. Documents/contacts are not among them. */
export const NEWSLETTER_POST_TYPES = [
  "text",
  "image",
  "video",
  "sticker",
  "voice",
  "poll",
  "link",
] as const;

export type NewsletterPostType = (typeof NEWSLETTER_POST_TYPES)[number];

export const NEWSLETTER_MEDIA_TYPES = ["image", "video", "sticker", "voice"] as const;

/** True for `120363000000000000@newsletter`-style chat ids. */
export function isNewsletterChatId(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return value.trim().toLowerCase().endsWith(NEWSLETTER_CHAT_SUFFIX);
}

/**
 * WhatsApp channel ids are `<10-18 digits>@newsletter` (see the gateway's
 * `NewsletterID` pattern). A stray suffix on anything else — `abc@newsletter`,
 * `12@newsletter` — is a malformed or crafted chat id, not a channel.
 */
const NEWSLETTER_ID_BODY = /^\d{10,24}$/;

/**
 * Canonical `<digits>@newsletter` address, or null when the chat is not a real
 * channel id.
 *
 * Strict on purpose: a webhook is allowed to create a newsletter row, so a
 * random string carrying the suffix must never become one (that is how
 * `abc123@newsletter` used to produce a junk channel named after its address).
 */
export function newsletterAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.toLowerCase().endsWith(NEWSLETTER_CHAT_SUFFIX)) return null;
  const body = trimmed.slice(0, trimmed.length - NEWSLETTER_CHAT_SUFFIX.length);
  if (!NEWSLETTER_ID_BODY.test(body)) return null;
  return `${body}${NEWSLETTER_CHAT_SUFFIX}`;
}

/**
 * True when a gateway error means poll tracking needs a paid gateway plan
 * ("trial version limit exceeded", "premium feature", …).
 *
 * Deliberately narrow: an authorization or network failure must stay retryable,
 * only a plan limitation should flip the channel's capability flag.
 */
export function isTrackingPremiumError(message: unknown): boolean {
  const text = typeof message === "string" ? message.toLowerCase() : "";
  if (!text) return false;
  // Trial and premium wording is unambiguous on its own.
  if (/\btrial\b/.test(text) || /\bpremium\b/.test(text)) return true;
  return (
    /(paid plan|upgrade|subscription)/.test(text) &&
    /(plan|limit|exceed|require|only|not)/.test(text)
  );
}

export type NewsletterPollOption = {
  id: string | null;
  name: string;
  count: number;
};

export type NewsletterPollResults = {
  title: string;
  options: NewsletterPollOption[];
  total: number;
};

/** Poll snapshot from a `poll`/`quiz` payload (message, patch or history row). */
export function normalizeNewsletterPoll(poll: unknown): NewsletterPollResults | null {
  if (!poll || typeof poll !== "object") return null;
  const source = poll as Record<string, any>;
  const names: string[] = Array.isArray(source.options)
    ? source.options.map((option: any) =>
        String(
          option && typeof option === "object"
            ? option.name ?? option.title ?? option.text ?? ""
            : option ?? ""
        ).trim()
      )
    : [];
  if (names.length === 0) return null;

  const rawResults: any[] = Array.isArray(source.results) ? source.results : [];
  const options: NewsletterPollOption[] = names.map((name, index) => {
    const byName = rawResults.find((entry) => String(entry?.name ?? "") === name);
    // Positional fallback only when the entry has no name of its own, otherwise a
    // shifted list would attribute one option's votes to another.
    const byIndex = rawResults[index];
    const positional =
      byIndex && (byIndex.name == null || String(byIndex.name) === name) ? byIndex : undefined;
    const entry = byName ?? positional;
    const count = Number(entry?.count ?? entry?.voters?.length ?? 0);
    return {
      id: entry?.id == null ? null : String(entry.id),
      name,
      count: Number.isFinite(count) ? count : 0,
    };
  });

  const computed = options.reduce((sum, option) => sum + option.count, 0);
  const rawTotal = Number(source.total);
  return {
    title: String(source.title ?? source.question ?? "Poll").trim() || "Poll",
    options,
    total: Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : computed,
  };
}

/** Types that WhatsApp Channels support, mapped from the gateway payload. */
function normalizePostType(rawType: string): NewsletterPostType {
  const type = rawType.toLowerCase();
  if (type === "image") return "image";
  if (type === "video" || type === "short" || type === "gif") return "video";
  if (type === "sticker") return "sticker";
  if (type === "voice" || type === "audio") return "voice";
  if (type === "poll" || type === "quiz") return "poll";
  if (type === "link_preview" || type === "linkpreview") return "link";
  return "text";
}

export type NewsletterPostValues = {
  providerMessageId: string;
  content: string;
  messageType: NewsletterPostType;
  mediaType: string | null;
  mediaUrl: string | null;
  pollResults: NewsletterPollResults | null;
  isPaidPartnership: boolean;
  fromMe: boolean;
  createdAt: Date;
};

/**
 * Map one `messages.post` entry for a channel into a `channel_posts` row.
 *
 * Returns null when the entry carries no provider id — without it the dedupe
 * index cannot work and a retried delivery would duplicate the post.
 */
export function normalizeNewsletterPost(message: any): NewsletterPostValues | null {
  if (!message || typeof message !== "object") return null;
  const providerMessageId = String(message.id ?? "").trim();
  if (!providerMessageId) return null;

  const rawType = String(message.type ?? "text");
  const messageType = normalizePostType(rawType);
  const extracted = extractInboxContent(message);
  const media = extracted?.media ?? null;

  const poll =
    messageType === "poll"
      ? normalizeNewsletterPoll(message.poll ?? message.quiz)
      : null;

  const content =
    poll?.title ||
    extracted?.content?.trim() ||
    (messageType === "text" ? "" : `[${messageType}]`);

  return {
    providerMessageId,
    content,
    messageType,
    mediaType: media ? messageType : null,
    mediaUrl: media?.url ?? null,
    pollResults: poll,
    isPaidPartnership: message?.context?.paid_partnership === true,
    // Channel admins other than the linked account also post; those arrive with
    // `from_me: false` and must not look like our own broadcasts.
    fromMe: message.from_me !== false,
    createdAt: inboxTimestampDate(message.timestamp),
  };
}

/**
 * Map a `messages.patch` entry into a poll snapshot.
 *
 * WHAPI sends one patch per vote with the full option list under
 * `message.poll` (and `changes: ["poll"]`). Entries without a target id or a
 * poll payload are ignored.
 */
export function normalizeNewsletterPollPatch(
  update: any
): { providerMessageId: string; pollResults: NewsletterPollResults } | null {
  if (!update || typeof update !== "object") return null;

  const changes: string[] = Array.isArray(update.changes)
    ? update.changes.map((change: any) => String(change).toLowerCase())
    : [];
  const hasPoll =
    changes.includes("poll") || Boolean(update.poll) || Boolean(update.quiz);
  if (!hasPoll) return null;

  const providerMessageId = String(
    update.id ?? update.message_id ?? update.target_id ?? update.target ?? ""
  ).trim();
  if (!providerMessageId) return null;

  const pollResults = normalizeNewsletterPoll(update.poll ?? update.quiz);
  if (!pollResults) return null;

  return { providerMessageId, pollResults };
}

/** Lenient parse for values the composer may send as strings. */
function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export type NewsletterPostInput = {
  type: NewsletterPostType;
  text: string;
  media: string | null;
  poll: { title: string; options: string[]; multi: boolean } | null;
  paidPartnership: boolean;
};

export type NewsletterPostParseResult =
  | { ok: true; value: NewsletterPostInput }
  | { ok: false; error: string };

const MAX_POST_TEXT = 4000;
const MAX_POLL_OPTIONS = 12;

/**
 * Validate a `POST /api/newsletters/:id/post` body.
 *
 * Deliberately strict: a channel post is broadcast to every subscriber, so a
 * half-filled payload must fail before anything leaves the server.
 */
export function parseNewsletterPostRequest(body: any): NewsletterPostParseResult {
  const type = asString(body?.type).toLowerCase() || "text";
  if (!(NEWSLETTER_POST_TYPES as readonly string[]).includes(type)) {
    return { ok: false, error: `Unsupported post type "${type}"` };
  }
  const postType = type as NewsletterPostType;

  const text = asString(body?.text ?? body?.body);
  const media = asString(body?.media ?? body?.mediaUrl) || null;
  const paidPartnership = body?.paidPartnership === true;

  if (postType === "poll") {
    const title = asString(body?.poll?.title ?? body?.poll?.question ?? body?.text);
    const rawOptions: unknown[] = Array.isArray(body?.poll?.options)
      ? body.poll.options
      : [];
    const options = rawOptions
      .map((option) =>
        asString(typeof option === "object" && option ? (option as any).text : option)
      )
      .filter(Boolean);
    if (!title) return { ok: false, error: "Poll question is required" };
    if (options.length < 2) {
      return { ok: false, error: "A poll needs at least two options" };
    }
    if (options.length > MAX_POLL_OPTIONS) {
      return { ok: false, error: `A poll can have at most ${MAX_POLL_OPTIONS} options` };
    }
    return {
      ok: true,
      value: {
        type: postType,
        text: title,
        media: null,
        poll: { title, options, multi: body?.poll?.multi === true },
        paidPartnership,
      },
    };
  }

  if (postType === "image" || postType === "video" || postType === "sticker" || postType === "voice") {
    if (!media) return { ok: false, error: "Media is required for this post type" };
    if (text.length > MAX_POST_TEXT) {
      return { ok: false, error: `Caption is too long (max ${MAX_POST_TEXT} characters)` };
    }
    return {
      ok: true,
      value: { type: postType, text, media, poll: null, paidPartnership },
    };
  }

  if (!text) return { ok: false, error: "Post text is required" };
  if (text.length > MAX_POST_TEXT) {
    return { ok: false, error: `Post is too long (max ${MAX_POST_TEXT} characters)` };
  }
  return { ok: true, value: { type: postType, text, media: null, poll: null, paidPartnership } };
}
