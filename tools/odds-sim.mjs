// Does the "minutes in hand" rule beat today's? Made-up bus services, not real ones.
// Run with: node tools/odds-sim.mjs [trips per row]
//
// Each trip aims for one bus. When you decide to leave, live tracking says it's D minutes late, and it then turns up
// e minutes after that estimate. You board the first bus to come once you're at the stop, whichever run it is.
//   today      reach the stop at the timetabled time, moved by the real leaveShift() from live.js
//   timetable  reach the stop at the timetabled time, ignoring live times
//   new        reach the stop leaveMargin() minutes before the live estimate, using the built-in spread
//   learned    the same, with percentiles from 5,000 separate buses of the same service (what the recorder would give)
// Unless a row says otherwise, the walk takes exactly as long as planned, the planner gets you there right on the
// timetabled minute, and the gap between buses is known.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { leaveShift } = require('../live.js');
const { leaveMargin, spreadFor } = require('../odds.js');

const TRIPS = Math.max(1000, Number(process.argv[2]) || 40000);
const GAPS = [5, 10, 15, 30, 60];
const RULES = ['today', 'timetable', 'new', 'learned'];

function rng(seed) {
  let a = seed >>> 0;
  const u = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const exp = (m) => -m * Math.log(1 - u());
  const normal = () => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());
  const laplace = (m) => (u() < 0.5 ? -1 : 1) * exp(m);
  return { u, exp, normal, laplace };
}
const lateness = (r) => -1.5 + r.exp(3); // from 1.5 min early to well late, 1.5 on average

// Each returns a function giving [D, e] for one bus after another of an evening.
// m is the average size of e, except where noted.
const independent = (err) => (r) => () => { const d = lateness(r); return [d, err(r, d)]; };
const SHAPES = {
  'Laplace (as assumed)': independent((r) => r.laplace(1.7)),
  'Normal': independent((r) => 1.7 * Math.sqrt(Math.PI / 2) * r.normal()),
  'Late buses catch up': independent((r, d) => -Math.max(0, d) * r.u() * 0.8 + r.laplace(1.2)),
  'Slips later': independent((r) => r.exp(2.3) - 0.7),
  'Heavy tails': independent((r) => { // Student t, 2 degrees of freedom: its average size is √2
    const t = r.normal() / Math.sqrt(r.exp(1)); return Math.max(-60, Math.min(60, (1.7 / Math.SQRT2) * t));
  }),
  'Correlated': (r) => { // the evening's traffic hits every bus's lateness and error alike
    const evening = r.normal();
    return () => { const own = r.normal(); return [1.5 + 2 * evening + 1.5 * r.normal(), 1.7 * Math.sqrt(Math.PI / 2) * (Math.sqrt(0.7) * evening + Math.sqrt(0.3) * own)]; };
  },
  'Errors half the default': independent((r) => r.laplace(0.85)),
  'Errors double the default': independent((r) => r.laplace(3.4)),
  'Errors a quarter of the default': independent((r) => r.laplace(0.425)),
};
// The same Laplace service with one of the other assumptions broken.
//   slack: minutes early the planner gets you to the stop (helps today and timetable; the new rule works from the walk)
//   walk: typical variation in how long you take to walk; blind: the new rule isn't told the gap
const TWISTS = {
  'Planner leaves 2 min slack': { slack: 2 },
  'Slack 2 min, errors a quarter of the default': { slack: 2, service: 'Errors a quarter of the default' },
  'Walk varies by 1.5 min': { walk: 1.5 },
  'Gap unknown (30 assumed)': { blind: true },
};

function learn(service, seed) {
  const r = rng(seed), e = [];
  for (let i = 0; i < 5000; i++) e.push(service(r)()[1]);
  e.sort((a, b) => a - b);
  return { q: Array.from({ length: 19 }, (_, i) => e[Math.floor(((i + 1) / 20) * e.length)]) };
}

