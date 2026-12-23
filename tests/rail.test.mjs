// Live trains: station codes, National Rail boards, the /trains route and lock-screen alerts, all with fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import worker, { runAlerts } from '../worker/src/index.js';
import { crsFor } from '../worker/src/stations.js';
import { parseBoard } from '../worker/src/rail.js';
import { generateVapidKeys } from '../worker/src/webpush.js';
import { fakeSubscription, decrypt } from './helpers/push-fakes.mjs';
const L = createRequire(import.meta.url)('../live.js');

const MIN = 60e3;
const ORIGIN = 'https://agoldfish.github.io';
const hhmm = (t) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }).format(new Date(t));

// Temple Meads to Parkway, leaving in 30 minutes (on a whole minute) and taking 11.
const sched = Math.ceil((Date.now() + 30 * MIN) / MIN) * MIN, arrive = sched + 11 * MIN;
const service = (over = {}, stop = {}) => ({
  std: hhmm(sched), etd: 'On time', platform: '3', isCancelled: false, operator: 'Great Western Railway', destination: [{ locationName: 'London Paddington', crs: 'PAD' }],
  subsequentCallingPoints: [{ callingPoint: [{ locationName: 'Bristol Parkway', crs: 'BPW', st: hhmm(arrive), et: 'On time', ...stop }, { crs: 'PAD', st: '23:59', et: 'On time' }] }], ...over,
});
const status = (s) => L.trainStatus(parseBoard({ trainServices: [s] }, 'BPW'), { sched, arrive });

const kv = { data: new Map(), async get(k, t) { const v = this.data.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { this.data.set(k, v); } };
const vapid = await generateVapidKeys();
const phone = fakeSubscription();
const env = { BODS_API_KEY: 'k', RAIL_API_KEY: ' rail-secret\n', ALLOWED_ORIGINS: ORIGIN, VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'mailto:alerts@example.com', SUBS: kv };
globalThis.caches = { default: { async match() {}, async put() {} } };
let board = { trainServices: [service()] }, refuse = null;
const asked = [], pushed = [];
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.startsWith('https://web.push.apple.com/')) { pushed.push(JSON.parse(decrypt(opts.body, phone))); return new Response('', { status: 201 }); }
  asked.push({ url, key: opts.headers['x-apikey'] });
  if (refuse?.(url)) return new Response('{"fault":{}}', { status: 401 });
  return new Response(JSON.stringify(board), { status: 200 });
};
const get = (path) => worker.fetch(new Request(`https://w.example${path}`, { headers: { Origin: ORIGIN } }), env, { waitUntil() {} });

test('station codes: from planner stop ids to three-letter codes', () => {
  assert.equal(L.stationCode('gb-national-rail_9100BRSTLTM4'), 'BRSTLTM4');
  assert.equal(L.stationCode('gb-national-rail_910GBATHSPA'), 'BATHSPA');
  assert.equal(L.stationCode('gb-dft-bods_0170SGP90517'), null);
  assert.deepEqual(['BRSTLTM', 'BRSTLTM10', 'BATHSPA2', 'BHAMNWS10A', 'BRSTPWY', 'NOWHERE', '', null].map(crsFor), ['BRI', 'BRI', 'BTH', 'BHM', 'BPW', null, null, null]);
});

test('trainStatus: on time, late, delayed without a time, cancelled, not stopping, not listed', () => {
  assert.deepEqual(status(service()), { state: 'train', sched, delayMin: 0, arrDelayMin: 0, eta: sched, delayed: false, cancelled: false, reason: null, platform: '3' });
  const late = status(service({ etd: hhmm(sched + 7 * MIN), delayReason: 'a signalling fault' }, { et: hhmm(arrive + 5 * MIN) }));
  assert.deepEqual([late.delayMin, late.arrDelayMin, late.eta, late.reason], [7, 5, sched + 7 * MIN, 'a signalling fault']);
  const vague = status(service({ etd: 'Delayed', platform: null }, { et: 'Delayed' }));
  assert.deepEqual([vague.delayed, vague.delayMin, vague.platform], [true, null, null]);
  assert.equal(status(service({ etd: 'Cancelled', isCancelled: true })).cancelled, true);
  assert.equal(status(service({}, { et: 'Cancelled', isCancelled: true })).cancelled, true, 'runs, but skips your station');
  assert.equal(status(service({ std: hhmm(sched + 20 * MIN) })), null);
  // Round midnight.
  const t = Date.parse('2026-12-02T23:58:00Z');
  assert.equal(L.trainStatus([{ std: '23:58', etd: '00:04', sta: '00:09', eta: '00:15' }], { sched: t, arrive: t + 11 * MIN }).delayMin, 6);
});

