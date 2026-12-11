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
  /**
   * Voter phone numbers, when the gateway exposes them. Kept so a re-delivered
   * vote patch can be applied without double-counting (the same update reaches
   * the app once per configured webhook).
   */
  voters: string[];
};

export type NewsletterPollResults = {
  title: string;
  options: NewsletterPollOption[];
  total: number;
};

/**
 * Canonical voter identity.
 *
 * Poll snapshots list voters as `97313300383@s.whatsapp.net` while a vote patch
 * names the voter `97313300383`. Both must collapse to the same key, otherwise
 * a re-delivered vote would count twice.
 */
export function pollVoterId(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : String(value ?? "").trim();
  if (!raw) return "";
  return raw.split("@")[0].replace(/\D/g, "");
}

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
    const voters: string[] = Array.isArray(entry?.voters)
      ? entry.voters
          .map((voter: any) => pollVoterId(voter))
          .filter((voter: string) => voter.length > 0)
      : [];
    // `count` is authoritative (the gateway keeps it even when it hides voters);
    // fall back to the voter list only when it is absent.
    const count = entry?.count == null ? voters.length : Number(entry.count);
    return {
      id: entry?.id == null ? null : String(entry.id),
      name,
      count: Number.isFinite(count) && count >= 0 ? count : voters.length,
      voters,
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

/**
 * True for gateway message types that can be a channel post.
 *
 * An allowlist on purpose: a `messages` entry is not necessarily a post. Poll
 * votes, reactions and system events arrive as `type: "action"` and used to be
 * stored as empty TEXT posts whenever an admin voted.
 */
export function isNewsletterPostType(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const type = value.trim().toLowerCase();
  return (
    type === "text" ||
    type === "image" ||
    type === "video" ||
    type === "short" ||
    type === "gif" ||
    type === "sticker" ||
    type === "voice" ||
    type === "audio" ||
    type === "poll" ||
    type === "quiz" ||
    type === "link_preview" ||
    type === "linkpreview"
  );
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
 * Returns null when the entry is not a post (poll votes, reactions, system
 * events), carries no provider id, or would produce an empty row. A vote used
 * to land here as `type: "action"` and became an empty TEXT post, and without an
 * id the dedupe index could not work either.
 */
export function normalizeNewsletterPost(message: any): NewsletterPostValues | null {
  if (!message || typeof message !== "object") return null;
  const providerMessageId = String(message.id ?? "").trim();
  if (!providerMessageId) return null;
  if (!isNewsletterPostType(message.type)) return null;

  const rawType = String(message.type);
  const messageType = normalizePostType(rawType);
  const extracted = extractInboxContent(message);
  const media = extracted?.media ?? null;

  const poll =
    messageType === "poll"
      ? normalizeNewsletterPoll(message.poll ?? message.quiz)
      : null;

  // `extractInboxContent` falls back to a preview placeholder; for a channel
  // post that is not content at all.
  const extractedText = (extracted?.content ?? "").trim();
  const content =
    poll?.title ||
    (extractedText === "[Unsupported message]" ? "" : extractedText) ||
    (messageType === "text" ? "" : `[${messageType}]`);

  // Never persist a post with nothing to show: that is the signature of a
  // payload that is not a real post.
  if (!content.trim() && !media?.url) return null;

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

/** Poll snapshot carried by a message object, or null when it is not a poll. */
function pollSnapshotOf(entry: any): NewsletterPollResults | null {
  if (!entry || typeof entry !== "object") return null;
  const type = String(entry.type ?? "").toLowerCase();
  if (type !== "poll" && type !== "quiz") return null;
  return normalizeNewsletterPoll(entry.poll ?? entry.quiz);
}

export type NewsletterPollPatch =
  | { kind: "snapshot"; providerMessageId: string; pollResults: NewsletterPollResults }
  | { kind: "vote"; providerMessageId: string; voter: string | null; optionIds: string[] };

/**
 * Read a `messages.patch` entry.
 *
 * The gateway sends two different shapes, and the id that matters is never the
 * update's own id:
 *
 * 1. A poll snapshot — `after_update` is the poll message itself and carries the
 *    full results (`changes: ["poll"]`). Used verbatim.
 * 2. A vote — `after_update` is the voter's `action` reply, which points at the
 *    poll through `action.target`. It only carries the chosen option ids, so the
 *    caller has to apply it to the stored results (or refresh them).
 *
 * Older/simpler deployments put the poll at the top level next to `message_id`.
 */
export function normalizeNewsletterPollPatch(update: any): NewsletterPollPatch | null {
  if (!update || typeof update !== "object") return null;

  const after = update.after_update ?? update.after ?? null;

  // 1. Authoritative poll snapshot.
  const snapshot = pollSnapshotOf(after);
  const snapshotId = String(after?.id ?? "").trim();
  if (snapshot && snapshotId) {
    return { kind: "snapshot", providerMessageId: snapshotId, pollResults: snapshot };
  }

  // 2. A vote on the poll: `action.target` is the poll's message id.
  const action = after?.action;
  if (action && String(action.type ?? "").toLowerCase() === "vote") {
    const providerMessageId = String(action.target ?? update.target_id ?? "").trim();
    if (!providerMessageId) return null;
    const optionIds = Array.isArray(action.votes)
      ? action.votes.map((vote: any) => String(vote ?? "").trim()).filter(Boolean)
      : [];
    const voter = String(after?.from ?? "").trim() || null;
    return { kind: "vote", providerMessageId, voter, optionIds };
  }

  // 3. Top-level poll payload (legacy shape).
  const topLevel = normalizeNewsletterPoll(update.poll ?? update.quiz);
  if (topLevel) {
    const providerMessageId = String(
      update.message_id ?? update.target_id ?? update.target ?? update.id ?? ""
    ).trim();
    if (!providerMessageId) return null;
    return { kind: "snapshot", providerMessageId, pollResults: topLevel };
  }

  return null;
}

/**
 * True when two poll option ids refer to the same option. The gateway sends the
 * id raw in `poll.results` but base64-encoded inside `action.votes`.
 */
export function isSamePollOption(storedId: string | null, incoming: string): boolean {
  if (!storedId || !incoming) return false;
  if (storedId === incoming) return true;
  try {
    return Buffer.from(incoming, "base64").toString("utf8") === storedId;
  } catch {
    return false;
  }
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
