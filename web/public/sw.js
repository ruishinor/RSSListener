/* RSSListener service worker: offline app shell, offline reading, share target. */
const VERSION = "v1";
const SHELL = `rsslistener-shell-${VERSION}`;
const DATA = "rsslistener-data";
const MEDIA = "rsslistener-media";
const SHARE = "rsslistener-share";
const SHELL_URLS = ["/", "/manifest.webmanifest", "/favicon.svg", "/icons/icon-192.png"];
// Read-only API responses kept for offline use (network first, cache fallback).
const CACHEABLE_API = /^\/api\/(me|counts|subscriptions|tags|rules|folders|items(\/\d+)?)$/;
const MAX_DATA_ENTRIES = 400;
const MAX_MEDIA_ENTRIES = 300;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((c) => c.addAll(SHELL_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key.startsWith("rsslistener-shell-") && key !== SHELL) await caches.delete(key);
      if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  const msg = event.data || {};
  // Sign-out: drop everything that belongs to the user.
  if (msg.type === "clear-user-data") event.waitUntil(Promise.all([caches.delete(DATA), caches.delete(MEDIA), caches.delete(SHARE)]));
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.method === "POST" && url.pathname === "/share") return event.respondWith(receiveShare(req));
  if (req.method !== "GET") return;
  if (req.mode === "navigate") return event.respondWith(navigation(event));
  if (url.pathname.startsWith("/assets/")) return event.respondWith(cacheFirst(req, SHELL));
  if (url.pathname.startsWith("/icons/")) return event.respondWith(cacheFirst(req, SHELL));
  if (url.pathname.startsWith("/media/") && !req.headers.has("range")) return event.respondWith(cacheFirst(req, MEDIA, MAX_MEDIA_ENTRIES));
  if (CACHEABLE_API.test(url.pathname)) return event.respondWith(networkFirst(req, DATA, MAX_DATA_ENTRIES));
});

async function navigation(event) {
  try {
    const preload = await event.preloadResponse;
    const res = preload || (await fetch(event.request));
    if (res.ok && new URL(event.request.url).pathname === "/") (await caches.open(SHELL)).put("/", res.clone());
    return res;
  } catch {
    return (await caches.match("/", { cacheName: SHELL })) || new Response("Offline", { status: 503, headers: { "content-type": "text/plain" } });
  }
}

async function cacheFirst(req, cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && res.status === 200) {
    await cache.put(req, res.clone());
    if (maxEntries) trim(cache, maxEntries);
  }
  return res;
}

async function networkFirst(req, cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req);
    if (res.ok) {
      await cache.put(req, res.clone());
      trim(cache, maxEntries);
    }
    return res;
  } catch {
    const hit = await cache.match(req);
    if (hit) {
      const headers = new Headers(hit.headers);
      headers.set("x-rsslistener-offline", "1");
      return new Response(hit.body, { status: hit.status, headers });
    }
    return new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "content-type": "application/json", "x-rsslistener-offline": "1" } });
  }
}

async function trim(cache, maxEntries) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - maxEntries; i++) await cache.delete(keys[i]);
}

// ─── Push notifications (rule and monitor alerts) ───────────────────────────
self.addEventListener("push", (event) => {
  let msg = {};
  try {
    msg = event.data ? event.data.json() : {};
  } catch {
    msg = { title: event.data ? event.data.text() : "RSSListener" };
  }
  event.waitUntil(
    self.registration.showNotification(msg.title || "RSSListener", {
      body: msg.body || "",
      tag: msg.tag,
      icon: msg.icon || "/icons/icon-192.png",
      badge: "/icons/badge-96.png",
      data: { url: msg.url || "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || "/", self.location.origin);
  if (target.origin !== self.location.origin) return;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const w of windows) {
        if (new URL(w.url).origin === target.origin && "navigate" in w) {
          await w.focus();
          return w.navigate(target.href);
        }
      }
      return self.clients.openWindow(target.href);
    })(),
  );
});

// The browser rotated the subscription: re-register it with the server.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const cfg = await fetch("/api/push/config", { headers: { "x-requested-with": "rsslistener" } }).then((r) => r.json());
      const key = Uint8Array.from(atob(cfg.publicKey.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
      const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      await fetch("/api/push/subscriptions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-requested-with": "rsslistener" },
        body: JSON.stringify(sub.toJSON()),
      });
    })().catch(() => {}),
  );
});

/** Web Share Target: stash shared files, then let the app's /share page upload them. */
async function receiveShare(req) {
  const form = await req.formData();
  const params = new URLSearchParams();
  for (const k of ["title", "text", "url"]) {
    const v = form.get(k);
    if (typeof v === "string" && v) params.set(k, v.slice(0, 4000));
  }
  const files = form.getAll("file").filter((f) => typeof f !== "string");
  if (files.length) {
    const cache = await caches.open(SHARE);
    let n = 0;
    for (const f of files) {
      const headers = { "content-type": f.type || "application/octet-stream", "x-filename": encodeURIComponent(f.name || "shared-file") };
      await cache.put(`/__share/${Date.now()}-${n++}`, new Response(f, { headers }));
    }
    params.set("files", String(n));
  }
  return Response.redirect(`/share?${params}`, 303);
}
