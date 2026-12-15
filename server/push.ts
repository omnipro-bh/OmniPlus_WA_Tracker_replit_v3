/**
 * Web Push: store browser subscriptions and fan out notifications.
 *
 * The `web-push` package is imported lazily inside `sendNotification` so that a
 * missing install (e.g. a deploy that ran before the container's `npm install`)
 * degrades to a log line instead of crashing the server at boot. VAPID details
 * are set once on first use.
 */
import { eq } from "drizzle-orm";
import { pushSubscriptions, type PushSubscription, type PushSubscriptionKeys } from "@shared/schema";
import { db } from "./db";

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

/** Store (or re-point) a device subscription for a tenant account. */
export async function saveSubscription(
  tenantUserId: number,
  endpoint: string,
  keys: PushSubscriptionKeys,
  userAgent?: string | null
): Promise<void> {
  await db
    .insert(pushSubscriptions)
    .values({ userId: tenantUserId, endpoint, keys, userAgent: userAgent ?? null })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: { userId: tenantUserId, keys, userAgent: userAgent ?? null, updatedAt: new Date() },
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

/**
 * Send a push to every subscribed device on a tenant account. Failures are
 * logged, never thrown; a `404`/`410` from the push service means the device
 * is gone, so the row is dropped.
 */
export async function notifyTenant(
  tenantUserId: number,
  notification: { title: string; body?: string; url?: string; tag?: string }
): Promise<void> {
  if (!isPushConfigured()) return;

  const subscriptions = await db
    .select()
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, tenantUserId));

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
