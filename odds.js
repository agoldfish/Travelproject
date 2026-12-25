/* Home Time — odds: how sure are we, and what's the best thing to do about it? (no DOM; app, Worker and Node)
 *
 * Everything works from a "spread": how far real arrivals land from predicted ones.
 * Error e = actual minus predicted arrival, in minutes. Negative = the bus came early, which is what makes you miss it.
 * A spread is 19 numbers, the 5th, 10th … 95th percentiles of e, looked up with spreadFor().
 * Times are ms since 1970 (Dates and ISO strings work too). Nothing here throws on missing or silly input.
 */
(function (root) {
  'use strict';

  const MIN = 60e3;
  const ENOUGH = 60;          // a measured cell needs this many buses behind it
  const UNKNOWN_GAP = 30;     // minutes to the next bus when nobody knows
  const MAX_GAP = 180;        // a longer gap (or "no more tonight") counts as this
  const MAX_MARGIN = 15;      // never ask for more minutes in hand than this
  const STEP = 0.25;          // margins are tried every quarter minute
  const MAX_ERR = 60;         // an error over an hour is bad data
  const SAFE = 0.9, UNLIKELY = 0.5; // connection states
  const LET_GO_MIN = 3;       // a later bus must get you home this much sooner
  const MAX_LEGS = 8, MAX_OPTIONS = 4;

  const obj = (x) => (x && typeof x === 'object' ? x : {});
  const own = (o, k) => (o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
  const num = (x, or) => (typeof x === 'number' && Number.isFinite(x) ? x : or);
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const when = (t) => {
    const v = typeof t === 'string' ? Date.parse(t) : t instanceof Date ? t.getTime() : t;
    return typeof v === 'number' && Math.abs(v) <= 8.64e15 ? v : NaN;
  };

  /* ---------------- the spread ---------------- */

  // Average error in minutes, 10–20 min ahead. Only exact (1.7) and near (2.5) come from a replay, and that averaged
  // every horizon up to 20 min. The train and timetable figures and the scaling by distance are guesses.
  const MEAN_ERR = { exact: 1.7, near: 2.5, timetable: 3, train: 1.5 };
  const SCALE = { '0-5': 0.5, '5-10': 0.75, '10-20': 1, '20+': 1.4 };

  /** live.js says 'time' or 'ref' for an exact match and 'guess' for a loose one. No match means timetable only. */
  function matchKind(m) {
    if (m === 'time' || m === 'ref') return 'exact';
    if (m === 'guess') return 'near';
    return own(MEAN_ERR, m) ? m : 'timetable';
  }
  const aheadKey = (min) => { const a = num(min, 15); return a < 5 ? '0-5' : a < 10 ? '5-10' : a < 20 ? '10-20' : '20+'; };

  function builtIn(match, ahead) {
    const b = MEAN_ERR[match] * (match === 'timetable' ? 1 : SCALE[ahead]); // a timetable is no surer close up
    const q = [];
    for (let i = 1; i <= 19; i++) { const p = i / 20; q.push(p === 0.5 ? 0 : p < 0.5 ? b * Math.log(2 * p) : -b * Math.log(2 - 2 * p)); }
    return q;
  }

  /** 19 usable numbers in order, or null. */
  function goodQuantiles(q) {
    if (!Array.isArray(q) || q.length !== 19 || !q.every((x) => typeof x === 'number' && Number.isFinite(x))) return null;
    return q.map((x) => clamp(x, -MAX_ERR, MAX_ERR)).sort((a, b) => a - b);
  }

  /**
   * The spread for a prediction: this route's own if it has enough buses, else every route's, else a built-in estimate.
   *   model: the measured table (see CONTRACT), or null
   *   match: 'exact' | 'near' | 'timetable' | 'train' (or live.js's matchedBy); aheadMin: minutes until it's due; route: 'Y1'
   * Returns { q, n, source: 'route' | 'overall' | 'estimate', estimate, match, ahead }.
   */
  function spreadFor(model, opts) {
    const { match: m, aheadMin, route } = obj(opts);
    const match = matchKind(m), ahead = aheadKey(aheadMin), key = `${match}|${ahead}`;
    const table = obj(model).v === 1 ? model : null;
    const line = String(typeof route === 'string' || typeof route === 'number' ? route : '').trim().toUpperCase();
    for (const [source, cells] of [['route', own(own(table, 'routes'), line)], ['overall', own(table, 'cells')]]) {
      const cell = own(cells, key), q = goodQuantiles(own(cell, 'q'));
      if (q && num(cell.n, 0) >= ENOUGH) return { q, n: cell.n, source, estimate: false, match, ahead };
    }
    return { q: builtIn(match, ahead), n: 0, source: 'estimate', estimate: true, match, ahead };
  }

  /**
   * Turn 19 numbers into a smooth curve: straight lines between them, and beyond the ends tails that keep fading
   * at the rate of the last two.
   *   at(p): the error that a share p of buses come in under; below(x): the share that come in under error x.
   */
  function curve(spread) {
    const q = goodQuantiles(Array.isArray(spread) ? spread : obj(spread).q) || builtIn('exact', '10-20');
    const lo = (q[1] - q[0]) / Math.LN2, hi = (q[18] - q[17]) / Math.LN2;
    const at = (p) => {
      if (p <= 0.05) return Math.max(-MAX_ERR, q[0] + lo * Math.log(Math.max(p, 1e-9) / 0.05));
      if (p >= 0.95) return Math.min(MAX_ERR, q[18] - hi * Math.log(Math.max(1 - p, 1e-9) / 0.05));
      const f = p * 20 - 1, i = Math.min(17, Math.floor(f));
      return q[i] + (f - i) * (q[i + 1] - q[i]);
    };
    const below = (x) => {
      if (x <= q[0]) return lo > 0 ? 0.05 * Math.exp((x - q[0]) / lo) : 0;
      if (x > q[18]) return hi > 0 ? 1 - 0.05 * Math.exp((q[18] - x) / hi) : 1;
      let i = 1;
      while (q[i] < x) i++;
      return (i + (x - q[i - 1]) / (q[i] - q[i - 1])) / 20;
    };
    return { at, below };
  }

  /** n equally likely errors, smallest first. */
  function evenly(c, n) {
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = c.at((i + 0.5) / n);
    return out;
  }

  /* ---------------- catching one bus ---------------- */

  /** Chance (0–1) of catching a bus if you reach the stop spareMin before it's predicted; null if spareMin is unknown. */
  function catchChance(opts) {
    const { spareMin, spread } = obj(opts);
    return typeof spareMin !== 'number' || Number.isNaN(spareMin) ? null : clamp(1 - curve(spread).below(-spareMin), 0, 1);
  }

  /**
   * How many minutes to have in hand at the stop. Tries each margin and keeps the one with the smallest average wait,
   * counting the wait for the next bus whenever this one beats you to the stop.
   *   gapMin: minutes to the next useful bus. Unknown counts as 30; Infinity means there isn't one.
   *   walkMin: walk to the stop, only used for leaveBefore. The walk time is taken as exact.
   * Returns { margin, leaveBefore (minutes before the predicted arrival to set off, null if the walk is unknown),
   *   chance (of catching it), wait (average minutes), gap (the one used), assumedGap (true if it was unknown) }.
   */
  function leaveMargin(opts) {
    const { gapMin, spread, walkMin } = obj(opts);
    const known = typeof gapMin === 'number' && gapMin > 0;
    const gap = known ? clamp(gapMin, 1, MAX_GAP) : UNKNOWN_GAP;
    const c = curve(spread), N = 400, e = evenly(c, N);
    const after = new Array(N + 1).fill(0); // after[k]: sum of the errors from k up
    for (let i = N - 1; i >= 0; i--) after[i] = after[i + 1] + e[i];
    const mean = after[0] / N;
    // Average wait if you're there x minutes before a bus is predicted, and missing it costs `missed`.
    const wait = (x, missed) => {
      let a = 0, b = N;
      while (a < b) { const mid = (a + b) >> 1; if (e[mid] < -x) a = mid + 1; else b = mid; }
      return (after[a] + (N - a) * x + a * missed) / N;
    };
    // The next bus can be early too, so it gets the same treatment; the one after that is taken as average.
    const total = (m) => wait(m, wait(m + gap, Math.max(0, m + 2 * gap + mean)));
    let best = 0, least = total(0);
    const top = Math.min(MAX_MARGIN, gap);
    for (let m = STEP; m <= top; m += STEP) { const w = total(m); if (w < least - 1e-9) { least = w; best = m; } }
    const walk = num(walkMin, -1);
    return {
      margin: best, leaveBefore: walk >= 0 ? walk + best : null, chance: clamp(1 - c.below(-best), 0, 1),
      wait: least, gap, assumedGap: !known,
    };
  }

  /* ---------------- when to leave ---------------- */

  const margins = new Map(); // the same few answers are wanted every second
  function marginFor(gapMin, spread) {
    const key = `${gapMin}|${spread.q.join()}`;
    if (!margins.has(key)) {
      if (margins.size > 100) margins.clear();
      margins.set(key, leaveMargin({ gapMin, spread }).margin);
    }
    return margins.get(key);
  }

  /**
   * When to set off for a bus or train. The app's countdown, its alert and the Worker's reminder all use this.
   *   due: when it should reach the stop, by the best information there is; walkSec: the walk there
   *   gapMin: how many minutes later you'd be home if you missed it (unknown counts as 30)
   *   match, route, model: as spreadFor
   *   plain: when the planner and live times alone say to start (ms). The answer is never later than this
   * It works from the walk, not from when the planner says to start. The planner (MOTIS) puts nothing in hand on
   * purpose: it starts you at departure minus the walk (nigiri, start_times.cc). It does round the walk up to a whole
   * minute (motis, endpoints/routing.cc), so there can be up to a minute more in hand than we say. Whether the walk
   * it sends has already been rounded is not known, so that part isn't taken off.
   * Returns null if a time is missing, else { at, latest, gapMin }: `at` is the best time to leave, and leaving
   * after `latest` means running.
   */
  function leaveTime(opts) {
    const { due, walkSec, gapMin, match, route, model, plain } = obj(opts);
    const walk = num(walkSec, NaN), latest = when(due) - walk * 1000;
    if (!Number.isFinite(latest) || walk < 0) return null;
    const gap = num(gapMin, 0) > 0 ? gapMin : null;
    // How far out the time will be when you set off, not now: otherwise it would drift as the bus gets nearer.
    const spread = spreadFor(model, { match, route, aheadMin: walk / 60 + 2 });
    return { at: Math.min(latest - marginFor(gap, spread) * MIN, num(plain, Infinity)), latest, gapMin: gap };
  }
  /** When to leave as things stand: never in the past while a walk would still get you there. */
  const leaveBy = (plan, now) => Math.max(plan.at, Math.min(now, plan.latest));
  /** Why it isn't the time you'd get from the walk alone (`plain`): one line, or '' if that's within a minute. */
  function leaveWhy(plan, plain, now) {
    const inHand = plan ? Math.floor((plan.latest - leaveBy(plan, now)) / MIN + 1e-6) : 0;
    if (inHand < 1 || !(Math.abs(plan.at - plain) >= MIN)) return '';
    const left = `leaves ${inHand} min in hand`;
    return plan.gapMin ? `Miss it and you're home ${Math.max(1, Math.round(plan.gapMin))} min later, so this ${left}` : `This ${left}`;
  }

  /* ---------------- changing buses ---------------- */

  /**
   * Will you make a change? arrive and depart are the predicted times, changeSec the walk between them.
   * Treats the two buses' errors as unrelated. Returns { chance, state: 'safe' | 'tight' | 'unlikely', spareMin }:
   * safe is 9 in 10 or better, unlikely is worse than even. chance and state are null if a time is missing.
   */
  function connection(opts) {
    const { arrive, depart, changeSec, arriveSpread, departSpread } = obj(opts);
    const spareMin = (when(depart) - when(arrive)) / MIN - Math.max(0, num(changeSec, 0)) / 60;
    if (!Number.isFinite(spareMin)) return { chance: null, state: null, spareMin: null };
    const d = curve(departSpread), N = 100;
    let sum = 0;
    for (const e of evenly(curve(arriveSpread), N)) sum += 1 - d.below(e - spareMin);
    const chance = clamp(sum / N, 0, 1);
    return { chance, state: chance >= SAFE ? 'safe' : chance >= UNLIKELY ? 'tight' : 'unlikely', spareMin };
  }

  /* ---------------- the whole way home ---------------- */

  /** Small repeatable random number generator (mulberry32). */
  function random(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  /** Share of a bell curve below z (Zelen & Severo's approximation). */
  function bell(z) {
    const t = 1 / (1 + 0.2316419 * Math.abs(z));
    const tail = 0.3989422804 * Math.exp(-z * z / 2) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    return z > 0 ? 1 - tail : tail;
  }

  // The same luck is used for every journey and every refresh, so an answer only moves when its times do.
  // Each run holds one number for the evening as a whole, then one for every bus it could involve.
  const PER_RUN = 1 + MAX_LEGS * MAX_OPTIONS;
  let luck = { key: '', z: null };
  function luckFor(seed, runs) {
    const key = `${seed}|${runs}`;
    if (luck.key !== key) {
      const r = random(seed), z = new Float64Array(runs * PER_RUN);
      for (let i = 0; i < z.length; i++) z[i] = Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
      luck = { key, z };
    }
    return luck.z;
  }

  /**
   * Play a journey out a few hundred times with plausible delays, taking the next option whenever a change is missed.
   *   legs: the rides in order, without walks:
   *     { depart, arrive, changeSec, departSpread, arriveSpread, next: [{ depart, arrive, home, departSpread, arriveSpread }] }
   *     changeSec: walk to this ride from the last one (for the first ride, from where you are at `start`).
   *     next: later options from the same stop, up to three. Each goes where this ride goes, unless it has `home`:
   *     then it's a different way back, predicted to get home then.
   *   start: when you set off for the first ride; leave it out to assume you catch it
   *   walkHomeSec: walk after the last ride
   *   correlation: 0 (delays unrelated) to 1 (one bad evening delays everything alike); 0.3 is a guess, not measured
   * Returns null if the legs aren't usable, else
   *   { typical, late, missed, assumed, runs }: typical is the middle result and late the one 9 in 10 beat (ms).
   *   missed[i] is the chance of missing ride i, among the runs that got as far as trying for it (null if none did).
   *   assumed is the share of runs that ran out of known options and supposed another every 30 minutes.
   */
  function homeRange(opts) {
    const { legs, start, walkHomeSec, correlation, seed, runs } = obj(opts);
    if (!Array.isArray(legs) || !legs.length || legs.length > MAX_LEGS) return null;
    const ride = (x, or) => {
      x = obj(x);
      const depart = when(x.depart), home = when(x.home), arrive = Number.isFinite(home) ? home : when(x.arrive);
      if (!(arrive >= depart)) return null;
      return { depart, arrive, toHome: Number.isFinite(home), dep: curve(x.departSpread || or.departSpread), arr: curve(x.arriveSpread || or.arriveSpread || x.departSpread || or.departSpread) };
    };
    const plan = [];
    for (const l of legs) {
      const first = ride({ ...obj(l), home: undefined }, {});
      if (!first) return null;
      const later = (Array.isArray(l.next) ? l.next : []).map((x) => ride(x, l)).filter((x) => x && x.depart > first.depart)
        .sort((a, b) => a.depart - b.depart).slice(0, MAX_OPTIONS - 1);
      plan.push({ change: Math.max(0, num(l.changeSec, 0)) * 1000, options: [first, ...later] });
    }
    const n = Math.round(clamp(num(runs, 400), 50, 2000));
    const rho = clamp(num(correlation, 0.3), 0, 1), shared = Math.sqrt(rho), alone = Math.sqrt(1 - rho);
    const z = luckFor(num(seed, 20261225), n), begin = when(start);
    const tried = plan.map(() => 0), lost = plan.map(() => 0), ends = new Array(n);
    let assumed = 0;

    for (let run = 0; run < n; run++) {
      const base = run * PER_RUN;
      let t = begin, home = false, guessed = false;
      for (let i = 0; i < plan.length && !home; i++) {
        const { change, options } = plan[i];
        const ready = Number.isFinite(t) ? t + change : -Infinity;
        let got = false;
        tried[i]++;
        for (let k = 0; k < options.length && !got; k++) {
          const o = options[k];
          // One draw per bus: if it leaves late for its kind it arrives late for its kind.
          const p = bell(shared * z[base] + alone * z[base + 1 + i * MAX_OPTIONS + k]);
          const leaves = o.depart + o.dep.at(p) * MIN;
          if (leaves < ready) { if (k === 0) lost[i]++; continue; }
          // However much it makes up, it can't do the trip in under half the time.
          t = Math.max(leaves + (o.arrive - o.depart) / 2, o.arrive + o.arr.at(p) * MIN);
          home = o.toHome; got = true;
        }
        if (!got) {
          const o = options[options.length - 1], every = UNKNOWN_GAP * MIN;
          t = o.arrive + Math.max(1, Math.ceil((ready - o.depart) / every)) * every;
          home = o.toHome; guessed = true;
        }
      }
      if (guessed) assumed++;
      ends[run] = t + (home ? 0 : Math.max(0, num(walkHomeSec, 0)) * 1000);
    }
    ends.sort((a, b) => a - b);
    const pick = (p) => Math.round(ends[Math.min(n - 1, Math.floor(p * n))]);
    return { typical: pick(0.5), late: pick(0.9), missed: lost.map((x, i) => (tried[i] ? x / tried[i] : null)), assumed: assumed / n, runs: n };
  }

  /* ---------------- at the stop ---------------- */

  /**
   * At a stop with several buses that would do: take whichever comes first, or let one go for a better one behind it?
   *   options: [{ eta, home, match, live, stale, held, last, …anything else you need back }]
   *     eta: when it reaches the stop; home: when it gets you home; match: as spreadFor; live: true if it's being tracked
   *     last: false once you know there's another way home after it. true or missing counts as the last bus.
   * Letting a bus go needs all of: the later one tracked with an exact match and a fresh position, home at least
   * 3 minutes sooner, and neither it nor any bus you'd let go being the last.
   * Returns { action: 'first', take, skip: [], soonerMin: 0 }, { action: 'let-go', take, skip: [options], soonerMin }
   * or, with nothing to go on, { action: 'none', take: null, skip: [], soonerMin: 0 }.
   */
  function boardingAdvice(options) {
    const list = (Array.isArray(options) ? options : [])
      .map((o) => ({ o, eta: when(obj(o).eta), home: when(obj(o).home) }))
      .filter((x) => Number.isFinite(x.eta) && !x.o.cancelled).sort((a, b) => a.eta - b.eta);
    if (!list.length) return { action: 'none', take: null, skip: [], soonerMin: 0 };
    const first = list[0];
    const sure = (x) => x.o.live === true && matchKind(x.o.match) === 'exact' && !x.o.stale && !x.o.held && x.o.last === false;
    const better = (a, b) => b.home - a.home >= LET_GO_MIN * MIN;
    const best = list.filter((x) => x.eta > first.eta && x.home >= x.eta && sure(x) && better(x, first)).sort((a, b) => a.home - b.home || a.eta - b.eta)[0];
    // Buses in between that are nearly as good aren't in `skip`: take one if it turns up.
    const skip = best ? list.filter((x) => x.eta < best.eta && better(best, x)) : [];
    if (!best || skip.some((x) => x.o.last !== false)) return { action: 'first', take: first.o, skip: [], soonerMin: 0 };
    return { action: 'let-go', take: best.o, skip: skip.map((x) => x.o), soonerMin: Math.floor((first.home - best.home) / MIN) };
  }

  /* ---------------- words ---------------- */

  const SAY = [[0, 'very unlikely'], [1 / 20, '1 in 20'], [1 / 10, '1 in 10'], [1 / 5, '1 in 5'], [1 / 4, '1 in 4'], [1 / 3, '1 in 3'], [1 / 2, 'about even'],
    [2 / 3, '2 in 3'], [3 / 4, '3 in 4'], [4 / 5, '4 in 5'], [9 / 10, '9 in 10'], [19 / 20, '19 in 20'], [1, 'almost certain']];
  /** A chance in plain words, the nearest of a short list: "9 in 10", "about even". '' if it isn't a chance. */
  function words(chance) {
    if (!(typeof chance === 'number' && chance >= 0 && chance <= 1)) return '';
    return SAY.reduce((a, b) => (Math.abs(b[0] - chance) < Math.abs(a[0] - chance) ? b : a))[1];
  }

  /** The chance of missing something, to finish a sentence: "about 1 in 4 to miss it". */
  function missWords(chance) {
    const w = words(chance);
    return !w ? '' : w === 'about even' ? 'about even odds of missing it' : /^\d/.test(w) ? `about ${w} to miss it` : `${w} to miss it`;
  }

  /** How many buses the learnt figures rest on: the biggest group in use. 0 while everything is still an estimate. */
  function learntFrom(models) {
    let n = 0;
    for (const m of Array.isArray(models) ? models : []) {
      if (obj(m).v !== 1) continue;
      for (const cells of [m.cells, ...Object.values(obj(m.routes))]) for (const c of Object.values(obj(cells))) if (num(obj(c).n, 0) >= ENOUGH && goodQuantiles(c.q)) n = Math.max(n, c.n);
    }
    return n;
  }

  const api = { spreadFor, leaveMargin, leaveTime, leaveBy, leaveWhy, missWords, learntFrom, catchChance, connection, homeRange, boardingAdvice, words };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HomeOdds = api;
})(typeof self !== 'undefined' ? self : this);
