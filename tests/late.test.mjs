// The Worker's once-a-minute timer over a whole trip that goes wrong: late buses, missed reports, delayed trains.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import worker, { runAlerts } from '../worker/src/index.js';
import { generateVapidKeys } from '../worker/src/webpush.js';
import { fakeSubscription, decrypt } from './helpers/push-fakes.mjs';
import { Run, T, MIN } from './helpers/runs.mjs';
const L = createRequire(import.meta.url)('../live.js');

const vapid = await generateVapidKeys(), phone = fakeSubscription();

/**
 * Run the timer every minute from `from` to `to` (minutes after 17:00) and list what reached the phone.
 *   bus(now)   → a vehicle, or null when BODS doesn't have it
 *   board(now) → National Rail's trainServices, or null when it doesn't answer
 */
async function evening({ legs, from, to, bus, board, min = 2, spread, bodies }) {
  const kv = new Map(spread ? [['spread', JSON.stringify(spread)]] : []), out = [];
  let now = T + from * MIN;
  const env = { BODS_API_KEY: 'k', RAIL_API_KEY: 'r', VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'mailto:alerts@example.com', SUBS: { get: async (k) => JSON.parse(kv.get(k) ?? 'null'), put: async (k, v) => void kv.set(k, v) } };
  globalThis.fetch = async (url, o = {}) => {
    url = String(url);
    if (url.includes('bus-data')) {
      const v = bus?.(now);
      return new Response(v ? `<VehicleActivity><RecordedAtTime>${v.recordedAt}</RecordedAtTime><PublishedLineName>${v.line}</PublishedLineName><DirectionRef>outbound</DirectionRef><OriginAimedDepartureTime>${v.originAimedDeparture}</OriginAimedDepartureTime><Longitude>${v.lon}</Longitude><Latitude>${v.lat}</Latitude><VehicleRef>1</VehicleRef></VehicleActivity>` : '<x/>');
    }
    if (url.includes('raildata')) { const b = board(now); return b ? new Response(JSON.stringify({ trainServices: b })) : new Response('', { status: 500 }); }
    out.push(`+${(now - T) / MIN} ${JSON.parse(decrypt(o.body, phone)).title}`);
    bodies?.push(JSON.parse(decrypt(o.body, phone)).body);
    return new Response('', { status: 201 });
  };
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const r = await worker.fetch(new Request('https://w.example/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: phone.sub, legs, min }) }), env, {});
    assert.equal((await r.json()).watching, legs.length);
    for (let i = from; i <= to; i++) { now = T + i * MIN; await runAlerts(env, now); }
  } finally { Date.now = realNow; }
  return out;
}
/** Board at stop 10 (17:10), get off at stop 20 (17:20). */
const busLeg = (r, more = {}) => ({ key: `${r.id}|S10`, line: 'Y1', name: 'Y1 bus', stop: 'Stop 10', at: '17:10', offStop: 'Stop 20', directionId: '0', headsign: 'North', profile: L.compactProfile(L.buildProfile(r.trip().legs[0]), 10, 20), ...more });
const only = (out, re) => out.filter((x) => re.test(x));

test('"get off soon" comes once, two stops before, however late the bus is', async () => {
  for (const late of [0, 6, 8, 12, 20, 35]) {
    const r = new Run('A', T, { delay: late });
    const out = await evening({ legs: [busLeg(r)], from: 5, to: 75, bus: (n) => r.vehicle(n) });
    assert.deepEqual(only(out, /Get off soon/), [`+${18 + late} Get off soon: Stop 20`]);
  }
});

test('a bus that never shows up live: one "get off soon" from the timetable, and nothing later', async () => {
  const r = new Run('A', T);
  assert.deepEqual(await evening({ legs: [busLeg(r)], from: 5, to: 75, bus: () => null }), ['+18 Get off soon: Stop 20']);
});

test('a late bus missing from the live feed for a minute or two does not bring "time to leave" forward', async () => {
  // Leave 17:04 for the 17:10, which is really coming at 17:17: so leave at 17:10.
  for (const gap of [[5], [5, 6], [8, 9, 10]]) {
    const r = new Run('A', T, { delay: 7 });
    const out = await evening({ legs: [busLeg(r, { leaveAt: T + 4 * MIN, walkMin: 6 })], from: 1, to: 20, bus: (n) => (gap.includes((n - T) / MIN) ? null : r.vehicle(n)) });
    assert.deepEqual(only(out, /Time to leave/), ['+10 Time to leave for the 17:10 Y1 bus']);
  }
});

test('a late bus that makes up time still gets one "time to leave", and none once it has gone', async () => {
  const run = (delayAt) => {
    const r = new Run('A', T, { delay: 6 });
    return evening({ legs: [busLeg(r, { leaveAt: T + 2 * MIN, walkMin: 8 })], from: 0, to: 20, bus: (n) => { r.delay = delayAt((n - T) / MIN); return r.vehicle(n); } });
  };
  assert.deepEqual(only(await run((m) => (m >= 6 ? 1 : 6)), /Time to leave/), ['+6 Time to leave for the 17:10 Y1 bus']);
  assert.deepEqual(only(await run((m) => (m >= 6 ? -5 : 6)), /Time to leave/), [], 'already past your stop');
});

const trainLeg = { kind: 'train', key: 't1|x', name: 'GWR train', stop: 'Bristol Temple Meads', at: '17:20', from: 'BRSTLTM4', to: 'BRSTPWY', sched: T + 20 * MIN, arrive: T + 32 * MIN, offStop: 'Bristol Parkway', leaveAt: T + 10 * MIN, walkMin: 10 };
const service = (etd, eta = etd, more = {}) => [{ std: '17:20', etd, platform: '4', subsequentCallingPoints: [{ callingPoint: [{ crs: 'BPW', st: '17:32', et: eta }] }], ...more }];

test('no "time to leave" for a cancelled train, even when National Rail then stops answering', async () => {
  const cancelled = service('Cancelled', 'Cancelled', { isCancelled: true });
  assert.deepEqual(await evening({ legs: [trainLeg], from: 5, to: 40, board: (n) => (n >= T + 10 * MIN && n < T + 12 * MIN ? null : cancelled) }), ['+5 17:20 GWR train is cancelled']);
});

test('a train that is "Delayed" with no time: said once, then "get off soon" only after it could have got there', async () => {
  // Shown as delayed from 17:05; leaves at 17:35 (15 late) and drops off the board; due 17:32, so in at 17:47.
  const seq = (n) => { const m = (n - T) / MIN; return m < 5 ? service('On time') : m < 35 ? service('Delayed') : []; };
  assert.deepEqual(await evening({ legs: [{ ...trainLeg, leaveAt: null }], from: 0, to: 70, board: seq }), ['+5 17:20 GWR train is delayed', '+44 Get off soon: Bristol Parkway']);
  // A time turns up, then goes again: the new time is worth saying, "delayed" isn't said twice.
  const told = (n) => { const m = (n - T) / MIN; return service(m < 5 || m > 8 ? 'Delayed' : '17:32', m < 5 || m > 8 ? 'Delayed' : '17:44'); };
  assert.deepEqual(await evening({ legs: [{ ...trainLeg, leaveAt: null }], from: 0, to: 15, board: told }), ['+0 17:20 GWR train is delayed', '+5 17:20 GWR train is 12 min late']);
});

test('a bus that leaves early: you are told, unless you are at the stop or on it', async () => {
  const r = new Run('A', T, { delay: -4 });
  const run = (more) => evening({ legs: [busLeg(r, more)], from: 0, to: 25, bus: (n) => r.vehicle(n) });
  assert.equal(only(await run(), /already left Stop 10/).length, 1);
  const aboard = await run({ withYou: true });
  assert.deepEqual([only(aboard, /already left/).length, only(aboard, /Get off soon/).length], [0, 1]);
});

test('the Worker does not repeat what the phone has already said itself, but does say what is new', async () => {
  const r = new Run('A', T, { delay: 6 });
  const told = { alert: { type: 'late', delay: 5 }, leave: T + 7 * MIN, off: false };
  const legs = [busLeg(r, { leaveAt: T + 2 * MIN, walkMin: 8, told })];
  assert.deepEqual(await evening({ legs, from: 8, to: 40, bus: (n) => r.vehicle(n) }), ['+24 Get off soon: Stop 20']);
  assert.deepEqual(await evening({ legs: [busLeg(r, { told: { ...told, off: true } })], from: 8, to: 40, bus: (n) => { r.delay = n > T + 12 * MIN ? 10 : 6; return r.vehicle(n); } }), ['+13 17:10 Y1 bus is now 10 min late']);
});

test('"time to leave" allows for a long wait for the next bus, at the same minute and in the same words as the app', async () => {
  // As in app.test.mjs: the 17:20 with no live signal, 6 minutes' walk, and the next at 17:50.
  const r = new Run('A', T + 10 * MIN), walk = { leaveAt: T + 14 * MIN, walkMin: 6, walkSec: 360 };
  const go = async (more, extra = {}) => { const bodies = []; const out = await evening({ legs: [busLeg(r, { at: '17:20', ...walk, ...more })], from: 1, to: 25, bus: () => null, bodies, ...extra }); return [only(out, /Time to leave/), bodies[0]]; };
  assert.deepEqual(await go({ gapMin: 30 }), [['+9 Time to leave for the 17:20 Y1 bus'], "Walk 6 min to Stop 10. Miss it and you're home 30 min later, so this leaves 5 min in hand."]);
  // Nobody knows when the next one is.
  assert.deepEqual(await go({}), [['+9 Time to leave for the 17:20 Y1 bus'], 'Walk 6 min to Stop 10. This leaves 5 min in hand.']);
  // An old copy of the app, whose screen says 17:14.
  assert.deepEqual(await go({ walkSec: undefined }), [['+14 Time to leave for the 17:20 Y1 bus'], 'Walk 6 min to Stop 10.']);
  // The Pi has learnt that this route keeps to its timetable.
  const q = Array.from({ length: 19 }, (_, i) => (i - 9) / 100);
  const spread = { v: 1, made: '2026-12-01', days: 14, cells: {}, routes: { Y1: { 'timetable|5-10': { n: 412, q } } } };
  assert.deepEqual(await go({ gapMin: 30 }, { spread }), [['+14 Time to leave for the 17:20 Y1 bus'], 'Walk 6 min to Stop 10.']);
});

test('a late bus and a long wait: the reminder waits for the bus, minutes in hand and all, even through a missed report', async () => {
  const r = new Run('A', T - 8 * MIN, { delay: 7 }); // the 17:02, coming at 17:09: 3 minutes' walk and 3 in hand
  for (const gap of [[], [1], [1, 2]]) {
    const out = await evening({ legs: [busLeg(r, { at: '17:02', leaveAt: T - MIN, walkMin: 3, walkSec: 180, gapMin: 30 })], from: 0, to: 20, bus: (n) => (gap.includes((n - T) / MIN) ? null : r.vehicle(n)) });
    assert.deepEqual(only(out, /Time to leave/), ['+3 Time to leave for the 17:02 Y1 bus']);
  }
});

test('a best match may be the wrong bus, so it never puts "time to leave" off', async () => {
  // The 17:10 has no live signal. The only bus showing is the one 4 minutes behind it.
  const r = new Run('A', T), behind = new Run('B', T + 4 * MIN);
  const go = async (more) => +only(await evening({ legs: [busLeg(r, { leaveAt: T + 8 * MIN, walkMin: 2, ...more })], from: 0, to: 20, bus: (n) => behind.vehicle(n) }), /Time to leave/)[0].slice(1, 3);
  assert.equal(await go({}), 8);
  assert.equal(await go({ walkSec: 120, gapMin: 8 }), 8);
});

test('routes over the same ground share one BODS download, and each still gets its own bus', async () => {
  const kv = new Map(), asked = [], out = [];
  const env = { BODS_API_KEY: 'k', VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'mailto:alerts@example.com', SUBS: { get: async (k) => JSON.parse(kv.get(k) ?? 'null'), put: async (k, v) => void kv.set(k, v) } };
  const runs = [new Run('A', T, { line: 'Y1', delay: 4 }), new Run('B', T, { line: '76', delay: 5 })];
  const north = busLeg(runs[0], { key: 'C|S10', line: '6' }); // the same road, 100 km further north
  for (const p of north.profile.pts) p[0] += 0.9;
  for (const s of north.profile.stops) s.lat += 0.9;
  kv.set('subs', JSON.stringify({ [phone.sub.endpoint]: { ...phone.sub, min: 2, updatedAt: T, legs: [...runs.map((r) => busLeg(r, { line: r.line, name: r.line })), north] } }));
  const now = T + 6 * MIN;
  globalThis.fetch = async (url, o = {}) => {
    if (!String(url).includes('bus-data')) { out.push(JSON.parse(decrypt(o.body, phone)).title); return new Response('', { status: 201 }); }
    asked.push(String(url));
    return new Response(runs.map((r) => { const v = r.vehicle(now); return `<VehicleActivity><RecordedAtTime>${v.recordedAt}</RecordedAtTime><LineRef>${v.line}</LineRef><DirectionRef>outbound</DirectionRef><OriginAimedDepartureTime>${v.originAimedDeparture}</OriginAimedDepartureTime><Longitude>${v.lon}</Longitude><Latitude>${v.lat}</Latitude><VehicleRef>${r.id}</VehicleRef></VehicleActivity>`; }).join(''));
  };
  const realNow = Date.now;
  Date.now = () => now;
  const r = await runAlerts(env, now).finally(() => { Date.now = realNow; });
  assert.equal(r.tracked, 3);
  assert.equal(asked.length, 2, 'one for the two routes together, one for the far one');
  assert.ok(out.some((t) => /Y1/.test(t) && /4 min/.test(t)), out.join());
  assert.ok(out.some((t) => /76/.test(t) && /5 min/.test(t)), out.join());
});
