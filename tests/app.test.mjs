// The app itself, in Chromium with everything around it faked (see helpers/browser.mjs). Skipped without Playwright.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { openPhone, closeAll, available } from './helpers/browser.mjs';
import { Run, T, MIN, at, walk, train, journey } from './helpers/runs.mjs';
after(closeAll);

/** A test with phones in it: they're closed afterwards, and the page must not have thrown. */
const onPhone = (name, f) => test(name, { skip: !available && 'Playwright is not installed' }, async () => {
  const phones = [];
  try { await f(async (...a) => { const p = await openPhone(...a); phones.push(p); await p.open(); return p; }); for (const p of phones) assert.deepEqual(p.sim.errors, []); }
  finally { for (const p of phones) await p.close(); }
});
/** Like the real planner: only journeys whose timetabled start is still ahead. */
const plannerWith = (...its) => (q) => its.filter((x) => Date.parse(x.startTime) >= q.time - 1000);
const END = { name: 'END' };
/** From stop 10, already there. */
const fromStop = (r, off = 20) => journey(r.leg(10, off), walk(r.t0 + off * MIN, r.t0 + (off + 5) * MIN, END));
/** The same bus after a walk to the stop. */
const afterWalk = (r, mins) => journey(walk(r.t0 + (10 - mins) * MIN, r.t0 + 10 * MIN, { name: 'Stop 10' }), ...fromStop(r).legs);
const WALK_AWAY = [51.4860, -2.58]; // about 450 m from stop 10

onPhone('a late bus stays on screen, and watched, until it has really gone', async (open) => {
  // Due 17:05, 14 min late, and a short enough ride that the whole journey should have been over.
  const a = new Run('A', T - 5 * MIN, { delay: 14 }), b = new Run('B', T + 15 * MIN);
  const p = await open({ runs: [a, b], plan: plannerWith(fromStop(a, 12), fromStop(b)) }, { push: true });
  for (const m of [6, 12, 18]) {
    await p.until(T + m * MIN);
    assert.match(await p.hero(), /At Stop 10 \| .* 1[0-4] min late/, `17:${m}`);
    assert.ok(p.watching().includes('A'));
  }
  assert.equal((await p.text('#journeys')).match(/14 min late/g).length, 1, 'listed once');
  await p.until(T + 21 * MIN); // it went at 17:19 without you
  assert.doesNotMatch(await p.hero(), /14 min late/);
  assert.doesNotMatch(await p.text('#journeys'), /17:05/);
  assert.ok(!p.watching().includes('A'));
});

onPhone('a late bus that drops out of the feed near your stop is not kept as if still coming', async (open) => {
  const a = new Run('A', T - 5 * MIN, { delay: 6 }), b = new Run('B', T + 15 * MIN);
  const p = await open({ runs: [a, b], plan: plannerWith(fromStop(a), fromStop(b)) });
  await p.until(T + 10.5 * MIN); // half a minute away
  assert.match(await p.hero(), /6 min late/);
  a.hidden = true;
  await p.until(T + 15.5 * MIN);
  assert.doesNotMatch(await p.hero(), /min late/);
  assert.doesNotMatch(await p.text('#journeys'), /17:05/);
});

onPhone('a late bus you can no longer reach is let go', async (open) => {
  const a = new Run('A', T - 5 * MIN, { delay: 6 }), b = new Run('B', T + 15 * MIN);
  const p = await open({ runs: [a, b], plan: plannerWith(fromStop(a), fromStop(b)) }, { pos: [51.47, -2.58] }); // 2 km away
  await p.until(T + 8 * MIN);
  assert.doesNotMatch(await p.text('#journeys'), /17:05/);
});

onPhone('"time to leave" for a late bus comes later, once, even after its planned leaving time', async (open) => {
  const a = new Run('A', T - 2 * MIN, { delay: 6 }), b = new Run('B', T + 30 * MIN);
  // Leave 17:02 for the 17:08, really coming 17:14: so leave at 17:07.
  const p = await open({ runs: [a, b], plan: plannerWith(afterWalk(a, 6), afterWalk(b, 6)) }, { pos: WALK_AWAY });
  await p.until(T + 6 * MIN);
  assert.match(await p.hero(), /Leave in \| .* 6 min late/);
  assert.ok(!(await p.banners()).some((x) => /Time to leave/.test(x)));
  await p.until(T + 9 * MIN);
  assert.equal((await p.banners()).filter((x) => /Time to leave for the 17:08/.test(x)).length, 1);
});

