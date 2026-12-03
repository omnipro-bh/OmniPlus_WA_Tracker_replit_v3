import { and, desc, eq, isNotNull, isNull, lt, max, or, sql } from "drizzle-orm";
import { db } from "./db";
import { channels, chatContacts, chatMessages } from "@shared/schema";
import type { Channel, InsertChatMessage } from "@shared/schema";
import { getWhapiContactProfile, listWhapiChatMessages, listWhapiChats, listWhapiContacts } from "./whapi";
import {
  extractInboxContent,
  extractInboxPayload,
  inboxMessageChatIds,
  inboxTimestampDate,
  normalizeInboxPhone,
  secondsToIso,
  type WhapiInboxMessage,
} from "./inbox-helpers";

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
  for (const contact of whapiContacts) {
    const phone = normalizeInboxPhone(contact.id);
    if (phone && contact.lid) lidByPhone.set(phone, contact.lid);
  }
  const now = new Date();

  const rows = chats.flatMap((chat: any) => {
    const phone = normalizeInboxPhone(chat?.id);
    if (!phone) return [];
    return [
      {
        userId: channel.userId,
        channelId: channel.id,
        provider: "whapi" as const,
        contactPhone: phone,
        contactName: typeof chat?.name === "string" && chat.name.trim() ? chat.name.trim() : null,
        whapiLid: lidByPhone.get(phone) ?? null,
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

  return rows.length;
}

/**
 * Refresh one contact's public WhatsApp profile (avatar + About), obeying the
 * 24h TTL unless `force` is passed (the profile panel's refresh button).
 *
 * A failed lookup still stamps `profile_fetched_at`: WHAPI answers 402 when the
 * trial quota is exhausted, and retrying on every sync would burn whatever is
 * left. Returns true only when the gateway actually returned a profile.
 */
export async function refreshContactProfile(
  channel: Channel,
  phone: string,
  options: { force?: boolean } = {}
): Promise<boolean> {
  const token = channel.whapiChannelToken;
  if (!token) return false;

  const [contact] = await db
    .select({
      profileFetchedAt: chatContacts.profileFetchedAt,
      about: chatContacts.about,
      profilePicUrl: chatContacts.profilePicUrl,
    })
    .from(chatContacts)
    .where(and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone)))
    .limit(1);

  if (!contact) return false;
  if (
    !options.force &&
    contact.profileFetchedAt &&
    Date.now() - new Date(contact.profileFetchedAt).getTime() < PROFILE_TTL_MS
  ) {
    return false;
  }

  const profile = await getWhapiContactProfile(token, `${phone}@s.whatsapp.net`);
  const now = new Date();

  await db
    .update(chatContacts)
    .set({
      profileFetchedAt: now,
      about: profile?.about ?? contact.about ?? null,
      profilePicUrl: profile?.profilePicUrl ?? contact.profilePicUrl ?? null,
      contactName: sql`COALESCE(${chatContacts.contactName}, ${profile?.name ?? null})`,
      updatedAt: now,
    })
    .where(and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone)));

  return profile != null;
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
): Promise<number> {
  const readAt = new Date();
  const rows = messages.flatMap((message: any) => {
    const row = buildChatMessageRow(channel, phone, message, { readAt });
    return row ? [row] : [];
  });
  if (rows.length === 0) return 0;

  const inserted = await db
    .insert(chatMessages)
    .values(rows)
    .onConflictDoNothing({
      target: [chatMessages.channelId, chatMessages.providerMessageId],
    })
    .returning({ id: chatMessages.id });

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

  return inserted.length;
}

function toUnixSeconds(value: unknown): number | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value as any);
  const seconds = Math.floor(date.getTime() / 1000);
  return Number.isFinite(seconds) ? seconds : null;
}

/**
 * Sync one chat.
 *
 * Full backfill (first run for a chat, or the manual "Sync"/"Load More") pages
 * `/messages/list` by `offset` until `offset >= total`, then stamps
 * `history_synced_at`. Steady-state only pulls messages newer than our newest
 * (`time_from`), keeping the periodic job cheap so it doesn't exhaust WHAPI's
 * trial-plan limits.
 */
async function syncChatMessages(
  channel: Channel,
  phone: string,
  options: { full?: boolean } = {}
): Promise<number> {
  const token = channel.whapiChannelToken;
  if (!token) return 0;

  const [contact] = await db
    .select({ historySyncedAt: chatContacts.historySyncedAt, whapiLid: chatContacts.whapiLid })
    .from(chatContacts)
    .where(and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone)))
    .limit(1);

  const needsBackfill = options.full === true || contact?.historySyncedAt == null;

  // A LID-migrated chat answers `total: 0` on its phone JID; the history lives
  // under `<lid>@lid`. Ask both ids and store everything under the phone, which
  // is how the rest of the inbox identifies the conversation.
  const chatIds = inboxMessageChatIds(phone, contact?.whapiLid);

  if (needsBackfill) {
    let inserted = 0;

    for (const chatId of chatIds) {
      let offset = 0;
      let total = Infinity;

      while (offset < total && offset < MAX_HISTORY_PAGES * MESSAGES_PER_CHAT) {
        const { messages, total: reportedTotal } = await listWhapiChatMessages(token, chatId, {
          count: MESSAGES_PER_CHAT,
          offset,
        });
        if (offset === 0) total = reportedTotal > 0 ? reportedTotal : total;
        if (messages.length === 0) break;
        inserted += await upsertChatMessages(channel, phone, messages);
        offset += messages.length;
        if (messages.length < MESSAGES_PER_CHAT) break;
      }
    }

    // Stamp only after a successful walk. A thrown request keeps the contact
    // unstamped so the next run retries; an empty chat is stamped so we do not
    // pay for it on every run.
    await db
      .update(chatContacts)
      .set({ historySyncedAt: new Date() })
      .where(and(eq(chatContacts.channelId, channel.id), eq(chatContacts.contactPhone, phone)));

    return inserted;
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
      inserted += await upsertChatMessages(channel, phone, messages);
      if (messages.length < MESSAGES_PER_CHAT) break;
    }
  }

  return inserted;
}

/** Sync a single chat's history (used by the "Load More" button). */
export async function syncChatHistory(
  channel: Channel,
  phone: string,
  options: { full?: boolean } = {}
): Promise<{ channelId: number; messages: number }> {
  const messages = await syncChatMessages(channel, phone, options);
  return { channelId: channel.id, messages };
}

/**
 * Refresh one channel: chat list first (so new contacts appear), then the most
 * recently active conversations.
 */
export async function syncChannelHistory(
  channel: Channel,
  options: { full?: boolean } = {}
): Promise<InboxSyncResult> {
  const result: InboxSyncResult = { channelId: channel.id, chats: 0, messages: 0, errors: 0 };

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
      result.messages += await syncChatMessages(channel, contact.contactPhone, options);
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
