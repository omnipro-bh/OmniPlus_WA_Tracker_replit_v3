import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, isNull, lt, max, or, sql } from "drizzle-orm";
import { db } from "./db";
import { channels, chatContacts, chatMessages } from "@shared/schema";
import type { Channel, InsertChatMessage } from "@shared/schema";
import {
  ensureWhapiInboxWebhook,
  getWhapiChannelSettings,
  getWhapiContactLid,
  getWhapiContactProfile,
  getWhapiGroupResult,
  listWhapiChatMessages,
  listWhapiChats,
  listWhapiContacts,
  syncWhapiContacts,
} from "./whapi";
import {
  contactProfileLookupId,
  extractInboxContent,
  extractInboxPayload,
  inboxMessageChatIds,
  inboxTimestampDate,
  isGroupChatPhone,
  isRawContactName,
  mergeProfileFields,
  normalizeInboxPhone,
  secondsToIso,
  type WhapiInboxMessage,
} from "./inbox-helpers";
import { isBotMessage } from "./bot-marker";
import { resolveInboxAccess } from "./plan-access";
import { isTenantBlocked } from "./account-guard";

/**
 * WHAPI history sync.
 *
 * The webhook carries messages that arrive while it is registered; the sync
 * backfills the rest. It runs in two modes:
 *  - full backfill (first run for a chat, or the manual "Sync"/"Load More")
 *    walks `/messages/list` page by page via `offset` until `offset >= total`,
 *    then stamps `chat_contacts.history_synced_at`.
 *  - steady-state (every 10 min) only pulls messages newer than the newest we
 *    store (`time_from`), so it stays cheap and does not exhaust WHAPI limits.
 *
 * The Inbox reads the database only; this job (plus the webhook) keeps it fresh.
 */

const SYNC_INTERVAL_MS = 10 * 60 * 1000;
const SYNC_START_DELAY_MS = 30 * 1000;
const CHAT_PAGE_SIZE = 100;
const MESSAGES_PER_CHAT = 100;
// One WHAPI request per contact, so cap a single run.
const CHATS_PER_RUN = 30;
// First run for a chat with no stored history: look back this far.
const FIRST_SYNC_LOOKBACK_SECONDS = 30 * 24 * 60 * 60;
// Re-read a minute before the newest stored message to avoid clock skew gaps.
const SYNC_OVERLAP_SECONDS = 60;
// Hard safety cap: never walk more than this many pages (10k messages) per chat.
const MAX_HISTORY_PAGES = 100;
// About/avatar refresh: `GET /contacts/{id}/profile` is metered (402 on the
// trial plan), so cache the result — and the failed attempt — for a day.
const PROFILE_TTL_MS = 24 * 60 * 60 * 1000;
// Stale profiles refreshed per sync run (one request each).
const PROFILES_PER_RUN = 5;

export interface InboxSyncResult {
  channelId: number;
  chats: number;
  messages: number;
  errors: number;
  /** Chats where WHAPI genuinely holds nothing to display. */
  empty: number;
}

/** How one chat's history walk ended. */
export type ChatSyncStatus = "synced" | "empty" | "lid-unresolved";

export interface ChatSyncOutcome {
  messages: number;
  status: ChatSyncStatus;
  /** Human-readable explanation for an empty or failed chat. */
  reason: string | null;
}

/**
 * Strip provider names from any message that can reach the UI. The inbox is
 * white-labelled: users see "the provider", never WHAPI/WAIA/Meta.
 */
export function neutralSyncError(message: unknown): string {
  const text = typeof message === "string" ? message : String(message ?? "");
  const cleaned = text
    .replace(/\bWHAPI\b/gi, "the provider")
    .replace(/\bWAIA\b/gi, "the provider")
    .replace(/\bMeta\b/gi, "the provider")
    .trim();
  return cleaned || "Something went wrong. Please try again.";
}

/**
 * Convert one WHAPI message into a `chat_messages` row. Shared by the webhook
 * and the sync job so both paths store identical media/status fields.
 */
export function buildChatMessageRow(
  channel: Pick<Channel, "id" | "userId">,
  phone: string,
  message: WhapiInboxMessage,
  options: { readAt?: Date | null } = {}
): InsertChatMessage | null {
  const providerMessageId = String(message?.id ?? "").trim();
  if (!providerMessageId) return null;

  const extracted = extractInboxContent(message);
  if (!extracted) return null;

  const fromMe = message?.from_me === true;

  return {
    userId: channel.userId,
    channelId: channel.id,
    provider: "whapi",
    providerMessageId,
    contactPhone: phone,
    contactName: fromMe ? null : message?.from_name?.trim() || null,
    direction: fromMe ? "out" : "in",
    // Authorship drives the Inbox "Chatbot" filter. Outbound echoes are bot
    // when we marked the send as a workflow/AI reply, otherwise a human agent.
    sender: fromMe ? (isBotMessage(providerMessageId) ? "bot" : "agent") : "contact",
    content: extracted.content,
    messageType: extracted.messageType.slice(0, 50),
    mediaId: extracted.media?.id ?? null,
    mediaUrl: extracted.media?.url ?? null,
    mediaType: extracted.media ? extracted.messageType.slice(0, 30) : null,
    mediaMimeType: extracted.media?.mimeType ?? null,
    mediaFileName: extracted.media?.fileName ?? null,
    caption: extracted.caption,
    // Structured header/footer/buttons/sections for template/interactive/list.
    payload: extractInboxPayload(message),
    status: fromMe ? String(message?.status ?? "").slice(0, 20) || null : null,
    readAt: options.readAt ?? null,
    createdAt: inboxTimestampDate(message?.timestamp),
  };
}

/** WHAPI `GET /chats` carries the avatar for free; prefer the full-size URL. */
export function whapiChatAvatar(chat: any): string | null {
  const full = typeof chat?.chat_pic_full === "string" ? chat.chat_pic_full.trim() : "";
  if (full) return full;
  const small = typeof chat?.chat_pic === "string" ? chat.chat_pic.trim() : "";
  return small || null;
}

/** Extract the digits-only id from a `@g.us` chat id, or null when it is not a group. */
function groupDigitsFromChatId(chatId: unknown): string | null {
  const raw = typeof chatId === "string" ? chatId.trim() : "";
  if (!raw.endsWith("@g.us")) return null;
  const digits = raw.slice(0, -"@g.us".length).replace(/[^0-9]/g, "");
  return digits.length >= 10 ? digits : null;
}