test('journeyOutlook: a cancelled train is a missed connection, or ends the journey if it is the first', () => {
  const iso = (t) => new Date(t).toISOString();
  const leg = (mode, a, b) => ({ mode, startTime: iso(a), endTime: iso(b), from: { scheduledDeparture: iso(a) }, to: { scheduledArrival: iso(b) } });
  const bus = leg('BUS', sched - 20 * MIN, sched - 5 * MIN), train = leg('RAIL', sched, arrive);
  const o = L.journeyOutlook([bus, train], (l) => (l === train ? { cancelled: true } : null));
  assert.deepEqual([o.missed.from, o.missed.leg, o.missed.cancelled, o.missed.arrive], [bus, train, true, sched - 5 * MIN]);
  assert.equal(L.journeyOutlook([train, bus], () => ({ cancelled: true })).missed.from, null);
  // A late train leaves late but can make up time.
  assert.equal(L.journeyOutlook([train], () => ({ dep: 6 * MIN, arr: 2 * MIN })).end, arrive + 2 * MIN);
});

test('/trains: asks National Rail with the key, tries the other product if refused, and never leaks the key', async () => {
  const r = await get('/trains?from=BRSTLTM4&to=BRSTPWY');
  const text = await r.text();
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(text).trains[0].platform, '3');
  assert.doesNotMatch(text, /rail-secret/);
  assert.equal(asked[0].key, 'rail-secret');
  assert.match(asked[0].url, /GetDepBoardWithDetails\/BRI\?.*filterCrs=BPW&filterType=to/);
  refuse = (url) => /dep1_2/.test(url);
  assert.equal((await get('/trains?from=BRSTLTM&to=BRSTPWY')).status, 200);
  assert.match(asked.at(-1).url, /GetArrDepBoardWithDetails\/BRI/);
  refuse = () => true;
  const bad = await get('/trains?from=BRSTLTM&to=BRSTPWY');
  assert.deepEqual([bad.status, await bad.json()], [502, { error: 'National Rail replied 401' }]);
  assert.match((await (await get('/health')).json()).liveTrains, /refused RAIL_API_KEY/);
  refuse = null;
  assert.equal((await get('/trains?from=NOWHERE&to=BRSTPWY')).status, 400);
  const { RAIL_API_KEY, ...without } = env;
  assert.equal((await worker.fetch(new Request('https://w.example/trains?from=BRSTLTM&to=BRSTPWY', { headers: { Origin: ORIGIN } }), without, {})).status, 501);
});

test('lock-screen alerts for a train: leave, late, platform change, get off soon, cancelled', async () => {
  const leg = { kind: 'train', key: 'r1|bri', name: 'GWR train', stop: 'Bristol Temple Meads', at: hhmm(sched), sched, arrive, from: 'BRSTLTM', to: 'BRSTPWY', offStop: 'Bristol Parkway', leaveAt: sched - 10 * MIN, walkMin: 10 };
  const sub = async (legs) => (await worker.fetch(new Request('https://w.example/push/subscribe', { method: 'POST', headers: { Origin: ORIGIN }, body: JSON.stringify({ subscription: phone.sub, legs, min: 2 }) }), env, {})).json();
  assert.deepEqual(await sub([leg, { ...leg, from: 'NOWHERE' }]), { ok: true, watching: 1 });
  const run = async (t, s) => { board = { trainServices: s ? [s] : [] }; pushed.length = 0; await runAlerts(env, t); return pushed.map((p) => p.title); };
  const name = `${hhmm(sched)} GWR train`;
  assert.deepEqual(await run(sched - 20 * MIN, service()), []);
  assert.deepEqual(await run(sched - 10 * MIN, service()), [`Time to leave for the ${name}`]);
  const late = service({ etd: hhmm(sched + 6 * MIN), platform: '5' }, { et: hhmm(arrive + 6 * MIN) });
  assert.deepEqual((await run(sched - 9 * MIN, late)).sort(), [`${name} is 6 min late`, `${name} now leaves from platform 5`]);
  assert.deepEqual(await run(sched - 8 * MIN, late), [], 'no repeats');
  // It has left and dropped off the board: the last known delay still times "get off soon".
  assert.deepEqual(await run(arrive - MIN, null), []);
  assert.deepEqual(await run(arrive + 5 * MIN, null), ['Get off soon: Bristol Parkway']);
  await sub([{ ...leg, key: 'r2|bri' }]);
  assert.deepEqual(await run(sched - 5 * MIN, service({ isCancelled: true, etd: 'Cancelled', cancelReason: 'a fault' })), [`${name} is cancelled`]);
});

test('"back on time" waits until the bus or train really is', () => {
  const was = { type: 'late', delay: 12 };
  assert.equal(L.decideAlert(was, { state: 'live', delay: 8 }, 10).alert, null);
  assert.equal(L.decideAlert(was, { state: 'live', delay: 1 }, 10).alert, 'recovered');
});
