/*
 * OmniPlus service worker — deliberately minimal.
 *
 * It exists so the app is installable and still opens (with a friendly notice)
 * when the device is offline. It never caches HTML, JS or API responses: this
 * app ships several times a day, and a stale shell would hide a deploy from the
 * user. Navigation requests therefore go to the network first and only fall
 * back to the precached offline page when the network fails.
 */
const CACHE = "omniplus-shell-v1";
const OFFLINE_URL = "/offline.html";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.add(new Request(OFFLINE_URL, { cache: "reload" })))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;

  // Only same-origin navigations are intercepted. API calls, assets, uploads
  // and cross-origin traffic keep their normal (uncached) behaviour.
  if (request.method !== "GET" || request.mode !== "navigate") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(request).catch(async () => {
      const cached = await caches.match(OFFLINE_URL);
      return cached || new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain" } });
    })
  );
});

/*
 * Push notifications. The server sends a JSON payload
 * `{ title, body, url, tag, icon }`. When the app is open and focused, the
 * in-app toast already shows the message, so the system notification is
 * suppressed to avoid a duplicate.
 */
self.addEventListener("push", (event) => {
  let data = { title: "OmniPlus", body: "", url: "/inbox", tag: undefined, icon: "/icon-192.png", channelId: null };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    // Non-JSON payloads fall back to the defaults.
  }

  event.waitUntil(
    (async () => {
      const me = await fetchCurrentUser();
      const allowed = isChannelAllowed(me?.channelIds, data.channelId);

      // Older builds stored agent subscriptions under the owner's user id.
      // Re-claim this browser's subscription for the signed-in identity on
      // every push so channel-scoped targeting can exclude the right devices.
      if (allowed) {
        const visible = await isAppFocused();
        if (!visible) {
          await self.registration.showNotification(data.title || "OmniPlus", {
            body: data.body || undefined,
            icon: data.icon || "/icon-192.png",
            badge: "/icon-192.png",
            tag: data.tag || undefined,
            data: { url: data.url || "/inbox" },
          });
        }
      }
      await reclaimSubscription();
    })()
  );
});

/**
 * Resolve the signed-in identity for this origin. Returns null when offline or
 * unauthenticated; callers then fall back to delivering the notification.
 */
async function fetchCurrentUser() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch("/api/me", {
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function isChannelAllowed(channelIds, channelId) {
  if (!channelId) return true;
  if (!Array.isArray(channelIds) || channelIds.length === 0) return true;
  return channelIds.some((value) => Number(value) === Number(channelId));
}

/** Re-save the existing browser subscription under the signed-in identity. */
async function reclaimSubscription() {
  try {
    const subscription = await self.registration.pushManager.getSubscription();
    if (!subscription) return;
    await fetch("/api/push/subscribe", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscription: subscription.toJSON() }),
    });
  } catch {
    // Best-effort; the next push or app load retries.
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/inbox";

  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of all) {
        if ("focus" in client) {
          client.navigate(url);
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })()
  );
});

async function isAppFocused() {
  try {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    return clients.some((client) => client.focused);
  } catch {
    return false;
  }
}
