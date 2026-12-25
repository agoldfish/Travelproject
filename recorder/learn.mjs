/* Replays recorded buses through the app's own live.js and measures how wrong its arrival times were.
 *
 * Reads one route's day as JSON on stdin and writes the errors on stdout; learner.py runs it and keeps the database.
 * Every minute it asks what the app would have shown at that moment, for stops still ahead, using only
 * the reports that had arrived by then. Error = actual minus predicted arrival, in minutes (negative: it came early).
 */
import HomeLive from '../live.js';

const MIN = 60e3;
const STALE_MS = 10 * MIN;      // the Worker drops older reports (MAX_AGE_MIN in worker/src/siri.js)
const TRUTH_GAP_MS = 90e3;      // reports either side of a stop must be this close to say when the bus passed it
const ON_ROUTE_M = 120;         // as in live.js
const AT_STOP_M = 40;           // live.js calls a bus gone once it's this far past, so this near before counts as there
const MAX_SPEED = 35;           // metres a second: a faster "bus" has been placed on the wrong part of the route
const LOOKAHEAD_MIN = 90;       // the app follows buses due within this time
const TIMETABLE_AHEAD_MIN = 60;
const STOPS = 25;               // a long route is judged on about this many of its stops, evenly spread; neighbours say the same
const KEEP = 20;                // values kept for each bus in each cell

let text = '';
for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk;
const job = JSON.parse(text);

const upAt = (t) => job.up.some(([a, b]) => t >= a * 1000 && t <= b * 1000);
const iso = (sec) => new Date(sec * 1000).toISOString();

/* Each bus's reports, in the order they reached us. A bus is one thing in the feed, whichever journey it's on. */
const buses = new Map();
const runs = new Map();
for (const r of job.runs) {
  const { pings, ...about } = r;
  runs.set(r.run, pings);
  const key = `${r.operator}|${r.vehicleRef}`;
  if (!buses.has(key)) buses.set(key, []);
  for (const [t, got, lat, lon, bearing] of pings) buses.get(key).push({ got: got * 1000, t: t * 1000, v: { ...about, lat, lon, bearing, recordedAt: iso(t) } });
}
for (const list of buses.values()) list.sort((a, b) => a.got - b.got || a.t - b.t);

/** What the Worker would have sent the app at this moment. */
const seenAt = new Map();
function vehiclesAt(now) {
  if (seenAt.has(now)) return seenAt.get(now);
  const out = [];
  for (const list of buses.values()) {
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].got <= now) lo = mid + 1; else hi = mid; }
    const last = list[lo - 1];
    if (last && last.t >= now - STALE_MS) out.push(last.v);
  }
  seenAt.set(now, out);
  return out;
}

/** When a recorded bus really passed each stop (ms), or NaN where the reports are too far apart to say. */
function passingTimes(profile, pings) {
  const track = [];
  for (const [t, , lat, lon] of pings) {
    const w = HomeLive.locateOnRoute(profile, lat, lon, t * 1000);
    if (w && w.off <= ON_ROUTE_M) track.push({ t: t * 1000, d: w.d });
  }
  return profile.stops.map((s, i) => {
    if (!i) return NaN; // it waits at the first stop, so there is no moment it "arrives"
    // A bus parks somewhere around its last stop and may never quite reach the point, so near counts as there.
    const at = i === profile.stops.length - 1 ? s.dist - AT_STOP_M : s.dist;
    const k = track.findIndex((b, j) => j && track[j - 1].d < at && b.d >= at);
    if (k < 0) return NaN;
    const a = track[k - 1], b = track[k];
    if (b.t - a.t > TRUTH_GAP_MS || (b.d - a.d) * 1000 > MAX_SPEED * (b.t - a.t)) return NaN;
    // If it's well short of the stop again soon after, it was put on the wrong part of the route for a moment.
    for (let j = k + 1; j < track.length && track[j].t - b.t < 5 * MIN; j++) if (track[j].d < at - 200) return NaN;
    return a.t + ((at - a.d) / (b.d - a.d)) * (b.t - a.t);
  });
}