/** Upsert the channel's chat list into `chat_contacts`. */
async function syncChannelChats(channel: Channel): Promise<number> {
  const token = channel.whapiChannelToken;
  if (!token) return 0;

  const chats = await listWhapiChats(token, CHAT_PAGE_SIZE);
  // `/chats` does not carry LIDs; `/contacts` is the only place WHAPI exposes
  // them, and it is also the endpoint that fails on a trial plan. Losing it
  // must not stop the chat list, so it degrades to an empty list.
  const whapiContacts = await listWhapiContacts(token, 200);
  const lidByPhone = new Map<string, string>();
  const nameByPhone = new Map<string, string>();
  for (const contact of whapiContacts) {
    const phone = normalizeInboxPhone(contact.id);
    if (!phone) continue;
    if (contact.lid) lidByPhone.set(phone, contact.lid);
    if (contact.name) nameByPhone.set(phone, contact.name);
  }
  const now = new Date();

  // A single INSERT ... ON CONFLICT cannot update the same (channel, phone)
  // key twice, and WHAPI occasionally lists the same chat under more than one
  // id (e.g. a group plus its migrated LID). Keep only the first row per phone.
  const seenPhones = new Set<string>();
  const rows = chats.flatMap((chat: any) => {
    const groupDigits = groupDigitsFromChatId(chat?.id);
    const phone = groupDigits ?? normalizeInboxPhone(chat?.id);
    if (!phone) return [];
    if (seenPhones.has(phone)) return [];
    seenPhones.add(phone);
    const chatName = typeof chat?.name === "string" ? chat.name.trim() : "";
    // `/chats` usually carries the contact name; when it is missing or only the
    // raw id, fall back to the address-book/push name from `/contacts`.
    const contactName =
      chatName && !isRawContactName(chatName, phone)
        ? chatName
        : nameByPhone.get(phone) && !isRawContactName(nameByPhone.get(phone), phone)
          ? nameByPhone.get(phone)!
          : null;
    return [
      {
        userId: channel.userId,
        channelId: channel.id,
        provider: "whapi" as const,
        contactPhone: phone,
        contactName,
        isGroup: groupDigits !== null,
        whapiLid: groupDigits ? null : lidByPhone.get(phone) ?? null,
        profilePicUrl: whapiChatAvatar(chat),
        lastMessageAt: secondsToIso(chat?.last_message?.timestamp ?? chat?.timestamp),
        lastSyncedAt: now,
        updatedAt: now,
      },
    ];
  });

  if (rows.length === 0) return 0;

  await db
    .insert(chatContacts)
    .values(rows.map((row) => ({ ...row, lastMessageAt: row.lastMessageAt ? new Date(row.lastMessageAt) : null })))
    .onConflictDoUpdate({
      target: [chatContacts.channelId, chatContacts.contactPhone],
      set: {
        // Never wipe a name we learned earlier with an empty one.
        contactName: sql`COALESCE(excluded.contact_name, ${chatContacts.contactName})`,
        // Same rule for the avatar, which only arrives when the chat list does.
        profilePicUrl: sql`COALESCE(excluded.profile_pic_url, ${chatContacts.profilePicUrl})`,
        // A group stays a group: never flip a previously-detected group back to
        // a 1:1 chat just because WHAPI re-listed it under a different id.
        isGroup: sql`${chatContacts.isGroup} OR excluded.is_group`,
        // LIDs come from `/contacts`; a run that could not fetch them must not
        // erase a LID we already know.
        whapiLid: sql`COALESCE(excluded.whapi_lid, ${chatContacts.whapiLid})`,
        // A newly discovered (or changed) LID invalidates "history is complete":
        // the previous backfill may have queried the phone JID, which reports
        // zero messages for a LID-migrated chat. NULL makes the next sync
        // backfill again, this time against `<lid>@lid`.
        historySyncedAt: sql`CASE WHEN excluded.whapi_lid IS NOT NULL AND ${chatContacts.whapiLid} IS DISTINCT FROM excluded.whapi_lid THEN NULL ELSE ${chatContacts.historySyncedAt} END`,
        // GREATEST returns NULL if either side is NULL, so COALESCE each side to
        // the other first — keeps the newest non-NULL timestamp in every case.
        lastMessageAt: sql`GREATEST(COALESCE(${chatContacts.lastMessageAt}, excluded.last_message_at), COALESCE(excluded.last_message_at, ${chatContacts.lastMessageAt}))`,
        lastSyncedAt: now,
        updatedAt: now,
      },
    });

  // Groups carry their subject in `/chats`, but the icon only comes from
  // `GET /groups/{id}`. Backfill it for groups that do not have one yet.
  const groupRows = rows.filter((row) => row.isGroup);
  if (groupRows.length > 0) {
    await backfillGroupMetadata(channel, groupRows.map((row) => row.contactPhone));
  }

  return rows.length;
}

/** Fetch and store subject/icon for groups missing them (`GET /groups/{id}`). */
async function backfillGroupMetadata(channel: Channel, groupPhones: string[]): Promise<void> {
  const token = channel.whapiChannelToken;
  if (!token || groupPhones.length === 0) return;

  // Only fetch groups that are still missing a name or icon, so a steady-state
  // sync does not re-request the same groups every 10 minutes.
  const existing = await db
    .select({
      contactPhone: chatContacts.contactPhone,
      contactName: chatContacts.contactName,
      profilePicUrl: chatContacts.profilePicUrl,
      about: chatContacts.about,
      profileFetchedAt: chatContacts.profileFetchedAt,
    })
    .from(chatContacts)
    .where(
      and(
        eq(chatContacts.channelId, channel.id),
        inArray(chatContacts.contactPhone, groupPhones)
      )
    );

  const now = new Date();
  for (const group of existing) {
    // Skip only when we have BOTH the subject and a fresh icon. A missing icon,
    // a raw-id placeholder in place of the subject, or an icon fetched more
    // than PROFILE_TTL_MS ago (signed avatar URLs lapse) triggers a re-fetch.
    const fetchedAt = group.profileFetchedAt ? new Date(group.profileFetchedAt).getTime() : 0;
    const fresh = fetchedAt > 0 && Date.now() - fetchedAt < PROFILE_TTL_MS;
    const storedName = typeof group.contactName === "string" ? group.contactName.trim() : "";
    const hasRealName = storedName.length > 0 && !isRawContactName(storedName, group.contactPhone);
    if (hasRealName && group.profilePicUrl && fresh) continue;

    // Respect the 24h TTL for both successful and failed attempts: a group with
    // no avatar or an exhausted quota must not be re-requested every 10 minutes.
    // The manual "Refresh profile" action uses force and bypasses this.
    if (fresh) continue;

    // Ask WHAPI to refresh the group metadata when the avatar/subject is missing
    // or the cached URL has aged out, instead of only reading WHAPI's own cache.
    const resyncMeta = !group.profilePicUrl || !hasRealName;
    const result = await getWhapiGroupResult(
      token,
      `${group.contactPhone}@g.us`,
      null,
      { resync: resyncMeta }
    );
    const meta = result.group;
    if (!meta || result.empty) {
      // Stamp the failed/empty attempt too so the next sync waits out the TTL.
      await db
        .update(chatContacts)
        .set({ isGroup: true, profileFetchedAt: now, updatedAt: now })
        .where(
          and(
            eq(chatContacts.channelId, channel.id),
            eq(chatContacts.contactPhone, group.contactPhone)
          )
        );
      continue;
    }

    // Fresh metadata wins over a stale/raw stored name and over a possibly
    // expired avatar URL; missing fresh values keep the existing ones. The
    // group description doubles as the profile "About" line.
    const merged = mergeProfileFields(
      {
        contactName: group.contactName,
        profilePicUrl: group.profilePicUrl,
        about: group.about,
      },
      {
        name: isRawContactName(meta.name, group.contactPhone) ? null : meta.name,
        profilePicUrl: meta.profilePicUrl,
        about: meta.description ?? null,
      }
    );

    await db
      .update(chatContacts)
      .set({
        isGroup: true,
        contactName: merged.contactName,
        profilePicUrl: merged.profilePicUrl,
        about: merged.about,
        profileFetchedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(chatContacts.channelId, channel.id),
          eq(chatContacts.contactPhone, group.contactPhone)
        )
      );
  }
}