/** At stop 10 for the 17:05, then on it. */
async function board(p, a) {
  await p.until(T + 5 * MIN);
  await p.ride(a, 100e3);
  assert.match(await p.hero(), /You're on the Y1/);
}
const thenTrain = (a, id, dep) => journey(a.leg(10, 20), walk(T + 15 * MIN, T + 17 * MIN), train(id, T + dep * MIN, T + (dep + 12) * MIN), walk(T + (dep + 12) * MIN, T + (dep + 16) * MIN, END));

onPhone('on a bus that will miss its train, the app finds the next one and moves "home by"', async (open) => {
  const a = new Run('A', T - 5 * MIN), b = new Run('B', T + 15 * MIN);
  const next = journey(walk(T + 24 * MIN, T + 26 * MIN), train('t2', T + 34 * MIN, T + 46 * MIN), walk(T + 46 * MIN, T + 50 * MIN, END));
  const p = await open({ runs: [a, b], plan: (q) => (q.onward ? [next] : plannerWith(thenTrain(a, 't1', 19), fromStop(b))(q)) });
  await board(p, a);
  assert.match(await p.hero(), /Home by 17:35/);
  for (let i = 0; i < 24; i++) { a.delay += 0.25; await p.ride(a, 20e3, 20e3); } // loses 6 minutes in traffic
  assert.match(await p.hero(), /You're on the Y1 .*Home by 17:50/);
  assert.match(await p.text('.js-missed'), /Too late for the 17:19 .*Next: 17:34/);
});

onPhone('on the bus, you still hear that the train you change to is cancelled, even with nothing else running', async (open) => {
  const a = new Run('A', T - 5 * MIN);
  let cancelled = false;
  const p = await open({ runs: [a], plan: (q) => (q.onward ? [] : plannerWith(thenTrain(a, 't1', 24))(q)), trains: () => [{ std: '17:24', etd: cancelled ? 'Cancelled' : 'On time', sta: '17:36', eta: 'On time', platform: '4', cancelled }] });
  await board(p, a);
  cancelled = true;
  await p.ride(a, 100e3);
  assert.equal((await p.banners()).filter((x) => /17:24 GWR train is cancelled/.test(x)).length, 1);
  assert.match(await p.hero(), /You're on the Y1 .*Home by –/);
});

onPhone('reopening the app without the planner leaves the Worker watching your bus; with it, the list is sent again', async (open) => {
  const a = new Run('A', T + 5 * MIN);
  const world = { runs: [a], plan: plannerWith(fromStop(a)) };
  const p = await open(world, { push: true });
  await p.go(MIN);
  assert.deepEqual(p.watching(), ['A']);
  const sent = p.sim.subs.length;
  world.plannerDown = true;
  await p.open(); await p.go(MIN);
  assert.equal(p.sim.subs.length, sent, 'nothing sent');
  world.plannerDown = false;
  await p.go(2 * MIN);
  assert.equal(p.sim.subs.length, sent + 1, 'sent once more, in case the Worker had lost it');
  assert.deepEqual(p.watching(), ['A']);
});

onPhone('reopening the app on the bus: still on it, still watched, until you get off', async (open) => {
  const a = new Run('A', T - 5 * MIN), b = new Run('B', T + 15 * MIN), c = new Run('C', T + 45 * MIN);
  const p = await open({ runs: [a, b, c], plan: plannerWith(fromStop(a), fromStop(b), fromStop(c)) }, { push: true });
  await board(p, a);
  await p.open(); await p.ride(a, 40e3);
  assert.match(await p.hero(), /You're on the Y1/);
  assert.ok(p.watching().includes('A'));
  await p.move(at(20)); await p.until(T + 40 * MIN); await p.open();
  assert.doesNotMatch(await p.hero(), /You're on/);
  assert.ok(!p.watching().includes('A'));
});

onPhone('nothing left but a cancelled bus: no countdown to it, and the Worker is not told to remind you', async (open) => {
  const a = new Run('A', T + 5 * MIN, { hidden: true });
  const j = afterWalk(a, 6);
  j.legs[1].cancelled = true;
  const p = await open({ runs: [a], plan: plannerWith(j) }, { pos: WALK_AWAY, push: true });
  await p.go(MIN);
  assert.match(await p.hero(), /^Cancelled \| – \| the 17:15 Y1 bus from Stop 10 \| Home by –$/);
  assert.doesNotMatch(await p.text('#journeys'), /Leave in/);
  assert.deepEqual(p.watching(), []);
  await p.until(T + 12 * MIN);
  assert.ok(!(await p.banners()).some((x) => /Time to leave/.test(x)));
});

onPhone('a cancelled fast train does not hide a slower one you could still catch', async (open) => {
  const slow = journey(train('slow', T + 10 * MIN, T + 40 * MIN), walk(T + 40 * MIN, T + 44 * MIN, END));
  const fast = journey(train('fast', T + 15 * MIN, T + 27 * MIN, { cancelled: true }), walk(T + 27 * MIN, T + 31 * MIN, END));
  const p = await open({ runs: [], plan: plannerWith(slow, fast) }, { pos: at(20) });
  assert.match(await p.hero(), /At Bristol Temple Meads .*Home by 17:44/);
});

onPhone('a train "Delayed" with no time: one alert, and no made-up "home by"', async (open) => {
  let etd = 'Delayed';
  const j = journey(train('t1', T + 10 * MIN, T + 22 * MIN), walk(T + 22 * MIN, T + 26 * MIN, END));
  const p = await open({ runs: [], plan: plannerWith(j), trains: () => [{ std: '17:10', etd, sta: '17:22', eta: etd, platform: '4', cancelled: false }] }, { pos: at(20) });
  await p.go(MIN);
  assert.match(await p.hero(), /delayed, no time given yet \| Home by –$/);
  assert.equal((await p.banners()).filter((x) => /17:10 GWR train is delayed/.test(x)).length, 1);
  etd = 'On time';
  await p.go(MIN);
  assert.match(await p.hero(), /Home by 17:26$/);
});

onPhone('getting on a bus that came early counts as being on it, not as having missed it', async (open) => {
  const a = new Run('A', T - 2 * MIN, { delay: -4 }), b = new Run('B', T + 15 * MIN); // the 17:08, there at 17:04
  const p = await open({ runs: [a, b], plan: plannerWith(fromStop(a), fromStop(b)) }, { push: true });
  await p.until(T + 3 * MIN);
  assert.equal(p.sim.subs.at(-1).legs[0].withYou, true, 'the Worker knows you are at the stop');
  await p.until(T + 4 * MIN);
  await p.ride(a, 90e3);
  assert.match(await p.hero(), /You're on the Y1 \| \d+stops/);
  assert.ok(!(await p.banners()).some((x) => /already left/.test(x)));
  assert.equal(p.sim.subs.at(-1).legs.find((l) => l.key.startsWith('A')).withYou, true);
});

onPhone('a bus that left early before you set off for it: you are told', async (open) => {
  const a = new Run('A', T - 2 * MIN, { delay: -4 }), b = new Run('B', T + 30 * MIN);
  const p = await open({ runs: [a, b], plan: plannerWith(afterWalk(a, 3), afterWalk(b, 3)) }, { pos: WALK_AWAY, storage: { 'hometime.watch': ['A'] } });
  await p.until(T + 5 * MIN);
  assert.equal((await p.banners()).filter((x) => /17:08 Y1 bus has already left/.test(x)).length, 1);
});

onPhone('with no live signal: moving off at bus speed means you are on it, walking off or a poor GPS fix does not', async (open) => {
  const start = async () => {
    const a = new Run('A', T - 5 * MIN, { hidden: true }), b = new Run('B', T + 15 * MIN);
    const p = await open({ runs: [a, b], plan: plannerWith(fromStop(a), fromStop(b)) });
    await p.until(T + 5 * MIN);
    return [p, a];
  };
  const [p, a] = await start();
  a.delay = 0.1;
  await p.ride(a, 60e3);
  assert.match(await p.hero(), /You're on the Y1/);

  const [q] = await start();
  for (let i = 1; i <= 24; i++) { await q.move([at(10)[0], -2.58 + i * 0.00019]); await q.go(10e3); assert.doesNotMatch(await q.hero(), /You're on/); } // 1.3 m/s

  const [r] = await start();
  await r.move([at(10)[0] + 0.006, -2.57], 800); await r.go(5e3);
  assert.doesNotMatch(await r.hero(), /You're on/);
  await r.move(at(10)); await r.go(5e3);
  assert.doesNotMatch(await r.hero(), /You're on/);
});

onPhone('getting on a very late bus, after the whole journey should have been over', async (open) => {
  const a = new Run('A', T - 20 * MIN, { delay: 25 }), b = new Run('B', T + 35 * MIN); // due 16:50, there at 17:15
  const p = await open({ runs: [a, b], plan: plannerWith(fromStop(a, 14), fromStop(b)) }, { start: T - 11 * MIN, push: true });
  await p.until(T + 15 * MIN);
  assert.match(await p.hero(), /At Stop 10 .* 25 min late/);
  await p.ride(a, 60e3);
  assert.match(await p.hero(), /You're on the Y1/);
  assert.ok(p.watching().includes('A'));
});

onPhone('waking up without GPS keeps your last position, not an old typed place, and goes on following you', async (open) => {
  const a = new Run('A', T + 5 * MIN);
  const p = await open({ runs: [a], plan: plannerWith(fromStop(a)) }, { storage: { 'hometime.from': { lat: 51.3813, lon: -2.3570, name: 'Bath Abbey', source: 'manual' } } });
  await p.js(() => { navigator.geolocation.getCurrentPosition = (ok, no) => setTimeout(() => no({ code: 3 }), 10); document.dispatchEvent(new Event('visibilitychange')); });
  await p.go(MIN);
  assert.equal(await p.text('#fromName'), 'near Test Road');
  assert.deepEqual(p.sim.plans.at(-1).from, at(10));
  await p.move(at(11)); await p.go(5e3);
  assert.deepEqual(p.sim.plans.at(-1).from, at(11));
});

onPhone('a cancelled bus reaches your notifications even with lock-screen alerts on: the Worker cannot know', async (open) => {
  const a = new Run('A', T + 5 * MIN), b = new Run('B', T + 15 * MIN), first = fromStop(a);
  const p = await open({ runs: [a, b], plan: plannerWith(first, fromStop(b)) }, { push: true, storage: { 'hometime.watch': ['A'] } });
  await p.go(30e3);
  assert.ok(p.watching().includes('A'));
  first.legs[0].cancelled = true;
  await p.go(3 * MIN);
  assert.deepEqual(await p.notes(), ['17:15 Y1 bus is cancelled']);
});

onPhone('while the Worker refuses the watch list the app says so and notifies you itself; after that it hands over', async (open) => {
  const a = new Run('A', T - 5 * MIN, { delay: 4 });
  const world = { runs: [a], plan: plannerWith(fromStop(a)), workerDown: true };
  const p = await open(world, { push: true });
  const hint = () => p.text('#alertHint');
  await p.until(T + 2 * MIN);
  assert.deepEqual(await p.notes(), ['17:05 Y1 bus is 4 min late']);
  assert.match(await hint(), /In the app only/);
  world.workerDown = false;
  await p.until(T + 3 * MIN);
  assert.equal(p.sim.subs.at(-1).legs[0].told.alert.type, 'late', 'the Worker is told what you know');
  assert.match(await hint(), /Also on your lock screen/);
  a.delay = 8;
  await p.until(T + 5 * MIN);
  assert.match((await p.banners())[0], /now [78] min late/);
  assert.equal((await p.notes()).length, 1, 'the Worker sends this one');
});
