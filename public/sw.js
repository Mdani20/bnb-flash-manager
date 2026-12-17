const CACHE = "bnb-dashboard-shell-v2";
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./icon.svg", "./scanner.html", "./admin.html", "./ui.css"];
self.addEventListener("install", event => { event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", event => { event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith(".css")) { event.respondWith(caches.match(request).then(hit => hit || fetch(request))); return; }
  if (url.pathname.endsWith(".html") || url.pathname.endsWith("/") || url.pathname.endsWith(".webmanifest") || url.pathname.endsWith(".svg")) {
    event.respondWith(fetch(request).then(response => { if (response.ok) { const copy=response.clone(); caches.open(CACHE).then(cache=>cache.put(request,copy)); } return response; }).catch(() => caches.match(request).then(hit => hit || caches.match("./index.html"))));
  }
});
