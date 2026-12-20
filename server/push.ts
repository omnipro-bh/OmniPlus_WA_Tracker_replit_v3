/**
 * Web Push: store browser subscriptions and fan out notifications.
 *
 * The `web-push` package is imported lazily inside `sendNotification` so that a
 * missing install (e.g. a deploy that ran before the container's `npm install`)
 * degrades to a log line instead of crashing the server at boot. VAPID details
 * are set once on first use.
 */
import { eq, inArray, or } from "drizzle-orm";
import {
  pushSubscriptions,
  users,
  type PushSubscription,
  type PushSubscriptionKeys,
} from "@shared/schema";
import { db } from "./db";
import { selectPushRecipients } from "./push-recipients";

type WebPushLib = {
  setVapidDetails: (subject: string, publicKey: string, privateKey: string) => void;
  sendNotification: (
    subscription: unknown,
    payload?: string
  ) => Promise<{ statusCode: number }>;
};

let webpush: WebPushLib | null = null;
let vapidConfigured = false;

const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:notifications@omniplus-bh.com";

export function vapidPublicKey(): string | null {
  return process.env.VAPID_PUBLIC_KEY || null;
}

export function isPushConfigured(): boolean {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

async function getWebPush(): Promise<WebPushLib | null> {
  if (!isPushConfigured()) return null;
  if (webpush) return webpush;
  try {
    // web-push is ESM with named exports; the default interop differs across
    // bundlers, so treat the namespace loosely.
    const mod: any = await import("web-push");
    webpush = (mod.default ?? mod) as WebPushLib;
    return webpush;
  } catch (error: any) {
    console.error("[Push] web-push is not installed:", error?.message || error);
    return null;
  }
}

/** Store (or re-point) a device subscription for the signed-in identity. */
export async function saveSubscription(
  subscriberUserId: number,
  endpoint: string,
  keys: PushSubscriptionKeys,
  userAgent?: string | null
): Promise<void> {
  await db
    .insert(pushSubscriptions)
    .values({ userId: subscriberUserId, endpoint, keys, userAgent: userAgent ?? null })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: { userId: subscriberUserId, keys, userAgent: userAgent ?? null, updatedAt: new Date() },
    });
}

/** Remove a device subscription (opt-out or an expired endpoint). */
export async function deleteSubscription(endpoint: string): Promise<number> {
  const rows = await db
    .delete(pushSubscriptions)
    .where(eq(pushSubscriptions.endpoint, endpoint))
    .returning({ id: pushSubscriptions.id });
  return rows.length;
}

export async function resolvePushRecipientIds(
  tenantUserId: number,
  channelId?: number | null
): Promise<number[]> {
  const candidates = await db
    .select({ id: users.id, status: users.status, channelIds: users.channelIds })
    .from(users)
    .where(or(eq(users.id, tenantUserId), eq(users.parentUserId, tenantUserId)));
  return selectPushRecipients(candidates, tenantUserId, channelId);
}

/**
 * Send a push to the subscribed devices of the owner and eligible agents.
 * When `channelId` is provided, agents restricted to other channels are
 * excluded. Failures are logged, never thrown; a `404`/`410` from the push
 * service means the device is gone, so the row is dropped.
 */
export async function notifyTenant(
  tenantUserId: number,
  notification: { title: string; body?: string; url?: string; tag?: string },
  channelId?: number | null
): Promise<void> {
  if (!isPushConfigured()) return;

  const recipientIds = await resolvePushRecipientIds(tenantUserId, channelId);
  if (recipientIds.length === 0) return;

  const subscriptions = await db
    .select()
    .from(pushSubscriptions)
    .where(inArray(pushSubscriptions.userId, recipientIds));

  if (subscriptions.length === 0) return;

  const lib = await getWebPush();
  if (!lib) return;

  if (!vapidConfigured) {
    lib.setVapidDetails(VAPID_SUBJECT, process.env.VAPID_PUBLIC_KEY!, process.env.VAPID_PRIVATE_KEY!);
    vapidConfigured = true;
  }

  const payload = JSON.stringify({
    title: notification.title,
    body: notification.body || "",
    url: notification.url || "/inbox",
    tag: notification.tag,
    icon: "/icon-192.png",
    channelId: channelId ?? null,
  });

  await Promise.allSettled(
    subscriptions.map(async (sub: PushSubscription) => {
      try {
        await lib.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          payload
        );
      } catch (error: any) {
        const status = error?.statusCode as number | undefined;
        if (status === 404 || status === 410) {
          console.log(`[Push] Dropping expired subscription ${sub.id} (${status}).`);
          await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, sub.id));
        } else {
          console.error(`[Push] Send failed for subscription ${sub.id}:`, error?.message || error);
        }
      }
    })
  );
}
