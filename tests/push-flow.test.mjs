// The whole lock-screen alert flow, with fakes for BODS, Cloudflare KV and Apple's push service:
// phone subscribes → timer runs each "minute" → encrypted notifications arrive and decrypt.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import worker, { runAlerts, repeatAlerts, AlertMemory } from '../worker/src/index.js';
import { generateVapidKeys } from '../worker/src/webpush.js';
import { fakeSubscription, decrypt } from './helpers/push-fakes.mjs';
const require = createRequire(import.meta.url);
const L = require('../live.js');

const ORIGIN = 'https://agoldfish.github.io';
const MIN = 60e3;

// Real Y1 trip, shifted so that our stop (the 20th) is due 12 minutes from now.
const trip = JSON.parse(fs.readFileSync(new URL('./fixtures/y1-trip.json', import.meta.url), 'utf8')).legs[0];
const BOARD = 20;
const base = L.buildProfile(trip);
const shift = Date.now() + 12 * MIN - base.stops[BOARD].sched;
const profile = { ...base, stops: base.stops.map((s) => ({ ...s, sched: s.sched + shift })), startSched: base.startSched + shift };
const st = profile.stops;
const leg = { key: 'trip-y1|stop20', line: 'Y1', name: 'Y1 bus', stop: st[BOARD].name, at: '18:15', profile: L.compactProfile(profile, BOARD) };

