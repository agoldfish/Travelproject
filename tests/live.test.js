// Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const L = require('../live.js');

// A real Y1 trip (The Centre → Yate → The Centre loop) from Transitous /trip.
const trip = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/y1-trip.json'), 'utf8'));
const leg = trip.legs[0];
const profile = L.buildProfile(leg);
const st = profile.stops;
const MIN = 60e3;

// Pretend we're catching the Y1 at the 20th stop along.
const BOARD = 20;
const myLeg = {
  routeShortName: 'Y1',
  startTime: new Date(st[BOARD].sched).toISOString(),
  from: { stopId: leg.intermediateStops[BOARD - 1].stopId, name: st[BOARD].name, scheduledDeparture: new Date(st[BOARD].sched).toISOString() },
};
const vehicleAt = (i, recordedAt, extra = {}) => ({
  line: 'Y1', lat: st[i].lat, lon: st[i].lon, recordedAt: new Date(recordedAt).toISOString(),
  originAimedDeparture: new Date(st[0].sched).toISOString(), vehicleRef: 'BUS1', ...extra,
});

test('profile: every stop has a time and stops run forward along the route', () => {
  assert.equal(st.length, leg.intermediateStops.length + 2);
  assert.ok(profile.length > 10000, `route is ${profile.length} m`);
  for (let i = 1; i < st.length; i++) {
    assert.ok(st[i].dist >= st[i - 1].dist, `stop ${i} goes backwards`);
    assert.ok(Number.isFinite(st[i].sched));
  }
  // It's a loop: the last stop is far along even though it's where it started.
  assert.ok(st[st.length - 1].dist > profile.length * 0.9);
});

test('boarding stop is found by stop id and time', () => {
  assert.equal(L.boardingIndex(profile, myLeg), BOARD);
});

test('bus on time, 5 stops before mine', () => {
  const now = st[BOARD - 5].sched;
  const s = L.liveStatus(profile, BOARD, vehicleAt(BOARD - 5, now), now);
  assert.equal(s.state, 'coming');
  assert.equal(s.delayMin, 0);
  assert.equal(s.stopsAway, 5);
  assert.equal(s.eta, st[BOARD].sched);
});

test('bus 4 minutes late pushes the arrival back 4 minutes', () => {
  const now = st[BOARD - 3].sched + 4 * MIN;
  const s = L.liveStatus(profile, BOARD, vehicleAt(BOARD - 3, now), now);
  assert.equal(s.delayMin, 4);
  assert.equal(s.stopsAway, 3);
  assert.equal(s.eta, st[BOARD].sched + 4 * MIN);
});

test('bus already past my stop is reported as gone', () => {
  const now = st[BOARD + 2].sched;
  const s = L.liveStatus(profile, BOARD, vehicleAt(BOARD + 2, now), now);
  assert.equal(s.state, 'gone');
});

test('bus waiting at the first stop before its start time is not late', () => {
  const now = st[0].sched - 3 * MIN;
  const s = L.liveStatus(profile, BOARD, vehicleAt(0, now), now);
  assert.equal(s.state, 'coming');
  assert.equal(s.delayMin, 0);
  assert.equal(s.stopsAway, BOARD);
  assert.equal(s.waiting, true);
  // Once it's on its way, it's no longer waiting.
  const later = st[5].sched;
  assert.equal(L.liveStatus(profile, BOARD, vehicleAt(5, later), later).waiting, false);
});

test('a GPS fix far from the route is unknown, not a wrong guess', () => {
  const now = st[5].sched;
  const s = L.liveStatus(profile, BOARD, { ...vehicleAt(5, now), lat: 51.30, lon: -2.90 }, now);
  assert.equal(s.state, 'unknown');
});

test('loop route: the same street twice is resolved using the timetable', () => {
  // The first stop and the last stop are the same place; at the start of the trip the
  // bus is at the start, not near the end.
  const now = st[0].sched;
  const where = L.locateOnRoute(profile, st[0].lat, st[0].lon, now);
  assert.ok(where.d < 500, `matched ${where.d} m along`);
  const late = L.locateOnRoute(profile, st[0].lat, st[0].lon, st[st.length - 1].sched);
  assert.ok(late.d > profile.length - 500, `matched ${late.d} m along`);
});

