// Run with: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const O = createRequire(import.meta.url)('../odds.js');

const MIN = 60e3, T0 = Date.parse('2026-06-01T17:00:00Z');
const at = (min) => T0 + min * MIN;
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} should be within ${tol} of ${b}`);
const flat = (x) => ({ q: Array(19).fill(x) });
const scaled = (k) => ({ q: O.spreadFor(null, { match: 'exact', aheadMin: 15 }).q.map((x) => x * k) });
const exact = O.spreadFor(null, { match: 'exact', aheadMin: 15 });

test('works as a plain browser script', () => {
  const box = {};
  vm.runInNewContext(fs.readFileSync(new URL('../odds.js', import.meta.url), 'utf8'), box);
  assert.deepEqual(Object.keys(box.HomeOdds), Object.keys(O));
});

test('spread: route first, then overall, then the built-in estimate', () => {
  const cell = (n, x) => ({ n, q: Array.from({ length: 19 }, (_, i) => x + i) });
  const model = { v: 1, cells: { 'exact|5-10': cell(60, 0) }, routes: { Y1: { 'exact|5-10': cell(60, 5) }, 2: { 'exact|5-10': cell(59, 9) } } };
  const get = (route, m = model, more) => O.spreadFor(m, { match: 'exact', aheadMin: 5, route, ...more });
  assert.equal(get('y1').source, 'route');
  assert.equal(get('y1').q[0], 5);
  assert.equal(get('2').source, 'overall', '59 buses is too few');
  assert.equal(get('constructor').source, 'overall');
  assert.equal(get('Y1', model, { aheadMin: 10 }).source, 'estimate', '10 belongs to 10-20');
  assert.equal(get('Y1', { ...model, v: 2 }).source, 'estimate');
  assert.equal(get('9', { v: 1, cells: { 'exact|5-10': { n: 500, q: [1, 2, 3] } } }).source, 'estimate');
  assert.equal(get('Y1', model, { match: 'time' }).source, 'route', "live.js's name for an exact match");
});

test('built-in spreads average 1.7 and 2.5 minutes, and grow with distance', () => {
  const size = (match, aheadMin) => { // average |error| from the chance of each size
    const s = O.spreadFor(null, { match, aheadMin });
    assert.equal(s.estimate, true);
    let sum = 0;
    for (let x = 0; x < 40; x += 0.02) sum += 0.02 * (O.catchChance({ spareMin: -x - 0.01, spread: s }) + 1 - O.catchChance({ spareMin: x + 0.01, spread: s }));
    return sum;
  };
  near(size('exact', 15), 1.7, 0.05);
  near(size('near', 15), 2.5, 0.07);
  assert.ok(size('exact', 2) < size('exact', 7) && size('exact', 7) < size('exact', 15) && size('exact', 15) < size('exact', 30));
});

test('catchChance: even with nothing in hand, better with more', () => {
  near(O.catchChance({ spareMin: 0, spread: exact }), 0.5, 1e-9);
  near(O.catchChance({ spareMin: 1, spread: exact }), 1 - 0.5 * Math.exp(-1 / 1.7), 0.01);
  let last = 0;
  for (let m = -30; m <= 30; m += 0.5) { const c = O.catchChance({ spareMin: m, spread: exact }); assert.ok(c >= last && c <= 1); last = c; }
  assert.equal(O.catchChance({ spareMin: 0, spread: flat(0) }), 1, 'a bus that is never early waits for nobody but you');
  assert.equal(O.catchChance({ spareMin: -1, spread: flat(0) }), 0);
  assert.equal(O.catchChance({}), null);
});

test('leaveMargin: a longer gap or a wider spread means more in hand', () => {
  const m = (gapMin, spread = exact) => O.leaveMargin({ gapMin, spread }).margin;
  assert.ok(m(5) < m(15) && m(15) < m(60));
  assert.ok(m(30, scaled(0.5)) < m(30) && m(30) < m(30, scaled(2)));
  assert.equal(m(30, flat(0)), 0);
  assert.equal(m(30, flat(-3)), 3, 'always 3 early: be there 3 early');
  assert.equal(m(30, flat(4)), 0, 'always late: no margin, never a negative one');
});

test('leaveMargin agrees with brute force', () => {
  let a = 7;
  const u = () => { a = (Math.imul(a, 1103515245) + 12345) & 0x7fffffff; return (a + 0.5) / 0x80000000; };
  const err = () => { const s = u() < 0.5 ? -1 : 1; return s * -1.7 * Math.log(u()); };
  for (const gap of [5, 10, 30]) {
    const wait = (m) => {
      let sum = 0;
      const n = 60000;
      for (let i = 0; i < n; i++) { let k = 0, t = err(); while (t < -m) t = ++k * gap + err(); sum += t + m; }
      return sum / n;
    };
    const got = O.leaveMargin({ gapMin: gap, spread: exact });
    near(wait(got.margin), got.wait, 0.12, `gap ${gap}`);
    for (const other of [0, 1, 2, 3, 5, 7]) assert.ok(wait(got.margin) <= wait(other) + 0.1, `gap ${gap}: ${other} beat ${got.margin}`);
  }
});

test('leaveMargin: unknown gap is 30, caps hold, walk is added on', () => {
  const thirty = O.leaveMargin({ gapMin: 30, spread: exact, walkMin: 8 });
  assert.equal(thirty.leaveBefore, 8 + thirty.margin);
  assert.equal(thirty.assumedGap, false);
  for (const gapMin of [undefined, null, NaN, 0, -5, '12']) {
    const r = O.leaveMargin({ gapMin, spread: exact });
    assert.deepEqual([r.margin, r.gap, r.assumedGap, r.leaveBefore], [thirty.margin, 30, true, null]);
  }
  const last = O.leaveMargin({ gapMin: Infinity, spread: scaled(50) });
  assert.ok(last.margin <= 15 && Number.isFinite(last.wait) && !last.assumedGap);
  assert.ok(O.leaveMargin({ gapMin: 2, spread: scaled(50) }).margin <= 2, 'never more than the gap');
});

test('connection: safe, tight and unlikely', () => {
  const c = (spare, extra) => O.connection({ arrive: at(0), depart: at(spare + 2), changeSec: 120, arriveSpread: exact, departSpread: exact, ...extra });
  assert.deepEqual([c(8).state, c(3).state, c(-2).state], ['safe', 'tight', 'unlikely']);
  near(c(0).chance, 0.5, 0.01);
  near(1 - c(1).chance, 0.36, 0.02, 'two Laplace errors, 1 min spare'); // exactly (1 + s/2b)·exp(-s/b)/2
  near(1 - c(3).chance, 0.16, 0.02);
  assert.equal(c(1, { arriveSpread: flat(0), departSpread: flat(0) }).chance, 1);
  assert.equal(c(3, { arrive: new Date(at(0)).toISOString() }).chance, c(3).chance);
  assert.deepEqual(O.connection({ arrive: at(0) }), { chance: null, state: null, spareMin: null });
});

const trip = (spare = 3) => ({
  legs: [
    { depart: at(0), arrive: at(20), departSpread: exact, arriveSpread: exact },
    { depart: at(20 + 2 + spare), arrive: at(45), changeSec: 120, departSpread: exact, arriveSpread: exact, next: [{ depart: at(55), arrive: at(75) }] },
  ],
  walkHomeSec: 300,
});

test('homeRange: no uncertainty gives the timetable', () => {
  const sure = { departSpread: flat(0), arriveSpread: flat(0) };
  const t = trip();
  const r = O.homeRange({ ...t, legs: t.legs.map((l) => ({ ...l, ...sure })) });
  assert.deepEqual(r, { typical: at(50), late: at(50), missed: [0, 0], assumed: 0, runs: 400 });
});

test('homeRange: chance of missing a change agrees with connection()', () => {
  for (const spare of [0, 3, 6]) {
    const t = trip(spare);
    const r = O.homeRange({ ...t, correlation: 0, runs: 2000 });
    const c = O.connection({ arrive: at(20), depart: t.legs[1].depart, changeSec: 120, arriveSpread: exact, departSpread: exact });
    near(r.missed[1], 1 - c.chance, 0.04, `spare ${spare}`);
  }
});

test('homeRange: missing the change means the next option, or a different way home', () => {
  const t = trip(-6);
  const r = O.homeRange(t);
  assert.ok(r.missed[1] > 0.8);
  near((r.typical - at(80)) / MIN, 0, 1);
  t.legs[1].next = [{ depart: at(30), home: at(60) }];
  near((O.homeRange(t).typical - at(60)) / MIN, 0, 1, 'home already includes the last walk');
  t.legs[1].next = [];
  const none = O.homeRange(t);
  assert.ok(none.assumed > 0.8);
  near((none.typical - at(80)) / MIN, 0, 1, 'half an hour later than planned');
});

test('homeRange: buses delayed together miss each other less', () => {
  const miss = (correlation) => O.homeRange({ ...trip(2), correlation, runs: 2000 }).missed[1];
  assert.ok(miss(0) > miss(0.5) && miss(0.5) > miss(1));
});

test('homeRange: setting off too late misses the first bus', () => {
  const t = trip(); t.legs[0].changeSec = 600;
  assert.equal(O.homeRange(t).missed[0], 0, 'no start: assume you catch it');
  assert.ok(O.homeRange({ ...t, start: at(0) }).missed[0] > 0.95);
  assert.ok(O.homeRange({ ...t, start: at(-25) }).missed[0] < 0.05);
});

test('homeRange: same answer every time, and small changes stay small', () => {
  const a = O.homeRange(trip());
  O.homeRange({ ...trip(), seed: 5 });
  assert.deepEqual(O.homeRange(trip()), a);
  const t = trip();
  for (const l of t.legs) { l.depart += 5000; l.arrive += 5000; for (const x of l.next || []) { x.depart += 5000; x.arrive += 5000; } }
  assert.equal(O.homeRange(t).typical - a.typical, 5000);
  assert.ok(a.late >= a.typical);
});

const bus = (name, eta, home, more) => ({ name, eta: at(eta), home: at(home), match: 'exact', live: true, last: false, ...more });
const advice = (...o) => { const r = O.boardingAdvice(o); return [r.action, r.take?.name, r.skip.map((x) => x.name).join()]; };

test('boardingAdvice: let one go only for a tracked bus home 3 minutes sooner', () => {
  assert.deepEqual(advice(bus('2', 7, 30), bus('1', 2, 36)), ['let-go', '2', '1']);
  assert.equal(O.boardingAdvice([bus('2', 7, 30), bus('1', 2, 36)]).soonerMin, 6);
  assert.deepEqual(advice(bus('1', 2, 33), bus('2', 7, 30)), ['let-go', '2', '1'], 'exactly 3');
  const stay = ['first', '1', ''];
  assert.deepEqual(advice(bus('1', 2, 32.9), bus('2', 7, 30)), stay);
  assert.deepEqual(advice(bus('1', 2, 36), bus('2', 7, 37)), stay);
  for (const bad of [{ match: 'near' }, { match: 'guess' }, { match: 'timetable' }, { match: undefined }, { live: false }, { live: undefined }, { stale: true }, { held: true }, { last: true }, { last: undefined }, { home: undefined }]) {
    assert.deepEqual(advice(bus('1', 2, 40), bus('2', 7, 30, bad)), stay, JSON.stringify(bad));
  }
  assert.deepEqual(advice(bus('1', 2, 40, { last: true }), bus('2', 7, 30)), stay, 'never let the last bus go');
  assert.deepEqual(advice(bus('1', 2, 40, { cancelled: true }), bus('2', 7, 30, { match: 'near' })), ['first', '2', '']);
});

test('boardingAdvice: buses in between', () => {
  assert.deepEqual(advice(bus('1', 2, 40), bus('X', 4, 31), bus('Y', 5, 38), bus('2', 7, 30)), ['let-go', '2', '1,Y']);
  assert.deepEqual(advice(bus('1', 2, 40), bus('Y', 5, 38, { last: true }), bus('2', 7, 30)), ['first', '1', '']);
  assert.deepEqual(advice(), ['none', undefined, '']);
});

test('words', () => {
  const say = { 0: 'very unlikely', 0.09: '1 in 10', 0.24: '1 in 4', 0.35: '1 in 3', 0.5: 'about even', 0.68: '2 in 3', 0.9: '9 in 10', 0.95: '19 in 20', 1: 'almost certain' };
  for (const [c, w] of Object.entries(say)) assert.equal(O.words(+c), w);
  for (const bad of [undefined, null, NaN, -0.1, 1.2, 90, '0.5']) assert.equal(O.words(bad), '');
  for (let c = 0; c <= 1; c += 0.01) assert.ok(!O.words(c).includes('%'));
});

test('nothing throws, or answers with NaN, on missing or absurd input', () => {
  const junk = [undefined, null, NaN, Infinity, -Infinity, 0, -1, 1e300, '', 'x', true, [], {}, [null], { q: [1] }, { q: Array(19).fill(NaN) }, { q: Array(19).fill(1e300) }, new Date(NaN)];
  const check = (r) => JSON.stringify(r, (k, v) => { if (typeof v === 'number') assert.ok(Number.isFinite(v), `${k} is ${v}`); return v; });
  for (const a of junk) {
    check(O.catchChance(a)); check(O.leaveMargin(a)); check(O.connection(a)); check(O.homeRange(a)); O.boardingAdvice(a); O.words(a); O.spreadFor(a, a);
    for (const b of junk) {
      check(O.spreadFor({ v: 1, cells: a, routes: b }, { match: a, aheadMin: b, route: a }).q);
      check(O.catchChance({ spareMin: a, spread: b }));
      check(O.leaveMargin({ gapMin: a, spread: b, walkMin: a }));
      check(O.connection({ arrive: a, depart: b, changeSec: a, arriveSpread: b, departSpread: a }));
      check(O.homeRange({ legs: [{ depart: at(0), arrive: at(9), changeSec: a, departSpread: b, next: a }, { depart: at(9), arrive: at(19), next: [a, b, { depart: a, arrive: b }] }], start: a, walkHomeSec: b, correlation: a, seed: b, runs: 50 }));
      check(O.homeRange({ legs: [a, b] })); check(O.homeRange({ legs: [{ depart: a, arrive: b }] }));
      O.boardingAdvice([a, b, { eta: a, home: b, match: a, live: b }]);
    }
  }
});

test('six journeys recalculated in under 20 ms', () => {
  const journey = (i) => {
    const legs = [0, 1, 2].map((k) => ({ depart: at(i + k * 25), arrive: at(i + k * 25 + 18), changeSec: 180, departSpread: exact, arriveSpread: exact,
      next: [1, 2, 3].map((n) => ({ depart: at(i + k * 25 + n * 12), arrive: at(i + k * 25 + 18 + n * 12) })) }));
    const m = O.leaveMargin({ gapMin: 10 + i, spread: O.spreadFor(null, { match: 'exact', aheadMin: 12 }), walkMin: 6 });
    O.catchChance({ spareMin: m.margin, spread: exact });
    for (let k = 1; k < 3; k++) O.connection({ arrive: legs[k - 1].arrive, depart: legs[k].depart, changeSec: 180, arriveSpread: exact, departSpread: exact });
    return O.homeRange({ legs, walkHomeSec: 240, start: at(i - 12) });
  };
  const times = [];
  for (let r = 0; r < 9; r++) {
    const t = performance.now();
    for (let i = 0; i < 6; i++) journey(i);
    O.boardingAdvice([bus('1', 2, 36), bus('2', 7, 30)]);
    times.push(performance.now() - t);
  }
  const middle = [...times].sort((a, b) => a - b)[4];
  console.log(`six journeys: first ${times[0].toFixed(1)} ms, middle ${middle.toFixed(1)} ms`);
  assert.ok(middle < 20, `${middle} ms`);
});

/* ---- when to leave ---- */

test('leaveTime: walk and minutes in hand before it is due, more for a longer wait or a less certain time', () => {
  const leave = (more) => O.leaveTime({ due: at(20), walkSec: 360, gapMin: 30, match: 'exact', ...more });
  const p = leave();
  assert.equal(p.latest, at(14));
  assert.equal((p.latest - p.at) / MIN, O.leaveMargin({ gapMin: 30, spread: O.spreadFor(null, { match: 'exact', aheadMin: 8 }) }).margin);
  assert.ok(leave({ gapMin: 60 }).at < p.at && leave({ gapMin: 8 }).at > p.at);
  assert.ok(leave({ match: 'timetable' }).at < p.at);
  assert.equal(leave({ gapMin: null }).at, p.at, 'unknown counts as 30');
  for (const g of [1, 5, 30, 1e9, NaN, -3, 'x']) assert.ok(leave({ gapMin: g }).at <= p.latest, 'never makes you run');
  for (const bad of [{ due: null }, { due: 'soon' }, { walkSec: NaN }, { walkSec: -1 }]) assert.equal(leave(bad), null);
  assert.equal(O.leaveTime(), null);
});

test('leaveBy: never in the past while a walk would do; leaveWhy: only when it makes a minute of difference', () => {
  const p = { at: at(10), latest: at(14), gapMin: 30 };
  assert.deepEqual([5, 12, 14, 16].map((m) => (O.leaveBy(p, at(m)) - T0) / MIN), [10, 12, 14, 14]);
  assert.equal(O.leaveWhy(p, at(14), at(0)), "Miss it and you're home 30 min later, so this leaves 4 min in hand");
  assert.equal(O.leaveWhy({ ...p, gapMin: null }, at(14), at(0)), 'This leaves 4 min in hand');
  assert.equal(O.leaveWhy(p, at(10.9), at(0)), '');
  assert.equal(O.leaveWhy(p, at(14), at(14)), '', 'nothing left in hand');
  assert.equal(O.leaveWhy(null, at(14), at(0)), '');
});

test('missWords and learntFrom', () => {
  assert.deepEqual([0.25, 0.5, 1, 0, NaN].map(O.missWords), ['about 1 in 4 to miss it', 'about even odds of missing it', 'almost certain to miss it', 'very unlikely to miss it', '']);
  const q = Array.from({ length: 19 }, (_, i) => i - 9);
  const m = { v: 1, cells: { 'exact|0-5': { n: 412, q }, 'exact|5-10': { n: 390, q } }, routes: { Y1: { 'near|0-5': { n: 59, q } } } };
  assert.equal(O.learntFrom([m, null, 'x']), 412); // the same buses are in both groups, so they aren't added up
  assert.equal(O.learntFrom([{ v: 1, cells: { 'exact|0-5': { n: 59, q } }, routes: {} }]), 0);
  assert.equal(O.learntFrom(), 0);
});

test('leaveTime is never later than the planner and live times alone would say', () => {
  const plan = (plain, gapMin) => O.leaveTime({ due: at(20), walkSec: 304, gapMin, match: 'exact', plain });
  assert.equal(plan(at(14), 2).at, at(14), 'the planner allows 6 minutes for a 5:04 walk');
  assert.ok(plan(at(14), 60).at < at(14), 'earlier is still fine');
  assert.equal(plan(undefined, 2).at, plan(NaN, 2).at);
});