// Fakes.
const kv = { data: new Map(), writes: 0, async get(k, t) { const v = this.data.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { this.writes++; this.data.set(k, v); } };
let delayMin = 0;       // where the fake bus is relative to its timetable
let simNow = null;      // pretend 'now' for the fake bus (null = real time)
let pushStatus = 201;   // what the fake push service answers
const pushed = [];
const everyPush = []; // never cleared, for the no-emoji check
const vapid = await generateVapidKeys();
const phone = fakeSubscription('https://web.push.apple.com/QGuQyavXutnMQ');
// Keys pasted with a stray space and new line, as happens in the dashboard, must still work.
const env = { BODS_API_KEY: 'k', ALLOWED_ORIGINS: ORIGIN, VAPID_PUBLIC_KEY: ` ${vapid.publicKey}\n`, VAPID_PRIVATE_KEY: `${vapid.privateKey}\n`, VAPID_SUBJECT: 'mailto:alerts@example.com', SUBS: kv };
globalThis.caches = { default: { async match() {}, async put() {} } };

function busXml() {
  // Put the bus where the timetable had it `delayMin` minutes ago.
  const t = (simNow ?? Date.now()) - delayMin * MIN;
  let i = 0; st.forEach((s, k) => { if (s.sched <= t) i = k; });
  const a = st[i], b = st[Math.min(i + 1, st.length - 1)];
  const f = b.sched > a.sched ? Math.min(1, Math.max(0, (t - a.sched) / (b.sched - a.sched))) : 0;
  const lat = a.lat + f * (b.lat - a.lat), lon = a.lon + f * (b.lon - a.lon);
  return `<Siri xmlns="http://www.siri.org.uk/siri"><ServiceDelivery><VehicleMonitoringDelivery>
    <VehicleActivity><RecordedAtTime>${new Date(simNow ?? Date.now()).toISOString()}</RecordedAtTime><MonitoredVehicleJourney>
      <LineRef>y1</LineRef><PublishedLineName>Y1</PublishedLineName><OperatorRef>FBRI</OperatorRef>
      <OriginAimedDepartureTime>${new Date(profile.startSched).toISOString()}</OriginAimedDepartureTime>
      <VehicleLocation><Longitude>${lon}</Longitude><Latitude>${lat}</Latitude></VehicleLocation><VehicleRef>FBRI-1</VehicleRef>
    </MonitoredVehicleJourney></VehicleActivity></VehicleMonitoringDelivery></ServiceDelivery></Siri>`;
}
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.startsWith('https://data.bus-data.dft.gov.uk/')) return new Response(busXml(), { status: 200 });
  if (url.startsWith('https://web.push.apple.com/')) {
    pushed.push({ headers: opts.headers, message: JSON.parse(decrypt(opts.body, phone)) });
    everyPush.push(pushed.at(-1));
    return new Response('', { status: pushStatus });
  }
  throw new Error('unexpected fetch ' + url);
};
const post = (path, body, origin = ORIGIN) => worker.fetch(new Request(`https://w.example${path}`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env, {});
const titles = () => pushed.map((p) => p.message.title);

test('phone gets the public key and subscribes with the bus it is watching', async () => {
  const key = await (await worker.fetch(new Request('https://w.example/push/key', { headers: { Origin: ORIGIN } }), env, {})).json();
  assert.equal(key.publicKey, vapid.publicKey);
  const r = await post('/push/subscribe', { subscription: phone.sub, legs: [leg], min: 2 });
  assert.deepEqual(await r.json(), { ok: true, watching: 1 });
  assert.ok(JSON.stringify(leg).length < 60_000, `compact leg is ${JSON.stringify(leg).length} bytes`);
});

test('refuses non-push endpoints, other websites and junk', async () => {
  assert.equal((await post('/push/subscribe', { subscription: { ...phone.sub, endpoint: 'https://evil.example/x' }, legs: [] })).status, 400);
  assert.equal((await post('/push/subscribe', { subscription: phone.sub, legs: [] }, 'https://evil.example')).status, 403);
  const bad = await post('/push/subscribe', { subscription: phone.sub, legs: [{ ...leg, line: 'Y1;rm' }, { nope: 1 }, leg] });
  assert.deepEqual(await bad.json(), { ok: true, watching: 1 });
});

test('on time: nothing is sent, and nothing is written to storage', async () => {
  delayMin = 0;
  const writes = kv.writes;
  const s = await runAlerts(env);
  assert.equal(s.tracked, 1);
  assert.equal(s.pushed, 0);
  assert.equal(kv.writes, writes);
});

test('late, later, back on time: one encrypted notification each, no repeats', async () => {
  delayMin = 5;
  await runAlerts(env);
  await runAlerts(env); // same again: no repeat
  assert.deepEqual(titles(), ['18:15 Y1 bus is 5 min late']);
  assert.match(pushed[0].message.body, new RegExp(`^Now due at ${st[BOARD].name} at \\d\\d:\\d\\d\\.$`));
  assert.equal(pushed[0].headers.Urgency, 'high');
  assert.match(pushed[0].headers.Authorization, /^vapid t=.+, k=/);

  delayMin = 8; await runAlerts(env);
  delayMin = 0; await runAlerts(env);
  // The fake bus moves at a steady speed between stops, so allow a minute of rounding.
  assert.equal(titles().length, 3);
  assert.match(titles()[1], /^18:15 Y1 bus is now [89] min late$/);
  assert.equal(titles()[2], '18:15 Y1 bus is back on time');
});

test('test notification, and an expired phone subscription is removed', async () => {
  const health = await (await worker.fetch(new Request('https://w.example/health', { headers: { Origin: ORIGIN } }), env, {})).json();
  assert.equal(health.pushKeys, 'ok');
  const r = await post('/push/test', { endpoint: phone.sub.endpoint });
  assert.equal(r.status, 200);
  assert.equal(titles().at(-1), 'Home Time alerts are working');
  // When Apple refuses, the reason comes back so the phone can show it.
  pushStatus = 403;
  const refused = await post('/push/test', { endpoint: phone.sub.endpoint });
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /refused it \(HTTP 403\)/);
  pushStatus = 410; delayMin = 6;
  const s = await runAlerts(env);
  assert.equal(s.removed, 1);
  assert.deepEqual(await kv.get('subs', 'json'), {});
});