export type ProfileRefreshReason =
  | "refreshed"
  | "ttl"
  | "not_connected"
  | "quota"
  | "rate_limited"
  | "not_found"
  | "unauthorized"
  | "empty"
  | "transport"
  | "unavailable";

export interface ProfileRefreshResult {
  refreshed: boolean;
  /** Provider HTTP status on failure (402 quota, 404 hidden, 429 rate limit), else null. */
  status: number | null;
  /** Clear user-facing explanation when the provider returned no usable metadata. */
  message: string | null;
  reason: ProfileRefreshReason;
}

/**
 * Neutral, user-facing explanation for a failed/empty profile lookup. Keeps
 * provider branding out of the UI while distinguishing quota/rate limits from
 * privacy-hidden or missing data.
 */
export type CatalogUnavailableReason =
  | "ok"
  | "empty"
  | "quota"
  | "permission"
  | "unauthorized"
  | "rate_limited"
  | "not_found"
  | "transport"
  | "unavailable";

/**
 * Neutral, user-facing explanation for a failed/empty catalog lookup. Keeps
 * provider branding out of the UI while distinguishing quota/permission
 * limits from an empty catalog.
 */
export function catalogUnavailableMessage(
  status: number | null,
  empty: boolean,
  failed: boolean = false
): { message: string | null; reason: CatalogUnavailableReason } {
  if (status === 402) {
    return {
      message: "Catalog unavailable from provider: plan or quota limit reached.",
      reason: "quota",
    };
  }
  if (status === 403) {
    return {
      message: "Catalog unavailable from provider: permission denied.",
      reason: "permission",
    };
  }
  if (status === 401) {
    return {
      message: "Catalog unavailable from provider: channel authorization failed.",
      reason: "unauthorized",
    };
  }
  if (status === 429) {
    return {
      message: "Catalog unavailable from provider: too many requests, try again shortly.",
      reason: "rate_limited",
    };
  }
  if (status === 404) {
    return {
      message: "Catalog unavailable from provider: no catalog is available for this channel.",
      reason: "not_found",
    };
  }
  if (status !== null) {
    return {
      message: `Catalog unavailable from provider (status ${status}).`,
      reason: "unavailable",
    };
  }
  if (failed) {
    return {
      message: "Catalog unavailable from provider right now. Please try again.",
      reason: "transport",
    };
  }
  if (empty) {
    return {
      message: "No catalog items found for this channel.",
      reason: "empty",
    };
  }
  return { message: null, reason: "ok" };
}

export function profileUnavailableMessage(
  kind: "group" | "contact",
  status: number | null,
  empty: boolean
): { message: string; reason: ProfileRefreshReason } {
  const label = kind === "group" ? "Group info" : "Contact profile";
  if (status === 402) {
    return {
      message: `${label} unavailable from provider: plan or quota limit reached.`,
      reason: "quota",
    };
  }
  if (status === 429) {
    return {
      message: `${label} unavailable from provider: too many requests, try again shortly.`,
      reason: "rate_limited",
    };
  }
  if (status === 404) {
    return {
      message:
        kind === "group"
          ? "Group info unavailable from provider: group not found or no longer accessible."
          : "Contact profile unavailable from provider: not found or privacy-restricted.",
      reason: "not_found",
    };
  }
  if (status === 401 || status === 403) {
    return {
      message: `${label} unavailable from provider: channel authorization failed.`,
      reason: "unauthorized",
    };
  }
  if (empty) {
    return {
      message: `${label} unavailable from provider: no public details returned.`,
      reason: "empty",
    };
  }
  return {
    message:
      status === null
        ? `${label} unavailable from provider. Please try again.`
        : `${label} unavailable from provider (status ${status}).`,
    reason: status === null ? "transport" : "unavailable",
  };
}

/**
 * Refresh one contact's public WhatsApp profile, obeying the 24h TTL unless
 * `force` is passed (the profile panel's refresh button).
 *
 * Groups use `GET /groups/{id}` (subject + icon + description → About); 1:1
 * contacts use `GET /contacts/{id}/profile` (push name + avatar + About).
 *
 * A failed lookup still stamps `profile_fetched_at`: the provider answers 402
 * when the trial quota is exhausted, and retrying on every sync would burn
 * whatever is left. The result carries a clear message whenever no usable
 * metadata was returned so the UI never fails silently.
 */
