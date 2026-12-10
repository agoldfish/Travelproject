// Run with: node --test tests/
// Exercises the Cloudflare Worker with a fake BODS server and a fake cache.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import worker from '../worker/src/index.js';
import { parseSiriVm } from '../worker/src/siri.js';

const xml = fs.readFileSync(new URL('./fixtures/siri-vm-sample.xml', import.meta.url), 'utf8');
const ORIGIN = 'https://agoldfish.github.io';
const env = { BODS_API_KEY: 'test-key', ALLOWED_ORIGINS: ORIGIN };
const ctx = { waitUntil: (p) => p };

let calls = [];
globalThis.caches = { default: { store: new Map(), async match(r) { return this.store.get(r.url)?.clone(); }, async put(r, res) { this.store.set(r.url, res); } } };
// Pretend the sample was recorded just now, so the 10-minute age filter keeps it.
const fresh = xml.replace(/2026-11-26T18:29:(\d\d)\+00:00/g, (_, s) => new Date(Date.now() - (60 - +s) * 1000).toISOString());
globalThis.fetch = async (url) => { calls.push(String(url)); return new Response(fresh, { status: 200 }); };

const get = (path, origin = ORIGIN) => worker.fetch(new Request(`https://w.example${path}`, { headers: origin ? { Origin: origin } : {} }), env, ctx);
const BBOX = '51.40,51.60,-2.70,-2.40';

test('parseSiriVm reads vehicles, tidies names, keeps the newest report per bus', () => {
  const v = parseSiriVm(xml);
  assert.equal(v.length, 2); // duplicate Y1 report merged, no-location entry dropped
  const y1 = v.find((x) => x.line === 'Y1');
  assert.equal(y1.lat, 51.479);
  assert.equal(y1.lon, -2.5531);
  assert.equal(y1.origin, 'The Centre');
  assert.equal(y1.destination, 'Yate & Chipping Sodbury');
  assert.equal(y1.recordedAt, '2026-11-26T18:29:50+00:00');
  assert.equal(y1.bearing, 45);
  assert.equal(y1.journeyRef, '1815');
});

test('returns only the requested route, with CORS for the app', async () => {
  calls = []; caches.default.store.clear();
  const r = await get(`/vehicles?line=y1&bbox=${BBOX}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  const body = await r.json();
  assert.deepEqual(body.vehicles.map((v) => v.vehicleRef), ['FBRI-37123']);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /boundingBox=-2\.7,51\.4,-2\.4,51\.6&api_key=test-key$/);
});

test('a second request within the cache time does not hit BODS again', async () => {
  calls = []; caches.default.store.clear();
  await get(`/vehicles?line=Y1&bbox=${BBOX}`);
  const r = await get(`/vehicles?line=Y1&bbox=${BBOX}`);
  assert.equal(r.status, 200);
  assert.equal(calls.length, 1);
});

test('refuses other websites, bad routes and oversized boxes', async () => {
  assert.equal((await get(`/vehicles?line=Y1&bbox=${BBOX}`, 'https://evil.example')).status, 403);
  // Bus data needs your site, even with no Origin at all…
  assert.equal((await get(`/vehicles?line=Y1&bbox=${BBOX}`, null)).status, 403);
  // …but /health opens anywhere, e.g. typed into a phone's browser.
  assert.equal((await get('/health', null)).status, 200);
  assert.equal((await get('/health', 'https://evil.example')).status, 200);
  assert.equal((await get(`/vehicles?line=Y1;drop&bbox=${BBOX}`)).status, 400);
  assert.equal((await get('/vehicles?line=Y1&bbox=50,53,-3,-1')).status, 400);
  assert.equal((await get('/vehicles?line=Y1&bbox=40,40.1,-3,-2.9')).status, 400);
});

test('drops reports older than 10 minutes', async () => {
  caches.default.store.clear();
  const saved = globalThis.fetch;
  globalThis.fetch = async () => new Response(xml, { status: 200 }); // sample times are long past
  const body = await (await get(`/vehicles?line=Y1&bbox=${BBOX}`)).json();
  globalThis.fetch = saved;
  assert.equal(body.vehicles.length, 0);
});

test('drops a bus last heard from 12 minutes ago, keeps one from 5 minutes ago', async () => {
  caches.default.store.clear();
  const saved = globalThis.fetch;
  const at = (min) => xml.replace(/2026-11-26T18:29:(\d\d)\+00:00/g, new Date(Date.now() - min * 60e3).toISOString());
  globalThis.fetch = async () => new Response(at(12), { status: 200 });
  assert.equal((await (await get(`/vehicles?line=Y1&bbox=${BBOX}`)).json()).vehicles.length, 0);
  caches.default.store.clear();
  globalThis.fetch = async () => new Response(at(5), { status: 200 });
  assert.equal((await (await get(`/vehicles?line=Y1&bbox=${BBOX}`)).json()).vehicles.length, 1);
  globalThis.fetch = saved;
});

test('retries once when BODS has a hiccup', async () => {
  caches.default.store.clear();
  const saved = globalThis.fetch;
  let n = 0;
  globalThis.fetch = async () => (++n === 1 ? new Response('busy', { status: 503 }) : new Response(fresh, { status: 200 }));
  const r = await get(`/vehicles?line=Y1&bbox=${BBOX}`);
  globalThis.fetch = saved;
  assert.equal(n, 2);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).vehicles.length, 1);
});

test('serves the last good answer, marked stale, when BODS is down', async () => {
  caches.default.store.clear();
  const saved = globalThis.fetch;
  await get(`/vehicles?line=Y1&bbox=${BBOX}`); // a good answer goes into the backup copy
  for (const k of [...caches.default.store.keys()]) if (!k.includes('backup=1')) caches.default.store.delete(k); // short cache expires
  globalThis.fetch = async () => new Response('down', { status: 502 });
  const r = await get(`/vehicles?line=Y1&bbox=${BBOX}`);
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.equal(body.stale, true);
  assert.equal(body.vehicles.length, 1);
  // With no backup either, the app gets a clear error.
  caches.default.store.clear();
  assert.equal((await get(`/vehicles?line=Y1&bbox=${BBOX}`)).status, 502);
  globalThis.fetch = saved;
});

test('never leaks the key in responses', async () => {
  caches.default.store.clear();
  const text = await (await get(`/vehicles?line=Y1&bbox=${BBOX}`)).text();
  assert.ok(!text.includes('test-key'));
  const health = await (await get('/health')).json();
  assert.equal(health.keyConfigured, true);
  assert.equal(health.pushConfigured, false);
  assert.match(health.version, /^\d{4}-\d{2}-\d{2}[a-z]?$/);
  assert.equal(health.pushKeys, 'not set up');
  assert.deepEqual(health.missing, ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT', 'SUBS_storage']);
  assert.ok(!JSON.stringify(health).includes('test-key'), 'health must never show secret values');
});