test('"time to leave" reminder: once, at the right time, later for a late bus, works without live data', async () => {
  pushStatus = 201; pushed.length = 0;
  const board = profile.stops[BOARD].sched; // due 12 min from now
  const walkLeg = (key, leaveAt) => ({ ...leg, key, leaveAt, walkMin: 8 });
  const sub = async (legs) => post('/push/subscribe', { subscription: phone.sub, legs, min: 2 });
  const leaveTitles = () => pushed.filter((p) => /Time to leave/.test(p.message.title)).map((p) => `${p.message.title} | ${p.message.body}`);

  // On-time bus, leave at board − 8 min = 4 min from now.
  delayMin = 0;
  await sub([walkLeg('trip-y1|stop20', board - 8 * MIN)]);
  await runAlerts(env, Date.now() + 2 * MIN);
  assert.deepEqual(leaveTitles(), [], 'too early');
  await runAlerts(env, board - 8 * MIN);
  await runAlerts(env, board - 7 * MIN); // next minute: no repeat
  assert.equal(leaveTitles().length, 1);
  assert.match(leaveTitles()[0], /^Time to leave for the 18:15 Y1 bus \| Walk 8 min to .+\.$/);

  // Straight after, an automatic reminder for the next option stays quiet…
  pushed.length = 0;
  await sub([walkLeg('next-option|stop20', board - 7 * MIN)]);
  await runAlerts(env, board - 7 * MIN);
  assert.deepEqual(leaveTitles(), [], 'quiet period after a reminder');
  // …unless you tapped 🔔 on that journey.
  await sub([{ ...walkLeg('belled|stop20', board - 7 * MIN), belled: true }]);
  await runAlerts(env, board - 7 * MIN);
  assert.equal(leaveTitles().length, 1);

  // Bus 5 min late: the reminder moves ~4 min later (well after the quiet period).
  pushed.length = 0; delayMin = 5;
  const state0 = await kv.get('alert-state', 'json'); for (const v of Object.values(state0)) v.lastLeave = 0; await kv.put('alert-state', JSON.stringify(state0));
  await sub([walkLeg('late-run|stop20', board - 8 * MIN)]);
  await runAlerts(env, board - 8 * MIN);
  assert.deepEqual(leaveTitles(), [], 'bus is late, not time yet');
  await runAlerts(env, board - 4 * MIN);
  assert.equal(leaveTitles().length, 1);
  assert.match(leaveTitles()[0], /running [45] min late, and this already allows for that/);

  // BODS unreachable: falls back to the timetable leave time.
  pushed.length = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => (String(url).startsWith('https://data.bus-data.dft.gov.uk/') ? new Response('down', { status: 503 }) : realFetch(url, opts));
  const state1 = await kv.get('alert-state', 'json'); for (const v of Object.values(state1)) v.lastLeave = 0; await kv.put('alert-state', JSON.stringify(state1));
  await sub([walkLeg('no-live|stop20', board - 8 * MIN)]);
  await runAlerts(env, board - 8 * MIN);
  globalThis.fetch = realFetch;
  assert.equal(leaveTitles().length, 1);
  assert.doesNotMatch(leaveTitles()[0], /late/);
});