test('a whole day of chained runs is cut down to the run in the journey plan', () => {
  // Pretend the planner's run starts at stop 10 and ends at stop 40 of the fixture.
  const planLeg = {
    tripFrom: { stopId: leg.intermediateStops[9].stopId, name: st[10].name, scheduledDeparture: new Date(st[10].sched).toISOString() },
    tripTo: { stopId: leg.intermediateStops[39].stopId, name: st[40].name, scheduledArrival: new Date(st[40].sched).toISOString() },
  };
  const run = L.buildProfile(leg, planLeg);
  assert.equal(run.stops.length, 31);
  assert.equal(run.stops[0].sched, st[10].sched);
  assert.equal(run.stops[30].sched, st[40].sched);
  // A bus whose run started at stop 10's time now matches.
  const v = { line: 'Y1', originAimedDeparture: new Date(st[10].sched).toISOString(), vehicleRef: 'run' };
  assert.equal(L.matchVehicle([v], myLeg, run).vehicleRef, 'run');
  // Without plan info nothing is trimmed.
  assert.equal(L.buildProfile(leg).stops.length, st.length);
});

test('matchVehicle picks the bus running this journey', () => {
  const start = st[0].sched;
  const iso = (t) => new Date(t).toISOString();
  const vehicles = [
    { line: 'Y1', originAimedDeparture: iso(start - 30 * MIN), vehicleRef: 'earlier' },
    { line: 'm3x', originAimedDeparture: iso(start), vehicleRef: 'other-route' },
    { line: 'y1', originAimedDeparture: iso(start + 60e3), vehicleRef: 'mine', recordedAt: '2026-01-01T00:00:00Z' },
    { line: 'Y1', originAimedDeparture: iso(start + 30 * MIN), vehicleRef: 'later' },
  ];
  assert.equal(L.matchVehicle(vehicles, myLeg, profile).vehicleRef, 'mine');
  assert.equal(L.matchVehicle(vehicles.filter((v) => v.vehicleRef !== 'mine'), myLeg, profile), null);
});

test('search box covers the route before my stop and stays within the proxy limit', () => {
  const b = L.searchBox(profile, BOARD);
  assert.ok(b[1] - b[0] <= 0.6 && b[3] - b[2] <= 0.6);
  for (let i = 0; i <= BOARD; i++) {
    if (st[BOARD].dist - st[i].dist > 30000) continue;
    assert.ok(st[i].lat >= b[0] && st[i].lat <= b[1] && st[i].lon >= b[2] && st[i].lon <= b[3], `stop ${i} outside box`);
  }
});

test('alerts: late, getting later, back on time, without nagging', () => {
  const run = (seq, min = 2) => {
    let mem = null; const out = [];
    for (const cur of seq) { const r = L.decideAlert(mem, cur, min); mem = r.memory; out.push(r.alert); }
    return out;
  };
  const live = (delay) => ({ state: 'live', delay });
  assert.deepEqual(run([live(0), live(1), live(2), live(3), live(4), live(2), live(1), live(0)]),
    [null, null, 'late', null, 'later', null, null, 'recovered']);
  // Hovering around the threshold alerts once, not every time.
  assert.deepEqual(run([live(2), live(1), live(2), live(1), live(2)]), ['late', null, null, null, null]);
  assert.deepEqual(run([live(-3), live(-3), live(0)]), ['early', null, 'recovered']);
  assert.deepEqual(run([live(5), { state: 'cancelled' }, live(0), { state: 'cancelled' }]), ['late', 'cancelled', null, null]);
  assert.deepEqual(run([live(0), { state: 'gone' }, { state: 'gone' }]), [null, 'gone', null]);
  // A higher threshold waits for bigger delays.
  assert.deepEqual(run([live(3), live(5), live(6)], 5), [null, 'late', null]);
  // Unknown delay never alerts.
  assert.deepEqual(run([live(NaN), live(undefined)]), [null, null]);
});