export async function refreshContactProfile(
  channel: Channel,
  phone: string,
  options: { force?: boolean } = {}
): Promise<ProfileRefreshResult> {
  const token = channel.whapiChannelToken;
  if (!token) {
    return { refreshed: false, status: null, message: null, reason: "not_connected" };
  }

  const now = new Date();
  const selectContact = () =>
    db
      .select({
        isGroup: chatContacts.isGroup,
        contactName: chatContacts.contactName,
        profileFetchedAt: chatContacts.profileFetchedAt,
        about: chatContacts.about,
        profilePicUrl: chatContacts.profilePicUrl,
        whapiLid: chatContacts.whapiLid,
      })
      .from(chatContacts)
      .where(and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone)))
      .limit(1);

  let [contact] = await selectContact();

  // A conversation can exist only as message rows (e.g. webhook arrived before
  // any chat-list sync). Create the contact row so its profile can be stored
  // and returned instead of silently short-circuiting.
  if (!contact) {
    await db
      .insert(chatContacts)
      .values({
        userId: channel.userId,
        channelId: channel.id,
        provider: "whapi",
        contactPhone: phone,
        contactName: null,
        isGroup: isGroupChatPhone(phone),
        lastSyncedAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [chatContacts.channelId, chatContacts.contactPhone],
      });
    [contact] = await selectContact();
  }

  if (!contact) {
    return {
      refreshed: false,
      status: null,
      message: "Chat not found.",
      reason: "not_found",
    };
  }

  // Repair legacy rows that were created before group detection was wired into
  // the webhook: a group id is still treated as a group even when the stored
  // flag is false, and the flag is corrected here.
  const group = contact.isGroup === true || isGroupChatPhone(phone);
  if (group && !contact.isGroup) {
    await db
      .update(chatContacts)
      .set({ isGroup: true, updatedAt: now })
      .where(and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone)));
  }

  if (
    !options.force &&
    contact.profileFetchedAt &&
    Date.now() - new Date(contact.profileFetchedAt).getTime() < PROFILE_TTL_MS
  ) {
    return { refreshed: false, status: null, message: null, reason: "ttl" };
  }

  if (group) {
    // Groups refresh via `GET /groups/{id}` (subject + icon + description). Ask
    // the provider to resync its cached metadata when forced or when the avatar
    // is missing so an expired/changed icon URL is replaced.
    const resync = options.force === true || !contact.profilePicUrl;
    const result = await getWhapiGroupResult(token, `${phone}@g.us`, null, { resync });
    const meta = result.group;

    const rawName = meta?.name ?? null;
    const freshName = isRawContactName(rawName, phone) ? null : rawName;
    const freshPic = meta?.profilePicUrl ?? null;
    const freshAbout = meta?.description ?? null;
    const hasUsableMetadata = Boolean(freshName || freshPic || freshAbout);

    if (!meta || result.empty || !hasUsableMetadata) {
      // Stamp the attempt so background sync does not hammer a failing/quota
      // limited endpoint; explicit refresh still bypasses the TTL via force.
      await db
        .update(chatContacts)
        .set({ isGroup: true, profileFetchedAt: now, updatedAt: now })
        .where(and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone)));
      const failure = profileUnavailableMessage(
        "group",
        result.status,
        result.empty || (meta != null && !hasUsableMetadata)
      );
      return {
        refreshed: false,
        status: result.status,
        message: failure.message,
        reason: failure.reason,
      };
    }

    const merged = mergeProfileFields(
      {
        contactName: contact.contactName,
        profilePicUrl: contact.profilePicUrl,
        about: contact.about,
      },
      {
        name: freshName,
        profilePicUrl: freshPic,
        about: freshAbout,
      }
    );

    await db
      .update(chatContacts)
      .set({
        isGroup: true,
        contactName: merged.contactName,
        profilePicUrl: merged.profilePicUrl,
        about: merged.about,
        profileFetchedAt: now,
        updatedAt: now,
      })
      .where(and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone)));

    return { refreshed: true, status: null, message: null, reason: "refreshed" };
  }

  // 1:1 contact profile. Prefer the stored LID; otherwise use plain digits,
  // which is the id form `GET /contacts/{id}/profile` expects.
  const digits = String(phone ?? "").replace(/[^0-9]/g, "");
  const lookupId = contactProfileLookupId(phone, contact.whapiLid);
  let profileResult = await getWhapiContactProfile(token, lookupId);

  // A stored LID can be stale or unknown to the profile endpoint. Fall back to
  // plain digits on missing/empty LID lookups, but never retry a quota (402) or
  // rate-limit (429) failure.
  if (
    !profileResult.profile &&
    lookupId !== digits &&
    profileResult.status !== 402 &&
    profileResult.status !== 429 &&
    (profileResult.empty || profileResult.status === 404 || profileResult.status === 400)
  ) {
    const fallback = await getWhapiContactProfile(token, digits);
    if (fallback.profile || profileResult.empty) {
      profileResult = fallback;
    }
  }

  const profile = profileResult.profile;
  const merged = mergeProfileFields(
    {
      contactName: contact.contactName,
      profilePicUrl: contact.profilePicUrl,
      about: contact.about,
    },
    {
      name: isRawContactName(profile?.name, phone) ? null : profile?.name,
      profilePicUrl: profile?.profilePicUrl,
      about: profile?.about,
    }
  );

  await db
    .update(chatContacts)
    .set({
      profileFetchedAt: now,
      about: merged.about,
      profilePicUrl: merged.profilePicUrl,
      contactName: merged.contactName,
      updatedAt: now,
    })
    .where(and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone)));

  if (profile) {
    return { refreshed: true, status: null, message: null, reason: "refreshed" };
  }

  const failure = profileUnavailableMessage("contact", profileResult.status, profileResult.empty);
  return {
    refreshed: false,
    status: profileResult.status,
    message: failure.message,
    reason: failure.reason,
  };
}

/**
 * Insert a page of messages. New rows are inserted; rows that already exist have
 * their media fields backfilled (older rows predate the media columns and were
 * stored with no media). Returns the number of NEW rows.
 */
async function upsertChatMessages(
  channel: Channel,
  phone: string,
  messages: any[]
): Promise<{ inserted: number; inbound: boolean }> {
  const readAt = new Date();
  const rows = messages.flatMap((message: any) => {
    const row = buildChatMessageRow(channel, phone, message, { readAt });
    return row ? [row] : [];
  });
  if (rows.length === 0) return { inserted: 0, inbound: false };

  const insertedRows = await db
    .insert(chatMessages)
    .values(rows)
    .onConflictDoNothing({
      target: [chatMessages.channelId, chatMessages.providerMessageId],
    })
    .returning({ id: chatMessages.id, direction: chatMessages.direction });

  // Backfill media/rich-payload for rows that already existed but were stored
  // before those columns landed. COALESCE never overwrites non-null data, and
  // this only writes rows that actually carry media/payload, so it stays cheap.
  const backfillRows = rows.filter(
    (row) =>
      row.mediaId ||
      row.mediaUrl ||
      row.caption ||
      row.mediaMimeType ||
      row.mediaFileName ||
      row.payload
  );
  if (backfillRows.length > 0) {
    await db
      .insert(chatMessages)
      .values(backfillRows)
      .onConflictDoUpdate({
        target: [chatMessages.channelId, chatMessages.providerMessageId],
        set: {
          mediaId: sql`COALESCE(${chatMessages.mediaId}, excluded.media_id)`,
          mediaUrl: sql`COALESCE(${chatMessages.mediaUrl}, excluded.media_url)`,
          mediaType: sql`COALESCE(${chatMessages.mediaType}, excluded.media_type)`,
          mediaMimeType: sql`COALESCE(${chatMessages.mediaMimeType}, excluded.media_mime_type)`,
          mediaFileName: sql`COALESCE(${chatMessages.mediaFileName}, excluded.media_file_name)`,
          caption: sql`COALESCE(${chatMessages.caption}, excluded.caption)`,
          payload: sql`COALESCE(${chatMessages.payload}, excluded.payload)`,
          updatedAt: new Date(),
        },
      });
  }

  return {
    inserted: insertedRows.length,
    // A resolved conversation must reopen when the customer writes again.
    inbound: insertedRows.some((row) => row.direction === "in"),
  };
}