function simulate(service, gap, seed, { slack = 0, walk = 0, blind = false } = {}) {
  const builtIn = spreadFor(null, { match: 'exact', aheadMin: 15 });
  const inHand = leaveMargin({ gapMin: blind ? null : gap, spread: builtIn }).margin;
  const inHandLearned = leaveMargin({ gapMin: blind ? null : gap, spread: learn(service, seed + 1) }).margin;
  const r = rng(seed), sum = RULES.map(() => 0), miss = RULES.map(() => 0), diff = RULES.map(() => 0), diff2 = RULES.map(() => 0);
  let longer = 0;
  const before = Math.ceil(30 / gap), after = Math.ceil(90 / gap) + 1;
  for (let i = 0; i < TRIPS; i++) {
    const bus = service(r), [D, e] = bus(), actual = D + e, times = [actual];
    for (let k = -before; k <= after; k++) if (k) { const [d, x] = bus(); times.push(k * gap + d + x); }
    const eta = D * 60e3;
    const late = walk ? walk * r.normal() : 0;
    const there = [leaveShift(eta, 0) / 60e3 - slack, -slack, D - inHand, D - inHandLearned].map((t) => t + late);
    const waits = there.map((at) => { let t = Infinity; for (const x of times) if (x >= at && x < t) t = x; return t - at; });
    if (waits[2] > waits[0]) longer++;
    waits.forEach((w, j) => {
      if (!Number.isFinite(w)) throw new Error('simulation ran out of buses');
      sum[j] += w; if (actual < there[j]) miss[j]++;
      const d = w - waits[0]; diff[j] += d; diff2[j] += d * d;
    });
  }
  return RULES.map((_, j) => {
    const mean = diff[j] / TRIPS, se = Math.sqrt(Math.max(0, diff2[j] / TRIPS - mean * mean) / TRIPS);
    return { miss: miss[j] / TRIPS, wait: sum[j] / TRIPS, diff: mean, se, longer: longer / TRIPS, margin: j === 2 ? inHand : j === 3 ? inHandLearned : null };
  });
}

console.log(`${TRIPS} trips per row. Each cell: missed-bus rate / mean total wait in minutes. (n) = minutes in hand.\nLast column: share of trips where new waits longer than today, usually by standing at the stop a bit more.\n`);
const worse = [];
let s = 1;
const rows = [...Object.entries(SHAPES).map(([name, service]) => [name, service, {}]),
  ...Object.entries(TWISTS).map(([name, t]) => [name, SHAPES[t.service || 'Laplace (as assumed)'], t])];
for (const [name, service, twist] of rows) {
  console.log(`${name}\n  gap  ${RULES.map((x) => x.padEnd(20)).join('')}new longer`);
  for (const gap of GAPS) {
    const res = simulate(service, gap, 1000 * s++, twist);
    console.log(`  ${String(gap).padEnd(5)}${res.map((x) => `${(100 * x.miss).toFixed(0).padStart(3)}% / ${x.wait.toFixed(1)}${x.margin == null ? '' : ` (${x.margin})`}`.padEnd(20)).join('')}${(100 * res[2].longer).toFixed(0)}%`);
    const [today, table, now, learned] = res;
    if (now.diff > 2 * now.se) worse.push(`new waits ${now.diff.toFixed(2)} min longer than today: ${name}, gap ${gap}`);
    if (now.wait > table.wait + 0.02) worse.push(`new waits ${(now.wait - table.wait).toFixed(2)} min longer than timetable: ${name}, gap ${gap}`);
    if (now.miss > today.miss + 0.005) worse.push(`new misses more than today (${(100 * now.miss).toFixed(0)}% v ${(100 * today.miss).toFixed(0)}%): ${name}, gap ${gap}`);
    if (now.miss > table.miss + 0.005) worse.push(`new misses more than timetable (${(100 * now.miss).toFixed(0)}% v ${(100 * table.miss).toFixed(0)}%): ${name}, gap ${gap}`);
    if (learned.diff > 2 * learned.se) worse.push(`learned waits ${learned.diff.toFixed(2)} min longer than today: ${name}, gap ${gap}`);
    if (learned.wait > now.wait + 0.02) worse.push(`learned waits ${(learned.wait - now.wait).toFixed(2)} min longer than new: ${name}, gap ${gap}`);
  }
  console.log('');
}
console.log(worse.length ? `Where the new rule loses:\n  ${worse.join('\n  ')}` : 'The new rule never lost.');
