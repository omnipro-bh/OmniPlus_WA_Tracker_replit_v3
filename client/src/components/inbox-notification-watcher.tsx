import { useEffect, useRef } from "react";
import { useInboxActivityFeed } from "@/hooks/use-inbox-activity";
import { useInboxPresence } from "@/lib/inbox-presence";
import { useAuth } from "@/lib/auth-context";
import { useToast } from "@/hooks/use-toast";
import { syncPushSubscription } from "@/lib/push";

/** Enough memory to survive clock skew/overlapping polls, small enough to be free. */
const SEEN_MESSAGE_LIMIT = 250;

const seenMessageIds = new Set<number>();

function rememberMessage(id: number): boolean {
  if (seenMessageIds.has(id)) return false;
  seenMessageIds.add(id);
  if (seenMessageIds.size > SEEN_MESSAGE_LIMIT) {
    const oldest = seenMessageIds.values().next().value;
    if (oldest !== undefined) seenMessageIds.delete(oldest);
  }
  return true;
}

function displayName(message: { contactName: string | null; contactPhone: string; isGroup: boolean }): string {
  const name = message.contactName?.trim();
  if (name) return name;
  return message.isGroup ? "Group" : `+${message.contactPhone}`;
}

/**
 * Turns the activity feed into user-facing notifications.
 *
 * Rules:
 * - never notify for the conversation that is currently open on screen;
 * - nothing while the message's chat is muted;
 * - toast at the bottom-right, plus a native notification when the browser
 *   already granted permission (we never prompt from here).
 */
export function InboxNotificationWatcher() {
  const { data } = useInboxActivityFeed();
  const { activeChat } = useInboxPresence();
  const { isAuthenticated, user } = useAuth();
  const { toast } = useToast();

  // Claim an existing browser push subscription for the signed-in identity
  // (once per tab/user). This migrates subscriptions previously stored under
  // the tenant owner id so channel-scoped targeting can distinguish agents.
  useEffect(() => {
    if (!isAuthenticated || !user?.id) return;
    const key = "omniplus:push-synced-user";
    try {
      if (sessionStorage.getItem(key) === String(user.id)) return;
    } catch {
      // sessionStorage unavailable; still sync once below.
    }
    void syncPushSubscription().then((ok) => {
      if (!ok) return;
      try {
        sessionStorage.setItem(key, String(user.id));
      } catch {
        // Ignore storage failures; re-syncing on reload is harmless.
      }
    });
  }, [isAuthenticated, user?.id]);

  // Capture the app's base <title> once, at first render, before any route can
  // change it — so the unread prefix can be cleanly added and removed.
  const baseTitleRef = useRef(document.title);

  // Tab title badge: "(3) OmniPlus…" while there are unread messages, the
  // original title otherwise. This is how agents on other tabs notice replies.
  useEffect(() => {
    const unread = isAuthenticated ? (data?.unreadTotal ?? 0) : 0;
    document.title =
      unread > 0 ? `(${unread}) ${baseTitleRef.current}` : baseTitleRef.current;
  }, [data?.unreadTotal, isAuthenticated]);

  // Keep the latest open chat in a ref so the effect does not need to re-run
  // (and re-scan the last poll) every time the agent clicks another thread.
  const activeChatRef = useRef(activeChat);
  activeChatRef.current = activeChat;

  useEffect(() => {
    const messages = data?.messages;
    if (!messages || messages.length === 0) return;

    const now = Date.now();
    for (const message of messages) {
      if (!rememberMessage(message.id)) continue;

      if (message.mutedUntil) {
        const mutedUntil = new Date(message.mutedUntil).getTime();
        if (Number.isFinite(mutedUntil) && mutedUntil > now) continue;
      }

      const current = activeChatRef.current;
      const viewingThisChat =
        document.visibilityState === "visible" &&
        current !== null &&
        current.channelId === message.channelId &&
        current.phone === message.contactPhone;
      if (viewingThisChat) continue;

      const name = displayName(message);

      toast({
        title: `New message from ${name}`,
        description: message.content?.trim()
          ? message.content.trim().slice(0, 160)
          : undefined,
      });

      if (typeof Notification !== "undefined" && Notification.permission === "granted") {
        try {
          const notification = new Notification(`New message from ${name}`, {
            body: message.content?.trim() ? message.content.trim().slice(0, 180) : undefined,
            tag: `inbox-${message.channelId}-${message.contactPhone}`,
          });
          notification.onclick = () => {
            window.focus();
            notification.close();
          };
        } catch {
          // Some browsers refuse the constructor outside a service worker.
        }
      }
    }
  }, [data, toast]);

  return null;
}
