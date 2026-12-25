// Saves the app's files so it opens instantly; journey data always comes from the network.
// Phones get changed files only when CACHE changes. Bump it, and update the fingerprint (a test fails, and says what to put, if you forget).
const CACHE = 'hometime-v24';
// files: 74eb176fcfe4
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'live.js', 'odds.js', 'vendor/leaflet.js', 'vendor/leaflet.css', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-180.png',
  'compact/', 'compact/index.html', 'compact/compact.css', 'compact/compact.js', 'compact/manifest.webmanifest'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Every file comes from the same saved version, so new code never meets old and a weak signal can't hold it up.
  e.respondWith(
    caches.open(CACHE).then((c) => c.match(e.request, { ignoreSearch: true }).then((saved) => saved || fetch(e.request).catch(() => c.match('index.html'))))
  );
});

// Tapping a delay alert opens (or focuses) the app.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const open = list.find((c) => 'focus' in c);
    return open ? open.focus() : self.clients.openWindow('./');
  }));
});

// Lock-screen delay alerts sent by your worker (see worker/README.md).
self.addEventListener('push', (e) => {
  let m;
  try { m = e.data.json(); } catch { m = { title: 'Home Time', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(m.title || 'Home Time', {
    body: m.body || '',
    tag: m.tag,
    renotify: true,
    icon: 'icons/icon-192.png',
    badge: 'icons/icon-192.png',
    data: m,
  }));
});
