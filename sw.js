/* Offline support for Expenses.

   All of the app's files are downloaded together into one cache and served from there, so the
   app opens instantly and works with no connection.

   IMPORTANT: change VERSION whenever any file of the app changes. That is what makes phones
   download the new files; they switch to them as one set, never a mix of old and new. */

const VERSION = "3";
const CACHE = "finance-tracker-v" + VERSION;
const SHELL = [
  "./",
  "index.html",
  "styles.css",
  "parser.js",
  "app.js",
  "manifest.webmanifest",
  "fonts/bricolage-latin.woff2",
  "fonts/bricolage-latin-ext.woff2",
  "fonts/hanken-latin.woff2",
  "fonts/hanken-latin-ext.woff2",
  "icons/icon-180.png",
  "icons/icon-192.png",
  "icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // "reload" skips the browser's own cache, so these are the files that are online right now.
    await cache.addAll(SHELL.map((url) => new Request(url, { cache: "reload" })));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  if (new URL(req.url).origin !== self.location.origin) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      return await fetch(req);
    } catch (e) {
      if (req.mode === "navigate") {
        const shell = await cache.match("./");
        if (shell) return shell;
      }
      return Response.error();
    }
  })());
});