/**
 * Put a resolved conversation back in the queue when the customer replies.
 *
 * The assignment is intentionally kept: the agent who handled it keeps the
 * thread (it returns to "All" and, when assigned, "Mine") instead of dropping
 * an ongoing conversation into the unassigned pool.
 */
export async function reopenResolvedChat(channelId: number, phone: string): Promise<void> {
  await db
    .update(chatContacts)
    .set({ status: "open", updatedAt: new Date() })
    .where(
      and(
        eq(chatContacts.channelId, channelId),
        eq(chatContacts.contactPhone, phone),
        eq(chatContacts.status, "resolved")
      )
    );
}

function toUnixSeconds(value: unknown): number | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value as any);
  const seconds = Math.floor(date.getTime() / 1000);
  return Number.isFinite(seconds) ? seconds : null;
}

function isValidLid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]+@lid$/.test(value.trim());
}

/** How many messages we already store for one conversation. */
async function storedMessageCount(channelId: number, phone: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(chatMessages)
    .where(and(eq(chatMessages.channelId, channelId), eq(chatMessages.contactPhone, phone)));
  return row?.count ?? 0;
}

/**
 * Resolve and persist one contact's LID.
 *
 * `GET /contacts` (bulk) only lists saved contacts, so roughly a third of a
 * busy channel's chats have no LID locally even though they migrated to one.
 * When the phone JID reports no history we ask `/contacts/{phone}` — the only
 * reliable per-chat source — and store the answer. A newly discovered LID
 * clears `history_synced_at` so the chat is backfilled against `<lid>@lid`.
 */
async function resolveContactLid(
  channel: Channel,
  phone: string,
  knownLid: string | null
): Promise<{ lid: string | null; ok: boolean }> {
  if (isValidLid(knownLid)) return { lid: knownLid.trim(), ok: true };

  const token = channel.whapiChannelToken;
  if (!token) return { lid: null, ok: false };

  const result = await getWhapiContactLid(token, phone);
  if (!result.ok) return { lid: null, ok: false };
  if (!result.lid) return { lid: null, ok: true };

  await db
    .update(chatContacts)
    .set({ whapiLid: result.lid, historySyncedAt: null, updatedAt: new Date() })
    .where(and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone)));

  return { lid: result.lid, ok: true };
}

/**
 * Sync one chat.
 *
 * Full backfill (first run for a chat, an empty chat, or the manual "Sync")
 * pages `/messages/list` by `offset` until `offset >= total`. A LID-migrated
 * chat answers `total: 0` on its phone JID, so when the phone walk finds
 * nothing we resolve the LID and walk `<lid>@lid` as well. `history_synced_at`
 * is only stamped after a definitive walk: a failed LID lookup leaves the chat
 * unstamped so the next run retries instead of silently skipping it forever.
 *
 * Steady-state only pulls messages newer than our newest (`time_from`), keeping
 * the periodic job cheap so it doesn't exhaust WHAPI's limits.
 */
