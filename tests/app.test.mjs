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
  const a = new Run('A', T - 6 * MIN, { delay: 6 }), b = new Run('B', T + 30 * MIN);
  // Leave 17:02 for the 17:04, really coming 17:10, with a long wait if you miss it: so leave at about 17:06.
  const p = await open({ runs: [a, b], plan: plannerWith(afterWalk(a, 2), afterWalk(b, 2)) }, { pos: [51.4885, -2.58] });
  await p.until(T + 4 * MIN);
  assert.match(await p.hero(), /Leave in \| .* 6 min late/);
  assert.ok(!(await p.banners()).some((x) => /Time to leave/.test(x)));
  await p.until(T + 8 * MIN);
  assert.equal((await p.banners()).filter((x) => /Time to leave for the 17:04/.test(x)).length, 1);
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
  assert.match(await p.hero(), /Home 17:35, or 17:50 if you miss the change/); // a 2 minute change: we asked before it was missed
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

for (const page of ['index.html', 'compact/index.html']) onPhone(`a train with live times says so, and stops saying so when the updates stop (${page})`, async (open) => {
  const j = journey(walk(T + 20 * MIN, T + 25 * MIN), train('t1', T + 30 * MIN, T + 42 * MIN), walk(T + 42 * MIN, T + 46 * MIN, END));
  const world = { runs: [], plan: plannerWith(j), trains: () => [{ std: '17:30', etd: '17:33', sta: '17:42', eta: '17:45', platform: '4', cancelled: false }] };
  const p = await open(world, { page });
  await p.go(5000);
  const chip = () => p.js(() => document.querySelector('.js-chip').title);
  assert.match(await p.text('.card'), /Live · Platform 4 · 3 min late · due 17:33/);
  assert.equal(await chip(), 'live times');
  assert.match(await p.hero(), /for the GWR .*3 min late/);
  world.trains = null; // the Worker has lost its key
  await p.go(5 * MIN);
  assert.doesNotMatch(await p.text('.card'), /Live/);
  assert.match(await p.text('.card'), /Platform 4 · 3 min late · due 17:33 · last checked 17:0\d/);
  assert.equal(await chip(), 'timetable times');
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

onPhone('a long wait for the next bus: leave earlier, say why, and the alert and the Worker get the same', async (open) => {
  // No live signal. The 17:20, a 6 minute walk away, then nothing until 17:50.
  const a = new Run('A', T + 10 * MIN, { hidden: true }), b = new Run('B', T + 40 * MIN, { hidden: true });
  const world = { runs: [a, b], plan: plannerWith(afterWalk(a, 6), afterWalk(b, 6)) };
  const p = await open(world, { pos: WALK_AWAY, push: true });
  await p.go(MIN);
  assert.match(await p.hero(), /^Leave in \| 7:\d\d/); // at 17:09, not 17:14
  assert.equal(await p.text('#heroWhy'), "Miss it and you're home 30 min later, so this leaves 5 min in hand");
  assert.match(await p.text('.steps'), /17:09\s+Walk 6 min/);
  assert.deepEqual(await p.banners(), [], 'no reminder yet');
  const leg = p.sim.subs.at(-1).legs[0];
  assert.deepEqual([leg.walkSec, leg.gapMin], [360, 30]);
  await p.until(T + 8 * MIN);
  assert.ok(!(await p.banners()).some((x) => /Time to leave/.test(x)));
  await p.until(T + 9.2 * MIN);
  assert.match((await p.banners())[0], /Time to leave for the 17:20 Y1 bus Walk 6 min to Stop 10\. Miss it and you're home 30 min later, so this leaves 5 min in hand\./);
  // Still time to walk there: it says go, and doesn't move on to the 17:50 or into the past.
  await p.until(T + 12 * MIN);
  assert.match(await p.hero(), /^Leave now \| Go/);
  assert.match(await p.text('#heroWhy'), /leaves [12] min in hand/);
  await p.until(T + 15.5 * MIN);
  assert.match(await p.hero(), /^Leave in \| .*/);
});

onPhone('a bus soon after: nothing extra to say, and the plain view has the reason too', async (open) => {
  const a = new Run('A', T - 2 * MIN), b = new Run('B', T + MIN), c = new Run('C', T + 40 * MIN);
  const p = await open({ runs: [a, b], plan: plannerWith(afterWalk(a, 5), afterWalk(b, 5)) }, { pos: WALK_AWAY });
  assert.match(await p.hero(), /Leave/);
  const q = await open({ runs: [new Run('A', T + 10 * MIN, { hidden: true }), c], plan: plannerWith(afterWalk(new Run('A', T + 10 * MIN), 6), afterWalk(c, 6)) }, { pos: WALK_AWAY, page: 'compact/index.html' });
  assert.equal(await q.text('#heroWhy'), "Miss it and you're home 30 min later, so this leaves 5 min in hand");
});

onPhone('the switch to the compact view is in the header, on screen at any text size', async (open) => {
  const p = await open({ runs: [], plan: () => [] });
  for (const size of [16, 23, 32]) {
    await p.js(`document.documentElement.style.fontSize = '${size}px'`);
    const [seen, reaches] = await p.js(() => {
      const fits = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth && r.bottom < 200; };
      const r = document.querySelector('.view-switch').getBoundingClientRect();
      return [fits('.view-switch') && fits('#refreshBtn'), document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2).closest('a')?.getAttribute('href')];
    });
    assert.ok(seen, `at ${size}px`);
    assert.equal(reaches, 'compact/');
  }
});

onPhone('the leave time does not wobble later by less than a minute', async (open) => {
  const a = new Run('A', T + 5 * MIN), b = new Run('B', T + 35 * MIN);
  a.t0 = T - 2 * MIN; // on its way: due 17:08
  const p = await open({ runs: [a, b], plan: plannerWith(afterWalk(a, 1), afterWalk(b, 1)) }, { pos: WALK_AWAY });
  const left = async () => { const [m, s] = (await p.text('#heroBig')).split(':').map(Number); return p.sim.now + (m * 60 + s) * 1000; };
  const first = await left();
  a.delay = 0.6; await p.go(25e3);
  assert.ok(Math.abs((await left()) - first) < 3000, 'half a minute later: no change');
  a.delay = -0.6; await p.go(25e3);
  assert.ok((await left()) < first - 20e3, 'earlier: at once');
});

onPhone('a tight change: how likely, and what follows, before you miss it; few planner requests', async (open) => {
  const a = new Run('A', T + 5 * MIN, { hidden: true });
  const j = journey(a.leg(10, 20), walk(T + 25 * MIN, T + 27 * MIN), train('t1', T + 30 * MIN, T + 42 * MIN), walk(T + 42 * MIN, T + 46 * MIN, END));
  const next = (id, dep) => journey(walk(T + (dep - 3) * MIN, T + (dep - 1) * MIN), train(id, T + dep * MIN, T + (dep + 12) * MIN), walk(T + (dep + 12) * MIN, T + (dep + 16) * MIN, END));
  // The planner also offers one that goes before the 17:30: no use if you've missed that.
  const p = await open({ runs: [a], plan: (q) => (q.onward ? [next('t0', 29), next('t2', 50)] : plannerWith(j)(q)) }, { pos: at(10) });
  await p.go(MIN);
  assert.match(await p.text('.js-missed'), /^Tight change: about 1 in [3-5] to miss it\. Next is the 17:50, home 18:06\.$/);
  assert.match(await p.hero(), /Home 17:46, or 18:06 if you miss the change/);
  assert.match(await p.text('.arrive'), /^Home\s+17:46\s+or 18:06$/);
  await p.go(5 * MIN);
  assert.equal(p.sim.plans.filter((x) => x.onward).length, 1);
  const q = await open({ runs: [a], plan: (x) => (x.onward ? [next('t2', 50)] : plannerWith(j)(x)) }, { pos: at(10), page: 'compact/index.html' });
  await q.go(20e3);
  assert.match(await q.text('.js-missed'), /^Tight change: .* home 18:06\.$/);
  assert.match(await q.hero(), /Home by 17:46/);
});

onPhone('an easy change is left alone', async (open) => {
  const a = new Run('A', T + 5 * MIN, { hidden: true });
  const j = journey(a.leg(10, 20), walk(T + 25 * MIN, T + 27 * MIN), train('t1', T + 55 * MIN, T + 67 * MIN), walk(T + 67 * MIN, T + 71 * MIN, END));
  const p = await open({ runs: [a], plan: plannerWith(j) }, { pos: at(10) });
  await p.go(MIN);
  assert.match(await p.hero(), /Home by 18:11$/);
  assert.equal(await p.text('.js-missed'), '');
  assert.equal(p.sim.plans.filter((x) => x.onward).length, 0);
});

/** Two routes from stop 10: the 1 is first, the 2 a few minutes behind it and `homeB` minutes after 17:00 at home. */
function twoRoutes(homeB, opts = {}) {
  const a = new Run('A', T - 5 * MIN, { line: '1' }), b = new Run('B', T - 2 * MIN, { line: '2', ...opts }), c = new Run('C', T + 20 * MIN, { line: '1' });
  const slow = journey(a.leg(10, 30), walk(T + 25 * MIN, T + 30 * MIN, END)), last = fromStop(c);
  const quick = journey({ ...b.leg(10, 16) }, walk(T + 14 * MIN, T + homeB * MIN, END));
  return { runs: [a, b, c], plan: plannerWith(slow, quick, last) };
}
onPhone('at the stop: let one go for a tracked bus that gets you home sooner', async (open) => {
  const p = await open(twoRoutes(24));
  await p.go(MIN);
  assert.equal(await p.text('#heroWhy'), 'Let the 1 go: the 2 gets you home 6 min sooner');
  assert.match(await p.hero(), /At Stop 10 \| .* \| 2 · .* \| Home by 17:24$/);
  await p.until(T + 6.5 * MIN); // the 1 has been and gone, and the 2 isn't here yet
  assert.equal(await p.text('#heroWhy'), '');
  assert.match(await p.hero(), /\| 2 · /);
});
onPhone('at the stop: whichever comes first when the later one is not being tracked, and nothing for one bus', async (open) => {
  const p = await open(twoRoutes(31, { hidden: true }));
  await p.go(MIN);
  assert.equal(await p.text('#heroWhy'), 'Take whichever comes first');
  assert.match(await p.hero(), /\| 1 · .* \| Home by 17:30$/);
  const a = new Run('A', T + 5 * MIN), q = await open({ runs: [a], plan: plannerWith(fromStop(a)) });
  assert.equal(await q.text('#heroWhy'), '');
});

onPhone('learnt odds: asked for once a day per route, used, and kept for when there is no signal', async (open) => {
  const a = new Run('A', T + 10 * MIN, { hidden: true }), b = new Run('B', T + 40 * MIN, { hidden: true });
  // On this route the timetable has been spot on, so there's no need to be early.
  const q = Array.from({ length: 19 }, (_, i) => (i - 9) / 100);
  const world = { runs: [a, b], plan: plannerWith(afterWalk(a, 6), afterWalk(b, 6)), spread: () => ({ v: 1, made: '2026-12-01', days: 14, cells: {}, routes: { Y1: { 'timetable|5-10': { n: 412, q } } } }) };
  const p = await open(world, { pos: WALK_AWAY });
  await p.go(2 * MIN);
  assert.equal(await p.text('#heroWhy'), '');
  assert.equal(await p.js(() => document.getElementById('oddsNote').textContent), 'Chances are based on 412 recorded buses');
  world.spread = null;
  await p.open(); await p.go(MIN);
  assert.deepEqual(p.sim.spreads, ['Y1']);
  assert.equal(await p.js(() => document.getElementById('oddsNote').textContent), 'Chances are based on 412 recorded buses');
  const n = await open({ ...world }, { pos: WALK_AWAY });
  assert.equal(await n.js(() => document.getElementById('oddsNote').textContent), 'Chances are rough estimates for now. They improve as more buses are recorded.');
});

/** Six minutes for a 5:04 walk, as the planner rounds it, then stop 10 to 20 and home at `home`. */
const roundedWalk = (r, home) => { const dep = r.t0 + 10 * MIN; return journey(walk(dep - 6 * MIN, dep - 6 * MIN + 304e3, { name: 'Stop 10' }), r.leg(10, 20), walk(dep + 10 * MIN, home, END)); };

onPhone('minutes in hand go by how much later you would be home, not how soon another bus comes', async (open) => {
  // Another bus is 5 minutes behind the 17:20, but it gets you home 40 minutes later.
  const a = new Run('A', T + 10 * MIN), b = new Run('B', T + 15 * MIN, { line: '2' });
  const p = await open({ runs: [a, b], plan: plannerWith(roundedWalk(a, T + 35 * MIN), roundedWalk(b, T + 75 * MIN)) }, { pos: WALK_AWAY });
  assert.match(await p.text('#heroWhy'), /^Miss it and you're home 40 min later, so this leaves [3-6] min in hand$/);
});

onPhone('with another bus right behind, the time to leave is no later than the planner says', async (open) => {
  const a = new Run('A', T + 10 * MIN), b = new Run('B', T + 12 * MIN);
  const p = await open({ runs: [a, b], plan: plannerWith(roundedWalk(a, T + 35 * MIN), roundedWalk(b, T + 37 * MIN)) }, { pos: WALK_AWAY });
  await p.until(T + 13 * MIN);
  const [, m, s] = /^Leave in \| (\d):(\d\d)/.exec(await p.hero());
  assert.ok(+m * 60 + +s <= 60, 'by 17:14');
});

onPhone('a best match does not put the reminder off', async (open) => {
  const a = new Run('A', T, { hidden: true }), b = new Run('B', T + 4 * MIN), c = new Run('C', T + 8 * MIN, { hidden: true }); // B is another run, 4 minutes behind the 17:10
  const p = await open({ runs: [a, b, c], plan: plannerWith(afterWalk(a, 2), afterWalk(c, 2)) }, { pos: [51.4885, -2.58] });
  await p.until(T + 7.7 * MIN);
  assert.match(await p.text('#journeys'), /best match/);
  assert.ok((await p.banners()).some((x) => /Time to leave for the 17:10/.test(x)));
});

onPhone('never says to let a bus go for the last one, even if the planner lists that one twice or another has already gone early', async (open) => {
  // The 2, twenty seconds early, is the last way home. The planner also gives it with a change; and a 3, due after it, is running 6 min early.
  const f = new Run('F', T - 5 * MIN, { line: '1' }), t = new Run('T', T - 2 * MIN, { line: '2', delay: -0.4 }), c = new Run('C', T, { line: '9' }), e = new Run('E', T, { line: '3', delay: -6 });
  const J = (r, home) => journey(r.leg(10, 20), walk(r.t0 + 20 * MIN, home, END));
  const twice = journey(t.leg(10, 15), walk(T + 13 * MIN, T + 15 * MIN, { name: 'Stop 18' }), c.leg(18, 28), walk(T + 28 * MIN, T + 45 * MIN, END));
  for (const [other, says] of [[twice, ''], [J(e, T + 55 * MIN), ''], [J(new Run('G', T + 2 * MIN, { line: '4' }), T + 55 * MIN), 'Let the 1 go: the 2 gets you home 20 min sooner']]) {
    const p = await open({ runs: [f, t, c, e, new Run('G', T + 2 * MIN, { line: '4' })], plan: plannerWith(J(f, T + 50 * MIN), J(t, T + 30 * MIN), other) });
    await p.until(T + 2 * MIN);
    if (says) assert.equal(await p.text('#heroWhy'), says); else assert.doesNotMatch(await p.text('#heroWhy'), /Let the 1 go/);
  }
});

onPhone('once you are on your way, news of the buses behind is not sent to the Worker every minute (storage writes are limited)', async (open) => {
  const runs = Array.from({ length: 5 }, (_, k) => new Run(`R${k}`, T - 10 * MIN + k * 9 * MIN));
  const p = await open({ runs, plan: plannerWith(...runs.map((r) => afterWalk(r, 5))) }, { push: true, pos: WALK_AWAY });
  for (let m = 1; m <= 20; m++) { runs.forEach((r, k) => { r.delay = 2 + ((m * 7 + k * 3) % 3 - 1) / 2; }); await p.until(T + m * MIN); }
  assert.ok(p.watching().includes('R1'), 'the one you took is still watched');
  assert.ok(p.sim.subs.length <= 8, `${p.sim.subs.length} sent`);
});

onPhone('every control takes a finger, and says what it is', async (open) => {
  const a = new Run('A', T - 5 * MIN), b = new Run('B', T + 15 * MIN);
  for (const page of ['index.html', 'compact/index.html']) {
    const p = await open({ runs: [a, b], plan: plannerWith(fromStop(a), fromStop(b)) }, { page });
    await p.js(() => { document.getElementById('setPanel')?.removeAttribute('hidden'); document.getElementById('options')?.setAttribute('open', ''); document.getElementById('fromForm').hidden = false; });
    const small = await p.js(() => [...document.querySelectorAll('button, select')].filter((b) => b.offsetWidth).flatMap((b) => {
      b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      const hit = (dx, dy) => { const e = document.elementFromPoint(x + dx, y + dy); return e && (b.contains(e) || (b.classList.contains('pick') && e.closest('.card') === b.closest('.card'))); };
      const bad = [];
      if (![[0, -21], [0, 21], [-21, 0], [21, 0]].every(([dx, dy]) => hit(dx, dy))) bad.push(`${b.id || b.className}: too small`);
      if (b.tagName === 'BUTTON' && !(b.getAttribute('aria-label') || b.textContent.trim())) bad.push(`${b.id || b.className}: no name`);
      return bad;
    }));
    assert.deepEqual(small, [], page);
  }
});

onPhone('the sky follows the real sun', async (open) => {
  const a = new Run('A', T - 5 * MIN);
  const day = Date.UTC(2026, 11, 26);
  // Sunrise near Bristol that day is about 08:15 and sunset about 16:08.
  for (const [h, m, want] of [[5, 0, 'night'], [8, 30, 'dawn'], [12, 0, 'day'], [15, 50, 'dusk'], [16, 30, 'dusk set'], [18, 0, 'night']]) {
    const p = await open({ runs: [a], plan: () => [] }, { start: day + (h * 60 + m) * MIN });
    assert.equal(await p.js(() => document.getElementById('sky').className), `sky ${want}`, `${h}:${m}`);
  }
});

onPhone("Alex's version starts in Brighton and keeps its own home, apart from the main version's", async (open) => {
  const a = new Run('A', T - 5 * MIN);
  const p = await open({ runs: [a], plan: () => [fromStop(a)], spread: () => ({}) }, { page: 'alex/index.html', storage: { 'hometime.home': { lat: 51.5, lon: -2.6, name: 'Main home' } } });
  assert.equal(await p.text('h1'), 'Home Time Alex’s version');
  assert.deepEqual(await p.js(() => [HOME_EDITION.centre.lat, JSON.parse(localStorage['hometime.home']).name, JSON.parse(localStorage['hometime-alex.home']).name]), [50.8229, 'Main home', 'Home']);
  assert.equal(p.sim.spreads.length, 0, "never uses timings learnt from Bristol's buses");
  assert.match(await p.hero(), /Stop 10/);
});

onPhone('an extra change has to save ten minutes, or the simpler journey is the one shown', async (open) => {
  // The 1 then the 3 comes first. The direct 2 comes 4 minutes later.
  const world = (later, { due = 9, delay = 0 } = {}) => {
    const a = new Run('A', T - 5 * MIN, { line: '1' }), c = new Run('C', T, { line: '3' }), d = new Run('D', T + (due - 10) * MIN, { line: '2', delay });
    const J = (home, ...legs) => journey(...legs, walk(Date.parse(legs.at(-1).endTime), T + home * MIN, END));
    return { runs: [a, c, d], plan: plannerWith(J(40, a.leg(10, 15), walk(T + 10 * MIN, T + 14 * MIN, { name: 'Stop 16' }), c.leg(16, 26)), J(40 + later, d.leg(10, 25))) };
  };
  const p = await open(world(8));
  await p.go(MIN);
  assert.match(await p.hero(), /\| 2 · .* \| Home by 17:48$/);
  assert.doesNotMatch(await p.text('#journeys'), /1 change|Stop 16/);
  await p.until(T + 11 * MIN); // the 2 has gone
  assert.doesNotMatch(await p.hero(), /\| 2 · /);

  const q = await open(world(14)); // here the change saves 14 minutes
  await q.go(MIN);
  assert.match(await q.hero(), /\| 1 · .* \| Home by 17:40/);

  // The direct bus is on its way but 7 minutes late, which makes it 15 minutes slower: the change is worth it after all.
  const r = await open(world(8, { due: 2, delay: 7 }));
  await r.go(MIN);
  assert.match(await r.text('#journeys'), /Stop 16|1 change/);
});

onPhone('time to get off: a strong vibration, over and over, until you touch the screen or a minute has gone', async (open) => {
  const a = new Run('A', T - 5 * MIN), b = new Run('B', T + 15 * MIN);
  const ride = async () => {
    const p = await open({ runs: [a, b], plan: plannerWith(fromStop(a), fromStop(b)) });
    await p.js(() => { window.__buzz = []; navigator.vibrate = (x) => { window.__buzz.push(x); return true; }; });
    await board(p, a);
    for (let i = 0; i < 80 && !(await p.banners()).some((x) => /Get off soon/.test(x)); i++) await p.ride(a, 10e3);
    assert.ok((await p.banners()).some((x) => /Get off soon/.test(x)));
    return p;
  };
  const strong = (p) => p.js(() => window.__buzz.filter((x) => Array.isArray(x) && x[0] >= 700).length);
  const p = await ride();
  await p.ride(a, 20e3);
  const n = await strong(p);
  assert.ok(n >= 5, `${n} times`);
  await p.js(() => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
  await p.ride(a, 20e3);
  assert.equal(await strong(p), n, 'stopped by a touch');
  const q = await ride();
  await q.ride(a, 90e3);
  const m = await strong(q);
  assert.ok(m >= 14 && m <= 19, `${m} times in a minute`);
});

onPhone('on a bus with no live signal, your own position shows the next stop, how far, and when', async (open) => {
  const a = new Run('A', T - 5 * MIN, { hidden: true, delay: 3 }), b = new Run('B', T + 45 * MIN);
  const p = await open({ runs: [a, b], plan: plannerWith(fromStop(a), fromStop(b)) });
  await p.until(T + 8 * MIN);
  await p.ride(a, 3.5 * MIN);
  assert.match(await p.hero(), /You're on the Y1 \| 7stops \| Get off at Stop 20, about 17:18 \| Home by 17:23/); // 3 minutes late, though no bus says so
  assert.match(await p.text('#heroWhy'), /^Next: Stop 14 · 1\.[78] miles to go$/);
  assert.match((await p.text('.steps')).replace(/\s+/g, ' '), /17:12 Stop 14 17:13 Stop 15 17:14 Stop 16 and 3 more before yours/);
  assert.equal(await p.js(() => document.querySelectorAll('#strip i').length), 11, 'every stop from yours to yours');
  // In traffic: a phone that isn't moving answers when asked (this test browser doesn't), so the signal isn't lost.
  const [lat, lon] = at(a.pos(p.sim.now));
  await p.js(`navigator.geolocation.getCurrentPosition = (ok) => setTimeout(() => ok({ coords: { latitude: ${lat}, longitude: ${lon}, accuracy: 10 } }), 10)`);
  await p.go(60e3);
  assert.doesNotMatch(await p.text('#heroWhy'), /estimated/);
  a.delay = 4;
  await p.ride(a, 5 * MIN); // two stops before yours
  assert.ok((await p.banners()).some((x) => /Get off soon: Stop 20/.test(x)));
});

onPhone('on a train: minutes to your station, and a tunnel does not lose you', async (open) => {
  const a = new Run('A', T - 60 * MIN), t = train('t1', T + 3 * MIN, T + 15 * MIN);
  const from = at(20), pos = (m) => { const f = Math.max(0, Math.min(1, (m - 3) / 12)); return [from[0] + f * (t.to.lat - from[0]), from[1] + f * (t.to.lon - from[1])]; };
  const its = [journey(t, walk(T + 15 * MIN, T + 19 * MIN, END))];
  const p = await open({ runs: [a], plan: plannerWith(...its) }, { pos: from });
  await p.until(T + 3 * MIN);
  for (let m = 3; m < 7; m += 1 / 6) { await p.move(pos(m)); await p.go(10e3); }
  assert.match(await p.hero(), /You're on the .* \| 8min \| Get off at Bristol Parkway, about 17:15/);
  assert.match(await p.text('#heroWhy'), /^Your stop is next · /);
  await p.js(() => { navigator.geolocation.getCurrentPosition = (ok, no) => setTimeout(() => no({ code: 2 }), 10); });
  await p.go(2 * MIN);
  assert.match(await p.text('#heroWhy'), /estimated, no GPS signal/);
  assert.match(await p.hero(), /\| 6min \| Get off at Bristol Parkway, about 17:15/);
});

/** Tap the bell on the journey whose first bus or train is `id`, opening its card first in the full view. */
const bell = (id) => `(() => {
  const find = () => [...document.querySelectorAll('.bell')].find((x) => x.dataset.watch.split('+')[0] === '${id}');
  for (let i = 0; !find() && i < document.querySelectorAll('.card').length; i++) document.querySelectorAll('.card')[i].click();
  find().click();
})()`;
const bellsOn = (p) => p.js(() => [...document.querySelectorAll('.bell.on')].map((b) => b.dataset.watch));

for (const page of ['index.html', 'compact/index.html']) onPhone(`an alert on a later journey stops the ones for earlier journeys (${page})`, async (open) => {
  const [a, b, c] = [10, 25, 40].map((m, i) => new Run('ABC'[i], T + m * MIN));
  const p = await open({ runs: [a, b, c], plan: plannerWith(...[a, b, c].map((r) => afterWalk(r, 5))) }, { page, push: true, pos: WALK_AWAY });
  assert.deepEqual(p.watching(), ['A'], 'the next one, until you choose');
  await p.js(bell('B')); await p.go(1000);
  assert.deepEqual(p.watching(), ['B'], 'the Worker is told straight away');
  assert.deepEqual(await bellsOn(p), ['B']);
  await p.js(bell('C')); await p.go(1000);
  assert.deepEqual(p.watching(), ['C'], 'the latest choice wins');
  // A runs 8 min late and its time to leave comes and goes: nothing is said, and you're not taken to be on it.
  a.delay = 8;
  await p.until(T + 32 * MIN);
  assert.deepEqual(await p.banners(), []);
  assert.deepEqual(p.watching(), ['C']);
  await p.until(T + 46 * MIN);
  assert.ok((await p.banners()).some((x) => /Time to leave for the 17:50/.test(x)));
});

onPhone('earlier journeys are watched again if you turn the later alert off, or that one is cancelled', async (open) => {
  const a = new Run('A', T + 10 * MIN), b = new Run('B', T + 25 * MIN), later = afterWalk(b, 5);
  const p = await open({ runs: [a, b], plan: () => [afterWalk(a, 5), later] }, { push: true, pos: WALK_AWAY });
  await p.js(bell('B')); await p.go(1000);
  assert.deepEqual(p.watching(), ['B']);
  await p.js(bell('B')); await p.go(1000);
  assert.deepEqual(p.watching(), ['A']);
  await p.js(bell('B')); await p.go(1000);
  assert.deepEqual(p.watching(), ['B']);
  await p.js(bell('A')); await p.go(1000);
  assert.deepEqual(p.watching().sort(), ['A', 'B'], 'you can still ask for an earlier one as well');
  await p.js(bell('A')); await p.go(1000);
  later.legs.find((l) => l.tripId).cancelled = true;
  await p.go(3 * MIN);
  assert.deepEqual(p.watching(), ['A']);
});