test('"get off soon": live 2 stops before, not before boarding, no repeat, timetable fallback', async () => {
  pushStatus = 201; pushed.length = 0; delayMin = 0;
  const ALIGHT = 30;
  const offName = st[ALIGHT].name;
  const offLeg = (key) => ({ ...leg, key, offStop: offName, profile: L.compactProfile(profile, BOARD, ALIGHT) });
  await post('/push/subscribe', { subscription: phone.sub, legs: [offLeg('ride|stop20')], min: 2 });
  const offTitles = () => pushed.filter((p) => /Get off soon/.test(p.message.title)).map((p) => `${p.message.title} | ${p.message.body}`);

  simNow = st[BOARD - 3].sched; // bus not at your stop yet
  await runAlerts(env, simNow);
  assert.deepEqual(offTitles(), [], 'not before boarding');

  simNow = st[ALIGHT - 4].sched; // on board, 4 stops to go
  await runAlerts(env, simNow);
  assert.deepEqual(offTitles(), [], '4 stops to go is too early');

  simNow = st[ALIGHT - 2].sched; // 2 stops to go
  await runAlerts(env, simNow);
  simNow = st[ALIGHT - 1].sched;
  await runAlerts(env, simNow); // no repeat
  assert.equal(offTitles().length, 1);
  assert.equal(offTitles()[0].split(' | ')[0], `Get off soon: ${offName}`);
  assert.match(offTitles()[0], /\| 2 stops to go on the Y1 bus · due \d\d:\d\d\.$/);

  // No live data at all: 2 minutes before the timetabled arrival.
  pushed.length = 0; simNow = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => (String(url).startsWith('https://data.bus-data.dft.gov.uk/') ? new Response('down', { status: 503 }) : realFetch(url, opts));
  await post('/push/subscribe', { subscription: phone.sub, legs: [offLeg('ride2|stop20')], min: 2 });
  await runAlerts(env, st[ALIGHT].sched - 3 * MIN);
  assert.deepEqual(offTitles(), []);
  await runAlerts(env, st[ALIGHT].sched - 90e3);
  globalThis.fetch = realFetch;
  assert.equal(offTitles().length, 1);
  assert.match(offTitles()[0], /Nearly there on the Y1 bus/);
});

test('a notification the push service refuses for now is sent the next minute, but not once it is old news', async () => {
  simNow = null; pushed.length = 0; delayMin = 6;
  await post('/push/subscribe', { subscription: phone.sub, legs: [{ ...leg, key: 'retry|stop20' }], min: 2 });
  const now = Date.now();
  pushStatus = 503;
  assert.equal((await runAlerts(env, now)).pushed, 0);
  pushStatus = 201; pushed.length = 0;
  assert.equal((await runAlerts(env, now + MIN)).pushed, 1);
  assert.match(titles()[0], /min late$/);
  assert.equal((await runAlerts(env, now + 2 * MIN)).pushed, 0, 'sent once only');

  pushStatus = 503; delayMin = 12;
  await runAlerts(env, now + 2 * MIN);
  pushStatus = 201; pushed.length = 0;
  await post('/push/subscribe', { subscription: phone.sub, legs: [], min: 2 });
  assert.equal((await runAlerts(env, now + 9 * MIN)).pushed, 0, 'too old to be useful');
});

test('a watch list sent while the timer is running is kept', async () => {
  pushStatus = 201; delayMin = 5;
  await post('/push/subscribe', { subscription: phone.sub, legs: [{ ...leg, key: 'old|stop20' }], min: 2 });
  const realFetch = globalThis.fetch;
  let sent = false;
  globalThis.fetch = async (url, opts) => {
    if (!sent) { sent = true; await post('/push/subscribe', { subscription: phone.sub, legs: [{ ...leg, key: 'new|stop20' }], min: 2 }); }
    return realFetch(url, opts);
  };
  const s = await runAlerts(env);
  globalThis.fetch = realFetch;
  assert.equal(s.saved, true);
  const subs = await kv.get('subs', 'json');
  assert.deepEqual(subs[phone.sub.endpoint].legs.map((l) => l.key), ['new|stop20']);
});

test('the same bus from a different stop does not start its alerts again', async () => {
  kv.data.clear(); pushed.length = 0; pushStatus = 201; delayMin = 5; simNow = null;
  for (const stop of ['stop20', 'stop21', 'stop22']) {
    await post('/push/subscribe', { subscription: phone.sub, legs: [{ ...leg, key: `same-bus|${stop}` }], min: 2 });
    await runAlerts(env);
  }
  assert.equal(titles().length, 1);
});

