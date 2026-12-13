import { eq } from "drizzle-orm";
import { db } from "./db";
import { chatMessages } from "@shared/schema";

/**
 * Short-lived marker that identifies outbound messages authored by the chatbot.
 *
 * Bot sends go through the same provider call as human replies, and the only
 * row that lands in `chat_messages` is the `from_me` echo — it carries no local
 * authorship. We mark the provider message id at send time, then the inbox
 * ingest path tags the matching row `sender = 'bot'`. Human/template sends are
 * left untagged and default to `sender = 'agent'`.
 *
 * The marker lives in memory (the app is a single process) and expires after
 * 15 minutes, which is far longer than the echo round-trip.
 */

const TTL_MS = 15 * 60 * 1000;
const MAX_MARKERS = 5000;

const markers = new Map<string, number>();

/** Extract the provider message id from a send response. */
export function providerMessageIdOf(result: any): string | null {
  const id = result?.id ?? result?.message?.id ?? result?.messages?.[0]?.id ?? null;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

function prune(now: number): void {
  markers.forEach((expiry, id) => {
    if (expiry <= now) markers.delete(id);
  });
}

/** Mark a provider message id as bot-authored. */
export function markBotMessage(providerMessageId: string | null | undefined): void {
  const id = String(providerMessageId ?? "").trim();
  if (!id) return;
  const now = Date.now();
  if (markers.size >= MAX_MARKERS) prune(now);
  markers.set(id, now + TTL_MS);
}

/**
 * Mark a send response as bot-authored and, when the echo row already exists,
 * flip it immediately so the Inbox filter is correct without waiting.
 */
export function markBotSend(result: any): void {
  const id = providerMessageIdOf(result);
  if (!id) return;
  markBotMessage(id);
  // Best effort: the echo may or may not have landed yet. If it has, tag it now.
  void db
    .update(chatMessages)
    .set({ sender: "bot", updatedAt: new Date() })
    .where(eq(chatMessages.providerMessageId, id))
    .catch(() => {});
}

/** Was this provider message id sent by the chatbot? */
export function isBotMessage(providerMessageId: string | null | undefined): boolean {
  const id = String(providerMessageId ?? "").trim();
  if (!id) return false;
  const expiry = markers.get(id);
  if (!expiry) return false;
  if (expiry <= Date.now()) {
    markers.delete(id);
    return false;
  }
  return true;
}

/** Test helper: drop every marker. */
export function clearBotMarkers(): void {
  markers.clear();
}
