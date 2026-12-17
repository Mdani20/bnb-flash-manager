const CACHE = "bnb-dashboard-live-v3";
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./icon.svg", "./scanner.html", "./admin.html", "./ui.css"];
self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key.startsWith("bnb-dashboard-") && key !== CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener("message", event => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});
self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const isAppAsset = url.pathname.endsWith(".html") || url.pathname.endsWith("/") ||
    url.pathname.endsWith(".css") || url.pathname.endsWith(".js") ||
    url.pathname.endsWith(".webmanifest") || url.pathname.endsWith(".svg");
  if (!isAppAsset) return;
  event.respondWith(
    fetch(request).then(response => {
      if (response.ok) {
        const copy = response.clone();
        event.waitUntil(caches.open(CACHE).then(cache => cache.put(request, copy)));
      }
      return response;
    }).catch(() => caches.match(request).then(hit => hit || (request.mode === "navigate" ? caches.match("./index.html") : Response.error())))
  );
});