test('matching works when BODS leaves out the start time but gives an HHMM journey reference', () => {
  const start = st[0].sched;
  const hhmm = (t) => { const m = L.ukMinutes(t); return String(Math.floor(m / 60)).padStart(2, '0') + String(m % 60).padStart(2, '0'); };
  const vehicles = [
    { line: 'Y1', journeyRef: hhmm(start - 30 * MIN), vehicleRef: 'earlier' },
    { line: 'Y1', journeyRef: hhmm(start), vehicleRef: 'mine' },
    { line: 'Y1', journeyRef: hhmm(start + 30 * MIN), vehicleRef: 'later' },
  ];
  const m = L.matchVehicle(vehicles, myLeg, profile);
  assert.equal(m.vehicleRef, 'mine');
  assert.equal(m.matchedBy, 'ref');
  // A real start time still wins when present.
  assert.equal(L.matchVehicle([{ line: 'Y1', originAimedDeparture: new Date(start).toISOString(), vehicleRef: 't' }], myLeg, profile).matchedBy, 'time');
});

test('with no start information at all, the nearest bus on the route is a flagged best guess', () => {
  const now = st[8].sched;
  const near = { ...vehicleAt(8, now), originAimedDeparture: undefined, vehicleRef: 'near' };
  const far = { ...vehicleAt(2, now), originAimedDeparture: undefined, vehicleRef: 'far' };
  const m = L.matchVehicle([far, near], myLeg, profile, now);
  assert.equal(m.vehicleRef, 'near');
  assert.equal(m.matchedBy, 'guess');
  assert.equal(L.liveStatus(profile, BOARD, m, now).guess, true);
  // Before the run has started there's nothing to guess.
  assert.equal(L.matchVehicle([near], myLeg, profile, st[0].sched - 10 * MIN), null);
  // If any bus has start information, no guessing: it's either a match or not ours.
  assert.equal(L.matchVehicle([near, { line: 'Y1', journeyRef: '0001', vehicleRef: 'x' }], myLeg, profile, now), null);
});