async function syncChatMessages(
  channel: Channel,
  phone: string,
  options: { full?: boolean } = {}
): Promise<ChatSyncOutcome> {
  const token = channel.whapiChannelToken;
  if (!token) {
    return { messages: 0, status: "empty", reason: "This channel is not connected." };
  }

  const [contact] = await db
    .select({
      historySyncedAt: chatContacts.historySyncedAt,
      whapiLid: chatContacts.whapiLid,
      lastMessageAt: chatContacts.lastMessageAt,
      isGroup: chatContacts.isGroup,
    })
    .from(chatContacts)
    .where(and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone)))
    .limit(1);

  const needsBackfill = options.full === true || contact?.historySyncedAt == null;

  if (needsBackfill) {
    let inserted = 0;
    // What WHAPI claims exists across the ids we asked. `total: 0` is a
    // definitive empty chat; `total > 0` with nothing stored means the events
    // were not displayable (edits, system notices).
    let reportedTotal = 0;

    const walk = async (chatId: string): Promise<number> => {
      let found = 0;
      let offset = 0;
      let total = Infinity;

      while (offset < total && offset < MAX_HISTORY_PAGES * MESSAGES_PER_CHAT) {
        const page = await listWhapiChatMessages(token, chatId, {
          count: MESSAGES_PER_CHAT,
          offset,
        });
        if (offset === 0) {
          if (page.total > 0) total = page.total;
          reportedTotal += page.total;
          if (process.env.INBOX_SYNC_DEBUG === "1") {
            console.log(
              `[InboxSync] ${chatId}: total=${page.total} returned=${page.messages.length} ` +
                `types=${page.messages
                  .slice(0, 5)
                  .map((message: any) => message?.type ?? "?")
                  .join(",")}`
            );
          }
        }
        if (page.messages.length === 0) break;
        found += (await upsertChatMessages(channel, phone, page.messages)).inserted;
        offset += page.messages.length;
        if (page.messages.length < MESSAGES_PER_CHAT) break;
      }

      return found;
    };

    // Groups live under `@g.us`; private chats under `@s.whatsapp.net`. Prefer
    // the persisted flag; fall back to the id heuristic for pre-migration rows.
    const group = contact?.isGroup === true || isGroupChatPhone(phone);
    inserted += await walk(group ? `${phone}@g.us` : `${phone}@s.whatsapp.net`);

    const knownLid = isValidLid(contact?.whapiLid) ? contact!.whapiLid : null;
    let lidOk = true;

    if (group) {
      // Groups have no LID; the `@g.us` walk above is the complete history.
    } else if (knownLid) {
      // A migrated chat can keep some history under each id; walk both.
      inserted += await walk(knownLid.trim());
    } else {
      // Always resolve the LID on a backfill, even when the phone JID returned
      // some messages: a migrated chat can hold older history only under
      // `<lid>@lid`. The lookup is one request and the result is persisted, so
      // each chat pays for it at most once.
      const resolved = await resolveContactLid(channel, phone, null);
      lidOk = resolved.ok;
      if (!resolved.ok) {
        // Inconclusive — leave the chat unstamped so the next run retries.
        return {
          messages: 0,
          status: "lid-unresolved",
          reason: "Could not resolve this contact with the provider; will retry",
        };
      }
      if (resolved.lid) inserted += await walk(resolved.lid);
    }

    if (lidOk) {
      await db
        .update(chatContacts)
        .set({ historySyncedAt: new Date() })
        .where(and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone)));
    }

    if (inserted > 0) return { messages: inserted, status: "synced", reason: null };

    // Nothing new this walk. If the chat already has stored history it is
    // healthy — a re-sync of a complete chat inserts zero rows.
    if ((await storedMessageCount(channel.id, phone)) > 0) {
      return { messages: 0, status: "synced", reason: null };
    }

    if (reportedTotal > 0) {
      return {
        messages: 0,
        status: "empty",
        reason: "No displayable messages were found (only edits or system notices).",
      };
    }

    if (contact?.lastMessageAt) {
      console.warn(
        `[InboxSync] ${phone} (channel ${channel.id}): no cached history although the chat has activity ` +
          `(${new Date(contact.lastMessageAt).toISOString()}); the provider has no cached history for it`
      );
    }

    return {
      messages: 0,
      status: "empty",
      reason: "No messages were found for this chat.",
    };
  }

  // Steady-state: forward walk for messages newer than the newest we store.
  const [newest] = await db
    .select({ newestAt: max(chatMessages.createdAt) })
    .from(chatMessages)
    .where(and(eq(chatMessages.channelId, channel.id), eq(chatMessages.contactPhone, phone)));

  const nowSeconds = Math.floor(Date.now() / 1000);
  const newestSeconds = toUnixSeconds(newest?.newestAt);
  const timeFrom =
    newestSeconds !== null
      ? Math.max(newestSeconds - SYNC_OVERLAP_SECONDS, 0)
      : nowSeconds - FIRST_SYNC_LOOKBACK_SECONDS;

  let inserted = 0;
  let sawInbound = false;
  const chatIds =
    contact?.isGroup === true || isGroupChatPhone(phone)
      ? [`${phone}@g.us`]
      : inboxMessageChatIds(phone, contact?.whapiLid);
  for (const chatId of chatIds) {
    for (
      let offset = 0;
      offset < MAX_HISTORY_PAGES * MESSAGES_PER_CHAT;
      offset += MESSAGES_PER_CHAT
    ) {
      const { messages } = await listWhapiChatMessages(token, chatId, {
        count: MESSAGES_PER_CHAT,
        offset,
        timeFrom,
      });
      if (messages.length === 0) break;
      const upserted = await upsertChatMessages(channel, phone, messages);
      inserted += upserted.inserted;
      if (upserted.inbound) sawInbound = true;
      if (messages.length < MESSAGES_PER_CHAT) break;
    }
  }

  // The webhook is primary, but this covers a reply that arrived while it was
  // down or retrying: a newly stored inbound message reopens a resolved chat.
  if (sawInbound) {
    await reopenResolvedChat(channel.id, phone);
  }

  return {
    messages: inserted,
    // Steady-state runs only happen for a chat that was already walked to the
    // end, so a quiet run is still a healthy one — never report it as empty.
    status: "synced",
    reason: null,
  };
}

/** Sync a single chat's history (used by the "Load More" button). */
export async function syncChatHistory(
  channel: Channel,
  phone: string,
  options: { full?: boolean } = {}
): Promise<ChatSyncOutcome & { channelId: number }> {
  const outcome = await syncChatMessages(channel, phone, options);
  return { channelId: channel.id, ...outcome };
}

/**
 * Refresh one channel: chat list first (so new contacts appear), then the most
 * recently active conversations.
 */
export async function syncChannelHistory(
  channel: Channel,
  options: { full?: boolean } = {}
): Promise<InboxSyncResult> {
  const result: InboxSyncResult = {
    channelId: channel.id,
    chats: 0,
    messages: 0,
    errors: 0,
    empty: 0,
  };

  // A suspended account is not synced at all: no provider calls, no rows, no
  // webhook re-registration. Same reasoning as the Inbox plan gate below, but
  // the account status wins — a suspended tenant does not get to keep pulling
  // history just because its plan includes the Inbox.
  if (await isTenantBlocked(channel.userId)) {
    console.log(
      `[InboxSync] Skipped channel ${channel.id} (${channel.label}): the account is suspended.`
    );
    return result;
  }

  // The Inbox is a plan-gated feature: a channel whose owner has no Inbox
  // access must not be synced at all. Returning before `ensureWhapiInboxWebhook`
  // is deliberate — the whole point is to stop calling the provider, not just
  // to stop writing rows.
  if (!(await resolveInboxAccess(channel.userId))) {
    console.log(
      `[InboxSync] Skipped channel ${channel.id} (${channel.label}): the plan does not include the Inbox.`
    );
    return result;
  }

  // Live delivery depends on the provider calling `/webhooks/whapi`. Re-assert
  // it every cycle: a fresh channel starts with no hooks, and a reconnect can
  // clear them, which would otherwise hide new messages until a manual sync.
  if (channel.whapiChannelToken) {
    const hook = await ensureWhapiInboxWebhook(channel.whapiChannelToken);
    if (hook.changed) {
      console.log(`[InboxSync] Re-registered live message webhook for channel ${channel.id}`);
    } else if (!hook.ok) {
      console.warn(`[InboxSync] Could not verify the live message webhook for channel ${channel.id}`);
    }
  }

  try {
    result.chats = await syncChannelChats(channel);
  } catch (error: any) {
    result.errors += 1;
    console.warn(
      `[InboxSync] Chat list failed for channel ${channel.id}:`,
      error?.message || error
    );
  }

  const contacts = await db
    .select({ contactPhone: chatContacts.contactPhone })
    .from(chatContacts)
    .where(eq(chatContacts.channelId, channel.id))
    // Never-synced chats first (a 92-chat channel must not starve chats 31+),
    // then the longest-waiting ones, so every chat gets a turn.
    .orderBy(
      sql`${chatContacts.historySyncedAt} ASC NULLS FIRST`,
      desc(sql`COALESCE(${chatContacts.lastMessageAt}, ${chatContacts.createdAt})`)
    )
    .limit(CHATS_PER_RUN);

  for (const contact of contacts) {
    try {
      const outcome = await syncChatMessages(channel, contact.contactPhone, options);
      result.messages += outcome.messages;
      if (outcome.status === "empty") result.empty += 1;
      if (outcome.status === "lid-unresolved") {
        result.errors += 1;
        console.warn(
          `[InboxSync] ${contact.contactPhone} (channel ${channel.id}): ${outcome.reason}`
        );
      }
    } catch (error: any) {
      result.errors += 1;
      console.warn(
        `[InboxSync] History failed for ${contact.contactPhone} (channel ${channel.id}):`,
        error?.message || error
      );
    }
  }

  // Lazily top up About/avatar for a few stale contacts (24h TTL). Failures are
  // expected while the WHAPI trial quota is exhausted and are not errors.
  const staleSince = new Date(Date.now() - PROFILE_TTL_MS);
  const staleContacts = await db
    .select({ contactPhone: chatContacts.contactPhone })
    .from(chatContacts)
    .where(
      and(
        eq(chatContacts.channelId, channel.id),
        or(
          isNull(chatContacts.profileFetchedAt),
          lt(chatContacts.profileFetchedAt, staleSince)
        )
      )
    )
    .orderBy(desc(sql`COALESCE(${chatContacts.lastMessageAt}, ${chatContacts.createdAt})`))
    .limit(PROFILES_PER_RUN);

  for (const contact of staleContacts) {
    try {
      await refreshContactProfile(channel, contact.contactPhone);
    } catch (error: any) {
      result.errors += 1;
      console.warn(
        `[InboxSync] Profile failed for ${contact.contactPhone} (channel ${channel.id}):`,
        error?.message || error
      );
    }
  }

  return result;
}

