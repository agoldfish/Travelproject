/* Home Time — live bus tracking maths (no DOM, so it can be unit-tested in Node).
 *
 * Given a bus trip's route shape and timetable (from Transitous /trip) and a GPS report
 * from BODS, work out how late the bus is, how many stops away it is and when it
 * should reach your stop.
 */
(function (root) {
  'use strict';

  const M_PER_DEG_LAT = 110540;
  const ON_ROUTE_M = 120;     // a bus this close to the route line counts as on it
  const STOP_SNAP_M = 40;     // a stop this close to the route snaps to its first pass
  const MATCH_WINDOW_S = 150; // origin departure times must agree within this
  const NEAR_RUN_S = 420;     // timetables disagree: accept a same-way bus starting this close to yours, as a best match
  const FRESH_S = 180;        // a GPS report younger than this counts as live
  const WRONG_WAY_DEG = 120;  // a bus pointing this far off the route's direction is going the other way
  const HOLD_S = 600;         // keep showing the last fix this long when a poll misses the bus

  function decodePolyline(str, precision = 6) {
    const f = 10 ** precision, out = [];
    let i = 0, lat = 0, lon = 0;
    while (i < str.length) {
      for (let which = 0; which < 2; which++) {
        let shift = 0, result = 0, b;
        do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        const d = result & 1 ? ~(result >> 1) : result >> 1;
        if (which === 0) lat += d; else lon += d;
      }
      out.push([lat / f, lon / f]);
    }
    return out;
  }

  /* Flat-earth projection around the route; plenty accurate over a city. */
  function projector(lat0) {
    const kx = Math.cos((lat0 * Math.PI) / 180) * 111320;
    return (lat, lon) => [lon * kx, lat * M_PER_DEG_LAT];
  }

  const length = (x, y) => Math.sqrt(x * x + y * y); // Math.hypot is many times slower, and this runs thousands of times a check

  /** Nearest point on segment AB to P, in projected metres. */
  function onSegment(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
    const x = a[0] + t * dx, y = a[1] + t * dy;
    return { t, off: length(p[0] - x, p[1] - y) };
  }

  const ms = (s) => (s ? Date.parse(s) : NaN);

  /**
   * Build a route profile from the first leg of a Transitous /trip response.
   * Stops get a distance along the route and a scheduled time.
   */
  function buildProfile(tripLeg, planLeg) {
    const g = tripLeg.legGeometry;
    const pts = decodePolyline(g.points, g.precision ?? 6);
    const raw = [tripLeg.from, ...(tripLeg.intermediateStops || []), tripLeg.to].map((s) => ({
      name: s.name, stopId: s.stopId, lat: s.lat, lon: s.lon,
      sched: ms(s.scheduledDeparture) || ms(s.scheduledArrival) || ms(s.departure) || ms(s.arrival),
    }));
    const profile = profileFromPoints(pts, raw);
    return planLeg ? trimToRun(profile, planLeg) : profile;
  }

  /** Route profile from a list of [lat, lon] points and stops ({ name, stopId, lat, lon, sched }). */
  function profileFromPoints(pts, raw) {
    const proj = projector(pts[0][0]);
    const xy = pts.map(([la, lo]) => proj(la, lo));
    const cum = [0];
    for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + length(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));

    const stops = [];
    let seg = 0;
    for (const s of raw) {
      const p = proj(s.lat, s.lon);
      // Walk forward from the previous stop: take the first close pass (handles loop routes),
      // otherwise the nearest point on the rest of the route.
      let best = null;
      for (let i = seg; i < xy.length - 1; i++) {
        const r = onSegment(p, xy[i], xy[i + 1]);
        if (!best || r.off < best.off) best = { ...r, i };
        if (r.off <= STOP_SNAP_M) {
          // First close pass found: slide on to the closest point of this pass, then stop.
          best = { ...r, i };
          for (let j = i + 1; j < xy.length - 1; j++) {
            const n = onSegment(p, xy[j], xy[j + 1]);
            if (n.off > best.off + 1) break;
            if (n.off <= best.off) best = { ...n, i: j };
          }
          break;
        }
      }
      if (!best) best = { i: Math.max(0, xy.length - 2), t: 1, off: 0 };
      seg = best.i;
      const dist = cum[best.i] + best.t * (cum[best.i + 1] - cum[best.i] || 0);
      stops.push({
        name: s.name,
        stopId: s.stopId,
        lat: s.lat,
        lon: s.lon,
        sched: s.sched,
        dist: stops.length ? Math.max(dist, stops[stops.length - 1].dist) : dist,
      });
    }
    return { pts, xy, cum, proj, stops, startSched: stops.length ? stops[0].sched : NaN, length: cum[cum.length - 1] };
  }

  /**
   * A small copy of a profile, enough to track the bus up to your stop (and a little past it),
   * so the server can do the same maths without downloading the whole trip again.
   */
  function compactProfile(profile, boardIdx, alightIdx = -1) {
    const board = profile.stops[boardIdx];
    const alight = alightIdx > boardIdx ? profile.stops[alightIdx] : null;
    // From up to 30 km before your stop (where the bus may be now) to just past where you get off.
    const lo = board.dist - 30000, hi = Math.max(board.dist + 1500, alight ? alight.dist + 300 : 0);
    const pts = [];
    let last = -Infinity;
    profile.pts.forEach((p, i) => {
      const d = profile.cum[i];
      if (d < lo || d > hi) return;
      if (d - last >= 25 || i === profile.pts.length - 1) { pts.push([+p[0].toFixed(5), +p[1].toFixed(5)]); last = d; }
    });
    const stops = profile.stops
      .map((s, i) => ({ s, i }))
      .filter(({ s, i }) => i <= Math.max(boardIdx + 3, alight ? alightIdx + 1 : 0) && s.dist >= lo && s.dist <= hi)
      .map(({ s }) => ({ name: s.name, stopId: s.stopId, lat: +s.lat.toFixed(5), lon: +s.lon.toFixed(5), sched: s.sched }));
    const [originId, destId] = routeEnds(profile); // the slim copy may not reach them, but matchVehicle needs them
    const out = { pts, stops, startSched: profile.startSched, originId, destId, boardStopId: board.stopId, boardSched: board.sched };
    if (alight) { out.alightStopId = alight.stopId; out.alightSched = alight.sched; }
    return out;
  }

  /** Rebuild a profile from compactProfile() output. Returns { profile, boardIdx, alightIdx }. */
  function restoreProfile(c) {
    const profile = profileFromPoints(c.pts, c.stops);
    profile.startSched = c.startSched;
    profile.originId = c.originId || null;
    profile.destId = c.destId || null;
    let boardIdx = profile.stops.findIndex((s) => s.stopId === c.boardStopId && s.sched === c.boardSched);
    if (boardIdx < 0) boardIdx = profile.stops.findIndex((s) => s.sched === c.boardSched);
    let alightIdx = -1;
    if (Number.isFinite(c.alightSched)) {
      alightIdx = profile.stops.findIndex((s, k) => k > boardIdx && s.stopId === c.alightStopId && s.sched === c.alightSched);
      if (alightIdx < 0) alightIdx = profile.stops.findIndex((s, k) => k > boardIdx && s.sched === c.alightSched);
    }
    return { profile, boardIdx: Math.max(0, boardIdx), alightIdx };
  }

  /**
   * For some routes the planner's /trip answer chains a whole day of runs together.
   * Keep only the run in the journey plan: from its first stop (tripFrom) to its last (tripTo).
   */
  function trimToRun(profile, planLeg) {
    const st = profile.stops;
    const find = (place, from = 0) => {
      if (!place) return -1;
      const t = ms(place.scheduledDeparture) || ms(place.scheduledArrival);
      for (let i = from; i < st.length; i++) {
        if (Math.abs(st[i].sched - t) <= 60e3 && (st[i].stopId === place.stopId || st[i].name === place.name)) return i;
      }
      return -1;
    };
    const a = find(planLeg.tripFrom);
    if (a < 0) return profile;
    let b = find(planLeg.tripTo, a + 1);
    if (b < 0) b = st.length - 1;
    if (a === 0 && b === st.length - 1) return profile;
    // Drop the other runs' stretches of route too (a chained day can be 150 km). Distances keep their old
    // origin; a little is kept either side for buses parked just off the end.
    const lo = st[a].dist - 300, hi = st[b].dist + 300;
    let i0 = 0, i1 = profile.cum.length - 1;
    while (i0 < i1 - 1 && profile.cum[i0 + 1] <= lo) i0++;
    while (i1 > i0 + 1 && profile.cum[i1 - 1] >= hi) i1--;
    const cut = (arr) => arr.slice(i0, i1 + 1);
    return { ...profile, pts: cut(profile.pts), xy: cut(profile.xy), cum: cut(profile.cum), stops: st.slice(a, b + 1), startSched: st[a].sched };
  }

  /** Timetabled time at a distance along the route (interpolated between stops). */
  function schedAt(profile, d) {
    const st = profile.stops;
    if (d <= st[0].dist) return st[0].sched;
    for (let i = 1; i < st.length; i++) {
      if (d <= st[i].dist) {
        const a = st[i - 1], b = st[i];
        const f = b.dist > a.dist ? (d - a.dist) / (b.dist - a.dist) : 1;
        return a.sched + f * (b.sched - a.sched);
      }
    }
    return st[st.length - 1].sched;
  }

  /** Distance along the route where the timetable says the bus should be at time t. */
  function distAtTime(profile, t) {
    const st = profile.stops;
    if (t <= st[0].sched) return st[0].dist;
    for (let i = 1; i < st.length; i++) {
      if (t <= st[i].sched) {
        const a = st[i - 1], b = st[i];
        const f = b.sched > a.sched ? (t - a.sched) / (b.sched - a.sched) : 1;
        return a.dist + f * (b.dist - a.dist);
      }
    }
    return st[st.length - 1].dist;
  }

  /**
   * Where along the route is the bus? Routes can pass the same street twice, so among
   * the places it could be, pick the one closest to where the timetable expects it.
   */
  function locateOnRoute(profile, lat, lon, atTime) {
    const p = profile.proj(lat, lon);
    const expected = distAtTime(profile, atTime);
    // Split the route into "passes" (runs of segments near the bus) and take the closest
    // point of each pass; only then use the timetable to choose between passes.
    const passes = [];
    let cur = null, nearest = null;
    for (let i = 0; i < profile.xy.length - 1; i++) {
      const r = onSegment(p, profile.xy[i], profile.xy[i + 1]);
      const d = profile.cum[i] + r.t * (profile.cum[i + 1] - profile.cum[i]);
      if (!nearest || r.off < nearest.off) nearest = { d, off: r.off };
      if (r.off <= ON_ROUTE_M) {
        if (!cur) passes.push((cur = { d, off: r.off }));
        else if (r.off < cur.off) { cur.d = d; cur.off = r.off; }
      } else cur = null;
    }
    let best = null;
    for (const c of passes) if (!best || Math.abs(c.d - expected) < Math.abs(best.d - expected)) best = c;
    return best || (nearest && nearest.off <= ON_ROUTE_M * 3 ? nearest : null);
  }

  /** Index of the stop where you get on. */
  function boardingIndex(profile, leg) {
    const st = profile.stops;
    const want = ms(leg.from.scheduledDeparture) || ms(leg.startTime);
    let byId = st.findIndex((s) => s.stopId && s.stopId === leg.from.stopId && Math.abs(s.sched - want) < 120e3);
    if (byId < 0) byId = st.findIndex((s) => s.stopId && s.stopId === leg.from.stopId);
    if (byId >= 0) return byId;
    let bi = 0;
    st.forEach((s, i) => { if (Math.abs(s.sched - want) < Math.abs(st[bi].sched - want)) bi = i; });
    return bi;
  }

  /** Index of the stop where you get off (after your boarding stop), or -1. */
  function alightingIndex(profile, leg, boardIdx = 0) {
    const st = profile.stops;
    const want = ms(leg.to.scheduledArrival) || ms(leg.endTime);
    let i = st.findIndex((s, k) => k > boardIdx && s.stopId && s.stopId === leg.to.stopId && Math.abs(s.sched - want) < 120e3);
    if (i < 0) i = st.findIndex((s, k) => k > boardIdx && s.stopId && s.stopId === leg.to.stopId);
    if (i < 0 && Number.isFinite(want)) {
      let best = -1;
      st.forEach((s, k) => { if (k > boardIdx && (best < 0 || Math.abs(s.sched - want) < Math.abs(st[best].sched - want))) best = k; });
      i = best;
    }
    return i;
  }

  /** Minutes past midnight, UK time (handles summer time). */
  const ukClock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Europe/London' }); // slow to create, so made once
  const ukMinutes = (t) => {
    const parts = ukClock.formatToParts(new Date(t));
    const get = (k) => +parts.find((x) => x.type === k).value;
    return get('hour') * 60 + get('minute');
  };

  const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  /** Stop ids of the first and last stop of the run. */
  function routeEnds(profile) {
    if ('originId' in profile) return [profile.originId, profile.destId];
    return [profile.stops[0].stopId || null, profile.stops[profile.stops.length - 1].stopId || null];
  }
  /** National stop code, so the planner's "gb-dft-bods_0170SGP90517" and BODS's "0170SGP90517" compare equal. */
  const atco = (id) => String(id || '').split('_').pop().toUpperCase();

  /**
   * Is this bus going our way? 1 = yes (starts where our run starts), -1 = no, 0 = can't tell.
   * Buses on one route often set off from both ends at the same time, so the start time alone isn't enough.
   * Uses the bus's origin and destination stops, then its compass bearing against the direction of the route.
   */
  function directionFit(profile, v) {
    const [a, b] = routeEnds(profile).map(atco);
    const from = atco(v.originRef), to = atco(v.destinationRef);
    if (a && from === a) return 1;
    if ((a && to === a) || (b && from === b)) return -1;
    if (!(v.bearing > 0 && v.bearing <= 360)) return 0; // some buses always send 0, so it says nothing
    const p = profile.proj(v.lat, v.lon);
    // Only this run's part of the line: the planner's shape can carry on into the return trip.
    const lo = profile.stops[0].dist - 50, hi = profile.stops[profile.stops.length - 1].dist + 50;
    let closest = Infinity;
    for (let i = 0; i < profile.xy.length - 1; i++) {
      const s = profile.xy[i], e = profile.xy[i + 1];
      if (profile.cum[i + 1] < lo || profile.cum[i] > hi || onSegment(p, s, e).off > ON_ROUTE_M) continue;
      // Parked near the start of the run it may face any way.
      if (profile.stops[0].sched === profile.startSched && profile.cum[i] < profile.stops[0].dist + 150) return 0;
      if (profile.cum[i + 1] - profile.cum[i] < 5) continue; // too short to have a direction
      const heading = (Math.atan2(e[0] - s[0], e[1] - s[1]) * 180) / Math.PI;
      closest = Math.min(closest, Math.abs(((v.bearing - heading + 540) % 360) - 180));
    }
    return Number.isFinite(closest) && closest > WRONG_WAY_DEG ? -1 : 0;
  }

  /**
   * Is this bus going the other way? Two buses on a route often start at the same minute from opposite
   * ends, so route + start time isn't enough. BODS says inbound/outbound; the planner's directionId is
   * 0 for outbound, 1 for inbound. If they disagree but the destinations match, trust the destinations.
   * true: same direction, false: the other way, null: can't tell.
   */
  function sameWay(v, leg) {
    const dir = /^(in|out)bound$/i.exec(String(v.direction || '').trim());
    const id = String(leg.directionId ?? '');
    if (!dir || (id !== '0' && id !== '1')) return null;
    if ((dir[1].toLowerCase() === 'out') === (id === '0')) return true;
    const want = words(leg.headsign), got = words(v.destination);
    return !!(want && got && (got.startsWith(want) || want.startsWith(got)));
  }

  /** sameWay if the feed says inbound or outbound, otherwise worked out from its stops or bearing (directionFit). */
  function goingOurWay(profile, v, leg) {
    const way = sameWay(v, leg);
    if (way != null) return way;
    const fit = directionFit(profile, v);
    return fit > 0 ? true : fit < 0 ? false : null;
  }

  /**
   * Pick the BODS vehicle running this exact journey (same route, direction and start time).
   * The start time comes from OriginAimedDepartureTime; when an operator leaves that out,
   * a journey reference written as HHMM (e.g. "1340") is used instead. If no vehicle on the
   * route carries any start time, fall back to the bus on your route nearest to where the
   * timetable expects yours, flagged matchedBy: 'guess'. Buses going the other way are never picked.
   * Sometimes the planner has a different timetable from the one being run (seen in Christmas week: runs a few
   * minutes apart all evening). Then the bus going your way on your route that started closest to yours, within
   * NEAR_RUN_S, is used, flagged matchedBy: 'near'. Its position still gives a true arrival time at your stop.
   */
  function matchVehicle(vehicles, leg, profile, now = Date.now()) {
    const line = String(leg.routeShortName || '').toLowerCase();
    const start = profile.startSched ?? profile.stops[0].sched;
    const onLine = (vehicles || []).filter((v) => String(v.line || '').toLowerCase() === line || String(v.lineRef || '').toLowerCase() === line);
    const found = [], nearRuns = [];
    const consider = (v, diff, by) => {
      if (!(diff <= NEAR_RUN_S)) return;
      const way = goingOurWay(profile, v, leg);
      if (diff <= MATCH_WINDOW_S && way !== false) found.push({ v, diff, by });
      else if (way) nearRuns.push({ v, diff });
    };
    const startMin = ukMinutes(start);
    let anyTime = false;
    for (const v of onLine) {
      const t = ms(v.originAimedDeparture);
      if (Number.isFinite(t)) { anyTime = true; consider(v, Math.abs(t - start) / 1000, 'time'); continue; }
      const ref = /^([01]\d|2[0-3])([0-5]\d)$/.exec(String(v.journeyRef || ''));
      if (ref) {
        anyTime = true;
        const d = Math.abs(+ref[1] * 60 + +ref[2] - startMin);
        consider(v, Math.min(d, 1440 - d) * 60, 'ref');
      }
    }
    if (found.length) {
      // Several can share a start time: prefer one known to start where ours does, then the closest start time,
      // then the one nearest to where the timetable expects ours, then the newest report.
      const fit = (f) => (f.fit ??= directionFit(profile, f.v) > 0 ? 1 : 0);
      const gap = (f) => (f.gap ??= (() => {
        const seen = ms(f.v.recordedAt) || now;
        const w = locateOnRoute(profile, f.v.lat, f.v.lon, seen);
        return w ? Math.abs(w.d - distAtTime(profile, seen)) : Infinity;
      })());
      const newest = (a, b) => (ms(b.v.recordedAt) || 0) - (ms(a.v.recordedAt) || 0);
      const near = (a, b) => (gap(a) === gap(b) ? 0 : gap(a) - gap(b));
      const best = found.reduce((a, b) => ((fit(b) - fit(a) || a.diff - b.diff || (a.v.vehicleRef === b.v.vehicleRef ? 0 : near(a, b)) || newest(a, b)) <= 0 ? a : b));
      return { ...best.v, matchedBy: best.by };
    }
    nearRuns.sort((a, b) => a.diff - b.diff);
    for (const { v } of nearRuns) {
      const w = locateOnRoute(profile, v.lat, v.lon, ms(v.recordedAt) || now);
      if (w && w.off <= ON_ROUTE_M) return { ...v, matchedBy: 'near' };
    }
    if (anyTime || now < start - 2 * 60e3) return null;

    // Last resort: no start times at all. Take the bus that is on our route, hasn't passed our stop
    // yet, and is closest to where the timetable says ours should be (within 1.5 km).
    const expected = distAtTime(profile, now);
    const lastStop = profile.stops[profile.stops.length - 1].dist;
    let guess = null;
    for (const v of onLine) {
      if (goingOurWay(profile, v, leg) === false) continue;
      const w = locateOnRoute(profile, v.lat, v.lon, ms(v.recordedAt) || now);
      if (!w || w.d > lastStop + 40) continue;
      const gap = Math.abs(w.d - expected);
      if (gap <= 1500 && (!guess || gap < guess.gap)) guess = { v, gap };
    }
    return guess ? { ...guess.v, matchedBy: 'guess' } : null;
  }

  /**
   * Live status of the bus for your stop.
   * state: 'coming' | 'gone' | 'unknown'
   */
  function liveStatus(profile, boardIdx, v, now = Date.now()) {
    const seen = ms(v.recordedAt) || now;
    const ageSec = Math.max(0, Math.round((now - seen) / 1000));
    const base = { lat: v.lat, lon: v.lon, bearing: v.bearing, ageSec, stale: ageSec > FRESH_S, vehicleRef: v.vehicleRef, guess: v.matchedBy === 'guess' || v.matchedBy === 'near' };
    const where = locateOnRoute(profile, v.lat, v.lon, seen);
    const board = profile.stops[boardIdx];
    if (!where) return { ...base, state: 'unknown' };

    if (where.d > board.dist + 40) return { ...base, state: 'gone', along: where.d };

    let delaySec = (seen - schedAt(profile, where.d)) / 1000;
    // Still waiting at the first stop before its start time: it isn't late, it's early.
    // Parked at the start of its route before its start time: it's waiting, not late.
    const waiting = profile.stops[0].sched === profile.startSched && where.d <= profile.stops[0].dist + 30 && seen < profile.stops[0].sched;
    if (waiting) delaySec = 0;
    // Early buses count in full: replaying real ones showed they arrive early, they don't wait for the timetable.
    // If the report is old the bus has kept moving; we can't see that, so only count delay we know.
    const etaMs = Math.max(now, board.sched + delaySec * 1000);
    const stopsAway = profile.stops.slice(0, boardIdx + 1).filter((s) => s.dist > where.d + 15).length;
    return {
      ...base,
      state: 'coming',
      along: where.d,
      delayMin: Math.round(delaySec / 60),
      stopsAway,
      metresAway: Math.max(0, Math.round(board.dist - where.d)),
      eta: etaMs,
      waiting,
    };
  }

  /**
   * BODS feeds drop a bus for a poll or two, and the proxy can fail now and then. When a poll doesn't
   * find the bus, keep its last fix (recomputed for now) while that report is under HOLD_S old,
   * flagged held: true, instead of flipping to "no signal". After that, the caller falls back to the timetable.
   *   last: the vehicle from the last good match (with recordedAt), or null
   * Returns a liveStatus result, or null if there's nothing recent enough to keep.
   */
  function keepLast(last, profile, boardIdx, now = Date.now()) {
    if (!last) return null;
    const seen = ms(last.recordedAt);
    if (!Number.isFinite(seen) || now - seen > HOLD_S * 1000) return null;
    const st = liveStatus(profile, boardIdx, last, now);
    return st.state === 'unknown' ? null : { ...st, held: true };
  }

  /**
   * The little line of stops leading up to yours, with the bus on it: evenly spaced, at most n stops.
   * Returns { count, pos, near }: pos is 0 (first stop shown, or further back) to 1 (your stop),
   * near is the last stop the bus passed.
   */
  function stopStrip(profile, targetIdx, along, n = 6) {
    const st = profile.stops;
    const lo = Math.max(0, targetIdx - (n - 1));
    const count = targetIdx - lo + 1;
    let i = 0;
    while (i < targetIdx && st[i + 1].dist <= along + 15) i++;
    let pos = 1;
    if (i < targetIdx) {
      const gap = st[i + 1].dist - st[i].dist;
      const f = gap > 0 ? Math.max(0, Math.min(1, (along - st[i].dist) / gap)) : 0;
      pos = count > 1 ? Math.max(0, (i + f - lo) / (count - 1)) : 1;
    }
    return { count, pos, near: st[i].name };
  }

  /* ---------------- on board: your own position ----------------
   * The phone's GPS on the shape of the route, from where you got on to where you get off. Works for any bus or
   * train, live signal or not.
   */
  /** Route profile of just your part of the trip, from the plan itself, so it needs no signal. */
  function rideProfile(leg) {
    const stops = [leg.from, ...(leg.intermediateStops || []), leg.to];
    if (leg.legGeometry?.points) return buildProfile(leg);
    const raw = stops.map((s) => ({ name: s.name, stopId: s.stopId, lat: s.lat, lon: s.lon, sched: ms(s.scheduledDeparture) || ms(s.scheduledArrival) }));
    return profileFromPoints(raw.map((s) => [s.lat, s.lon]), raw); // no shape: straight from stop to stop
  }
  const ARRIVED_M = 50, GPS_FRESH_MS = 30e3, GPS_LOST_MS = 5 * 60e3;
  /**
   * Where you are on it. fix: { lat, lon, accuracy, at }; prev: the last answer, or null.
   * Between fixes (a tunnel, a weak signal) it moves on at the timetable's pace for up to 5 minutes, marked est.
   * Null if it can't tell, or you aren't on the route.
   */
  function followRide(profile, fix, prev, now = Date.now()) {
    const st = profile.stops, first = st[0], end = st[st.length - 1];
    // Late or early, carry on from where you were, so that a road used twice isn't mixed up.
    const paced = (t) => (prev ? schedAt(profile, prev.along) + (t - prev.fixAt) : t);
    let along, fixAt, est = false;
    if (fix && now - fix.at <= GPS_FRESH_MS && !(fix.accuracy > 200)) {
      const w = locateOnRoute(profile, fix.lat, fix.lon, paced(fix.at));
      if (!w || w.off > ON_ROUTE_M + 30) return null;
      along = w.d; fixAt = fix.at;
      if (prev && along < prev.along && prev.along - along < 150) along = prev.along; // GPS wobble, not reversing
    } else if (prev && now - prev.fixAt <= GPS_LOST_MS) {
      along = prev.arrivedAt ? prev.along : Math.max(prev.along, Math.min(distAtTime(profile, paced(now)), end.dist - ARRIVED_M - 1));
      fixAt = prev.fixAt; est = true;
    } else return null;
    along = Math.max(first.dist, Math.min(end.dist, along));
    const arrivedAt = prev?.arrivedAt || (along >= end.dist - ARRIVED_M ? now : null);
    let i = 0;
    while (i < st.length - 1 && st[i + 1].dist <= along + 15) i++;
    const left = arrivedAt ? 0 : Math.max(1, st.length - 1 - i);
    const eta = arrivedAt || now + Math.max(0, end.sched - schedAt(profile, along));
    const span = end.dist - first.dist;
    return {
      along: est ? prev.along : along, fixAt, est, arrivedAt, eta, late: eta - end.sched, stopsAway: left, toGoM: end.dist - along,
      frac: span > 0 ? (along - first.dist) / span : 1, strip: stopStrip(profile, st.length - 1, along, st.length),
      // The stops still to come, yours last, with when you should reach each.
      ahead: st.slice(st.length - Math.max(1, left)).map((s) => ({ name: s.name, eta: s === end ? eta : now + Math.max(0, s.sched - schedAt(profile, along)) })),
    };
  }

  /** Box the bus must be in if it hasn't reached your stop yet: [minLat, maxLat, minLon, maxLon]. */
  function searchBox(profile, boardIdx, maxSpan = 0.5, pad = 0.01) {
    const board = profile.stops[boardIdx];
    const pts = profile.pts.filter((_, i) => profile.cum[i] <= board.dist + 100 && profile.cum[i] >= board.dist - 30000);
    if (!pts.length) pts.push([board.lat, board.lon]);
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (const [la, lo] of pts) { minLat = Math.min(minLat, la); maxLat = Math.max(maxLat, la); minLon = Math.min(minLon, lo); maxLon = Math.max(maxLon, lo); }
    const clamp = (lo, hi, c) => (hi - lo > maxSpan - 2 * pad ? [c - (maxSpan / 2 - pad), c + (maxSpan / 2 - pad)] : [lo, hi]);
    [minLat, maxLat] = clamp(minLat, maxLat, board.lat);
    [minLon, maxLon] = clamp(minLon, maxLon, board.lon);
    return [minLat - pad, maxLat + pad, minLon - pad, maxLon + pad];
  }

  /** Union of several boxes (same order). */
  function unionBox(boxes) {
    return boxes.reduce((a, b) => [Math.min(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[3], b[3])]);
  }

  /**
   * Should this change in a leg's status raise an alert?
   *   prev: what we last alerted about ({ type, delay }) or null
   *   cur:  { state: 'live' | 'gone' | 'cancelled' | 'delayed', delay (minutes, + is late) }; 'delayed' is late with no time given
   *   min:  alert threshold in minutes
   * Returns { alert: type | null, memory } — memory is what to remember for next time.
   * Hysteresis stops a bus hovering around the threshold from alerting over and over.
   */
  function decideAlert(prev, cur, min = 2) {
    const was = prev ? prev.type : 'ontime';
    if (cur.state === 'cancelled') return was === 'cancelled' ? { alert: null, memory: prev } : { alert: 'cancelled', memory: { type: 'cancelled' } };
    if (cur.state === 'gone') return was === 'gone' ? { alert: null, memory: prev } : { alert: 'gone', memory: { type: 'gone' } };
    if (was === 'cancelled' || was === 'gone') return { alert: null, memory: prev };
    const d = cur.delay;
    const quiet = { alert: null, memory: prev };
    // Said once. If you'd already been told how late it was, keep that for judging what comes next.
    if (cur.state === 'delayed') return prev?.delayed ? quiet : { alert: 'delayed', memory: { ...prev, type: was === 'late' ? 'late' : 'delayed', delayed: true } };
    if (!Number.isFinite(d)) return quiet;
    const tell = (alert, type, more) => ({ alert, memory: { ...prev, type, delay: d, ...more } });
    // Live delays wobble, so each bus gets one "early" and one "back on time". Once you've had either, it takes
    // 2 more minutes than usual to be called late again.
    if (d >= min) {
      if (was !== 'late') return d >= min + (prev?.early || prev?.recovered ? 2 : 0) ? tell('late', 'late') : quiet;
      // It's worth saying again when it's a lot later than you were last told: 2 → 4 → 6 → 9 → 14.
      return d >= prev.delay + Math.max(2, Math.ceil(prev.delay / 2)) ? tell('later', 'late') : quiet;
    }
    if (d <= -min) return was === 'early' || prev?.early ? quiet : tell('early', 'early', { early: true });
    if ((was === 'late' || was === 'early' || was === 'delayed') && !prev.recovered && Math.abs(d) <= Math.min(1, Math.max(0, min - 2))) return tell('recovered', 'ontime', { recovered: true });
    return quiet;
  }

  /**
   * Wording for an alert, shared by the app and the server.
   *   info: { name: 'Y1 bus', at: '18:15', stop, due: '18:19', leaveAt?: '18:12', alt?: 'leave 18:30, home by 19:05' }
   */
  function alertMessage(type, delay, info) {
    const leave = info.leaveAt ? ` You can leave at ${info.leaveAt}.` : '';
    const alt = info.alt ? ` Next option: ${info.alt}.` : '';
    const t = `${info.at} ${info.name}`;
    switch (type) {
      case 'late': return { icon: '🐢', title: `${t} is ${delay} min late`, body: `Now due at ${info.stop} at ${info.due}.${leave}` };
      case 'later': return { icon: '🐌', title: `${t} is now ${delay} min late`, body: `Now due at ${info.stop} at ${info.due}.${leave}` };
      case 'delayed': return { icon: '🐢', title: `${t} is delayed`, body: `No new time given yet. It was due from ${info.stop}.` };
      case 'early': return { icon: '⚡', title: `${t} is ${-delay} min early!`, body: `Now due at ${info.stop} at ${info.due}. Don't miss it!` };
      case 'recovered': return { icon: '✅', title: `${t} is back on time`, body: `Due at ${info.stop} at ${info.due || info.at}.` };
      case 'gone': return { icon: '😬', title: `${t} has already left ${info.stop}`, body: `It left early.${alt}` };
      case 'cancelled': return { icon: '❌', title: `${t} is cancelled`, body: `It was due from ${info.stop}.${alt}` };
      case 'platform': return { icon: '🔀', title: `${t} now leaves from platform ${info.platform}`, body: `It was platform ${info.was} at ${info.stop}.` };
      case 'alight': {
        const left = info.stopsAway === 0 ? 'Next stop!' : info.stopsAway === 1 ? '1 stop to go' : info.stopsAway ? `${info.stopsAway} stops to go` : 'Nearly there';
        return { icon: '🛎️', title: `Get off soon: ${info.stop}`, body: `${left} on the ${info.name}${info.due ? ` · due ${info.due}` : ''}.` };
      }
      case 'leave': {
        const walk = info.walkMin ? `Walk ${info.walkMin} min to ${info.stop}.` : `Head to ${info.stop}.`;
        const live = delay > 0 ? ` It's running ${delay} min late, and this already allows for that.` : delay < 0 ? ` It's running ${-delay} min early.` : '';
        const why = info.why ? ` ${info.why}.` : '';
        return { icon: '🚶', title: `Time to leave for the ${t}`, body: walk + live + why };
      }
      default: return null;
    }
  }

  /**
   * "Time to leave" reminder for walking to the stop.
   *   leaveAt:    planned time to start walking (ms)
   *   boardSched: timetabled departure from your stop (ms)
   *   eta:        live estimate of the bus reaching your stop (ms), if known
   *   held:       a late bus has already put this reminder off. If it then makes up time, still say so while you could catch it
   * A late bus gives you extra time, minus a minute's safety margin; an early bus brings it forward,
   * plus a minute's margin (see leaveShift, also used by the app's countdown).
   *   at:         when to leave, if HomeOdds.leaveTime has worked it out; it then replaces the sums above
   * Returns { at, due }: `at` is when to leave; `due` is true when the reminder should fire now
   * (from 30 s before `at` until 3 min after it, or after the planned time if the bus is early).
   */
  /**
   * How far to move the time you leave, given the live estimate of your bus reaching the stop (ms).
   * Late by more than a minute: leave later, keeping a minute in hand. Early by a minute or more: leave
   * that much earlier, plus a minute in hand, so you don't miss it. Otherwise no change.
   */
  function leaveShift(eta, boardSched) {
    if (!Number.isFinite(eta) || !Number.isFinite(boardSched)) return 0;
    const d = eta - boardSched;
    return d > 60e3 || d <= -60e3 ? d - 60e3 : 0;
  }

  function leaveReminder({ leaveAt, boardSched, eta, held = false, at: best }, now = Date.now()) {
    if (!Number.isFinite(leaveAt) || !Number.isFinite(boardSched)) return { at: NaN, due: false };
    const shift = leaveShift(eta, boardSched);
    const at = Number.isFinite(best) ? best : leaveAt + shift;
    // An early bus can put `at` in the past by the time we see it: still say so while you could catch it.
    const due = now >= at - 30e3 && (held || now <= Math.max(at, leaveAt) + 3 * 60e3) && now < boardSched + shift;
    return { at, due };
  }

  /**
   * "Get off soon" reminder for the stop where you get off. Fires on whichever comes first:
   *   - stopsAway (from live bus tracking) is 2 or fewer
   *   - distanceM (from the phone's GPS) is within 600 m
   *   - 2 minutes before the expected arrival (timetable + last known delay)
   * Only once the bus should have left your boarding stop, and not more than 3 min after arrival.
   *   { departAt, arriveAt, delayMs, stopsAway, distanceM }
   */
  function alightReminder({ departAt, arriveAt, delayMs = 0, stopsAway, distanceM }, now = Date.now()) {
    if (!Number.isFinite(arriveAt)) return { due: false, why: null };
    const shift = Math.max(0, delayMs || 0);
    const arrive = arriveAt + shift;
    if (Number.isFinite(departAt) && now < departAt + shift - 60e3) return { due: false, why: null }; // not on it yet
    if (now > arrive + 3 * 60e3) return { due: false, why: null }; // too late to help
    if (Number.isFinite(stopsAway) && stopsAway <= 2) return { due: true, why: 'stops', arrive };
    if (Number.isFinite(distanceM) && distanceM <= 600) return { due: true, why: 'near', arrive };
    if (now >= arrive - 2 * 60e3) return { due: true, why: 'time', arrive };
    return { due: false, why: null, arrive };
  }

  /* ---------------- trains ---------------- */

  /** The planner's station code (TIPLOC, sometimes with a platform) from a stop id like "gb-national-rail_9100BRSTLTM4". */
  function stationCode(stopId) {
    const m = /(?:^|_)910[0G]([A-Z0-9]{2,12})$/.exec(String(stopId || ''));
    return m ? m[1] : null;
  }
  const clock = (s) => { const m = /^(\d\d):(\d\d)$/.exec(s || ''); return m ? +m[1] * 60 + +m[2] : null; };
  /** Minutes between two "HH:MM" times, the short way round midnight. */
  const clockDiff = (from, to) => ((to - from + 720 + 1440) % 1440) - 720;
  /** Minutes late from a board's scheduled and expected times; null if it doesn't say ("Delayed"). */
  function boardDelay(sched, expected) {
    if (/^on time$/i.test(expected || '')) return 0;
    const s = clock(sched), e = clock(expected);
    return s == null || e == null ? null : clockDiff(s, e);
  }

  /**
   * Your train's live status from a station's departures (the Worker's /trains), or null if it isn't listed.
   * leg: { sched, arrive } timetabled departure and arrival (ms).
   * Returns { state: 'train', sched, delayMin, arrDelayMin, eta, delayed, cancelled, reason, platform }. `delayed` means
   * National Rail says it's late but not by how much; then `atLeast` is how many minutes late it must be by now.
   */
  function trainStatus(trains, { sched, arrive }, now = Date.now()) {
    const dep = ukMinutes(sched), arr = ukMinutes(arrive);
    const same = (trains || []).filter((x) => clock(x.std) === dep);
    // Two trains can leave at the same minute: take the one that gets to your station nearest the planned time.
    const off = (x) => { const s = clock(x.sta); return s == null ? 1440 : Math.abs(clockDiff(arr, s)); };
    const t = same.sort((a, b) => off(a) - off(b))[0];
    if (!t) return null;
    const delayMin = t.cancelled ? null : boardDelay(t.std, t.etd);
    const delayed = !t.cancelled && /^delayed$/i.test(t.etd || '');
    return {
      state: 'train', sched, delayMin, arrDelayMin: t.cancelled ? null : boardDelay(t.sta, t.eta) ?? delayMin,
      eta: sched + (delayMin || 0) * 60e3, delayed, ...(delayed && { atLeast: Math.max(0, Math.ceil((now - sched) / 60e3)) }),
      cancelled: !!t.cancelled, reason: t.reason || null, platform: t.platform || null,
    };
  }

  /**
   * How a journey turns out given live delays: when you get home, and whether a late bus misses its connection.
   *   legs:    the plan's legs
   *   delayOf: (leg) => live delay in ms, { dep, arr } when it differs by stop, { cancelled: true }, or null when
   *            there's no live information for that leg
   * Returns { end, missed }: `missed` is null, or { from, leg, arrive, cancelled } where `leg` is the one you can't
   * catch (too late for it, or it's cancelled), `from` is the leg before it (null if it's the first) and `arrive` is
   * when you get off `from`. `end` then isn't reachable.
   */
  function journeyOutlook(legs, delayOf) {
    const riding = (l) => l.mode !== 'WALK' && l.mode !== 'BIKE' && l.mode !== 'CAR';
    let prev = null, arrive = NaN, planned = NaN, walk = 0;
    for (const l of legs) {
      if (!riding(l)) { walk += (l.duration || 0) * 1000; continue; }
      const live = delayOf(l);
      const end = ms(legs[legs.length - 1].endTime);
      if (live?.cancelled) return { end, missed: { from: prev, leg: l, arrive: prev ? arrive : ms(legs[0].startTime), cancelled: true } };
      const at = (d) => (Number.isFinite(d) ? Math.max(0, d) : null);
      const late = at(live?.dep ?? live), lateOff = at(live?.arr ?? live?.dep ?? live);
      const departs = late == null ? ms(l.startTime) : (ms(l.from.scheduledDeparture) || ms(l.startTime)) + late;
      if (prev && arrive + walk > departs) return { end, missed: { from: prev, leg: l, arrive, cancelled: false } };
      planned = ms(l.endTime);
      arrive = lateOff == null ? planned : (ms(l.to.scheduledArrival) || planned) + lateOff;
      prev = l; walk = 0;
    }
    const end = ms(legs[legs.length - 1].endTime);
    return { end: prev ? end + arrive - planned : end, missed: null };
  }

  /** After a leave reminder, wait this long before an automatic one for a different journey. */
  const LEAVE_QUIET_MS = 8 * 60e3;

  /**
   * What an alert is remembered under: the bus or train itself, not the stop. As you move, the planner has you
   * catch the same bus from a different stop, and that must not start its alerts again. key: "tripId|stopId".
   */
  const tripKey = (key) => String(key).split('|')[0];

  const api = { tripKey, FRESH_S, HOLD_S, keepLast, alightingIndex, alightReminder, LEAVE_QUIET_MS, leaveReminder, leaveShift, journeyOutlook, directionFit, sameWay, stationCode, trainStatus, ukMinutes, alertMessage, compactProfile, restoreProfile, profileFromPoints, decideAlert, decodePolyline, buildProfile, schedAt, distAtTime, locateOnRoute, boardingIndex, matchVehicle, liveStatus, searchBox, unionBox, stopStrip, rideProfile, followRide };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HomeLive = api;
})(typeof self !== 'undefined' ? self : this);