test('leave reminder: fires at the leave time, shifts for a late bus, never stale', () => {
  const leaveAt = Date.parse('2026-12-02T17:00:00Z');
  const boardSched = leaveAt + 8 * MIN; // 8-minute walk
  const at = (t) => L.leaveReminder({ leaveAt, boardSched }, t);
  assert.equal(at(leaveAt - 2 * MIN).due, false);
  assert.equal(at(leaveAt - 20e3).due, true);       // 20 s early is fine
  assert.equal(at(leaveAt + 2 * MIN).due, true);    // opened a little late: still useful
  assert.equal(at(leaveAt + 4 * MIN).due, false);   // too late to be useful
  // Bus 5 min late: leave 4 min later (5 minus a minute's margin).
  const late = L.leaveReminder({ leaveAt, boardSched, eta: boardSched + 5 * MIN }, leaveAt);
  assert.equal(late.at, leaveAt + 4 * MIN);
  assert.equal(late.due, false);
  assert.equal(L.leaveReminder({ leaveAt, boardSched, eta: boardSched + 5 * MIN }, leaveAt + 4 * MIN).due, true);
  // An early bus brings the reminder forward, plus a minute in hand, so you don't miss it.
  assert.equal(L.leaveReminder({ leaveAt, boardSched, eta: boardSched - 2 * MIN }, leaveAt).at, leaveAt - 3 * MIN);
  assert.equal(L.leaveReminder({ leaveAt, boardSched, eta: boardSched - 2 * MIN }, leaveAt - 3 * MIN).due, true);
  // Less than a minute either way: no change.
  assert.equal(L.leaveReminder({ leaveAt, boardSched, eta: boardSched - 30e3 }, leaveAt).at, leaveAt);
  assert.equal(L.leaveReminder({ leaveAt, boardSched, eta: boardSched + 50e3 }, leaveAt).at, leaveAt);
  // Wording
  const m = L.alertMessage('leave', 3, { name: 'm1 bus', at: '17:08', stop: 'Cabot Circus', walkMin: 8 });
  assert.equal(m.title, 'Time to leave for the 17:08 m1 bus');
  assert.match(m.body, /^Walk 8 min to Cabot Circus\. It's running 3 min late/);
});

test('get-off reminder: alighting stop found, slim route reaches it, timing rules', () => {
  // Board at stop 20, get off at stop 30 of the real Y1 trip.
  const ALIGHT = 30;
  const offLeg = { ...myLeg, to: { stopId: leg.intermediateStops[ALIGHT - 1].stopId, scheduledArrival: new Date(st[ALIGHT].sched).toISOString() } };
  assert.equal(L.alightingIndex(profile, offLeg, BOARD), ALIGHT);
  const slim = L.restoreProfile(L.compactProfile(profile, BOARD, ALIGHT));
  assert.equal(slim.profile.stops[slim.alightIdx].sched, st[ALIGHT].sched);
  assert.equal(slim.profile.stops[slim.boardIdx].sched, st[BOARD].sched);
  // Live: a bus 2 stops before the alighting stop counts 2 stops away there.
  const now = st[ALIGHT - 2].sched;
  const live = L.liveStatus(slim.profile, slim.alightIdx, vehicleAt(ALIGHT - 2, now), now);
  assert.equal(live.stopsAway, 2);
  // Timing rules
  const departAt = st[BOARD].sched, arriveAt = st[ALIGHT].sched;
  const r = (t, extra = {}) => L.alightReminder({ departAt, arriveAt, ...extra }, t);
  assert.equal(r(departAt - 5 * MIN, { distanceM: 100 }).due, false, 'not on the bus yet');
  assert.equal(r(departAt + MIN).due, false);
  assert.equal(r(departAt + MIN, { stopsAway: 2 }).why, 'stops');
  assert.equal(r(departAt + MIN, { distanceM: 450 }).why, 'near');
  assert.equal(r(arriveAt - 90e3).why, 'time');
  assert.equal(r(arriveAt + 5 * MIN).due, false, 'too late');
  // A late bus moves the time-based reminder later.
  assert.equal(r(arriveAt - 90e3, { delayMs: 4 * MIN }).due, false);
  assert.equal(r(arriveAt + 3 * MIN, { delayMs: 4 * MIN }).due, true);
  // Wording
  const m = L.alertMessage('alight', 0, { name: 'm1 bus', stop: 'Bristol Parkway Stn', stopsAway: 2, due: '17:42' });
  assert.equal(m.title, 'Get off soon: Bristol Parkway Stn');
  assert.equal(m.body, '2 stops to go on the m1 bus · due 17:42.');
});

test('an old GPS report is flagged stale', () => {
  const now = st[BOARD - 5].sched;
  assert.equal(L.liveStatus(profile, BOARD, vehicleAt(BOARD - 5, now - 60e3), now).stale, false);
  assert.equal(L.liveStatus(profile, BOARD, vehicleAt(BOARD - 5, now - 4 * MIN), now).stale, true);
});

test('keepLast holds the last fix through a short feed gap, then lets go', () => {
  const seen = st[BOARD - 5].sched;
  const v = vehicleAt(BOARD - 5, seen);
  const held = L.keepLast(v, profile, BOARD, seen + 2 * MIN);
  assert.equal(held.state, 'coming');
  assert.equal(held.held, true);
  assert.equal(held.ageSec, 120);
  assert.equal(L.keepLast(v, profile, BOARD, seen + 11 * MIN), null);
  assert.equal(L.keepLast(null, profile, BOARD, seen), null);
});

test('an early bus: the whole of it counts, and a late discovery still gets a reminder', () => {
  const now = st[BOARD - 5].sched - 5 * MIN; // 5 min early
  const s = L.liveStatus(profile, BOARD, vehicleAt(BOARD - 5, now), now);
  assert.equal(s.delayMin, -5);
  assert.equal(s.eta, st[BOARD].sched - 5 * MIN);
  assert.equal(L.leaveShift(s.eta, st[BOARD].sched), -6 * MIN);
  // First seen when you should already have set off: say so while the bus can still be caught.
  const boardSched = 100 * MIN, leaveAt = 92 * MIN, eta = 95 * MIN;
  assert.equal(L.leaveReminder({ leaveAt, boardSched, eta }, 91 * MIN).due, true);
  assert.equal(L.leaveReminder({ leaveAt, boardSched, eta }, 94.5 * MIN).due, false);
});

test('a bus on the same route going the other way is never picked', () => {
  const now = st[8].sched;
  const newer = { recordedAt: new Date(now).toISOString() };
  const mine = { ...vehicleAt(8, now - 30e3), originAimedDeparture: new Date(st[0].sched).toISOString(), vehicleRef: 'mine' };
  const other = { ...vehicleAt(14, now), ...newer, originAimedDeparture: mine.originAimedDeparture, vehicleRef: 'other' };
  const atco = (s) => s.stopId.split('_').pop();
  const pick = (list, p = profile) => L.matchVehicle(list, myLeg, p, now)?.vehicleRef;
  // Told apart by where the bus starts and ends…
  const ends = { originRef: 'SOMEWHERE', destinationRef: atco(st[0]) };
  assert.equal(pick([{ ...other, ...ends }, mine]), 'mine');
  assert.equal(pick([{ ...other, ...ends }]), undefined);
  // …also on the slim copy the Worker uses…
  const slim = L.restoreProfile(L.compactProfile(profile, BOARD)).profile;
  assert.equal(pick([{ ...other, ...ends }], slim), undefined);
  // …or by which way it's pointing…
  // (the real trip goes out and back along the same road, so take just the outward half)
  const out = { ...profile, stops: st.slice(0, 35) };
  const headings = Array.from({ length: 36 }, (_, i) => (i + 1) * 10);
  const wrong = headings.filter((bearing) => L.directionFit(out, { ...other, bearing }) < 0);
  assert.ok(wrong.length > 0 && wrong.length <= 12, `${wrong.length} of 36 headings are the wrong way`);
  assert.equal(pick([{ ...other, bearing: wrong[0] }, mine], out), 'mine');
  assert.equal(pick([{ ...other, bearing: wrong[0] }], out), undefined);
  assert.equal(L.directionFit(out, { ...other, bearing: 0 }), 0, '0 often means unknown');
  // …and with nothing to go on, by which is nearer to where ours should be.
  assert.equal(pick([other, mine]), 'mine');
  // A known origin always counts as ours.
  assert.equal(pick([{ ...other, originRef: atco(st[0]) }, mine]), 'other');
});

test('journeyOutlook: a late bus misses its train, or the gap absorbs the delay', () => {
  const T0 = Date.parse('2026-12-02T17:00:00Z');
  const iso = (m) => new Date(T0 + m * MIN).toISOString();
  const ride = (mode, dep, arr) => ({ mode, startTime: iso(dep), endTime: iso(arr), from: { scheduledDeparture: iso(dep) }, to: { scheduledArrival: iso(arr) } });
  const walk = (min, end) => ({ mode: 'WALK', duration: min * 60, endTime: iso(end) });
  const bus = ride('BUS', 5, 20), train = ride('REGIONAL_RAIL', 30, 50);
  const legs = [walk(5, 5), bus, walk(4, 24), train, walk(6, 56)];
  const go = (busLate, trainLate = null) => L.journeyOutlook(legs, (l) => (l === bus ? busLate : trainLate));
  assert.deepEqual(go(null), { end: T0 + 56 * MIN, missed: null });
  assert.deepEqual(go(6 * MIN), { end: T0 + 56 * MIN, missed: null }); // 6 min late, still makes it: home on time
  const m = go(7 * MIN).missed;
  assert.equal(m.leg, train);
  assert.equal(m.from, bus);
  assert.equal(m.arrive, T0 + 27 * MIN);
  assert.equal(go(7 * MIN, 5 * MIN).missed, null); // the connection is late too
  assert.equal(go(7 * MIN, 5 * MIN).end, T0 + 61 * MIN);
  // No connection: a late bus makes you late, an early one doesn't get you home sooner.
  const direct = [walk(5, 5), bus, walk(4, 24)];
  assert.equal(L.journeyOutlook(direct, () => 8 * MIN).end, T0 + 32 * MIN);
  assert.equal(L.journeyOutlook(direct, () => -3 * MIN).end, T0 + 24 * MIN);
  assert.equal(L.journeyOutlook([walk(9, 9)], () => null).end, T0 + 9 * MIN);
});

test('two buses start at the same minute from opposite ends: only the one going your way matches', () => {
  // Seen live on 22 Dec 2026: the M1 leaves both ends at 18:15, and the app followed the wrong one.
  const now = st[8].sched;
  const mine = vehicleAt(8, now, { vehicleRef: 'mine', direction: 'inbound', destination: 'Cribbs Causeway Bus Station  E ' });
  const other = vehicleAt(8, now + 5e3, { vehicleRef: 'other', direction: 'outbound', destination: 'Hengrove Park' });
  const way = { ...myLeg, directionId: '1', headsign: 'Cribbs Causeway' };
  assert.equal(L.matchVehicle([other, mine], way, profile, now).vehicleRef, 'mine');
  assert.equal(L.matchVehicle([mine, other], way, profile, now).vehicleRef, 'mine');
  // The wrong-way bus on its own is refused, not used for want of anything better.
  assert.equal(L.matchVehicle([other], way, profile, now), null);
  // Directions disagree but the destination is right: trust the destination.
  assert.equal(L.matchVehicle([{ ...mine, direction: 'outbound' }], way, profile, now).vehicleRef, 'mine');
  // Direction not known (older saved alerts): the bus nearest its timetable place wins the tie.
  const far = vehicleAt(30, now + 5e3, { vehicleRef: 'far' });
  assert.equal(L.matchVehicle([far, vehicleAt(8, now, { vehicleRef: 'near' })], myLeg, profile, now).vehicleRef, 'near');
});

test('planner and operator on different timetables: nearest same-way run is a flagged best match', () => {
  const now = st[8].sched;
  const way = { ...myLeg, directionId: '0', headsign: 'Yate' };
  const run = (min, extra) => vehicleAt(8, now, { originAimedDeparture: new Date(st[0].sched + min * MIN).toISOString(), direction: 'outbound', ...extra });
  const m = L.matchVehicle([run(-7, { vehicleRef: 'b' }), run(5, { vehicleRef: 'a' })], way, profile, now);
  assert.equal(m.vehicleRef, 'a');
  assert.equal(m.matchedBy, 'near');
  assert.equal(L.liveStatus(profile, BOARD, m, now).guess, true); // so it never sets off alerts
  assert.equal(L.matchVehicle([run(9)], way, profile, now), null);                         // too far apart
  assert.equal(L.matchVehicle([run(5, { direction: 'inbound' })], way, profile, now), null); // wrong way
  assert.equal(L.matchVehicle([run(5, { direction: null })], way, profile, now), null);      // direction unknown
  assert.equal(L.matchVehicle([run(5), run(0, { vehicleRef: 'exact' })], way, profile, now).vehicleRef, 'exact');
});

test('a bus running well early is expected early, not held to 2 minutes', () => {
  const now = st[BOARD - 4].sched - 5 * MIN;
  const s = L.liveStatus(profile, BOARD, vehicleAt(BOARD - 4, now), now);
  assert.equal(s.delayMin, -5);
  assert.equal(s.eta, st[BOARD].sched - 5 * MIN);
});

test('trimming a chained day keeps only your run\'s stretch of route', () => {
  const place = (i, k) => ({ stopId: st[i].stopId, name: st[i].name, [k]: new Date(st[i].sched).toISOString() });
  const run = L.buildProfile(leg, { tripFrom: place(10, 'scheduledDeparture'), tripTo: place(30, 'scheduledArrival') });
  assert.equal(run.stops.length, 21);
  assert.ok(run.pts.length < profile.pts.length);
  assert.ok(run.pts.length === run.xy.length && run.xy.length === run.cum.length);
  const now = st[15].sched;
  const a = L.liveStatus(run, 10, vehicleAt(15, now), now), b = L.liveStatus(profile, BOARD, vehicleAt(15, now), now);
  assert.deepEqual([a.stopsAway, a.delayMin, a.eta, a.metresAway], [b.stopsAway, b.delayMin, b.eta, b.metresAway]);
});

test('bus strip: evenly spaced stops with the bus in the right place', () => {
  assert.deepEqual(L.stopStrip(profile, BOARD, st[BOARD].dist), { count: 6, pos: 1, near: st[BOARD].name });
  const mid = L.stopStrip(profile, BOARD, (st[BOARD - 3].dist + st[BOARD - 2].dist) / 2);
  assert.ok(Math.abs(mid.pos - 2.5 / 5) < 0.01);
  assert.equal(mid.near, st[BOARD - 3].name);
  assert.equal(L.stopStrip(profile, BOARD, st[BOARD - 12].dist).pos, 0); // further back than the strip shows
  assert.equal(L.stopStrip(profile, 2, st[0].dist).count, 3);
});

test('a wobbling delay does not keep sending alerts', () => {
  const count = (seq) => { let mem = null; const out = []; for (const delay of seq) { const r = L.decideAlert(mem, { state: 'live', delay }, 2); mem = r.memory; if (r.alert) out.push(r.alert); } return out; };
  assert.deepEqual(count([2, 3, 0, 3, 0, 3, 0, 3]), ['late', 'recovered']);
  assert.deepEqual(count([-2, 2, -2, 2, -2, 2]), ['early']);
  assert.deepEqual(count([3, 0, 6, 0, 6]), ['late', 'recovered', 'late']); // properly late again is still news
  assert.deepEqual(count([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]), ['late', 'later', 'later', 'later', 'later']);
});

test('on board, your own position gives the next stop, stops to go, distance and time', () => {
  const t0 = Date.parse('2026-12-02T17:00:00Z'), iso = (m) => new Date(t0 + m * 60e3).toISOString();
  const stop = (i) => ({ name: `S${i}`, stopId: `s${i}`, lat: 51.45 + i * 0.009, lon: -2.58, scheduledDeparture: iso(i * 2), scheduledArrival: iso(i * 2) }); // 1 km and 2 min apart
  const p = L.rideProfile({ from: stop(0), intermediateStops: [1, 2, 3, 4].map(stop), to: stop(5) });
  const at = (i, m, more = {}) => ({ lat: 51.45 + i * 0.009, lon: -2.5801, accuracy: 10, at: t0 + m * 60e3, ...more });
  // Half way from S1 to S2, 4 minutes late.
  const a = L.followRide(p, at(1.5, 7), null, t0 + 7 * 60e3);
  assert.deepEqual([a.stopsAway, a.ahead.map((x) => x.name), a.strip.near, a.strip.count], [4, ['S2', 'S3', 'S4', 'S5'], 'S1', 6]);
  assert.ok(Math.abs(a.late - 4 * 60e3) < 5e3 && Math.abs(a.toGoM - 3500) < 30 && Math.abs(a.frac - 0.3) < 0.01 && !a.est);
  // GPS wobbles back a little: you don't.
  assert.equal(L.followRide(p, at(1.45, 7.1), a, t0 + 7.1 * 60e3).along, a.along);
  // A tunnel: carries on at the timetable's pace, says so, never claims to have arrived, and gives up after 5 minutes.
  const b = L.followRide(p, at(1.5, 7), a, t0 + 9 * 60e3);
  assert.ok(b.est && b.stopsAway === 3 && Math.abs(b.eta - a.eta) < 5e3);
  const c = L.followRide(p, null, b, t0 + 11 * 60e3);
  assert.ok(Math.abs(c.eta - a.eta) < 5e3, 'estimates do not add up on each other');
  assert.equal(L.followRide(p, null, c, t0 + 13 * 60e3), null);
  // Off the route: not on this one. There: the arrival time then stays put.
  assert.equal(L.followRide(p, at(2, 8, { lon: -2.57 }), a, t0 + 8 * 60e3), null);
  const d = L.followRide(p, at(5, 14), a, t0 + 14 * 60e3), e = L.followRide(p, at(5, 15), d, t0 + 15 * 60e3);
  assert.ok(d.arrivedAt && d.stopsAway === 0 && e.eta === d.eta);
});