/**
 * Full-channel sync job.
 *
 * The manual "Sync" button used to call `syncChannelHistory`, which is capped at
 * `CHATS_PER_RUN` so the periodic job stays cheap — on a 92-chat channel that
 * silently left most chats untouched. A full sync instead walks every chat and
 * reports progress, so the UI can show "Syncing X of N chats…" and the reason
 * for any chat that comes back empty.
 */
export interface InboxSyncFailure {
  phone: string;
  name: string | null;
  reason: string;
}

export interface InboxSyncJob {
  id: string;
  userId: number;
  channelId: number;
  channelLabel: string;
  status: "running" | "done" | "error";
  total: number;
  done: number;
  messages: number;
  chatsWithHistory: number;
  emptyChats: number;
  /**
   * Empty chats that still show recent activity — the provider has no cached
   * history for them. The UI uses this to explain why, without suggesting a
   * reconnect when full history is already enabled.
   */
  missingHistory: number;
  /**
   * Provider-side `full_history` setting at the time the job started.
   * `null` means the gateway did not answer.
   */
  fullHistory: boolean | null;
  errors: number;
  currentPhone: string | null;
  failures: InboxSyncFailure[];
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}

const SYNC_JOB_TTL_MS = 60 * 60 * 1000;
const syncJobs = new Map<string, InboxSyncJob>();
const channelSyncJobs = new Map<number, string>();

function pruneSyncJobs(): void {
  const cutoff = Date.now() - SYNC_JOB_TTL_MS;
  for (const [id, job] of Array.from(syncJobs.entries())) {
    if (job.status === "running") continue;
    if (new Date(job.startedAt).getTime() >= cutoff) continue;
    syncJobs.delete(id);
    if (channelSyncJobs.get(job.channelId) === id) channelSyncJobs.delete(job.channelId);
  }
}

/** Look up a running or recent full sync job (used by the progress poller). */
export function getInboxSyncJob(jobId: string): InboxSyncJob | null {
  return syncJobs.get(jobId) ?? null;
}

interface FullSyncContact {
  contactPhone: string;
  contactName: string | null;
  hasMessages: boolean;
  lastMessageAt: Date | null;
}

async function runFullChannelSync(
  job: InboxSyncJob,
  channel: Channel,
  contacts: FullSyncContact[]
): Promise<void> {
  const started = Date.now();
  let missingCachedHistory = 0;

  try {
    for (const contact of contacts) {
      job.currentPhone = contact.contactPhone;
      try {
        // A full sync re-walks every chat: it is the explicit "fix everything"
        // action, and the walk is cheap for chats that are already complete.
        const outcome = await syncChatMessages(channel, contact.contactPhone, { full: true });
        job.messages += outcome.messages;

        if (outcome.messages > 0 || contact.hasMessages) {
          job.chatsWithHistory += 1;
        }

        if (outcome.status === "empty") {
          job.emptyChats += 1;
          if (contact.lastMessageAt) missingCachedHistory += 1;
          // Only surface chats the user sees as empty; a chat that already has
          // stored history is not a failure.
          if (!contact.hasMessages) {
            job.failures.push({
              phone: contact.contactPhone,
              name: contact.contactName,
              reason: outcome.reason ?? "No messages were found for this chat.",
            });
          }
        } else if (outcome.status === "lid-unresolved") {
          job.errors += 1;
          job.failures.push({
            phone: contact.contactPhone,
            name: contact.contactName,
            reason: outcome.reason ?? "Could not resolve this contact with the provider.",
          });
          console.warn(
            `[InboxSync] Full sync: ${contact.contactPhone} (channel ${channel.id}) — ${outcome.reason}`
          );
        }
      } catch (error: any) {
        job.errors += 1;
        const reason = neutralSyncError(error?.message || error);
        job.failures.push({ phone: contact.contactPhone, name: contact.contactName, reason });
        console.warn(
          `[InboxSync] Full sync failed for ${contact.contactPhone} (channel ${channel.id}): ${reason}`
        );
      } finally {
        job.done += 1;
      }
    }
    job.status = "done";
  } catch (error: any) {
    job.status = "error";
    job.error = neutralSyncError(error?.message || error);
    console.warn(
      `[InboxSync] Full sync crashed for channel ${channel.id}:`,
      error?.message || error
    );
  } finally {
    job.currentPhone = null;
    job.missingHistory = missingCachedHistory;
    job.finishedAt = new Date().toISOString();
    const seconds = Math.round((Date.now() - started) / 1000);
    console.log(
      `[InboxSync] Full sync channel ${channel.id} (${channel.label}): ` +
        `${job.done}/${job.total} chats, ${job.messages} new messages, ` +
        `${job.chatsWithHistory} with history, ${job.emptyChats} empty, ` +
        `${job.errors} errors (${seconds}s)`
    );
    if (missingCachedHistory > 0) {
      console.log(
        job.fullHistory === true
          ? `[InboxSync] Channel ${channel.id}: ${missingCachedHistory} empty chats have no cached history ` +
              `(full_history is on; the provider did not cache these before it was enabled)`
          : `[InboxSync] Channel ${channel.id}: ${missingCachedHistory} empty chats show recent activity — ` +
              `enable full_history and reconnect the channel to backfill older messages`
      );
    }
    if (job.failures.length > 0) {
      console.log(
        `[InboxSync] Channel ${channel.id} chats without history: ` +
          job.failures.map((f) => `${f.phone} (${f.reason})`).join("; ")
      );
    }
    pruneSyncJobs();
  }
}

