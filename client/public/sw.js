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
