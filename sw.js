// Saves the app's files so it opens instantly; journey data always comes from the network.
// Phones get changed files only when VERSION changes. Bump it, and update the fingerprint (a test fails, and says what to put, if you forget).
const VERSION = '35'; // bump this
// Alex's version (alex/) registers this same file as sw.js?edition=alex, and keeps its own saved copy.
const EDITION = /[?&]edition=(\w+)/.exec(location.search || '')?.[1];
const PREFIX = EDITION ? `hometime-${EDITION}-v` : 'hometime-v';
const CACHE = PREFIX + VERSION;
const PAGE = EDITION ? `${EDITION}/` : './'; // what an alert opens
// files: 7a2233d7f8d1
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'live.js', 'odds.js', 'vendor/leaflet.js', 'vendor/leaflet.css', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-180.png',
  'compact/', 'compact/index.html', 'compact/compact.css', 'compact/compact.js', 'compact/manifest.webmanifest',
  'alex/', 'alex/index.html', 'alex/edition.js', 'alex/manifest.webmanifest'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k.startsWith(PREFIX)).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Every file comes from the same saved version, so new code never meets old and a weak signal can't hold it up.
  e.respondWith(
    caches.open(CACHE).then((c) => c.match(e.request, { ignoreSearch: true }).then((saved) => saved || fetch(e.request).catch(() => c.match(PAGE))))
  );
});

// Tapping a delay alert opens (or focuses) the app.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const open = list.find((c) => 'focus' in c && c.url.startsWith(self.registration.scope) && (EDITION || !c.url.includes('/alex/')));
    return open ? open.focus() : self.clients.openWindow(PAGE);
  }));
});

// Lock-screen delay alerts sent by your worker (see worker/README.md).
self.addEventListener('push', (e) => {
  let m;
  try { m = e.data.json(); } catch { m = { title: 'Home Time', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(show(m));
});
// "Get off soon" comes several times, so the phone keeps buzzing. Each one takes the last one's place: the old one is
// closed first, as some phones stay quiet when a notification is only updated.
const BUZZ = [700, 150, 700, 150, 700, 150, 700];
async function show(m) {
  const off = m.type === 'alight';
  if (m.again && m.tag) { try { (await self.registration.getNotifications({ tag: m.tag })).forEach((n) => n.close()); } catch { /* show it anyway */ } }
  await self.registration.showNotification(m.title || 'Home Time', {
    body: m.body || '',
    tag: m.tag,
    renotify: !!m.tag,
    icon: 'icons/icon-192.png',
    badge: 'icons/icon-192.png',
    data: m,
    ...(off ? { vibrate: BUZZ, requireInteraction: true } : {}),
  });
}
