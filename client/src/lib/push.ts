/**
 * Web Push client: subscribe/unsubscribe this device and report state.
 *
 * The permission request happens only from an explicit user action (the
 * Settings toggle), never on page load.
 */
import { apiRequest } from "@/lib/queryClient";

export type PushState =
  | "unsupported"
  | "default"
  | "granted"
  | "denied"
  | "subscribed";

export function pushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/** The browser's notification permission, or "unsupported". */
export function permissionState(): PushState {
  if (!pushSupported()) return "unsupported";
  switch (Notification.permission) {
    case "granted":
      return "granted";
    case "denied":
      return "denied";
    default:
      return "default";
  }
}

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function fetchVapidPublicKey(): Promise<string | null> {
  try {
    const res = await fetch("/api/push/vapid-public-key");
    if (!res.ok) return null;
    const data = (await res.json()) as { publicKey?: string };
    return data.publicKey || null;
  } catch {
    return null;
  }
}

/** True when this device already has an active push subscription. */
export async function isSubscribed(): Promise<boolean> {
  if (!pushSupported()) return false;
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    return Boolean(subscription);
  } catch {
    return false;
  }
}

/**
 * Request permission, subscribe and persist the subscription. Returns the new
 * state so the caller can update its UI.
 */
export async function enablePush(): Promise<PushState> {
  if (!pushSupported()) return "unsupported";

  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "denied" : "default";

  const publicKey = await fetchVapidPublicKey();
  if (!publicKey) return "unsupported";

  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });

    await apiRequest("POST", "/api/push/subscribe", {
      subscription: subscription.toJSON(),
    });
    return "subscribed";
  } catch {
    return "granted";
  }
}

/**
 * Re-attribute this browser's existing subscription to the signed-in user.
 *
 * Older builds stored every agent's subscription under the owner's id, which
 * made all devices receive all channel pushes. Re-saving the existing browser
 * subscription updates its `user_id` to the current identity without asking
 * for permission or creating a duplicate endpoint.
 */
export async function syncPushSubscription(): Promise<boolean> {
  if (!pushSupported() || permissionState() !== "granted") return true;
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) return true;
    await apiRequest("POST", "/api/push/subscribe", {
      subscription: subscription.toJSON(),
    });
    return true;
  } catch {
    // Best-effort; the next app load retries.
    return false;
  }
}

/** Unsubscribe this device and remove the stored row. */
export async function disablePush(): Promise<void> {
  if (!pushSupported()) return;
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    if (subscription) {
      await apiRequest("POST", "/api/push/unsubscribe", { endpoint: subscription.endpoint });
      await subscription.unsubscribe();
    }
  } catch {
    // Best-effort: a stale subscription is cleaned up by the server on 404/410.
  }
}