/**
 * Start a full-channel sync. Returns immediately with the job state; the work
 * continues in the background and is polled via `getInboxSyncJob`.
 *
 * If a job is already running for this channel, that job is returned instead of
 * starting a second one, so a double click cannot hammer WHAPI.
 */
export async function startFullChannelSync(channel: Channel): Promise<InboxSyncJob> {
  const runningId = channelSyncJobs.get(channel.id);
  if (runningId) {
    const running = syncJobs.get(runningId);
    if (running && running.status === "running") return running;
  }

  // A manual full sync is the explicit "fix everything" action, so re-import
  // the WhatsApp address book first: contacts missing from the channel are
  // restored and edited names/LIDs flow into the chat list below, without a
  // reconnect. Best-effort — a failed/slow sync must not abort the history walk.
  if (channel.whapiChannelToken) {
    const contactsSync = await syncWhapiContacts(channel.whapiChannelToken);
    if (contactsSync.ok) {
      console.log(
        `[InboxSync] Contact sync for channel ${channel.id}: ` +
          `${contactsSync.received} received, ${contactsSync.created} created, ` +
          `${contactsSync.updated} updated, ${contactsSync.skipped} skipped`
      );
    }
  }

  // Refresh the chat list first so newly active chats are included and `total`
  // is accurate. A failure here must not abort the message walk.
  let chatListError: string | null = null;
  try {
    await syncChannelChats(channel);
  } catch (error: any) {
    chatListError = error?.message || String(error);
    console.warn(
      `[InboxSync] Full sync chat list failed for channel ${channel.id}: ${chatListError}`
    );
  }

  const contacts = await db
    .select({
      contactPhone: chatContacts.contactPhone,
      contactName: chatContacts.contactName,
      lastMessageAt: chatContacts.lastMessageAt,
    })
    .from(chatContacts)
    .where(eq(chatContacts.channelId, channel.id))
    .orderBy(desc(sql`COALESCE(${chatContacts.lastMessageAt}, ${chatContacts.createdAt})`));

  // Which chats already have stored history. A grouped query is clearer (and
  // safer) than a correlated EXISTS inside a Drizzle `sql` fragment.
  const messageCounts = await db
    .select({
      contactPhone: chatMessages.contactPhone,
      count: sql<number>`count(*)::int`,
    })
    .from(chatMessages)
    .where(eq(chatMessages.channelId, channel.id))
    .groupBy(chatMessages.contactPhone);
  const chatsWithMessages = new Set(
    messageCounts.filter((row) => (row.count ?? 0) > 0).map((row) => row.contactPhone)
  );

  // A chat-list failure only matters when it leaves nothing to walk. On a
  // populated channel the stored chat list is still valid, and the provider
  // occasionally answers a transient "Channel not found" — reporting that as a
  // failed chat would alarm the user for no reason.
  const chatListFailure =
    chatListError && contacts.length === 0
      ? {
          phone: "",
          name: null,
          reason: `Could not refresh the chat list: ${neutralSyncError(chatListError)}`,
        }
      : null;

  // Whether the provider is already caching full history. The UI uses this to
  // avoid telling the user to reconnect when they just did.
  const settings = await getWhapiChannelSettings(channel.whapiChannelToken!);
  const fullHistory =
    typeof settings?.full_history === "boolean" ? settings.full_history : null;

  const job: InboxSyncJob = {
    id: randomUUID(),
    userId: channel.userId,
    channelId: channel.id,
    channelLabel: channel.label,
    status: "running",
    total: contacts.length,
    done: 0,
    messages: 0,
    chatsWithHistory: 0,
    emptyChats: 0,
    missingHistory: 0,
    fullHistory,
    errors: chatListFailure ? 1 : 0,
    currentPhone: null,
    failures: chatListFailure ? [chatListFailure] : [],
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  };

  const syncContacts: FullSyncContact[] = contacts.map((contact) => ({
    contactPhone: contact.contactPhone,
    contactName: contact.contactName,
    hasMessages: chatsWithMessages.has(contact.contactPhone),
    lastMessageAt: contact.lastMessageAt,
  }));

  syncJobs.set(job.id, job);
  channelSyncJobs.set(channel.id, job.id);
  console.log(
    `[InboxSync] Full sync started for channel ${channel.id} (${channel.label}): ${job.total} chats`
  );

  void runFullChannelSync(job, channel, syncContacts).catch((error: any) => {
    console.warn(`[InboxSync] Full sync job crashed:`, error?.message || error);
  });

  return job;
}

async function activeWhapiChannels(): Promise<Channel[]> {
  return db
    .select()
    .from(channels)
    .where(
      and(
        eq(channels.provider, "whapi"),
        eq(channels.status, "ACTIVE"),
        isNotNull(channels.whapiChannelId),
        isNotNull(channels.whapiChannelToken)
      )
    );
}

let syncTimer: NodeJS.Timeout | null = null;
let syncInFlight = false;

async function runSyncCycle(): Promise<void> {
  if (syncInFlight) return;
  syncInFlight = true;

  try {
    const active = await activeWhapiChannels();
    for (const channel of active) {
      try {
        const result = await syncChannelHistory(channel);
        if (result.chats > 0 || result.messages > 0 || result.errors > 0) {
          console.log(
            `[InboxSync] channel ${channel.id} (${channel.label}): ` +
              `${result.chats} chats, ${result.messages} new messages, ${result.errors} errors`
          );
        }
      } catch (error: any) {
        console.warn(`[InboxSync] channel ${channel.id} failed:`, error?.message || error);
      }
    }
  } catch (error: any) {
    console.warn("[InboxSync] Cycle failed:", error?.message || error);
  } finally {
    syncInFlight = false;
  }
}

/** Boot the periodic sync (idempotent). */
export function startInboxSyncJob(): void {
  if (syncTimer) return;

  const bootTimer = setTimeout(() => {
    void runSyncCycle();
  }, SYNC_START_DELAY_MS);
  bootTimer.unref?.();

  syncTimer = setInterval(() => {
    void runSyncCycle();
  }, SYNC_INTERVAL_MS);
  syncTimer.unref?.();

  console.log(
    `[InboxSync] started (first run in ${SYNC_START_DELAY_MS / 1000}s, every ${SYNC_INTERVAL_MS / 60000}min)`
  );
}

export function stopInboxSyncJob(): void {
  if (!syncTimer) return;
  clearInterval(syncTimer);
  syncTimer = null;
}
