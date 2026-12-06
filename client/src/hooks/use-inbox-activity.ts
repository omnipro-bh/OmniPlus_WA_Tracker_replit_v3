import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth-context";

/**
 * One poller for the whole app: the sidebar badge and the toast watcher read
 * the same cached response, so opening the Inbox does not double the traffic.
 *
 * The cursor lives at module scope on purpose. React Query keys must stay
 * stable for the cache to be shared, so the moving cursor is passed out of
 * band. A full page reload drops it, and the server then seeds a fresh cursor:
 * messages that arrived while the tab was closed never produce a toast storm.
 */
export const INBOX_ACTIVITY_QUERY_KEY = ["/api/inbox/activity"] as const;

export const INBOX_ACTIVITY_POLL_MS = 4000;

export type InboxActivityMessage = {
  id: number;
  channelId: number;
  contactPhone: string;
  contactName: string | null;
  isGroup: boolean;
  mutedUntil: string | null;
  content: string;
  createdAt: string;
};

export type InboxActivity = {
  unreadTotal: number;
  cursor: string;
  messages: InboxActivityMessage[];
};

let activityCursor: string | null = null;
let activityCursorUserId: number | null = null;

async function fetchInboxActivity(userId: number | null): Promise<InboxActivity> {
  // A different signed-in user (account switch without a reload) must start
  // from a fresh cursor, not the previous session's window.
  if (userId !== activityCursorUserId) {
    activityCursor = null;
    activityCursorUserId = userId;
  }

  const url = activityCursor
    ? `/api/inbox/activity?cursor=${encodeURIComponent(activityCursor)}`
    : "/api/inbox/activity";
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) {
    throw new Error(`Inbox activity failed (${res.status})`);
  }
  const data = (await res.json()) as InboxActivity;
  if (data?.cursor) activityCursor = data.cursor;
  return data;
}

/** Drives the polling. Mounted once, at the app root. */
export function useInboxActivityFeed() {
  const { isAuthenticated, user } = useAuth();
  const userId = user?.id ?? null;

  // Logging out drops the cursor, so signing back in seeds "now" instead of
  // replaying everything that arrived while signed out.
  useEffect(() => {
    if (isAuthenticated) return;
    activityCursor = null;
    activityCursorUserId = null;
  }, [isAuthenticated]);

  return useQuery<InboxActivity>({
    queryKey: INBOX_ACTIVITY_QUERY_KEY,
    queryFn: () => fetchInboxActivity(userId),
    enabled: isAuthenticated,
    refetchInterval: isAuthenticated ? INBOX_ACTIVITY_POLL_MS : false,
    // Keep notifying while the tab is in the background.
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/**
 * Cache-only observer for the sidebar badge. It never fetches on its own; if
 * the feed has not answered yet it simply shows nothing.
 */
export function useInboxUnreadTotal(): number {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const { data } = useQuery<InboxActivity>({
    queryKey: INBOX_ACTIVITY_QUERY_KEY,
    queryFn: () => fetchInboxActivity(userId),
    enabled: false,
    staleTime: Infinity,
  });
  return data?.unreadTotal ?? 0;
}