const aheadName = (m) => (m < 5 ? '0-5' : m < 10 ? '5-10' : m < 20 ? '10-20' : '20+');

/** A few evenly spaced values that stand for the whole list. */
function thin(list) {
  list.sort((a, b) => a - b);
  const n = Math.min(KEEP, list.length);
  return Array.from({ length: n }, (_, i) => +list[Math.floor(((i + 0.5) * list.length) / n)].toFixed(3));
}

/** A saved trip moved to the day being replayed. */
function moved(trip, shift) {
  const place = (p) => {
    const q = { ...p };
    for (const k of ['scheduledDeparture', 'scheduledArrival', 'departure', 'arrival']) if (q[k]) q[k] = new Date(Date.parse(q[k]) + shift).toISOString();
    return q;
  };
  return { ...trip, from: place(trip.from), to: place(trip.to), intermediateStops: (trip.intermediateStops || []).map(place) };
}

function replay({ leg, trip, shift }) {
  if (!trip) return { seen: null, up: 0, errors: {} };
  const profile = HomeLive.buildProfile(moved(job.trips[trip], shift), leg);
  const { stops } = profile, start = profile.startSched, end = stops[stops.length - 1].sched;
  const cells = {}, passed = new Map(), votes = new Map();
  const step = Math.ceil(stops.length / STOPS);
  const noBus = []; // moments when the app had only the timetable
  let near = false, ticks = 0, up = 0;
  const add = (kind, ahead, e) => (cells[`${kind}|${aheadName(ahead)}`] ||= []).push(e);

  for (let now = Math.ceil((start - TIMETABLE_AHEAD_MIN * MIN) / MIN) * MIN; now <= end + LOOKAHEAD_MIN * MIN; now += MIN) {
    const on = upAt(now);
    if (now >= start && now <= end) { ticks++; if (on) up++; }
    if (!on) continue; // we weren't listening, so a missing bus means nothing
    const v = HomeLive.matchVehicle(vehiclesAt(now), leg, profile, now);
    if (!v) { if (now <= end) noBus.push(now); continue; }
    if (v.matchedBy === 'guess') continue; // the table has no place for these
    const kind = v.matchedBy === 'near' ? 'near' : 'exact';
    if (kind === 'near') near = true; else votes.set(v.run, (votes.get(v.run) || 0) + 1);
    if (!passed.has(v.run)) passed.set(v.run, passingTimes(profile, runs.get(v.run)));
    const actual = passed.get(v.run);
    for (let i = stops.length - 1; i > 0; i -= step) {
      if (!Number.isFinite(actual[i])) continue;
      // Reports arrive late, so the app can still show a bus as coming just after it went by. That's counted:
      // leaving it out would hide the buses you miss.
      const st = HomeLive.liveStatus(profile, i, v, now);
      if (st.state !== 'coming') break; // past this stop, so past the ones before it too
      // At the stop already: nothing is being predicted. The app says "due now" for as long as it waits there, and
      // counting that would invent early buses.
      if (st.metresAway <= AT_STOP_M) break;
      const ahead = (st.eta - now) / MIN;
      if (ahead <= LOOKAHEAD_MIN) add(kind, ahead, (actual[i] - st.eta) / MIN);
    }
  }

  // With no bus showing, the app's best guess was the timetable. Score that against the bus that did run.
  const [mine] = [...votes].sort((a, b) => b[1] - a[1])[0] || [];
  if (mine != null) {
    const actual = passed.get(mine);
    for (const now of noBus) {
      for (let i = stops.length - 1; i > 0; i -= step) {
        const ahead = (stops[i].sched - now) / MIN;
        if (ahead >= 0 && ahead <= TIMETABLE_AHEAD_MIN && Number.isFinite(actual[i])) add('timetable', ahead, (actual[i] - stops[i].sched) / MIN);
      }
    }
  }
  return { seen: votes.size ? 'exact' : near ? 'near' : 'none', up: ticks ? up / ticks : 0, errors: Object.fromEntries(Object.entries(cells).map(([k, e]) => [k, thin(e)])) };
}

process.stdout.write(JSON.stringify(job.plans.map(replay)));
