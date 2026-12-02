import { and, desc, eq, isNotNull, max, min, sql } from "drizzle-orm";
import { db } from "./db";
import { channels, chatContacts, chatMessages } from "@shared/schema";
import type { Channel, InsertChatMessage } from "@shared/schema";
import { listWhapiChatMessages, listWhapiChats } from "./whapi";
import {
  extractInboxContent,
  inboxTimestampDate,
  normalizeInboxPhone,
  secondsToIso,
  type WhapiInboxMessage,
} from "./inbox-helpers";

/**
 * WHAPI history sync.
 *
 * The webhook only carries messages that arrive while it is registered, and
 * WHAPI's read endpoints serve a cached history. This job walks both forward:
 * `/chats` refreshes the contact list, and `/messages/list/{chatId}` is queried
 * with `time_from` anchored to the newest message we already store, so each run
 * fetches only what is new instead of re-reading the same page.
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
// Hard safety cap: never walk more than this many pages (10k messages) per chat
// per phase. Real conversations finish well before this.
const MAX_HISTORY_PAGES = 100;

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
    status: fromMe ? String(message?.status ?? "").slice(0, 20) || null : null,
    readAt: options.readAt ?? null,
    createdAt: inboxTimestampDate(message?.timestamp),
  };
}

/** Upsert the channel's chat list into `chat_contacts`. */
async function syncChannelChats(channel: Channel): Promise<number> {
  const token = channel.whapiChannelToken;
  if (!token) return 0;

  const chats = await listWhapiChats(token, CHAT_PAGE_SIZE);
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
        // GREATEST returns NULL if either side is NULL, so COALESCE each side to
        // the other first — keeps the newest non-NULL timestamp in every case.
        lastMessageAt: sql`GREATEST(COALESCE(${chatContacts.lastMessageAt}, excluded.last_message_at), COALESCE(excluded.last_message_at, ${chatContacts.lastMessageAt}))`,
        lastSyncedAt: now,
        updatedAt: now,
      },
    });

  return rows.length;
}

function toUnixSeconds(value: unknown): number | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value as any);
  const seconds = Math.floor(date.getTime() / 1000);
  return Number.isFinite(seconds) ? seconds : null;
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

  // Backfill media/caption for rows that already existed but were stored before
  // the media columns landed. COALESCE never overwrites non-null data.
  const mediaRows = rows.filter(
    (row) => row.mediaId || row.mediaUrl || row.caption || row.mediaMimeType || row.mediaFileName
  );
  if (mediaRows.length > 0) {
    await db
      .insert(chatMessages)
      .values(mediaRows)
      .onConflictDoUpdate({
        target: [chatMessages.channelId, chatMessages.providerMessageId],
        set: {
          mediaId: sql`COALESCE(${chatMessages.mediaId}, excluded.media_id)`,
          mediaUrl: sql`COALESCE(${chatMessages.mediaUrl}, excluded.media_url)`,
          mediaType: sql`COALESCE(${chatMessages.mediaType}, excluded.media_type)`,
          mediaMimeType: sql`COALESCE(${chatMessages.mediaMimeType}, excluded.media_mime_type)`,
          mediaFileName: sql`COALESCE(${chatMessages.mediaFileName}, excluded.media_file_name)`,
          caption: sql`COALESCE(${chatMessages.caption}, excluded.caption)`,
          updatedAt: new Date(),
        },
      });
  }

  return inserted.length;
}

/**
 * Sync one chat's full history.
 *
 * Two phases, both newest-first:
 *  1. Forward — messages newer than the newest we store (or the last 30 days on
 *     a first run), paged via `offset`.
 *  2. Backward — messages older than the oldest we store, paged via `time_to`
 *     until the page comes back short/empty (the beginning of the chat).
 *
 * Both phases re-read the same dedupe index, so repeats are cheap: once the
 * backfill has reached the beginning, the backward phase returns an empty page
 * immediately and the forward phase only pulls genuinely new messages.
 */
async function syncChatMessages(channel: Channel, phone: string): Promise<number> {
  const token = channel.whapiChannelToken;
  if (!token) return 0;

  const [bounds] = await db
    .select({ newestAt: max(chatMessages.createdAt), oldestAt: min(chatMessages.createdAt) })
    .from(chatMessages)
    .where(and(eq(chatMessages.channelId, channel.id), eq(chatMessages.contactPhone, phone)));

  const nowSeconds = Math.floor(Date.now() / 1000);
  const newestSeconds = toUnixSeconds(bounds?.newestAt);
  const oldestSeconds = toUnixSeconds(bounds?.oldestAt);

  let inserted = 0;

  // Phase 1 — forward (new messages).
  const forwardFrom =
    newestSeconds !== null
      ? Math.max(newestSeconds - SYNC_OVERLAP_SECONDS, 0)
      : nowSeconds - FIRST_SYNC_LOOKBACK_SECONDS;
  for (
    let offset = 0;
    offset < MAX_HISTORY_PAGES * MESSAGES_PER_CHAT;
    offset += MESSAGES_PER_CHAT
  ) {
    const page = await listWhapiChatMessages(token, `${phone}@s.whatsapp.net`, {
      count: MESSAGES_PER_CHAT,
      offset,
      timeFrom: forwardFrom,
    });
    if (page.length === 0) break;
    inserted += await upsertChatMessages(channel, phone, page);
    if (page.length < MESSAGES_PER_CHAT) break;
  }

  // Phase 2 — backward (older history), until the beginning of the chat.
  let backTo = oldestSeconds !== null ? oldestSeconds - 1 : forwardFrom - 1;
  for (let i = 0; i < MAX_HISTORY_PAGES; i++) {
    const page = await listWhapiChatMessages(token, `${phone}@s.whatsapp.net`, {
      count: MESSAGES_PER_CHAT,
      timeTo: backTo,
    });
    if (page.length === 0) break;
    inserted += await upsertChatMessages(channel, phone, page);

    const pageOldest = Math.min(
      ...page
        .map((message: any) => Number(message?.timestamp))
        .filter((value: number) => Number.isFinite(value) && value > 0)
    );
    if (!Number.isFinite(pageOldest) || pageOldest <= 0) break;
    backTo = pageOldest - 1;
    if (page.length < MESSAGES_PER_CHAT) break;
  }

  return inserted;
}

/** Sync a single chat's history (used by the "Load More" button). */
export async function syncChatHistory(
  channel: Channel,
  phone: string
): Promise<{ channelId: number; messages: number }> {
  const messages = await syncChatMessages(channel, phone);
  return { channelId: channel.id, messages };
}

/**
 * Refresh one channel: chat list first (so new contacts appear), then the most
 * recently active conversations.
 */
export async function syncChannelHistory(channel: Channel): Promise<InboxSyncResult> {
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
    .orderBy(desc(sql`COALESCE(${chatContacts.lastMessageAt}, ${chatContacts.createdAt})`))
    .limit(CHATS_PER_RUN);

  for (const contact of contacts) {
    try {
      result.messages += await syncChatMessages(channel, contact.contactPhone);
    } catch (error: any) {
      result.errors += 1;
      console.warn(
        `[InboxSync] History failed for ${contact.contactPhone} (channel ${channel.id}):`,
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