test('if what was sent cannot be saved, nothing is sent (it would repeat every minute)', async () => {
  kv.data.clear(); pushed.length = 0; pushStatus = 201; delayMin = 5; simNow = null;
  await post('/push/subscribe', { subscription: phone.sub, legs: [{ ...leg, key: 'full|stop20' }], min: 2 });
  const put = kv.put;
  kv.put = async () => { throw new Error('daily limit reached'); };
  for (let i = 0; i < 3; i++) await assert.rejects(runAlerts(env));
  kv.put = put;
  assert.equal(pushed.length, 0);
  assert.equal((await runAlerts(env)).pushed, 1, 'sent once storage works again');
  assert.equal((await runAlerts(env)).pushed, 0);
});

/** Cloudflare KV as documented: a write can take over a minute to show up elsewhere. Here every read is from before the last write. */
const staleKv = () => { const now = new Map(), before = new Map(); return { get: async (k) => JSON.parse((k === 'subs' ? now : before).get(k) ?? 'null'), put: async (k, v) => { before.set(k, now.get(k)); now.set(k, v); } }; };
/** Cloudflare's Durable Object binding, around the real class. One request at a time, as Cloudflare does while storage is busy. */
const memoryBinding = () => { const m = new Map(), o = new AlertMemory({ storage: { get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)) } }); let last = Promise.resolve(); return { idFromName: (n) => n, get: () => ({ fetch: (u, i) => (last = last.then(() => o.fetch(new Request(u, i)))) }) }; };
const lateBus = async (e, id) => {
  pushed.length = 0; pushStatus = 201; delayMin = 5; simNow = null;
  await worker.fetch(new Request('https://w.example/push/subscribe', { method: 'POST', headers: { Origin: ORIGIN }, body: JSON.stringify({ subscription: phone.sub, legs: [{ ...leg, key: `${id}|stop20` }], min: 2 }) }), e, {});
};

test('an alert is not repeated when KV is out of date', async () => {
  const e = { ...env, SUBS: staleKv(), ALERT_MEMORY: memoryBinding() };
  await lateBus(e, 'stale');
  for (let i = 0; i < 4; i++) await runAlerts(e);
  assert.equal(titles().length, 1);
});

test('two runs of the timer at once send an alert once', async () => {
  const e = { ...env, SUBS: staleKv(), ALERT_MEMORY: memoryBinding() };
  await lateBus(e, 'twice');
  await Promise.all([runAlerts(e), runAlerts(e)]);
  assert.equal(titles().length, 1);
});

test('moving the memory out of KV does not repeat what was already said', async () => {
  const e = { ...env, SUBS: { ...kv, data: new Map(), writes: 0 } };
  await lateBus(e, 'moved');
  await runAlerts(e);
  e.ALERT_MEMORY = memoryBinding();
  await runAlerts(e); await runAlerts(e);
  assert.equal(titles().length, 1);
});

test('lock-screen notifications have no emoji', () => {
  const emoji = /\p{Extended_Pictographic}/u;
  assert.ok(everyPush.length >= 8, `checked ${everyPush.length} notifications`);
  const offending = everyPush.map((p) => p.message.title + ' ' + p.message.body).filter((t) => emoji.test(t));
  assert.deepEqual(offending, []);
});

test('"Get off soon" is sent three more times, seconds apart, and stops if the phone cannot be reached', async () => {
  const waits = [], message = { title: 'Get off soon: Stop 20', body: 'x', tag: 'a#off', type: 'alight' };
  const wait = async (ms) => { waits.push(ms); };
  pushStatus = 201; pushed.length = 0;
  await repeatAlerts(env, [{ sub: phone.sub, message }], wait);
  assert.deepEqual(pushed.map((p) => p.message), [1, 2, 3].map((again) => ({ ...message, again })));
  assert.deepEqual(waits, [4000, 4000, 4000]);
  assert.ok(pushed.every((p) => p.headers.TTL === '30'));
  pushStatus = 500; pushed.length = 0;
  await repeatAlerts(env, [{ sub: phone.sub, message }], wait);
  assert.equal(pushed.length, 1);
  pushStatus = 201; pushed.length = 0;
  await repeatAlerts(env, [], wait);
  assert.equal(pushed.length, 0);
});
