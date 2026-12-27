// The offline copy of the app: opens on a weak signal, and is always one whole version.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

const ROOT = new URL('../', import.meta.url);
const code = fs.readFileSync(new URL('sw.js', ROOT), 'utf8');
const SITE = 'https://x.test/';

/** sw.js with a fake cache store and network. */
function worker(network, store = new Map(), search = '') {
  const on = {};
  const url = (r) => new URL(typeof r === 'string' ? r : r.url, SITE);
  const open = async (name) => {
    if (!store.has(name)) store.set(name, new Map());
    const files = store.get(name);
    return {
      async addAll(list) {
        const got = await Promise.all(list.map(async (r) => [url(r).href, await network(r)]));
        if (got.some(([, r]) => !r.ok)) throw new TypeError('bad answer');
        for (const [k, r] of got) files.set(k, r);
      },
      async match(r, { ignoreSearch } = {}) { const u = url(r); if (ignoreSearch) u.search = ''; return files.get(u.href)?.clone(); },
    };
  };
  const caches = { open, keys: async () => [...store.keys()], delete: async (k) => store.delete(k) };
  class Request { constructor(u, o) { this.url = new URL(u, SITE).href; Object.assign(this, o); } }
  const self = { addEventListener: (k, f) => { on[k] = f; }, skipWaiting() {}, clients: { claim() {} }, registration: {} };
  const ctx = { self, caches, fetch: network, URL, Request, location: { origin: new URL(SITE).origin, search }, Promise };
  vm.runInNewContext(`${code}; self.SHELL = SHELL; self.CACHE = CACHE;`, ctx);
  const event = (name) => { let p; on[name]({ waitUntil: (x) => { p = x; } }); return p; };
  const get = (path) => { let p; on.fetch({ request: { url: SITE + path, method: 'GET' }, respondWith: (x) => { p = x; } }); return p.then((r) => r.text()); };
  const push = (m) => { let p; on.push({ data: { json: () => m }, waitUntil: (x) => { p = x; } }); return p; };
  return { event, get, push, store, self };
}
const answer = (text, status = 200) => async () => new Response(text, { status });

test('once saved, the app opens without waiting for the network, whatever is in the address', async () => {
  const store = new Map();
  await worker(answer('v1'), store).event('install');
  const w = worker(() => new Promise(() => {}), store); // a stalled connection
  for (const path of ['', 'index.html', 'app.js', '?from=51.45,-2.58', 'compact/', 'alex/']) assert.equal(await w.get(path), 'v1', path);
});

test('a failed or half-finished update leaves the old version whole', async () => {
  const store = new Map([['hometime-v1', new Map(['app.js', 'live.js'].map((f) => [SITE + f, new Response('old')]))]]);
  for (const network of [answer('Service unavailable', 503), async (r) => { if (r.url.endsWith('live.js')) throw new TypeError('weak signal'); return new Response('new'); }]) {
    await assert.rejects(worker(network, store).event('install'));
    assert.equal(await store.get('hometime-v1').get(`${SITE}app.js`).clone().text(), 'old');
  }
});

test('an update replaces every file at once, straight from the site', async () => {
  const store = new Map([['hometime-v1', new Map([[`${SITE}app.js`, new Response('old')]])]]);
  const w = worker(async (r) => { assert.equal(r.cache, 'reload', 'not from the browser\'s own cache'); return new Response('new'); }, store);
  await w.event('install'); await w.event('activate');
  assert.deepEqual([...store.keys()], [w.self.CACHE]);
  assert.deepEqual(await Promise.all(['app.js', 'live.js'].map(w.get)), ['new', 'new']);
});

test("Alex's version and the main one never delete each other's saved files, and each opens its own page offline", async () => {
  const store = new Map([['hometime-v1', new Map()], ['hometime-alex-v1', new Map()]]);
  const site = async (r) => { if (typeof r !== 'string' && !r.cache) throw new TypeError('offline'); return new Response(r.url); };
  const alex = worker(site, store, '?edition=alex'), main = worker(site, store);
  await alex.event('install'); await alex.event('activate');
  assert.deepEqual([...store.keys()].sort(), ['hometime-v1', alex.self.CACHE].sort());
  await main.event('install'); await main.event('activate');
  assert.deepEqual([...store.keys()].sort(), [alex.self.CACHE, main.self.CACHE].sort());
  assert.equal(await alex.get('alex/nowhere'), `${SITE}alex/`);
  assert.equal(await main.get('nowhere'), SITE);
});

test('VERSION is bumped when a saved file changes (phones keep the old one otherwise)', () => {
  const hash = createHash('sha256');
  for (const f of worker(answer('')).self.SHELL) if (!f.endsWith('/')) hash.update(fs.readFileSync(new URL(f, ROOT))); // ./ and compact/ are the index pages again
  const now = hash.digest('hex').slice(0, 12);
  assert.equal(/^\/\/ files: (\w+)/m.exec(code)?.[1], now, `a file changed: bump VERSION in sw.js and set the files line to ${now}`);
});

test('"Get off soon" buzzes hard each time it comes, taking the place of the last; other alerts do not', async () => {
  const w = worker(answer('')), shown = [], closed = [];
  Object.assign(w.self.registration, { showNotification: async (title, o) => shown.push(o), getNotifications: async ({ tag }) => [{ close: () => closed.push(tag) }] });
  for (const m of [{ title: 'Get off soon', tag: 'a', type: 'alight' }, { title: 'Get off soon', tag: 'a', type: 'alight', again: 1 }, { title: 'Late', tag: 'b', type: 'late' }]) await w.push(m);
  assert.deepEqual(shown.map((o) => [!!o.vibrate, !!o.requireInteraction, o.renotify]), [[true, true, true], [true, true, true], [false, false, true]]);
  assert.deepEqual(closed, ['a']);
});
