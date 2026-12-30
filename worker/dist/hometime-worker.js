var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __commonJS = (cb, mod) => function __require() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// live.js
var require_live = __commonJS({
  "live.js"(exports, module) {
    (function(root) {
      "use strict";
      const M_PER_DEG_LAT = 110540;
      const ON_ROUTE_M = 120;
      const STOP_SNAP_M = 40;
      const MATCH_WINDOW_S = 150;
      const NEAR_RUN_S = 420;
      const FRESH_S = 180;
      const WRONG_WAY_DEG = 120;
      const HOLD_S = 600;
      function decodePolyline(str2, precision = 6) {
        const f = 10 ** precision, out = [];
        let i = 0, lat = 0, lon = 0;
        while (i < str2.length) {
          for (let which = 0; which < 2; which++) {
            let shift = 0, result = 0, b;
            do {
              b = str2.charCodeAt(i++) - 63;
              result |= (b & 31) << shift;
              shift += 5;
            } while (b >= 32);
            const d = result & 1 ? ~(result >> 1) : result >> 1;
            if (which === 0) lat += d;
            else lon += d;
          }
          out.push([lat / f, lon / f]);
        }
        return out;
      }
      function projector(lat0) {
        const kx = Math.cos(lat0 * Math.PI / 180) * 111320;
        return (lat, lon) => [lon * kx, lat * M_PER_DEG_LAT];
      }
      const length = (x, y) => Math.sqrt(x * x + y * y);
      function onSegment(p, a, b) {
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const len2 = dx * dx + dy * dy;
        const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
        const x = a[0] + t * dx, y = a[1] + t * dy;
        return { t, off: length(p[0] - x, p[1] - y) };
      }
      const ms = (s) => s ? Date.parse(s) : NaN;
      function buildProfile(tripLeg, planLeg) {
        const g = tripLeg.legGeometry;
        const pts = decodePolyline(g.points, g.precision ?? 6);
        const raw = [tripLeg.from, ...tripLeg.intermediateStops || [], tripLeg.to].map((s) => ({
          name: s.name,
          stopId: s.stopId,
          lat: s.lat,
          lon: s.lon,
          sched: ms(s.scheduledDeparture) || ms(s.scheduledArrival) || ms(s.departure) || ms(s.arrival)
        }));
        const profile = profileFromPoints(pts, raw);
        return planLeg ? trimToRun(profile, planLeg) : profile;
      }
      function profileFromPoints(pts, raw) {
        const proj = projector(pts[0][0]);
        const xy = pts.map(([la, lo]) => proj(la, lo));
        const cum = [0];
        for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + length(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
        const stops = [];
        let seg = 0;
        for (const s of raw) {
          const p = proj(s.lat, s.lon);
          let best = null;
          for (let i = seg; i < xy.length - 1; i++) {
            const r = onSegment(p, xy[i], xy[i + 1]);
            if (!best || r.off < best.off) best = { ...r, i };
            if (r.off <= STOP_SNAP_M) {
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
            dist: stops.length ? Math.max(dist, stops[stops.length - 1].dist) : dist
          });
        }
        return { pts, xy, cum, proj, stops, startSched: stops.length ? stops[0].sched : NaN, length: cum[cum.length - 1] };
      }
      function compactProfile(profile, boardIdx, alightIdx = -1) {
        const board = profile.stops[boardIdx];
        const alight = alightIdx > boardIdx ? profile.stops[alightIdx] : null;
        const lo = board.dist - 3e4, hi = Math.max(board.dist + 1500, alight ? alight.dist + 300 : 0);
        const pts = [];
        let last = -Infinity;
        profile.pts.forEach((p, i) => {
          const d = profile.cum[i];
          if (d < lo || d > hi) return;
          if (d - last >= 25 || i === profile.pts.length - 1) {
            pts.push([+p[0].toFixed(5), +p[1].toFixed(5)]);
            last = d;
          }
        });
        const stops = profile.stops.map((s, i) => ({ s, i })).filter(({ s, i }) => i <= Math.max(boardIdx + 3, alight ? alightIdx + 1 : 0) && s.dist >= lo && s.dist <= hi).map(({ s }) => ({ name: s.name, stopId: s.stopId, lat: +s.lat.toFixed(5), lon: +s.lon.toFixed(5), sched: s.sched }));
        const [originId, destId] = routeEnds(profile);
        const out = { pts, stops, startSched: profile.startSched, originId, destId, boardStopId: board.stopId, boardSched: board.sched };
        if (alight) {
          out.alightStopId = alight.stopId;
          out.alightSched = alight.sched;
        }
        return out;
      }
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
      function trimToRun(profile, planLeg) {
        const st = profile.stops;
        const find = (place, from = 0) => {
          if (!place) return -1;
          const t = ms(place.scheduledDeparture) || ms(place.scheduledArrival);
          for (let i = from; i < st.length; i++) {
            if (Math.abs(st[i].sched - t) <= 6e4 && (st[i].stopId === place.stopId || st[i].name === place.name)) return i;
          }
          return -1;
        };
        const a = find(planLeg.tripFrom);
        if (a < 0) return profile;
        let b = find(planLeg.tripTo, a + 1);
        if (b < 0) b = st.length - 1;
        if (a === 0 && b === st.length - 1) return profile;
        const lo = st[a].dist - 300, hi = st[b].dist + 300;
        let i0 = 0, i1 = profile.cum.length - 1;
        while (i0 < i1 - 1 && profile.cum[i0 + 1] <= lo) i0++;
        while (i1 > i0 + 1 && profile.cum[i1 - 1] >= hi) i1--;
        const cut = (arr) => arr.slice(i0, i1 + 1);
        return { ...profile, pts: cut(profile.pts), xy: cut(profile.xy), cum: cut(profile.cum), stops: st.slice(a, b + 1), startSched: st[a].sched };
      }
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
      function locateOnRoute(profile, lat, lon, atTime) {
        const p = profile.proj(lat, lon);
        const expected = distAtTime(profile, atTime);
        const passes = [];
        let cur = null, nearest = null;
        for (let i = 0; i < profile.xy.length - 1; i++) {
          const r = onSegment(p, profile.xy[i], profile.xy[i + 1]);
          const d = profile.cum[i] + r.t * (profile.cum[i + 1] - profile.cum[i]);
          if (!nearest || r.off < nearest.off) nearest = { d, off: r.off };
          if (r.off <= ON_ROUTE_M) {
            if (!cur) passes.push(cur = { d, off: r.off });
            else if (r.off < cur.off) {
              cur.d = d;
              cur.off = r.off;
            }
          } else cur = null;
        }
        let best = null;
        for (const c of passes) if (!best || Math.abs(c.d - expected) < Math.abs(best.d - expected)) best = c;
        return best || (nearest && nearest.off <= ON_ROUTE_M * 3 ? nearest : null);
      }
      function boardingIndex(profile, leg) {
        const st = profile.stops;
        const want = ms(leg.from.scheduledDeparture) || ms(leg.startTime);
        let byId = st.findIndex((s) => s.stopId && s.stopId === leg.from.stopId && Math.abs(s.sched - want) < 12e4);
        if (byId < 0) byId = st.findIndex((s) => s.stopId && s.stopId === leg.from.stopId);
        if (byId >= 0) return byId;
        let bi = 0;
        st.forEach((s, i) => {
          if (Math.abs(s.sched - want) < Math.abs(st[bi].sched - want)) bi = i;
        });
        return bi;
      }
      function alightingIndex(profile, leg, boardIdx = 0) {
        const st = profile.stops;
        const want = ms(leg.to.scheduledArrival) || ms(leg.endTime);
        let i = st.findIndex((s, k) => k > boardIdx && s.stopId && s.stopId === leg.to.stopId && Math.abs(s.sched - want) < 12e4);
        if (i < 0) i = st.findIndex((s, k) => k > boardIdx && s.stopId && s.stopId === leg.to.stopId);
        if (i < 0 && Number.isFinite(want)) {
          let best = -1;
          st.forEach((s, k) => {
            if (k > boardIdx && (best < 0 || Math.abs(s.sched - want) < Math.abs(st[best].sched - want))) best = k;
          });
          i = best;
        }
        return i;
      }
      const ukClock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/London" });
      const ukMinutes = (t) => {
        const parts = ukClock.formatToParts(new Date(t));
        const get = (k) => +parts.find((x) => x.type === k).value;
        return get("hour") * 60 + get("minute");
      };
      const words = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      function routeEnds(profile) {
        if ("originId" in profile) return [profile.originId, profile.destId];
        return [profile.stops[0].stopId || null, profile.stops[profile.stops.length - 1].stopId || null];
      }
      const atco = (id) => String(id || "").split("_").pop().toUpperCase();
      function directionFit(profile, v) {
        const [a, b] = routeEnds(profile).map(atco);
        const from = atco(v.originRef), to = atco(v.destinationRef);
        if (a && from === a) return 1;
        if (a && to === a || b && from === b) return -1;
        if (!(v.bearing > 0 && v.bearing <= 360)) return 0;
        const p = profile.proj(v.lat, v.lon);
        const lo = profile.stops[0].dist - 50, hi = profile.stops[profile.stops.length - 1].dist + 50;
        let closest = Infinity;
        for (let i = 0; i < profile.xy.length - 1; i++) {
          const s = profile.xy[i], e = profile.xy[i + 1];
          if (profile.cum[i + 1] < lo || profile.cum[i] > hi || onSegment(p, s, e).off > ON_ROUTE_M) continue;
          if (profile.stops[0].sched === profile.startSched && profile.cum[i] < profile.stops[0].dist + 150) return 0;
          if (profile.cum[i + 1] - profile.cum[i] < 5) continue;
          const heading = Math.atan2(e[0] - s[0], e[1] - s[1]) * 180 / Math.PI;
          closest = Math.min(closest, Math.abs((v.bearing - heading + 540) % 360 - 180));
        }
        return Number.isFinite(closest) && closest > WRONG_WAY_DEG ? -1 : 0;
      }
      function sameWay(v, leg) {
        const dir = /^(in|out)bound$/i.exec(String(v.direction || "").trim());
        const id = String(leg.directionId ?? "");
        if (!dir || id !== "0" && id !== "1") return null;
        if (dir[1].toLowerCase() === "out" === (id === "0")) return true;
        const want = words(leg.headsign), got = words(v.destination);
        return !!(want && got && (got.startsWith(want) || want.startsWith(got)));
      }
      function goingOurWay(profile, v, leg) {
        const way = sameWay(v, leg);
        if (way != null) return way;
        const fit = directionFit(profile, v);
        return fit > 0 ? true : fit < 0 ? false : null;
      }
      function matchVehicle(vehicles, leg, profile, now = Date.now()) {
        const line = String(leg.routeShortName || "").toLowerCase();
        const start = profile.startSched ?? profile.stops[0].sched;
        const onLine = (vehicles || []).filter((v) => String(v.line || "").toLowerCase() === line || String(v.lineRef || "").toLowerCase() === line);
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
          if (Number.isFinite(t)) {
            anyTime = true;
            consider(v, Math.abs(t - start) / 1e3, "time");
            continue;
          }
          const ref = /^([01]\d|2[0-3])([0-5]\d)$/.exec(String(v.journeyRef || ""));
          if (ref) {
            anyTime = true;
            const d = Math.abs(+ref[1] * 60 + +ref[2] - startMin);
            consider(v, Math.min(d, 1440 - d) * 60, "ref");
          }
        }
        if (found.length) {
          const fit = (f) => f.fit ??= directionFit(profile, f.v) > 0 ? 1 : 0;
          const gap = (f) => f.gap ??= (() => {
            const seen = ms(f.v.recordedAt) || now;
            const w = locateOnRoute(profile, f.v.lat, f.v.lon, seen);
            return w ? Math.abs(w.d - distAtTime(profile, seen)) : Infinity;
          })();
          const newest = (a, b) => (ms(b.v.recordedAt) || 0) - (ms(a.v.recordedAt) || 0);
          const near = (a, b) => gap(a) === gap(b) ? 0 : gap(a) - gap(b);
          const best = found.reduce((a, b) => (fit(b) - fit(a) || a.diff - b.diff || (a.v.vehicleRef === b.v.vehicleRef ? 0 : near(a, b)) || newest(a, b)) <= 0 ? a : b);
          return { ...best.v, matchedBy: best.by };
        }
        nearRuns.sort((a, b) => a.diff - b.diff);
        for (const { v } of nearRuns) {
          const w = locateOnRoute(profile, v.lat, v.lon, ms(v.recordedAt) || now);
          if (w && w.off <= ON_ROUTE_M) return { ...v, matchedBy: "near" };
        }
        if (anyTime || now < start - 2 * 6e4) return null;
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
        return guess ? { ...guess.v, matchedBy: "guess" } : null;
      }
      function liveStatus(profile, boardIdx, v, now = Date.now()) {
        const seen = ms(v.recordedAt) || now;
        const ageSec = Math.max(0, Math.round((now - seen) / 1e3));
        const base = { lat: v.lat, lon: v.lon, bearing: v.bearing, ageSec, stale: ageSec > FRESH_S, vehicleRef: v.vehicleRef, guess: v.matchedBy === "guess" || v.matchedBy === "near" };
        const where = locateOnRoute(profile, v.lat, v.lon, seen);
        const board = profile.stops[boardIdx];
        if (!where) return { ...base, state: "unknown" };
        if (where.d > board.dist + 40) return { ...base, state: "gone", along: where.d };
        let delaySec = (seen - schedAt(profile, where.d)) / 1e3;
        const waiting = profile.stops[0].sched === profile.startSched && where.d <= profile.stops[0].dist + 30 && seen < profile.stops[0].sched;
        if (waiting) delaySec = 0;
        const etaMs = Math.max(now, board.sched + delaySec * 1e3);
        const stopsAway = profile.stops.slice(0, boardIdx + 1).filter((s) => s.dist > where.d + 15).length;
        return {
          ...base,
          state: "coming",
          along: where.d,
          delayMin: Math.round(delaySec / 60),
          stopsAway,
          metresAway: Math.max(0, Math.round(board.dist - where.d)),
          eta: etaMs,
          waiting
        };
      }
      function keepLast(last, profile, boardIdx, now = Date.now()) {
        if (!last) return null;
        const seen = ms(last.recordedAt);
        if (!Number.isFinite(seen) || now - seen > HOLD_S * 1e3) return null;
        const st = liveStatus(profile, boardIdx, last, now);
        return st.state === "unknown" ? null : { ...st, held: true };
      }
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
      function rideProfile(leg) {
        const stops = [leg.from, ...leg.intermediateStops || [], leg.to];
        if (leg.legGeometry?.points) return buildProfile(leg);
        const raw = stops.map((s) => ({ name: s.name, stopId: s.stopId, lat: s.lat, lon: s.lon, sched: ms(s.scheduledDeparture) || ms(s.scheduledArrival) }));
        return profileFromPoints(raw.map((s) => [s.lat, s.lon]), raw);
      }
      const ARRIVED_M = 50, GPS_FRESH_MS = 3e4, GPS_LOST_MS = 5 * 6e4;
      function followRide(profile, fix, prev, now = Date.now()) {
        const st = profile.stops, first = st[0], end = st[st.length - 1];
        const paced = (t) => prev ? schedAt(profile, prev.along) + (t - prev.fixAt) : t;
        let along, fixAt, est = false;
        if (fix && now - fix.at <= GPS_FRESH_MS && !(fix.accuracy > 200)) {
          const w = locateOnRoute(profile, fix.lat, fix.lon, paced(fix.at));
          if (!w || w.off > ON_ROUTE_M + 30) return null;
          along = w.d;
          fixAt = fix.at;
          if (prev && along < prev.along && prev.along - along < 150) along = prev.along;
        } else if (prev && now - prev.fixAt <= GPS_LOST_MS) {
          along = prev.arrivedAt ? prev.along : Math.max(prev.along, Math.min(distAtTime(profile, paced(now)), end.dist - ARRIVED_M - 1));
          fixAt = prev.fixAt;
          est = true;
        } else return null;
        along = Math.max(first.dist, Math.min(end.dist, along));
        const arrivedAt = prev?.arrivedAt || (along >= end.dist - ARRIVED_M ? now : null);
        let i = 0;
        while (i < st.length - 1 && st[i + 1].dist <= along + 15) i++;
        const left = arrivedAt ? 0 : Math.max(1, st.length - 1 - i);
        const eta = arrivedAt || now + Math.max(0, end.sched - schedAt(profile, along));
        const span = end.dist - first.dist;
        return {
          along: est ? prev.along : along,
          fixAt,
          est,
          arrivedAt,
          eta,
          late: eta - end.sched,
          stopsAway: left,
          toGoM: end.dist - along,
          frac: span > 0 ? (along - first.dist) / span : 1,
          strip: stopStrip(profile, st.length - 1, along, st.length),
          // The stops still to come, yours last, with when you should reach each.
          ahead: st.slice(st.length - Math.max(1, left)).map((s) => ({ name: s.name, eta: s === end ? eta : now + Math.max(0, s.sched - schedAt(profile, along)) }))
        };
      }
      function searchBox(profile, boardIdx, maxSpan = 0.5, pad = 0.01) {
        const board = profile.stops[boardIdx];
        const pts = profile.pts.filter((_, i) => profile.cum[i] <= board.dist + 100 && profile.cum[i] >= board.dist - 3e4);
        if (!pts.length) pts.push([board.lat, board.lon]);
        let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
        for (const [la, lo] of pts) {
          minLat = Math.min(minLat, la);
          maxLat = Math.max(maxLat, la);
          minLon = Math.min(minLon, lo);
          maxLon = Math.max(maxLon, lo);
        }
        const clamp = (lo, hi, c) => hi - lo > maxSpan - 2 * pad ? [c - (maxSpan / 2 - pad), c + (maxSpan / 2 - pad)] : [lo, hi];
        [minLat, maxLat] = clamp(minLat, maxLat, board.lat);
        [minLon, maxLon] = clamp(minLon, maxLon, board.lon);
        return [minLat - pad, maxLat + pad, minLon - pad, maxLon + pad];
      }
      function unionBox(boxes) {
        return boxes.reduce((a, b) => [Math.min(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[3], b[3])]);
      }
      function decideAlert(prev, cur, min = 2) {
        const was = prev ? prev.type : "ontime";
        if (cur.state === "cancelled") return was === "cancelled" ? { alert: null, memory: prev } : { alert: "cancelled", memory: { type: "cancelled" } };
        if (cur.state === "gone") return was === "gone" ? { alert: null, memory: prev } : { alert: "gone", memory: { type: "gone" } };
        if (was === "cancelled" || was === "gone") return { alert: null, memory: prev };
        const d = cur.delay;
        const quiet = { alert: null, memory: prev };
        if (cur.state === "delayed") return prev?.delayed ? quiet : { alert: "delayed", memory: { ...prev, type: was === "late" ? "late" : "delayed", delayed: true } };
        if (!Number.isFinite(d)) return quiet;
        const tell = (alert, type, more) => ({ alert, memory: { ...prev, type, delay: d, ...more } });
        if (d >= min) {
          if (was !== "late") return d >= min + (prev?.early || prev?.recovered ? 2 : 0) ? tell("late", "late") : quiet;
          return d >= prev.delay + Math.max(2, Math.ceil(prev.delay / 2)) ? tell("later", "late") : quiet;
        }
        if (d <= -min) return was === "early" || prev?.early ? quiet : tell("early", "early", { early: true });
        if ((was === "late" || was === "early" || was === "delayed") && !prev.recovered && Math.abs(d) <= Math.min(1, Math.max(0, min - 2))) return tell("recovered", "ontime", { recovered: true });
        return quiet;
      }
      function alertMessage(type, delay, info) {
        const leave = info.leaveAt ? ` You can leave at ${info.leaveAt}.` : "";
        const alt = info.alt ? ` Next option: ${info.alt}.` : "";
        const t = `${info.at} ${info.name}`;
        switch (type) {
          case "late":
            return { icon: "\u{1F422}", title: `${t} is ${delay} min late`, body: `Now due at ${info.stop} at ${info.due}.${leave}` };
          case "later":
            return { icon: "\u{1F40C}", title: `${t} is now ${delay} min late`, body: `Now due at ${info.stop} at ${info.due}.${leave}` };
          case "delayed":
            return { icon: "\u{1F422}", title: `${t} is delayed`, body: `No new time given yet. It was due from ${info.stop}.` };
          case "early":
            return { icon: "\u26A1", title: `${t} is ${-delay} min early!`, body: `Now due at ${info.stop} at ${info.due}. Don't miss it!` };
          case "recovered":
            return { icon: "\u2705", title: `${t} is back on time`, body: `Due at ${info.stop} at ${info.due || info.at}.` };
          case "gone":
            return { icon: "\u{1F62C}", title: `${t} has already left ${info.stop}`, body: `It left early.${alt}` };
          case "cancelled":
            return { icon: "\u274C", title: `${t} is cancelled`, body: `It was due from ${info.stop}.${alt}` };
          case "platform":
            return { icon: "\u{1F500}", title: `${t} now leaves from platform ${info.platform}`, body: `It was platform ${info.was} at ${info.stop}.` };
          case "alight": {
            const left = info.stopsAway === 0 ? "Next stop!" : info.stopsAway === 1 ? "1 stop to go" : info.stopsAway ? `${info.stopsAway} stops to go` : "Nearly there";
            return { icon: "\u{1F6CE}\uFE0F", title: `Get off soon: ${info.stop}`, body: `${left} on the ${info.name}${info.due ? ` \xB7 due ${info.due}` : ""}.` };
          }
          case "leave": {
            const walk = info.walkMin ? `Walk ${info.walkMin} min to ${info.stop}.` : `Head to ${info.stop}.`;
            const live = delay > 0 ? ` It's running ${delay} min late, and this already allows for that.` : delay < 0 ? ` It's running ${-delay} min early.` : "";
            const why = info.why ? ` ${info.why}.` : "";
            return { icon: "\u{1F6B6}", title: `Time to leave for the ${t}`, body: walk + live + why };
          }
          default:
            return null;
        }
      }
      function leaveShift(eta, boardSched) {
        if (!Number.isFinite(eta) || !Number.isFinite(boardSched)) return 0;
        const d = eta - boardSched;
        return d > 6e4 || d <= -6e4 ? d - 6e4 : 0;
      }
      function leaveReminder({ leaveAt, boardSched, eta, held = false, at: best }, now = Date.now()) {
        if (!Number.isFinite(leaveAt) || !Number.isFinite(boardSched)) return { at: NaN, due: false };
        const shift = leaveShift(eta, boardSched);
        const at = Number.isFinite(best) ? best : leaveAt + shift;
        const due = now >= at - 3e4 && (held || now <= Math.max(at, leaveAt) + 3 * 6e4) && now < boardSched + shift;
        return { at, due };
      }
      function alightReminder({ departAt, arriveAt, delayMs = 0, stopsAway, distanceM }, now = Date.now()) {
        if (!Number.isFinite(arriveAt)) return { due: false, why: null };
        const shift = Math.max(0, delayMs || 0);
        const arrive = arriveAt + shift;
        if (Number.isFinite(departAt) && now < departAt + shift - 6e4) return { due: false, why: null };
        if (now > arrive + 3 * 6e4) return { due: false, why: null };
        if (Number.isFinite(stopsAway) && stopsAway <= 2) return { due: true, why: "stops", arrive };
        if (Number.isFinite(distanceM) && distanceM <= 600) return { due: true, why: "near", arrive };
        if (now >= arrive - 2 * 6e4) return { due: true, why: "time", arrive };
        return { due: false, why: null, arrive };
      }
      function stationCode(stopId) {
        const m = /(?:^|_)910[0G]([A-Z0-9]{2,12})$/.exec(String(stopId || ""));
        return m ? m[1] : null;
      }
      const clock2 = (s) => {
        const m = /^(\d\d):(\d\d)$/.exec(s || "");
        return m ? +m[1] * 60 + +m[2] : null;
      };
      const clockDiff = (from, to) => (to - from + 720 + 1440) % 1440 - 720;
      function boardDelay(sched, expected) {
        if (/^on time$/i.test(expected || "")) return 0;
        const s = clock2(sched), e = clock2(expected);
        return s == null || e == null ? null : clockDiff(s, e);
      }
      function trainStatus(trains, { sched, arrive }, now = Date.now()) {
        const dep = ukMinutes(sched), arr = ukMinutes(arrive);
        const same = (trains || []).filter((x) => clock2(x.std) === dep);
        const off = (x) => {
          const s = clock2(x.sta);
          return s == null ? 1440 : Math.abs(clockDiff(arr, s));
        };
        const t = same.sort((a, b) => off(a) - off(b))[0];
        if (!t) return null;
        const delayMin = t.cancelled ? null : boardDelay(t.std, t.etd);
        const delayed = !t.cancelled && /^delayed$/i.test(t.etd || "");
        return {
          state: "train",
          sched,
          delayMin,
          arrDelayMin: t.cancelled ? null : boardDelay(t.sta, t.eta) ?? delayMin,
          eta: sched + (delayMin || 0) * 6e4,
          delayed,
          ...delayed && { atLeast: Math.max(0, Math.ceil((now - sched) / 6e4)) },
          cancelled: !!t.cancelled,
          reason: t.reason || null,
          platform: t.platform || null
        };
      }
      function journeyOutlook(legs, delayOf) {
        const riding = (l) => l.mode !== "WALK" && l.mode !== "BIKE" && l.mode !== "CAR";
        let prev = null, arrive = NaN, planned = NaN, walk = 0;
        for (const l of legs) {
          if (!riding(l)) {
            walk += (l.duration || 0) * 1e3;
            continue;
          }
          const live = delayOf(l);
          const end2 = ms(legs[legs.length - 1].endTime);
          if (live?.cancelled) return { end: end2, missed: { from: prev, leg: l, arrive: prev ? arrive : ms(legs[0].startTime), cancelled: true } };
          const at = (d) => Number.isFinite(d) ? Math.max(0, d) : null;
          const late = at(live?.dep ?? live), lateOff = at(live?.arr ?? live?.dep ?? live);
          const departs = late == null ? ms(l.startTime) : (ms(l.from.scheduledDeparture) || ms(l.startTime)) + late;
          if (prev && arrive + walk > departs) return { end: end2, missed: { from: prev, leg: l, arrive, cancelled: false } };
          planned = ms(l.endTime);
          arrive = lateOff == null ? planned : (ms(l.to.scheduledArrival) || planned) + lateOff;
          prev = l;
          walk = 0;
        }
        const end = ms(legs[legs.length - 1].endTime);
        return { end: prev ? end + arrive - planned : end, missed: null };
      }
      const LEAVE_QUIET_MS = 8 * 6e4;
      const tripKey = (key) => String(key).split("|")[0];
      const api = { tripKey, FRESH_S, HOLD_S, keepLast, alightingIndex, alightReminder, LEAVE_QUIET_MS, leaveReminder, leaveShift, journeyOutlook, directionFit, sameWay, stationCode, trainStatus, ukMinutes, alertMessage, compactProfile, restoreProfile, profileFromPoints, decideAlert, decodePolyline, buildProfile, schedAt, distAtTime, locateOnRoute, boardingIndex, matchVehicle, liveStatus, searchBox, unionBox, stopStrip, rideProfile, followRide };
      if (typeof module !== "undefined" && module.exports) module.exports = api;
      else root.HomeLive = api;
    })(typeof self !== "undefined" ? self : exports);
  }
});

// odds.js
var require_odds = __commonJS({
  "odds.js"(exports, module) {
    (function(root) {
      "use strict";
      const MIN = 6e4;
      const ENOUGH = 60;
      const UNKNOWN_GAP = 30;
      const MAX_GAP = 180;
      const MAX_MARGIN = 15;
      const STEP = 0.25;
      const MAX_ERR = 60;
      const SAFE = 0.9, UNLIKELY = 0.5;
      const LET_GO_MIN = 3;
      const MAX_LEGS2 = 8, MAX_OPTIONS = 4;
      const obj = (x) => x && typeof x === "object" ? x : {};
      const own = (o, k) => o && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : void 0;
      const num2 = (x, or) => typeof x === "number" && Number.isFinite(x) ? x : or;
      const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
      const when = (t) => {
        const v = typeof t === "string" ? Date.parse(t) : t instanceof Date ? t.getTime() : t;
        return typeof v === "number" && Math.abs(v) <= 864e13 ? v : NaN;
      };
      const MEAN_ERR = { exact: 1.7, near: 2.5, timetable: 3, train: 1.5 };
      const SCALE = { "0-5": 0.5, "5-10": 0.75, "10-20": 1, "20+": 1.4 };
      function matchKind(m) {
        if (m === "time" || m === "ref") return "exact";
        if (m === "guess") return "near";
        return own(MEAN_ERR, m) ? m : "timetable";
      }
      const aheadKey = (min) => {
        const a = num2(min, 15);
        return a < 5 ? "0-5" : a < 10 ? "5-10" : a < 20 ? "10-20" : "20+";
      };
      function builtIn(match, ahead) {
        const b = MEAN_ERR[match] * (match === "timetable" ? 1 : SCALE[ahead]);
        const q = [];
        for (let i = 1; i <= 19; i++) {
          const p = i / 20;
          q.push(p === 0.5 ? 0 : p < 0.5 ? b * Math.log(2 * p) : -b * Math.log(2 - 2 * p));
        }
        return q;
      }
      function goodQuantiles(q) {
        if (!Array.isArray(q) || q.length !== 19 || !q.every((x) => typeof x === "number" && Number.isFinite(x))) return null;
        return q.map((x) => clamp(x, -MAX_ERR, MAX_ERR)).sort((a, b) => a - b);
      }
      function spreadFor(model, opts) {
        const { match: m, aheadMin, route } = obj(opts);
        const match = matchKind(m), ahead = aheadKey(aheadMin), key = `${match}|${ahead}`;
        const table2 = obj(model).v === 1 ? model : null;
        const line = String(typeof route === "string" || typeof route === "number" ? route : "").trim().toUpperCase();
        for (const [source, cells] of [["route", own(own(table2, "routes"), line)], ["overall", own(table2, "cells")]]) {
          const cell = own(cells, key), q = goodQuantiles(own(cell, "q"));
          if (q && num2(cell.n, 0) >= ENOUGH) return { q, n: cell.n, source, estimate: false, match, ahead };
        }
        return { q: builtIn(match, ahead), n: 0, source: "estimate", estimate: true, match, ahead };
      }
      function curve(spread) {
        const q = goodQuantiles(Array.isArray(spread) ? spread : obj(spread).q) || builtIn("exact", "10-20");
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
      function evenly(c, n) {
        const out = new Array(n);
        for (let i = 0; i < n; i++) out[i] = c.at((i + 0.5) / n);
        return out;
      }
      function catchChance(opts) {
        const { spareMin, spread } = obj(opts);
        return typeof spareMin !== "number" || Number.isNaN(spareMin) ? null : clamp(1 - curve(spread).below(-spareMin), 0, 1);
      }
      function leaveMargin(opts) {
        const { gapMin, spread, walkMin } = obj(opts);
        const known = typeof gapMin === "number" && gapMin > 0;
        const gap = known ? clamp(gapMin, 1, MAX_GAP) : UNKNOWN_GAP;
        const c = curve(spread), N = 400, e = evenly(c, N);
        const after = new Array(N + 1).fill(0);
        for (let i = N - 1; i >= 0; i--) after[i] = after[i + 1] + e[i];
        const mean = after[0] / N;
        const wait = (x, missed) => {
          let a = 0, b = N;
          while (a < b) {
            const mid = a + b >> 1;
            if (e[mid] < -x) a = mid + 1;
            else b = mid;
          }
          return (after[a] + (N - a) * x + a * missed) / N;
        };
        const total = (m) => wait(m, wait(m + gap, Math.max(0, m + 2 * gap + mean)));
        let best = 0, least = total(0);
        const top = Math.min(MAX_MARGIN, gap);
        for (let m = STEP; m <= top; m += STEP) {
          const w = total(m);
          if (w < least - 1e-9) {
            least = w;
            best = m;
          }
        }
        const walk = num2(walkMin, -1);
        return {
          margin: best,
          leaveBefore: walk >= 0 ? walk + best : null,
          chance: clamp(1 - c.below(-best), 0, 1),
          wait: least,
          gap,
          assumedGap: !known
        };
      }
      const margins = /* @__PURE__ */ new Map();
      function marginFor(gapMin, spread) {
        const key = `${gapMin}|${spread.q.join()}`;
        if (!margins.has(key)) {
          if (margins.size > 100) margins.clear();
          margins.set(key, leaveMargin({ gapMin, spread }).margin);
        }
        return margins.get(key);
      }
      function leaveTime(opts) {
        const { due, walkSec, gapMin, match, route, model, plain } = obj(opts);
        const walk = num2(walkSec, NaN), latest = when(due) - walk * 1e3;
        if (!Number.isFinite(latest) || walk < 0) return null;
        const gap = num2(gapMin, 0) > 0 ? gapMin : null;
        const spread = spreadFor(model, { match, route, aheadMin: walk / 60 + 2 });
        return { at: Math.min(latest - marginFor(gap, spread) * MIN, num2(plain, Infinity)), latest, gapMin: gap };
      }
      const leaveBy = (plan, now) => Math.max(plan.at, Math.min(now, plan.latest));
      function leaveWhy(plan, plain, now) {
        const inHand = plan ? Math.floor((plan.latest - leaveBy(plan, now)) / MIN + 1e-6) : 0;
        if (inHand < 1 || !(Math.abs(plan.at - plain) >= MIN)) return "";
        const left = `leaves ${inHand} min in hand`;
        return plan.gapMin ? `Miss it and you're home ${Math.max(1, Math.round(plan.gapMin))} min later, so this ${left}` : `This ${left}`;
      }
      function connection(opts) {
        const { arrive, depart, changeSec, arriveSpread, departSpread } = obj(opts);
        const spareMin = (when(depart) - when(arrive)) / MIN - Math.max(0, num2(changeSec, 0)) / 60;
        if (!Number.isFinite(spareMin)) return { chance: null, state: null, spareMin: null };
        const d = curve(departSpread), N = 100;
        let sum = 0;
        for (const e of evenly(curve(arriveSpread), N)) sum += 1 - d.below(e - spareMin);
        const chance = clamp(sum / N, 0, 1);
        return { chance, state: chance >= SAFE ? "safe" : chance >= UNLIKELY ? "tight" : "unlikely", spareMin };
      }
      function random(seed) {
        let a = seed >>> 0;
        return () => {
          a = a + 1831565813 | 0;
          let t = Math.imul(a ^ a >>> 15, 1 | a);
          t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
          return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
      }
      function bell(z) {
        const t = 1 / (1 + 0.2316419 * Math.abs(z));
        const tail = 0.3989422804 * Math.exp(-z * z / 2) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
        return z > 0 ? 1 - tail : tail;
      }
      const PER_RUN = 1 + MAX_LEGS2 * MAX_OPTIONS;
      let luck = { key: "", z: null };
      function luckFor(seed, runs) {
        const key = `${seed}|${runs}`;
        if (luck.key !== key) {
          const r = random(seed), z = new Float64Array(runs * PER_RUN);
          for (let i = 0; i < z.length; i++) z[i] = Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
          luck = { key, z };
        }
        return luck.z;
      }
      function homeRange(opts) {
        const { legs, start, walkHomeSec, correlation, seed, runs } = obj(opts);
        if (!Array.isArray(legs) || !legs.length || legs.length > MAX_LEGS2) return null;
        const ride = (x, or) => {
          x = obj(x);
          const depart = when(x.depart), home = when(x.home), arrive = Number.isFinite(home) ? home : when(x.arrive);
          if (!(arrive >= depart)) return null;
          return { depart, arrive, toHome: Number.isFinite(home), dep: curve(x.departSpread || or.departSpread), arr: curve(x.arriveSpread || or.arriveSpread || x.departSpread || or.departSpread) };
        };
        const plan = [];
        for (const l of legs) {
          const first = ride({ ...obj(l), home: void 0 }, {});
          if (!first) return null;
          const later = (Array.isArray(l.next) ? l.next : []).map((x) => ride(x, l)).filter((x) => x && x.depart > first.depart).sort((a, b) => a.depart - b.depart).slice(0, MAX_OPTIONS - 1);
          plan.push({ change: Math.max(0, num2(l.changeSec, 0)) * 1e3, options: [first, ...later] });
        }
        const n = Math.round(clamp(num2(runs, 400), 50, 2e3));
        const rho = clamp(num2(correlation, 0.3), 0, 1), shared = Math.sqrt(rho), alone = Math.sqrt(1 - rho);
        const z = luckFor(num2(seed, 20261225), n), begin = when(start);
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
              const p = bell(shared * z[base] + alone * z[base + 1 + i * MAX_OPTIONS + k]);
              const leaves = o.depart + o.dep.at(p) * MIN;
              if (leaves < ready) {
                if (k === 0) lost[i]++;
                continue;
              }
              t = Math.max(leaves + (o.arrive - o.depart) / 2, o.arrive + o.arr.at(p) * MIN);
              home = o.toHome;
              got = true;
            }
            if (!got) {
              const o = options[options.length - 1], every = UNKNOWN_GAP * MIN;
              t = o.arrive + Math.max(1, Math.ceil((ready - o.depart) / every)) * every;
              home = o.toHome;
              guessed = true;
            }
          }
          if (guessed) assumed++;
          ends[run] = t + (home ? 0 : Math.max(0, num2(walkHomeSec, 0)) * 1e3);
        }
        ends.sort((a, b) => a - b);
        const pick = (p) => Math.round(ends[Math.min(n - 1, Math.floor(p * n))]);
        return { typical: pick(0.5), late: pick(0.9), missed: lost.map((x, i) => tried[i] ? x / tried[i] : null), assumed: assumed / n, runs: n };
      }
      function boardingAdvice(options) {
        const list = (Array.isArray(options) ? options : []).map((o) => ({ o, eta: when(obj(o).eta), home: when(obj(o).home) })).filter((x) => Number.isFinite(x.eta) && !x.o.cancelled).sort((a, b) => a.eta - b.eta);
        if (!list.length) return { action: "none", take: null, skip: [], soonerMin: 0 };
        const first = list[0];
        const sure = (x) => x.o.live === true && matchKind(x.o.match) === "exact" && !x.o.stale && !x.o.held && x.o.last === false;
        const better = (a, b) => b.home - a.home >= LET_GO_MIN * MIN;
        const best = list.filter((x) => x.eta > first.eta && x.home >= x.eta && sure(x) && better(x, first)).sort((a, b) => a.home - b.home || a.eta - b.eta)[0];
        const skip = best ? list.filter((x) => x.eta < best.eta && better(best, x)) : [];
        if (!best || skip.some((x) => x.o.last !== false)) return { action: "first", take: first.o, skip: [], soonerMin: 0 };
        return { action: "let-go", take: best.o, skip: skip.map((x) => x.o), soonerMin: Math.floor((first.home - best.home) / MIN) };
      }
      const SAY = [
        [0, "very unlikely"],
        [1 / 20, "1 in 20"],
        [1 / 10, "1 in 10"],
        [1 / 5, "1 in 5"],
        [1 / 4, "1 in 4"],
        [1 / 3, "1 in 3"],
        [1 / 2, "about even"],
        [2 / 3, "2 in 3"],
        [3 / 4, "3 in 4"],
        [4 / 5, "4 in 5"],
        [9 / 10, "9 in 10"],
        [19 / 20, "19 in 20"],
        [1, "almost certain"]
      ];
      function words(chance) {
        if (!(typeof chance === "number" && chance >= 0 && chance <= 1)) return "";
        return SAY.reduce((a, b) => Math.abs(b[0] - chance) < Math.abs(a[0] - chance) ? b : a)[1];
      }
      function missWords(chance) {
        const w = words(chance);
        return !w ? "" : w === "about even" ? "about even odds of missing it" : /^\d/.test(w) ? `about ${w} to miss it` : `${w} to miss it`;
      }
      function learntFrom(models) {
        let n = 0;
        for (const m of Array.isArray(models) ? models : []) {
          if (obj(m).v !== 1) continue;
          for (const cells of [m.cells, ...Object.values(obj(m.routes))]) for (const c of Object.values(obj(cells))) if (num2(obj(c).n, 0) >= ENOUGH && goodQuantiles(c.q)) n = Math.max(n, c.n);
        }
        return n;
      }
      const api = { spreadFor, leaveMargin, leaveTime, leaveBy, leaveWhy, missWords, learntFrom, catchChance, connection, homeRange, boardingAdvice, words };
      if (typeof module !== "undefined" && module.exports) module.exports = api;
      else root.HomeOdds = api;
    })(typeof self !== "undefined" ? self : exports);
  }
});

// worker/src/index.js
var import_live = __toESM(require_live(), 1);
var import_odds = __toESM(require_odds(), 1);

// worker/src/siri.js
var BODS = "https://data.bus-data.dft.gov.uk/api/v1/datafeed/";
var MAX_AGE_MIN = 10;
var TIMEOUT_MS = 8e3;
async function fetchVehicles(apiKey, lines, box, { cacheTtl, now = Date.now(), onCall } = {}) {
  const [minLat, maxLat, minLon, maxLon] = box;
  const url = `${BODS}?boundingBox=${minLon},${minLat},${maxLon},${maxLat}&api_key=${encodeURIComponent(apiKey)}`;
  const get = () => {
    onCall?.();
    return fetch(url, {
      headers: { Accept: "text/xml, */*" },
      // BODS answers 406 to application/xml
      signal: AbortSignal.timeout(TIMEOUT_MS),
      // BODS sometimes hangs; don't hold the request open
      ...cacheTtl ? { cf: { cacheTtl } } : {}
    });
  };
  let res;
  try {
    res = await get();
    if (res.status >= 500 || res.status === 429) throw Object.assign(new Error(`BODS replied ${res.status}`), { status: res.status });
  } catch {
    await new Promise((r) => setTimeout(r, 400));
    res = await get();
  }
  if (!res.ok) {
    const e = new Error(`BODS replied ${res.status}`);
    e.status = res.status;
    throw e;
  }
  const want = [lines].flat().map((l) => String(l).toLowerCase());
  const oldest = now - MAX_AGE_MIN * 6e4;
  return parseSiriVm(await res.text(), want).filter((v) => !(Date.parse(v.recordedAt) < oldest));
}
function parseSiriVm(xml, want) {
  const out = [];
  const wanted = want && new Set([want].flat());
  const p = /<(\w+:)?VehicleActivity[\s>]/.exec(xml)?.[1] || "";
  const open = `<${p}VehicleActivity`, close = `</${p}VehicleActivity>`;
  for (let at = 0, end; (at = xml.indexOf(open, at)) >= 0; at = end) {
    end = xml.indexOf(close, at);
    if (end < 0) break;
    const tag = (name) => field(xml, p + name, at, end);
    const lineRef = tag("LineRef");
    const line = tag("PublishedLineName") || lineRef || "";
    if (wanted && !wanted.has(line.toLowerCase()) && !wanted.has((lineRef || "").toLowerCase())) continue;
    const lat = num(tag("Latitude"));
    const lon = num(tag("Longitude"));
    if (lat == null || lon == null || lat === 0 && lon === 0) continue;
    out.push({
      line,
      lineRef,
      direction: tag("DirectionRef"),
      operator: tag("OperatorRef"),
      origin: clean(tag("OriginName")),
      originRef: tag("OriginRef"),
      destinationRef: tag("DestinationRef"),
      destination: clean(tag("DestinationName")),
      originAimedDeparture: tag("OriginAimedDepartureTime"),
      lat,
      lon,
      bearing: num(tag("Bearing")),
      recordedAt: tag("RecordedAtTime"),
      vehicleRef: tag("VehicleRef"),
      journeyRef: tag("DatedVehicleJourneyRef") || tag("VehicleJourneyRef")
    });
  }
  const latest = /* @__PURE__ */ new Map();
  for (const v of out) {
    const k = `${v.operator}|${v.vehicleRef}|${v.originAimedDeparture}`;
    const prev = latest.get(k);
    if (!prev || (v.recordedAt || "") > (prev.recordedAt || "")) latest.set(k, v);
  }
  return [...latest.values()];
}
function field(xml, name, from, to) {
  for (let i = from; (i = xml.indexOf(`<${name}`, i)) >= 0 && i < to; ) {
    i += name.length + 1;
    const c = xml.charCodeAt(i);
    if (c !== 62 && c > 32) continue;
    const start = xml.indexOf(">", i) + 1, end = xml.indexOf("<", start);
    if (start === 0 || end < 0 || end > to) return null;
    if (xml.startsWith(`</${name}>`, end)) return decode(xml.slice(start, end).trim());
  }
  return null;
}
var num = (v) => v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);
var clean = (v) => v ? v.replace(/_/g, " ") : v;
var decode = (v) => !v.includes("&") ? v : v.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

// worker/src/stations.js
var CODES = "ABDARE:ABA ABDO:AUR ABDVY:AVY ABER:ABE ABGLELE:AGL ABRCYNS:ACY ABRDEEN:ABD ABRE:ABH ABRGVNY:AGV ABRYSTH:AYW ABWD:ABW ABWDXR:ABW ACBG:ACB ACHANLT:AAT ACHHSHL:ACH ACHILCK:AUK ACHNSHN:ACN ACKLNGT:ACK ACLE:ACL ACOCKSG:ACG ACRNGTN:ACR ACTNCTL:ACC ACTONML:AML ADERLYP:ADD ADIEWEL:ADW ADISHAM:ADM ADLC:ADC ADLESTN:ASN ADNL:ADL ADWICK:AWK AGHTNPH:AUG AIGBURT:AIG AINSDAL:ANS AINTREE:AIN AIRBLES:AIR AIRDRIE:ADR ALBNHRC:AYP ALBNYPK:AYP ALBRGHT:ALB ALDEDGE:ALD ALDMSTN:AMT ALDRSHT:AHT ALDTON:AGT ALERTN:LPY ALEXNDP:AAP ALFRETN:ALF ALLENSW:ALW ALLOA:ALO ALNESS:ASS ALNMOTH:ALM ALRESFD:ALR ALSAGER:ASG ALSHAM:AYH ALTHORN:ALN ALTNBRC:ABC ALTON:AON ALTPE:ALP ALTRNHM:ALT ALVCHRC:ALV ALVCRLP:ARP ALXANDR:ALX ALXPD:AXP AMBERGT:AMB AMERSHM:AMR AMLY:AMY AMMANFD:AMF ANCASTR:ANC ANDOVER:ADV ANDRSTN:AND ANERLEY:ANZ ANGMRNG:ANG ANNAN:ANN ANSDELL:AFV ANSL:ANL APBY:APP APDR:APD APERLYB:APY APLYBDG:APB APPLEFD:APF APSLEY:APS ARBROTH:ARB ARCHRAT:ART ARDGAY:ARD ARDLUI:AUI ARDRSHB:ADS ARDRSSB:ASB ARDRSTN:ADN ARDWICK:ADK ARGYLST:AGS ARISAIG:ARG ARLSEY:ARL ARMDALE:ARM ARMTHWT:AWT ARNSIDE:ARN ARRAM:ARR ARUNDEL:ARU ASCOT:ACT ASCTUWD:AUW ASFDMSX:AFS ASFIELD:ASF ASHBRYS:ABY ASHCHRC:ASC ASHD:AHD ASHFKY:AFK ASHGTN:ASL ASHH:ASH ASHLEY:ASY ASHONUL:AHN ASHUBUS:ABF ASHURST:AHS ASHVALE:AHV ASHWELC:AWM ASHYDN:ASD ASKAM:ASK ASLCKTN:ALK ASPLEYG:APG ASPTRIA:ASP ASTON:AST ATADALE:ATT ATHERTN:ATN ATHRSTN:ATH ATNBRO:ATB ATTLBON:ATL AUDLEYE:AUD AVIEMRE:AVM AVNCLFF:AVF AVONMTH:AVN AXMNSTR:AXM AYLESFD:AYL AYLSBRY:AYS AYLSPWY:AVP AYRR:AYR BACHE:BAC BAGE:BNA BAGSHOT:BAG BAILDON:BLD BALCOMB:BAB BALDOCK:BDK BALHAM:BAL BALISTN:BIO BALLOCH:BHC BALMOSS:BSI BAMFORD:BAM BANAVIE:BNV BANGOR:BNG BANSBUS:BAD BANSTED:BAD BARASIE:BSS BARELA:BAR BARGOED:BGD BARKING:BKG BARKRIV:BGV BARLSOP:BPL BARMING:BMG BARNES:BNS BAROW:BIF BAROWOS:BWS BARRY:BRY BARRYDK:BYD BARRYIS:BYI BARWHVN:BAV BASILDN:BSO BATABAL:BBL BATHSPA:BTH BATLEY:BTL BATRSPK:BAK BATTLE:BAT BAYFORD:BAY BCHGRV:BCG BCKNHMH:BEC BCKNHMJ:BKJ BCKNMJC:BKJ BCKWATR:BAW BCKY:BCK BCNGNOS:BCH BCNSFLD:BCF BCSTN:BCS BCSTRTN:BIT BCWD:BWO BDHMNRD:BDH BDHMPTN:BDH BDLNTN:BEJ BDMNSTR:BMT BDSTON:BID BEARLEY:BER BEASDAL:BSL BEAULY:BEL BEBNGTN:BEB BECCLES:BCC BEDFDM:BDM BEDWRTH:BEH BEDYN:BDW BEKSBRN:BKS BELM:BLM BELNGHM:BGM BELPER:BLP BELVEDR:BVD BEMPTON:BEM BENFLET:BEF BEREALS:BAS BEREFRS:BFE BERKHMD:BKM BERMPRK:BEP BERRYB:BBW BERWICK:BRK BESCRLA:BES BESJOHN:BSJ BESTON:BEE BETSYCD:BYC BEULYPK:BPA BEVERLY:BEV BEXHILL:BEX BEXLEY:BXY BGLAN:BAJ BGOALAN:BEA BGRN:BTG BHAMINT:BHI BHAMJEW:JEQ BHAMMRS:BMO BHAMNWS:BHM BHAMSNH:BSW BHILLPK:BHK BICKLEY:BKL BIGLSWD:BIW BILBROK:BBK BILERCY:BIC BILSHST:BIG BINGHAM:BIN BIRCHWD:BWD BIRKBCK:BIK BISHPTN:BPT BISLND:BTS BITERNE:BTE BKDLE:BDL BKHLS:BHS BKNELL:BUK BKNHRST:BCU BKSWELL:BKW BLAENAU:BFF BLAIRHL:BAI BLAKEDN:BKD BLANTYR:BLT BLARATH:BLA BLAYDON:BLO BLCHSRD:BHO BLCKPB:BPB BLCKPLN:BPN BLCKS:BPS BLEASBY:BSB BLFR:BFR BLGRVE:BLG BLGRY:BGY BLIEURD:BEU BLKB:BBN BLKHTH:BKH BLKRDGE:BKR BLKST:BKT BLLVUE:BLV BLNDLAC:BLN BLNGHM:BIL BLOXN:BWN BLOXWCH:BLX BLRD:BLK BLSHL:BLH BLTCHLY:BLY BLTNODR:BTD BLTRNAB:BEG BLYBDGE:BYB BMBRBDG:BMB BMHL:BML BMLY:BMY BNBR:BAN BNDON:BND BNGY:BIY BNHAM:BNM BNHL:BNL BNKHALL:BAH BNRHYDN:BEY BNSBDGE:BNI BNSD:BUD BNSLY:BNY BNTBY:BTB BNTEY:BTY BNTFORD:BFD BNTHAM:BEN BNWK:BRW BODMNPW:BOD BODORGN:BOR BOGNORR:BOG BOGSTON:BGS BOLTON:BON BOMO:BMH BONDST:BDS BOOKHAM:BKA BOORCHY:BRO BOOTLE:BOC BOOTLNS:BNW BOOTLOR:BOT BORNEND:BNE BORTH:BRH BORWGAW:BRG BOSHAM:BOH BOSTON:BSN BOTESFD:BTF BOTLEY:BOE BOURNVL:BRV BOWBRKH:BWB BOWESPK:BOP BOWLING:BWG BOWSTRT:BOW BOXHAWH:BXW BOXHBUS:BXX BRACKNL:BCE BRADFS:BDQ BRADIN:BDI BRAINFP:BTP BRAINTR:BTR BRAMPTN:BRP BRANKSM:BSM BRBM:BDB BRBY:BSY BRBYPK:BSP BRDFDOA:BOA BRDGWTR:BWT BRDING:BDN BRDLNGT:BDT BRDNML:BLL BRDS:BBS BREDBRY:BDY BREICH:BRC BRENTX:BCZ BRFRY:BYF BRFT:BMF BRGDDIE:BGI BRGEND:BGN BRGG:BGG BRGHBUS:LRR BRGHLRD:LRB BRGHTN:BTN BRHD:BRR BRHM:BAA BRHOUSE:BGH BRIDGTN:BDG BRIERFL:BRF BRIMSDN:BMD BRITFRY:BNF BRITHDR:BHD BRIXTON:BRX BRKMNPK:BPK BRKNCPK:CNP BRKNHDC:BKC BRKNHDN:BKN BRKNHDP:BKP BRKWOOD:BKO BRLANDS:BRS BRLEYPK:BUY BRMB:BOM BRMBRK:BMR BRMCRSS:BMC BRMLYSR:BLE BRMOUTH:BRM BRMPTNC:BMP BRMSGRV:BMV BRNCHTN:BCN BRNGTN:BNT BRNHRST:BNH BRNMONC:BUU BRNSTPL:BNP BRNYARM:BYA BROADGR:BGE BROCKLY:BCY BROMLYN:BMN BROMLYS:BMS BROOME:BME BRORA:BRA BROUGH:BUH BROXBRN:BXB BRRHL:BRL BRRYLNK:BYL BRSCGHB:BCB BRSCGHJ:BCJ BRSDE:BUI BRSR:BSR BRSTLTM:BRI BRSTPWY:BPW BRTHMBR:BAU BRTJYC:BUJ BRTWOOD:BRE BRUCGRV:BCV BRUNDAL:BDA BRUNDLG:BGA BRUSTAN:BSU BRUTON:BRU BRWCKUT:BWK BRYN:BYN BRYSTNS:BYS BSAUKLD:BIA BSCTSTA:BSC BSDN:BRN BSHB:BBG BSHPSFD:BIS BSNGSTK:BSK BSSN:BIP BSSNBUS:BST BSTD:BSD BSTEDMS:BSE BTCHWTH:BTO BTHGATE:BHG BTHNLGR:BET BTLRSLA:BUL BTLSBDG:BLB BTLYSY:BYK BTRSBY:BTT BUCKNHM:BUC BUGLE:BGL BUILTHR:BHR BULWELL:BLW BURES:BUE BURGESH:BUG BURLYIW:BUW BURNLYB:BUB BURNLYC:BNC BURNMR:BYM BURSLDN:BUO BURTNOT:BUT BUSBY:BUS BUSHEY:BSH BUSHYDC:BSH BUTETWN:BUN BUXTON:BUX BXLYHTH:BXH BXTD:BXD BYBEB:BLI BYFLANH:BFN BYNEA:BYE CADOXTN:CAD CAERGWL:CGW CALSTCK:CSK CAMBDGE:CBG CAMBNTH:CMB CAMBSTH:CMS CAMELON:CMO CAMHTH:CBH CANLEY:CNL CANONST:CST CANWHRF:CWX CARBISB:CBB CARDFBR:CDB CARDFQS:CDQ CARFIN:CRF CARK:CAK CARLILE:CAR CARMYLE:CML CARRBDG:CAG CARSWS:CWS CASTLFD:CFD CATERHM:CAT CATFBDG:CFB CATFORD:CTF CATHAYS:CYS CATTAL:CTL CATZQBM:QBM CATZQGD:QGD CATZQGO:QGO CAUSLND:CAU CBARPAR:CBP CBAY:CWB CBGH:COH CBHMSDA:CSD CBORNE:CBN CBRK:CBK CCARY:CLC CCKFLUL:ZCK CCRT:CCT CDCOT:CDT CDND:CDD CDNL:CDO CDRS:CDR CEFNYBD:CYB CFFT:CFF CFLATTS:CFL CFPK:CFT CHADHDD:CFH CHAPLTN:CPN CHARTHM:CRT CHASNRD:CSR CHATHAM:CTM CHBURY:CBY CHCHSTR:CCH CHDH:CHU CHDNGTN:CED CHDWLHT:CTH CHEAM:CHE CHEF:CEF CHELFD:CEL CHEPSTW:CPW CHESHNT:CHN CHETNOL:CNO CHFD:CHD CHFIELD:CFI CHFN:CHF CHHL:CHT CHINGFD:CHI CHIPNHM:CPM CHIRK:CRK CHISWCK:CHK CHLFNAL:CFO CHLKWEL:CHW CHLMSFD:CHM CHLSFLD:CLD CHLTNHM:CNM CHLWTH:CHL CHNLY:CLY CHOLSEY:CHO CHORBUK:BSV CHORLEY:CRL CHOS:CTW CHPLTWN:CLN CHPWKSC:CWC CHRISTC:CHR CHRNGXG:CHC CHRSTSH:CHH CHRW:CLW CHRX:CHX CHSD:CHP CHSLHRS:CIT CHSRD:CRD CHSSN:CSN CHSSS:CSS CHST:CTR CHSW:CSW CHTLRT:CTE CHTR:CYT CHTSEY:CHY CILMERY:CIM CKHL:CKH CLACTON:CLT CLANDON:CLA CLAPTON:CPT CLARBRD:CLR CLAVRDN:CLV CLCHHYT:HYH CLCHRTN:CET CLCHSTR:COL CLDNNRB:CIR CLDRCRX:CAC CLELAND:CEA CLFDOWN:CFN CLHM:CLM CLITHRO:CLH CLMN:CIL CLOCKHS:CLK CLPHHS:CLP CLPHMJ1:CLJ CLPHMJC:CLJ CLPHMJM:CLJ CLPHMJW:CLJ CLPM:CPY CLRKSTN:CKS CLST:CLS CLTHRPS:CLE CLTN:CLI CLWALL:CWL CLYBANK:CYK CLYGATE:CLG CLYNDRW:CUW CMBH:CMH CMBLEY:CAM CMBRNLD:CUB CMBSLNG:CBL CMDNRD:CMD CMER:CMR CMRNBDG:CBX CMTHN:CMN CNCK:CAO CNDAW:ZCW CNNB:CNN CNNBELL:CNN CNST:CAN CNTBE:CBE CNTBW:CBW CNTLEY:CNY CNTY:CAY COATBDC:CBC COATBDS:CBS COATDYK:COA CODNBCH:COB CODSALL:CSL COGAN:CGN COKSBDG:CBR COLESHL:CEH COLNE:CNE COLSDNS:CDS COLSTWN:CDN COMBE:CME COMONDL:COM CONBRGH:CNS CONGLTN:CNG CONNELF:CON CONONBR:CBD CONONLY:CEY CONWY:CNW COOKHAM:COO COOMBE:COE COPLSTN:COP CORBY:COR CORPACH:CPA CORROUR:CRR CORYTON:COY COSELEY:CSY COSFORD:COS COSHAM:CSA COTNGLY:COT COVAREN:CAA COVNTRY:COV COWDBUS:COC COWDEN:CWN CPNHRST:CPU CRADLYH:CRA CRAVENA:CRV CRAWLEY:CRW CRBG:CRB CRCK:CKL CRDFCEN:CDF CREDITN:CDI CRESING:CES CREWE:CRE CRFD:CRY CRGDRN:CGD CRHL:CWH CRICCTH:CCC CRKLWD:CRI CRKRN:CKN CRLK:CLU CRLN:CTN CRMLNGT:CRM CRNF:CNF CRNG:CHG CRNLRCH:CNR CROKSTN:CKT CROMFD:CMF CROSSHL:COI CROT:CSO CROUCHH:CRH CROWLE:CWE CROY:CRO CRPHLY:CPH CRPNDPK:CPK CRSHLTB:CSB CRSHLTN:CSH CRSKEYS:CKY CRSMYLF:CMY CRSNGTN:CSG CRSTRS:CRS CRTN:CTO CRTSDYK:CDY CRWHRST:CWU CRWLL:CWD CRWTHRN:CRN CRYSTLP:CYP CSEAH:IMW CSFD:CFR CSGT:CRG CSTL:CAS CSTR:CTT CTMSLNK:CTK CTNG:CLL CTNM:CSM CTTGHM:CGM CUDNGTN:CUD CUFFLEY:CUF CULHAM:CUM CULRAIN:CUA CUPAR:CUP CURRIEH:CUH CUSTMHS:CUS CWDNBTH:COW CWMBRAN:CWM CXTN:CUX CYNGHRD:CYN DAISYH:DSY DALGETY:DAG DALMUIR:DMR DALRY:DLY DALS:DLJ DALSKLD:DLK DALSTON:DLS DALTON:DLT DALWHIN:DLW DANBY:DNY DANESCT:DCT DANZEY:DZY DARNALL:DAN DARSHAM:DSM DARTFD:DFD DARWEN:DWN DATCHET:DAT DAVNPRT:DVN DAWLISH:DWL DAWLSHW:DWW DAWSHLM:KVD DEAL:DEA DEAN:DEN DEGANWY:DGY DEIGHTN:DHN DELAMER:DLM DENHAM:DNM DENHMGC:DGC DENMRKH:DMK DENT:DNT DEPDENE:DPD DEPTFD:DEP DERBYRD:DBR DEVNPRT:DPT DGLROAD:DGL DGNHMDC:DDK DIDCOTP:DID DIDCTNJ:DID DIGBY:DIG DILTONM:DMH DINASP:DNS DINASR:DMG DINGWAL:DIN DINSDAL:DND DISLEY:DSL DISS:DIS DLMALLY:DAL DLMRNOK:DAK DLMY:DAM DLREOCH:DLR DLTN:DAR DLWYDLN:DWD DMBRTNC:DBC DMBRTNE:DBE DNDL:DBD DNFRMLE:DFE DNFRMQM:DFL DNLP:DNL DNSN:DOT DNTG:DTG DNTON:DTN DOCKYDP:DOC DODWRTH:DOD DOLAU:DOL DOLEHAM:DLH DOLGARG:DLG DONC:DON DORE:DOR DOREWJ:DOR DORIDGE:DDG DORKING:DKG DORMANS:DMS DOVERP:DVP DOVRCRT:DVC DOVYJN:DVY DOWNHAM:DOW DRAYGRN:DRG DRBY:DBY DRCHS:DCH DRCHW:DCW DREMJ:DRM DRHM:DHM DRIFILD:DRF DRIGG:DRI DRKGW:DKT DRLSTN:DAS DRMCHPL:DMC DRMFCHR:DFR DRMGLCH:DRU DRNGTOS:DUR DRONFLD:DRO DRTN:DRT DRTWCHS:DTW DRUMRY:DMY DRYP:DYP DTNG:DNG DUDESTN:DUD DUDLPT:DDP DUFIELD:DFI DUIRNSH:DRN DUKEST:DST DULNGHM:DUL DUMBRCK:DUM DUMFRES:DMF DUMPTNP:DMP DUNANE:DBL DUNBAR:DUN DUNCRAG:DCG DUNDETB:DEE DUNKELD:DKD DURSLEY:CDU DVHL:DVH DWBY:DEW DYCE:DYC DYFRYNA:DYF EALINGB:EAL EARLSWD:ELD EASTBRK:EBK EBOURNE:EBN EBSFDOM:EBD EBWVPWY:EBV EBWVTN:EBB ECCLES:ECC ECLR:ECS ECPK:ECL ECROYDN:ECR EDALE:EDL EDGH:EDG EDIDBRY:EDY EDINBUR:EDB EDINGWY:EGY EDINPRK:EDP EDMNGRN:EDR EDNB:EBR EDNT:EBT EDPK:EDN EDULWCH:EDW EFARLGH:EFL EFNGHMJ:EFF EGGESFD:EGG EGHAM:EGH EGLSCLF:EAG EGRFRTH:EGF EGRNSTD:EGR EGTON:EGT EKILBRD:EKL ELGH:ESL ELGIN:ELG ELINTN:ELT ELMERSE:ELE ELMSWEL:ESW ELMW:ESD ELPHNAC:EPH ELSC:ELR ELSENHM:ESM ELSMPRT:ELP ELTHAM:ELW ELTON:ELO ELTR:ELS ELWD:EWD ELYY:ELY EMALING:EML EMPKWAY:EMD EMRSPKH:EMP EMSWTH:EMS ENFC:ENC ENFLDLK:ENL ENFLDTN:ENF ENTWISL:ENT EPSDNS:EPD EPSM:EPS ERDNGTN:ERD ERGNCHP:ECP ERIDBUS:ERB ERIDGE:ERI ERITH:ERH ERLFLD:EAD ERLSTWN:ERL ERLY:EAR ESHER:ESH ESHS:EST ESKBANK:EKB ESSEXRD:EXR ESTFLDS:MTC ESTHRAK:ERA ESTRNGT:EGN ETCHNGM:ETC ETILBRY:ETL EUSTON:EUS EUXT:EBA EVESHAM:EVE EWELLE:EWE EWELW:EWW EWRTHNG:EWR EXETERC:EXC EXETRSD:EXD EXETRST:EXT EXHIBTC:EXG EXMOUTH:EXM EXTON:EXN EYNSFD:EYN FAIRLIE:FRL FALCNWD:FCN FALKRKG:FKG FALKRKH:FKK FALMTHD:FAL FALMTHT:FMT FAMBDGE:NFA FAMR:FMR FAREHAM:FRM FARNHAM:FNH FAULDHS:FLD FAVRSHM:FAV FAYGATE:FGT FAZKRLY:FAZ FEARN:FRN FELTHAM:FEL FENCHRS:FST FENITON:FNT FERNHIL:FER FERRIBY:FRY FFAIRFC:FFA FGDHBR:FGH FGDHGWK:FGW FILEY:FIL FILTNEW:FIT FINSTCK:FIN FISKRTN:FSK FITZWLM:FZW FIVEWYS:FWY FLEET:FLE FLIMBY:FLM FLINT:FLN FLITWCK:FLT FLIXTON:FLI FLKSTNC:FKC FLKSTNW:FKW FLSCRHN:FOC FLWRYFD:FLF FLXSTOW:FLX FNCHLYR:FNY FNPK:FPK FORD:FOD FORESTH:FOH FORMBY:FBY FORRES:FOR FORSNRD:FRS FOUROKS:FOK FOXFILD:FOX FOXTON:FXN FRANT:FRT FRATGSA:FTN FRATTON:FTN FRBN:FRB FRBRMN:FNB FRBRNTH:FNN FRDSHM:FRD FRESHFD:FFD FRESVIL:FFD FRFD:FRF FRIMLEY:FML FRINTON:FRI FRNCMB:FNC FRNDNLT:ZFD FRNDXR:ZFD FRNNGRD:FNR FRNW:FNW FROME:FRO FRSHFLD:FRE FRSTGT:FOG FRTMTLD:FTM FRTWLM:FTW FRWATER:FRW FRZNGHL:FZH FSHBBUS:FSB FSHBORN:FSB FSHRSGT:FSG FSTR:FEN FTHRSTN:FEA FULWELL:FLW FURNESV:FNV FURZEP:FZP FYSD:FYS GALASLS:GAL GALTILL:SGB GALTINT:SGB GARFRTH:GRF GARROWH:GAR GARSDLE:GSD GARTH:GTH GARVE:GVE GARW:GSW GATHRST:GST GATLEY:GTY GBGHLRD:GBL GBNK:GBK GBROC:GNB GDLMING:GOD GERRDSX:GER GFLD:GNF GFORD:GFD GGLSWCK:GIG GIDB:GUI GIDEAPK:GDP GIFNOCK:GFN GIPSYH:GIP GIRVAN:GIR GLAISDL:GLS GLASHTN:GLH GLAZBRK:GLZ GLBRDYK:GBD GLDTHRP:GOE GLFCHFR:GFF GLGC:GLC GLGCLL:GLC GLGHST:HST GLGN:GLG GLGQHL:GLQ GLGQLL:GLQ GLHM:GIL GLNCNWY:GCW GLNEGLS:GLE GLNFNNN:GLF GLNGHMK:GLM GLNRTHS:GLT GLOSTER:GCR GLSP:GLO GLYNDE:GLY GNBARWJ:BGL GNHT:GNH GNLN:GNL GNRSBRY:GUN GNTN:GTN GNWH:GNW GOBOWEN:GOB GODLY:GDL GODMAYS:GMY GODSTON:GDN GOLFSTR:GOF GOLSPIE:GOL GOMSHAL:GOM GOOLE:GOO GOOSTRY:GTR GORASTR:GOR GORDONH:GDH GOREBRG:GBG GORNGBS:GBS GORTON:GTO GOSPLOK:GPO GOUROCK:GRK GOVS:GOS GOWERTN:GWN GOXHILL:GOX GRATELY:GRT GRAVLYH:GVH GRAYS:GRY GREENRD:GNR GRENCKC:GKC GRENCKW:GKW GRETGRN:GEA GRGMASJ:GGJ GRGRAVE:GGV GRLCHHD:GCH GRMSBYD:GMD GRMSBYT:GMB GRNDLFD:GRN GRNFLDS:GRL GROSMNT:GMT GRPK:GPK GRSTH:GSN GRTCSH:GRH GRTHMG:GMG GRVPK:GRP GRVSEND:GRV GSCD:GRS GTAYTON:GTA GTBNTLY:GRB GTCHSFD:GRC GTCOATS:GCT GTHM:GRA GTMLVRN:GMV GTMSNDN:GMN GTSHDMC:MCE GTWK:GTW GUILDFD:GLD GUISELY:GSY GUNISLK:GSL GUNTON:GNT GWRSYLT:GWE GYPSYLA:GYP HABRO:HAB HACKNYC:HKC HACKNYW:HKW HADFILD:HDF HADISCO:HAD HADLYWD:HDW HADMATP:HDM HAGFOLD:HGF HAGGERS:HGG HAGLEY:HAG HAGT:HGT HAKNYNM:HAC HALE:HAL HALG:HAI HALLRD:HLR HALSWTH:HAS HALW:HED HAMERTN:HMM HAMLTNC:HNC HAMLTNW:HNW HAMPTON:HMP HAMSTED:HSD HAMTSQ:BKQ HAMWICK:HMW HANDBRO:HND HANWELL:HAN HAPTON:HPN HARLSDN:HDN HARMYRS:HMY HAROOTH:HOH HARTFD:HTF HARWICH:HWC HASLEMR:HSL HASOCKS:HSK HASTING:HGS HATFILD:HAT HATHRSG:HSG HATRSLY:HTY HATTON:HTN HAVANT:HAV HAVENHS:HVN HAVRFDW:HVF HAWARDN:HWD HAWDNBG:HWB HAYESAH:HAY HAYLE:HYL HAYMRKT:HYM HAYS:HYS HAZEWLL:PIR HAZL:HAZ HBDNBDG:HBD HBOLTN:HBL HBRN:HBN HBROOMS:HIB HBRTBDG:HBB HBRY:HBY HCHP:HCH HCKNGTN:HEC HCRT:HMC HDNS:HNF HDON:HEN HDRSFLD:HUD HEADCRN:HCN HEALING:HLI HEATHHL:HHL HEATHLL:HLL HEDGEND:HDE HEDNGLY:HDY HEDSTNL:HDL HELIFLD:HLD HELMSDL:HMS HELSBY:HSB HEMLHMP:HML HENGOED:HNG HENLYIA:HNL HENSALL:HEL HEREFRD:HFD HERNEH:HNH HERSHAM:HER HERTFDE:HFE HESSLE:HES HESWALL:HSW HEVEBUS:HBF HEVER:HEV HEWORTH:HEW HEXHAM:HEX HEYFORD:HYD HEYSHBR:HHB HFDN:HFN HFLPEVL:HAP HGHBRDG:HIG HGHI:HHY HGHMSPK:HIP HGHNGTN:HEI HIGHBYA:HHY HIGHBYE:HHY HIGM:HGM HILLSID:HIL HILSEA:HLS HINCKLY:HNK HINDLEY:HIN HINTONA:HNA HITCHIN:HIT HITN:HTO HITW:HID HKBG:HCB HLDG:HDG HLDNBRO:HLB HLFT:HLF HLFX:HFX HLGN:HLG HLMW:HLM HLNGTNE:HLE HLNGTNW:HLW HLNSBRC:HLC HLNSBRU:HLU HLTWHST:HWH HLYH:HHD HMBLE:HME HMPDNPK:HMD HMPHRYP:HUP HMPSTDH:HDH HMPTNIA:HIA HMST:HMT HMWTHY:HAM HNCHLYW:HYW HNDFRTH:HTH HNDSHWT:THW HNGT:HRR HNLYOT:HOT HNTL:HNT HNTNGDN:HUN HOCKLEY:HOC HOLTONH:HOL HOLYTWN:HLY HOMRTON:HMN HONITON:HON HONLEY:HOY HONROPK:HPA HONYBRN:HYB HOOK:HOK HOOTON:HOO HOPC:HPE HOPD:HOP HOPTONH:HPT HORD:HRE HORLEY:HOR HORSHAM:HRH HORWICH:HWI HOSCAR:HSC HOUGHGR:HGN HOUNSLW:HOU HOVE:HOV HOWDEN:HOW HOWOOD:HOZ HOWWOOD:HWW HOXTON:HOX HOYLAKE:HYK HRGY:HGY HRGYGL:HRY HRLC:HRL HRLDWOD:HRO HRLG:HLN HRLNGRD:HRD HRLWMIL:HWM HRLWTWN:HWN HRNBPK:HBP HRNEBAY:HNB HRNSY:HRN HROW:HRW HROWDC:HRW HRPNDN:HPD HRSLEY:HSY HRSM:HRM HRSTGRN:HUR HRTLEPL:HPL HRTW:HTW HSFT:HRS HTCHEND:HTE HTCP:HTC HTFLASF:HFS HTHRGRN:HGR HTNCRNS:HUT HTNRIBL:HIR HTRWAPT:HXX HTRWTM4:HAF HTRWTM5:HWV HUCKNAL:HKN HULL:HUL HUNCOAT:HCT HUNGRFD:HGD HUNMNBY:HUB HUNTSX:HNX HUYTON:HUY HWKHEAD:HKH HWYCOMB:HWY HYDB:HDB HYDEC:HYC HYDEN:HYT HYDNSRD:HYR HYKEHAM:HKM HYNDLND:HYN HYWRDSH:HHE IFIELD:IFI ILFENBP:ZNP ILFORD:IFD ILKES:ILN ILKLEY:ILK INCE:INC INEL:INE INGTSTN:INT INSCH:INS INVERKP:INP INVGWRE:ING INVRSHN:INH INVURIE:INR IPSWICH:IPS IRLAM:IRL IRVN:IRV ISLEWTH:ISL ISLIP:ISP IVER:IVR IVRGRD:IGD IVRKTHG:INK IVRNAIR:IVA IVRNESS:INV IVYBDGE:IVY JAMCOK:JCH JAMESST:LVJ JHNSTND:JOH JOHNSTN:JHN JORDANH:JOR KCLD:KDY KDRMNST:KID KEARSLY:KSL KEIGHLY:KEI KEITH:KEH KELVEDN:KEL KEMBLE:KEM KEMSING:KMS KENDAL:KEN KENISHD:KNS KENLSTN:KNW KENNETT:KNE KENOLYM:KPA KENR:KNR KENSLG:KNL KENTHOS:KTH KETR:KET KEWBDGE:KWB KEWGRDN:KWG KEYHAM:KEY KEYNSCH:KYN KEYNSHM:KYN KGHN:KGH KGPK:KGP KGSTON:KNG KGUSSIE:KIN KGWD:KND KIDBROK:KDB KIDSGRV:KDG KIDWELY:KWL KIGSHTH:KIH KILDONN:KIL KILGETY:KGT KILMRNK:KMK KILWNNG:KWN KINBRAC:KBC KINGHAM:KGM KINSSTN:KGS KINSVSQ:KGS KINTORE:KTR KIRBYX:KBX KIRKHAM:KKM KKBY:KIR KKSNDAL:KKS KLBRNHR:KBN KLDL:KLD KLGL:KGL KLMAURS:KLM KLPTRCK:KPT KLYNN:KLN KMPSTNH:KMH KMPTNPK:KMP KMSLY:KML KNCKHLT:KCK KNEBWTH:KBW KNGW:KGE KNGX:KGX KNIGHTN:KNI KNLY:KLY KNLYBUS:KEB KNORTON:KNN KNRSBGH:KNA KNTBRY:KIT KNTNGLY:KNO KNTSHTN:KTN KNTSHTW:KTW KNUCKLS:KNU KNUTSFD:KNF KNYMPTN:KGN KRKBYIF:KBF KRKC:KRK KRKDALE:KKD KRKH:KKH KRKNWTN:KKN KRKSLFR:KLF KRKWOOD:KWD KRKYCEN:KKB KRTNLND:KTL KSNY:KSN KSTP:KSW KTBK:KBK KTON:KNT KVTNBDG:KIV KVTNPK:KVP KYLELSH:KYL LADYBNK:LDY LAINDON:LAI LAIRG:LRG LAKEIOW:LKE LAKNHTH:LAK LAMBH:GSC LAMPHEY:LAM LANARK:LNK LANCSTR:LAN LANDUDJ:LLJ LANFRFC:LLF LANGLEY:LNY LAPFORD:LAP LAPWRTH:LPW LARBERT:LBT LARGS:LAR LARKHAL:LRH LAWRNCH:LWH LAYTON:LAY LAZKRKO:LZB LBDR:LBR LBGHJN:LGJ LCEILOB:LHE LCHALRT:LCL LCHC:LIC LCHESDE:LCS LCHGLLY:LCG LCHLCHR:LCC LCHTTVH:LTV LCHTTVL:LTV LCHWNCH:LHW LCKRBIE:LOC LDBURY:LED LDLNGTN:LID LDYW:LAD LEABDGE:LEB LEAGRVE:LEA LEAHALL:LEH LEALHLM:LHM LEASOWE:LSW LEEDS:LDS LEEE:LEE LEGR:LEG LEIGBUS:LFL LEIGHK:LIH LELANT:LEL LELANTS:LTS LENHAM:LEN LENZIE:LNZ LEOMNST:LEO LESTER:LEI LETHRHD:LHD LEUCHRS:LEU LEVEN:LEV LEWES:LWS LEWISHM:LEW LEYLAND:LEY LEYTNMR:LEM LFPW:LPG LGBK:LGB LGFD:LGF LGHO:LHO LGML:LGM LGRN:LGG LGWITH:LAG LGWOOD:LGD LHONSEA:LES LHVN:LVN LHVNBUS:LVN LIMHSE:LHS LINCLNC:LCN LINGFLD:LFD LIPHOOK:LIP LISKARD:LSK LISS:LIS LITLBRO:LTL LIVST:LST LIVSTLL:LST LKWD:LCK LLANDAF:LLN LLBRDCH:LNB LLBSTRD:LLT LLDEILO:LLL LLDODW:LLO LLDVERY:LLV LLDYBIE:LLI LLGADOG:LLG LLGMMRW:LLM LLGNNCH:LLH LLGUNLO:LGO LLHARAN:LLR LLHLETH:LTH LLISHEN:LLS LLNLLI:LLE LLNSMLT:LAS LLNWTMR:LWM LLWRDA:LNR LLWRTYW:LNW LLWYNYP:LLY LMNGTNS:LMS LMTNPIR:LYP LMTNTWN:LYT LNAB:LLA LNCG:LAC LNDC:LLC LNDNBDC:LBG LNDNBDE:LBG LNDW:LDN LNDYW:LAW LNGBKBY:LBK LNGCROS:LNG LNGEATN:LGE LNGNDRY:LND LNGP:LPT LNLTHGW:LIN LNRWST:LWR LNSD:LGS LNTN:LGN LOCHAWE:LHA LOGHBRO:LBO LONB:LOB LONFLDS:LOF LONGBCK:LGK LOOE:LOO LOSTCKP:LOT LOWDHAM:LOW LOWMOOR:LMR LOWSTFT:LWT LPRESTN:LPR LRDGFD:LRD LRNCKRK:LAU LSTG:LTG LSTH:LOH LSTWTHL:LOS LSYDNHM:LSY LTCE:LET LTHH:LVT LTLHMPT:LIT LTLKMBL:LTK LTLPORT:LTP LTLSUTN:LTT LTNBZRD:LBZ LUDLOW:LUD LUDO:LLD LUTOAPY:LTN LUTON:LUT LUXULYN:LUX LVHM:LVM LVNSTNN:LSN LVNSTNS:LVG LVRPLCH:LVC LVRPLCL:LVC LVRPLSH:LIV LVRPLSL:LIV LVRPSPY:LPY LWBY:LGW LYDNEY:LYD LYEE:LYE LYMPSTC:LYC LYMPSTN:LYM LYNDHRD:ANF LYNGRIL:LLW LYTHAM:LTM LYTNSHR:LER MACLSFD:MAC MAESTER:MEW MAESTGW:MST MAGHNTH:MNS MAGHULL:MAG MALDENM:MAL MALTON:MLT MANEA:MNE MANNGTR:MNG MANORS:MAS MANRPK:MNP MARDEN:MRN MARGATE:MAR MARLOW:MLW MARPLE:MPL MARTON:MTO MARYLBN:MYB MASH:MTA MATLCKB:MTB MATLOCK:MAT MAXWLPK:MAX MAYBOLE:MAY MAZEH:MZH MBRK:MBK MCHLDVR:MIC MCHYNLT:MCN MCKLFLD:MIK MDLSBRO:MBR MDNHEAD:MAI MDNNWTN:MDN MDWD:MDL MEADWHL:MHS MELDRTH:MEL MELKSHM:MKM MELS:MEO MELTON:MES MENHENT:MEN MENSTON:MNN MEOLSCP:MEC MEOPHAM:MEP MERSTHM:MHM MERTHRV:MEV MERTHYR:MER MEXBRGH:MEX MFAM:MFA MFLDTWN:MFT MFLDWSE:MSW MHERON:MAO MIDGHAM:MDG MILKNPK:MIN MINFORD:MFF MINMARS:MIM MINSTER:MSR MIRFILD:MIR MISTLEY:MIS MITCHMJ:MIJ MKIN:MNC MKNSCEN:MKC MKTR:MKR MLAIG:MLG MLBRKB:MLB MLDSWTH:MLD MLDTHRD:MAU MLFDHVN:MFH MLFORD:MLF MLGV:MLN MLHB:MIL MLHL:MLH MLLM:MLM MLSECMB:MCB MLSHILL:MIH MLTNSDG:MMO MLVRNLK:MVL MMIL:MTM MNCRDGT:DGT MNCRIAP:MIA MNCROXR:MCO MNCRPIC:MAN MNCRVIC:MCV MNKRISB:MRS MNORBER:MRB MNRD:MNR MNTVRNN:MTV MOBERLY:MOB MOCHARD:MRD MONIFTH:MON MONPELR:MTP MONTRSE:MTS MORAR:MRR MORCAME:MCM MORDENS:MDS MORETON:MTN MORFLDS:MRF MORFNL:MRF MORTHRP:MRP MOSLEY:MOV MOSSLEY:MSL MOTFONT:DBG MOTHRWL:MTH MOTNGHM:MTG MOTO:MRT MOTSPRP:MOT MPRT:MRY MRCH:MCH MRGT:MOG MRKSTEY:MKT MRKTHRB:MHR MRLY:MLY MRPTHRP:MPT MRRYTON:MEY MRSD:MSD MRSK:MSK MRSN:MSN MRSNA62:QMM MRSTNGR:MGN MRTLKE:MTL MRYHILL:MYH MRYLAND:MYL MSBTN:MBT MSELBGH:MUB MSGT:MSS MSLH:MSH MSSD:MOS MSSPARK:MPK MSTN:MSO MSTONEB:MDB MSTONEE:MDE MSTONEW:MDW MTFL:MFL MTHRNGH:MGM MTIMER:MOR MUIREND:MUI MUROORD:MOO MWRWSTN:MRW MYTHLMR:MYT NABT:NTA NAFERTN:NFN NAILSEA:NLS NAIRN:NRN NANTWCH:NAN NARBRO:NBR NAVGTNR:NVR NBARNET:NBA NBCKNHM:NBC NBERWCK:NBW NBRLPK:NOP NBRWGE:NBE NBTN:NBN NCRAGHA:NEW NDULWCH:NDL NEATH:NTH NEEDHAM:NMT NEILSTN:NEI NESTON:NES NETHRTN:NRT NETLEY:NTL NEWANG:NNG NEWBRYR:NRC NEWBURY:NBY NEWCLEE:NCE NEWHVNH:NVH NEWHVNT:NVN NEWLANE:NLN NEWMLDN:NEM NEWNGTN:NGT NEWPRTE:NWE NEWQUAY:NQY NEWSGAT:NSG NEWXGEL:NXG NEWXGTE:NXG NHOL:NHL NINIANP:NNP NITSH:NIT NLANRST:NLR NLRTN:NTR NLSN:NEL NMBRLPK:NUM NMILTON:NWM NMPTN:NMP NNTN:NUN NORBURY:NRB NORMNTN:NOR NORWDJ:NWD NPUD:NPD NQNSFRY:NQU NRBERTH:NAR NRBITON:NBT NRCH:NRW NRHFILT:BBZ NRMNSBY:NSB NRTF:NFD NRTHCA:NFL NRTHFLT:NFL NSHEEN:NSH NSHM:NWH NSTCYRE:NTC NTHCAMP:NCM NTHOLTP:NLT NTHRFLD:NET NTHWICH:NWI NTNG:NOT NTRD:NRD NUNHEAD:NHD NUNTHRP:NNT NUTBBUS:NUT NUTBORN:NUT NUTFILD:NUF NWALSHM:NWA NWCMNCK:NCK NWCOURT:NCO NWCRELL:NWX NWCROSS:NWX NWCSTLE:NCL NWELTHM:NEH NWEMBLY:NWB NWHYTHE:NHE NWMILSC:NMC NWMILSN:NMN NWMKET:NMK NWPTRTG:NWP NWRKCAS:NCT NWSTEAD:NSD NWTA:NAY NWTGRNG:NEG NWTH:NWN NWTL:NTN NWTM:NWR NWTNLW:NLW NWTOA:NOA NWTP:NWT OAKHAM:OKM OAKNGTS:OKN OBAN:OBN OCKENDN:OCK OCKLYAC:OLY OKHMPIC:OKI OKHMPTN:OKE OKLGHPK:OKL OLDFLBR:OLF OLDFLDP:OLF OLDROAN:ORN OLDST:OLD OLHL:OHL OLTON:OLT OPOL:OVE OREE:ORE ORELPKH:OPK ORMSKRK:OMS ORPNGTN:ORP ORRELL:ORR OTFORD:OTF OULTNBN:OUN OULTNBS:OUS OUTWOOD:OUT OVTN:OVR OXENHLM:OXN OXFD:OXF OXFPWAY:OXP OXSHOTT:OXS OXTED:OXT PADGATE:PDG PADTLL:PAD PADTON:PAD PAIGNTN:PGN PALMRSG:PAL PANGBRN:PAN PANNAL:PNL PARBOLD:PBL PARR:PAR PARSNST:PSN PARTON:PRN PATCHWY:PWY PATERTN:PTT PBRO:PBO PBRT:PEM PCHESTR:PTC PCKHMQD:QRP PCKHMRY:PMR PEARTRE:PEA PEGSWD:PEG PEMBRKD:PMD PEMBROK:PMB PENARTH:PEN PENCOED:PCD PENEW:PNW PENGAM:PGM PENHELG:PHG PENISTN:PNS PENMERE:PNM PENYCHN:PNC PENZNCE:PNZ PERANWL:PRW PERSHOR:PSH PERTH:PTH PETSWD:PET PEWSEY:PEW PHBR:PMH PHLD:PTL PILNING:PIL PINHOE:PIN PITSEA:PSE PKHMRYC:PMR PKST:PKT PKWD:PDW PLKLHDE:PLE PLKLHDW:PLW PLKSHWE:PWE PLKSHWW:PWW PLMPTON:PMP PLMS:PLU PLOCKTN:PLK PLSNGTN:PLS PLTH:PLN PLTNLFY:PFY PLUCKLY:PLC PLUMLEY:PLM PLYMTH:PLY PMBRYBP:PBY PNALLY:PNA PNDRSEN:PON PNGEE:PNE PNKRDG:PKG PNMNMWR:PMW PNRHCBR:PER PNSHBUS:PHR PNSHRST:PHR PNTADLS:PTD PNTH:PNR PNTLTYN:PLT PNTRBCH:PTB PNTYFYN:PTF PNYF:PNF PNYPANT:PYP POKSDWN:POK POLGATE:PLG POLMONT:PMT POLSBDG:POL PONTYPL:PPL PONYCLN:PYC POOLE:POO POPLTON:POP PORH:POR POSILPK:PPK POTRSBR:PBR POYNTON:PYT PPAN:PST PREES:PRS PRESCOT:PSC PRHN:PRH PRINRIS:PRR PRITLWL:PRL PRKSTON:HPQ PRSP:PRP PRSPBUS:PPR PRST:PRE PRTHMDG:PTM PRTSMTA:PMA PRUDHOE:PRU PRYBR:PRY PRYN:PYN PSBY:PRB PSEA:PMS PSLDAWH:PLD PSLT:PSL PSLYCAN:PCN PSLYGST:PYG PSLYSTJ:PYJ PSRN:PES PSTA:PRT PSTONE:PKS PTALBOT:PTA PTCK:PTK PTFTBHL:PFR PTFTMHL:PFM PTFTTSF:POT PTGLSGW:PTG PTLCHRY:PIT PTRCRFT:PAT PTRSFLD:PTR PTWYPR:PRI PTYPRID:PPD PULBRO:PUL PURFLET:PFL PURLEY:PUR PURLEYO:PUO PUTNEY:PUT PVNSYAW:PEV PVNSYBY:PEB PWCK:PTW PWCKAPT:PRA PWLHELI:PWL PWTH:PSW PYBONT:PNY PYECRNR:PYE PYLE:PYL QNTRLDW:QUI QPRK:QPW QTRDBAT:QRB QUAKRSY:QYD QUENBRO:QBR QUNPARK:QPK RADLETT:RDT RADNOT:RDF RADYR:RDR RAINHMK:RAI RAMSGTE:RAM RANNOCH:RAN RAUCEBY:RAU RAWCLIF:RWC RAYLEGH:RLG RAYNSPK:RAY RBRN:RVB RBRTSBD:RBR RBRYSTN:RRN RCHDALE:RCD RCHE:ROC RCHT:RTR RCKMNSW:RIC RCTRYRD:REC RDHAMN:REE RDIT:RDC RDLEY:RAD RDLSDWN:RDD RDNG4AB:RDG RDNGBUS:RBU RDNGSTN:RDG REDBDGE:RDB REDCARC:RCC REDCARE:RCE REDGGPK:RGP REDGWST:RDW REDHILL:RDH REDISHN:RDN REDISHS:RDS REDLAND:RDA REDRUTH:RED REEDHMS:RHM REIGATE:REI RENTON:RTN RESTSTN:RSN RGHTNRD:RNR RGLS:RAV RHIL:RNH RHIWBNA:RHI RHOOSE:RIA RHOSNGR:RHO RHYL:RHL RHYMNEY:RHY RIBLHED:RHD RICELA:RIL RICHMND:RMD RICHNLL:RMD RIDGMNT:RID RIDNGML:RDM RISCA:RCA RISHTON:RIS RMSWILP:RGW RNFD:RNF RNHAME:RNM ROBY:ROB ROCHFD:RFD ROCKFRY:RFY ROGART:ROG ROGRSTN:ROR ROHL:RSH ROLSTN:ROL ROMANBG:RMB ROMFORD:RMF ROMILEY:RML ROMSEY:ROM ROOSE:ROO ROSG:RSG ROSYTH:ROS ROTHCEN:RMC ROWLEYR:ROW ROYBDGE:RYB ROYDON:RYN ROYSTON:RYS RSKNGTN:RKT RTFD:RET RTFDLL:RET RTHERHI:ROE RTHGLEN:RUT RTHP:RVN RUABON:RUA RUFDORD:RUF RUGBY:RUG RUGL:RGL RUGLTWN:RGT RUNCORN:RUN RUNCRNE:RUE RUSWARP:RUS RWLNDSC:RLN RYDE:RYD RYDP:RYP RYDRBRW:RRB RYDS:RYR RYEE:RYE RYEHOUS:RYH SABR:SNA SACTON:SAT SADWRD:SAR SAIR:SAE SALFDS:SAF SALHOUS:SAH SALWICK:SLW SANDH:SDL SANKEY:SNK SANQHAR:SQH SARN:SRR SASH:STS SAXILBY:SXY SBCH:SDB SBDGWTH:SAW SBOUBUS:SOB SBOURNE:SOB SBRMNDS:SBM SBRN:SLB SBROUGH:SLL SBURY:SBU SBYD:SYB SCARBRO:SCA SCNTHRP:SCU SCROYDN:SCY SCSCLDR:SCT SCTSTNH:SCH SDAL:SVR SDBRYHH:SDH SDBRYHR:SUD SDLG:SDG SDON:SWI SDPLACE:SDP SDRSFOT:SDF SDSD:SNR SEAFORD:SEF SEAHAM:SEA SEAMER:SEM SEASCAL:SSC SEERGRN:SRG SELAFLD:SEL SELBY:SBY SELHRST:SRS SELLING:SEG SELMSAL:SES SELYOAK:SLY SEMILLS:SML SESAA26:SSA SESARDM:SEE SETNCRW:SEC SETTLE:SET SEVNSIS:SVS SEVTNLJ:STJ SFRTHAL:SFL SGFORD:SGN SGRLOAF:SUG SHADWEL:SDE SHALFD:SFR SHAMPTN:SHH SHANKLN:SHN SHAWFD:SHW SHBN:SIE SHBRYNS:SRY SHDN:SHD SHEFFLD:SHF SHELFD:SED SHENFLD:SNF SHEPRTN:SHP SHERBRN:SHE SHIFNAL:SFN SHILDMR:SDM SHIRLEY:SRL SHLIER:SIH SHMPSTD:SOH SHNS:SEN SHOLING:SHO SHOTTHL:SHT SHOTTON:SHT SHPDSB:SPB SHPLAKE:SHI SHPRTH:STH SHPY:SHY SHRBROK:SHB SHRDHST:SDC SHRGHAM:SHM SHRHMBS:SSE SHRKSKS:SRO SHRMKT:SEH SHRNSOS:SSS SHRTLND:SRT SHRWBY:SHR SHTLSTN:SLS SHTT:SHS SHVN:STN SHWFAIR:SFI SHWLNDS:SHL SIDCUP:SID SILCRFT:SIC SILEBY:SIL SINGER:SIN SIVRST:SLV SKEGNES:SKG SKENTON:SOK SKEWEN:SKE SKPT:SKI SKSCMN:SLK SLADEGN:SGR SLATEFD:SLA SLCT:SLT SLEFD:SLR SLEGHTS:SLH SLEHOPE:SFO SLFDCT:SLD SLFDORD:SFD SLOUGH:SLO SLSBRY:SAL SLTHWTE:SWT SLTMRSH:SAM SMALBRK:SAB SMARGRT:SMT SMBG:SMB SMERTON:SMO SMILFD:SOM SMINSTR:SMN SMLHTH:SMA SMRLYTN:SYT SMTHKRS:SMR SNAITH:SNI SNDHRST:SND SNDOWN:SAN SNDP:SUP SNDRLND:SUN SNDWDUD:SAD SNDY:SDY SNGT:SOG SNODLND:SDA SNWDNAN:SWO SOAV:SAV SOAVPWY:STY SOHAM:SOJ SOLEST:SOR SOLIHUL:SOL SOTON:SOU SOTPKWY:SOA SOUTHPT:SOP SPALDNG:SPA SPDN:SPO SPEANBD:SBR SPFD:SPF SPHL:SPP SPHS:SPU SPITAL:SPI SPLY:SPY SPONRRW:SPN SPRD:SRI SPRNGBN:SPR SPTN:SIP SQUIRES:SQU SRUISLP:SRU STAFFRD:STA STAINES:SNS STALBCY:SAC STALBNA:SAA STAMFD:SMD STANAIR:SSD STANMFC:SST STARBCK:SBE STAS:SAS STAUSTL:SAU STAVELY:SVL STBDXFR:SBF STBDXVR:SBV STBEES:SBS STCKSFL:SKS STCLMBR:SCR STCN:STC STCR:SCG STDENYS:SDN STDL:SEJ STECHFD:SCF STEETON:SON STEPPS:SPS STERTH:SER STEVNGE:SVG STEWRTN:STT STFD:SRA STFODOM:SFA STGRMNS:SGM STHALL:STL STHBANK:SBK STHCENT:SOC STHEAIR:SIA STHGYLE:SGL STHLNSC:SNH STHLNSJ:SHJ STHNDE:SOE STHS:SHC STHVIC:SOV STHWICK:SWK STIRLNG:STG STIVES:SIV STJAMSP:SJP STJMSST:SJS STJOHNS:SAJ STKEYNE:SKN STKM:SKM STKNWNG:SKW STKP:SPT STKSMR:SSM STLEIGH:SNL STLNRWS:SLQ STMCHLS:STM STMFDHL:SMH STMGTS:SMG STMRYC:SMY STNBGPK:SBP STNEOTS:SNO STNGBRN:SIT STNHPO:SHU STNHSE:SHU STNLWAT:SNT STOCTON:STK STOKEOT:SOT STOKHAN:HNY STONE:SNE STONECS:SCN STONEGS:SGQ STOTNHM:STO STOW:SOI STPADOM:STP STPLTNR:SRD STPX:STP STPXBOX:STP STRBDG1:SBJ STRBDGJ:SBJ STRBDGT:SBT STRCROS:SCS STRETHM:STE STRHCOM:SRC STRHILL:SRH STRINES:SRN STRMFRY:STF STRNRR:STR STROOD:SOO STRUD:STD STRWBYH:STW STTNPWY:SPK STURRY:STU STVNSTN:STV STWMRKT:SMK STWRTBY:SWR STYAL:SYA SUDBURY:SUY SUMRSTN:SUM SUNBURY:SUU SUNDRTN:SDR SUNNGDL:SNG SUNYMDS:SNY SURBITN:SUR SURREYQ:SQE SUTCO:SUT SUTTON:SUO SUTTONC:SUC SVNKNGS:SVK SVNOAKS:SEV SVRNBCH:SVB SWALE:SWL SWANSEA:SWA SWAY:SWY SWCH:SDW SWELL:SPH SWINTN:SWN SWLY:SAY SWNDRBY:SWD SWNSCMB:SWM SWNSGD:SWM SWNT:SNN SWNWICK:SNW SWRBBDG:SOW SWSHEAD:SWE SWYTHLN:SWG SXMNDHM:SAX SYDENHM:SYD SYDNHMH:SYH SYONLA:SYL SYSTON:SYS TABY:TBY TACKLEY:TAC TADWBUS:TTA TADWTH:TAD TAFFSWL:TAF TAIN:TAI TALB:TLB TALYCFN:TLC TAMEBDG:TAB TAPLOW:TAP TATNHMC:TAT TAUNTON:TAU TAYNULT:TAY TCULVRT:TPC TDITTON:THD TEDNGTN:TED TEINMTH:TGM TELFRDC:TFC TENBY:TEN TEYNHAM:TEY THABBEY:TNA THAL:THT THANETP:THP THATCHM:THA THBDGS:TBD THBLDSG:TEO THEALE:THE THELAKS:TLK THETFD:TTF THFORD:THO THHT:THH THIRSK:THI THLB:THB THOK:TOK THOKMAX:QTA THOPBAY:TPB THORNEN:TNN THORNES:TNS THPLESK:TLS THRGRTN:THU THTH:TTH THURSO:THS THUSTON:TRS TILEH:THL TILHRST:TLH TIPTON:TIP TIRPHIL:TIR TISBURY:TIS TIVIPW:TVP TLBYTWN:TIL TLSRNAU:TAL TMPCMB:TMC TMWTHHL:TAM TMWTHLL:TAM TNYPNDY:TNP TODMRDN:TOD TOLWTH:TOL TONBDG:TON TONDU:TDU TONFNAU:TNF TONPNTR:TPN TOOTING:TOO TOPSHAM:TOP TORQUAY:TQY TORRE:TRR TOTCTRD:TCR TOTNES:TOT TOTTON:TTN TOWNGRN:TWN TRDYRHW:TRD TREFRST:TRF TREHAFD:TRH TREHRBT:TRB TREORCY:TRY TRFDPK:TRA TRFRSTE:TRE TRIMLEY:TRM TRING:TRI TRNO:THC TROON:TRN TRURO:TRU TRWBRDG:TRO TSDARPR:TEA TTNHMHL:TOM TULLOCH:TUL TULSEH:TUH TUNWELL:TBW TURKYST:TUR TUTBURY:TUT TWCKNHM:TWI TWDBANK:TWB TWYFORD:TWY TYCROES:TYC TYGLAS:TGS TYGWYN:TYG TYNDRML:TYL TYNDRMU:UTY TYSL:TYS TYWYN:TYW UCKFILD:UCK UDNGSTN:UDD UHALIFD:UPH ULCEBY:ULC ULESKLF:ULL ULVRSTN:ULV UMBRLGH:UMB UNVRSYB:UNI UPHALL:UHA UPHOLND:UPL UPMNSP6:UPM UPMNSTR:UPM UPRHLWY:UHL UPTON:UPT UPWEY:UPW URMSTON:URM UTOXETR:UTT UWRLNGH:UWL VALLEY:VAL VAUXHLM:VXH VICTRIC:VIC VICTRIE:VIC VRGNWTR:VIR WADDON:WDO WADHRST:WAD WAINFLT:WFL WALAGRD:WLG WALASYV:WLV WALERTN:WSA WALHAMX:WLC WALKDEN:WKD WALLYFD:WAF WALMER:WAM WALNGTN:WLT WALSALL:WSL WALTONM:WAO WANBRO:WAN WANDCMN:WSW WAPPING:WPE WARE:WAR WARGRAV:WGV WARHAM:WRM WARNHAM:WNH WARWICK:WRW WARWPWY:WRP WATBECH:WBC WATFDHS:WFH WATFDJ:WFJ WATFDN:WFN WATFJDC:WFJ WATLGTN:WTG WATONAS:WAS WATRLMN:WAT WATSTND:WTS WAUNGRN:WNG WBRMPTN:WBP WBYFLET:WBY WCALDER:WCL WCHAPEL:ZLW WCHAPXR:ZLW WCHR:WTC WCKHMMR:WCM WCLIFF:WCF WCOMBEP:WCB WCROYDN:WCY WDEN:WDN WDGRNPK:WGR WDHAMFR:SOF WDHOUSE:WDH WDLESFD:WDS WDMNSTR:WME WDND:WDE WDNYMNR:WMR WDON:WIM WDRNGTN:WDD WDRYTON:WDT WDST:WST WDULCRD:WDU WDULWCH:WDU WDWTOWN:WNT WEALING:WEA WEDGORB:WER WEDGORD:WEO WEELEY:WEE WEETON:WET WELHAMG:WMG WELLING:WLI WELNGTN:WLN WELSHPL:WLP WEMBLSM:WCX WEMM:WEM WEMYSSB:WMS WENDOVR:WND WENHNGR:WHA WENNGTN:WNN WESGTOS:WGA WESTRTN:WES WETHERL:WRL WEYBDGB:WYB WEYBDGE:WYB WEYMTH:WEY WGSTS:SWS WHAILES:WTA WHALLEY:WHE WHALYBG:WBR WHAMHL:WEH WHCH:WHT WHHL:WDL WHHRTLA:WHL WHIFLET:WFF WHIMPLE:WHM WHINH:WNL WHISTON:WHN WHITHVN:WTH WHLAND:WTL WHLE:WTE WHMDSTD:WHD WHMPSTM:WHP WHORNDN:WHR WHSTBLE:WHI WHTBDGE:WBD WHTCHRH:WCH WHTLSEA:WLE WHTTON:WTN WHWLL:WWL WHYTBUS:WHS WHYTELF:WHY WHYTLFS:WHS WICK:WCK WIDNES:WID WIGANNW:WGN WIGANWL:WGW WIGTON:WGT WIKFORD:WIC WILHAL:WIA WILMCOT:WMC WILNECT:WNE WIMBLDN:WIM WIMLCHS:WBO WINCHLS:WSE WINCNEW:WNI WINDSEC:WNC WINERSH:WNS WINETGL:WTI WISHAW:WSH WITHAME:WTM WITLEY:WTY WITTON:WTT WIVENHO:WIV WKFLDKG:WKK WKFLDWG:WKF WKILBRD:WKB WKIRBY:WKI WKNT:WKG WLDMILL:WMI WLDNGHM:WOH WLMSL:WML WLNGBRO:WEL WLNTNON:WIL WLOE:WAE WLOO:WLO WLSDJHL:WIJ WLSDNJL:WIJ WLTHQRD:WMW WLTWCEN:WHC WLVR:WOL WLWYNGC:WGC WLWYNN:WLW WMALING:WMA WMBY:WMB WMBYDC:WMB WMER:WDM WMILTON:WNM WMOR:WSR WMWD:WLM WNCFILD:WNF WNCHSTR:WIN WNDSWRD:WWR WNMHILL:WIH WNORWOD:WNW WNOTLEY:WNY WNSFD:WSF WNSTDPK:WNP WOBURNS:WOB WODBDGE:WDB WOKING:WOK WOKNGHM:WKM WOLSTON:WLS WOLWCDY:WWD WOLWCHA:WWA WOLWXR:WWC WOMBWEL:WOM WONNAZE:WON WONT:WAL WOODLEY:WLY WOOL:WOO WORCPHL:WOP WORCPWY:WOP WORCSFS:WOF WORCSSH:WOS WORKSOP:WRK WORLE:WOR WORSTED:WRT WORTHNG:WRH WOTONWN:WWW WRABNES:WRB WRBLNGT:WBL WRCSTRP:WCP WRENBRY:WRE WRESSLE:WRS WREXHMC:WXC WREXHMG:WRX WRGT:WAC WRGTNBQ:WBQ WRGTWST:WAW WRMNSTR:WMN WROXHAM:HXM WRPLSDN:WPL WRUISLP:WRU WRUNTON:WRN WRYSBRY:WRY WSLE:WLD WSMARE:WSM WSORAER:WNR WSTBRYW:WSB WSTHOTN:WHG WSTRFLD:WFI WSUTTON:WSU WTBY:WTB WTCR:WCR WTLESFD:WLF WTRNGBY:WTR WTRORTN:WTO WVLSFLD:WVF WVRMPTN:WVH WVRTTEC:WAV WWICKHM:WWI WWODVIL:AVF WWRTHNG:WWO WYEE:WYE WYGN:WYL WYLAM:WYM WYMNDHM:WMD WYTH:WYT YAAM:YRM YALDING:YAL YARMTH:GYM YATE:YAE YATTON:YAT YEOFORD:YEO YNYSWEN:YNW YOKER:YOK YORK:YRK YORTON:YRT YOVILJN:YVJ YOVILPM:YVP YRDLYWD:YRD YSTRADM:YSM YTMNSTR:YET YTRHOND:YSR";
var table = null;
function crsFor(code) {
  table ||= new Map(CODES.split(" ").map((x) => x.split(":")));
  const c = String(code || "").toUpperCase();
  for (let cut = 0; cut <= 3 && c.length - cut >= 2; cut++) {
    if (cut && !/^\d{0,2}[A-Z]?$/.test(c.slice(-cut))) break;
    const crs = table.get(c.slice(0, c.length - cut));
    if (crs) return crs;
  }
  return null;
}

// worker/src/rail.js
var PRODUCTS = [
  "https://api1.raildata.org.uk/1010-live-departure-board-dep1_2/LDBWS/api/20220120/GetDepBoardWithDetails",
  "https://api1.raildata.org.uk/1010-live-arrival-and-departure-boards-arr-and-dep1_1/LDBWS/api/20220120/GetArrDepBoardWithDetails"
];
var TIMEOUT_MS2 = 8e3;
var working = 0;
async function fetchTrains(env, from, to, onCall) {
  const a = crsFor(from), b = crsFor(to);
  if (!a || !b) throw Object.assign(new Error("unknown station"), { status: 400 });
  const query = `/${a}?numRows=10&timeWindow=120&filterCrs=${b}&filterType=to`;
  let failed;
  for (const i of [working, 1 - working]) {
    onCall?.();
    const res = await fetch(PRODUCTS[i] + query, {
      headers: { "x-apikey": String(env.RAIL_API_KEY).trim(), Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; home-time)" },
      signal: AbortSignal.timeout(TIMEOUT_MS2)
    });
    if (res.ok) {
      working = i;
      return parseBoard(await res.json(), b);
    }
    failed ||= res.status;
    if (res.status === 429) break;
  }
  throw Object.assign(new Error(`National Rail replied ${failed}`), { status: failed });
}
var text = (v) => typeof v === "string" && v.trim() ? v.trim() : null;
function parseBoard(board, toCrs) {
  return (board?.trainServices || []).filter((s) => s && text(s.std)).map((s) => {
    const stop = (s.subsequentCallingPoints || []).flatMap((p) => p.callingPoint || []).find((c) => c.crs === toCrs);
    return {
      std: s.std,
      etd: text(s.etd),
      platform: text(s.platform),
      // Cancelled for you if the train still runs but skips your station.
      cancelled: s.isCancelled === true || /^cancelled$/i.test(s.etd || "") || stop?.isCancelled === true || /^cancelled$/i.test(stop?.et || ""),
      reason: text(s.cancelReason) || text(s.delayReason),
      operator: text(s.operator),
      destination: text(s.destination?.[0]?.locationName),
      sta: text(stop?.st),
      eta: text(stop?.et)
    };
  });
}
var checked = null;
async function checkRail(env, now = Date.now(), onCall) {
  if (!env.RAIL_API_KEY) return "not set up";
  if (checked && now - checked.at < 5 * 6e4) return checked.result;
  let result = "ok";
  try {
    await fetchTrains(env, "BRSTLTM", "BRSTPWY", onCall);
  } catch (e) {
    result = e.status === 401 || e.status === 403 ? "National Rail refused RAIL_API_KEY: check the key and that you are subscribed to Live Departure Board" : e.status ? e.message : "could not reach National Rail";
  }
  checked = { at: now, result };
  return result;
}

// worker/src/webpush.js
var te = new TextEncoder();
var b64u = {
  enc(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  dec(str2) {
    const s = atob(str2.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str2.length + 3) % 4));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  }
};
var concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}
async function vapidAuth(endpoint, { publicKey, privateKey, subject }) {
  const header = b64u.enc(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1e3) + 12 * 3600, sub: subject };
  const payload = b64u.enc(te.encode(JSON.stringify(claims)));
  const pub = b64u.dec(publicKey);
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)), d: privateKey, ext: true },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(`${header}.${payload}`));
  return `vapid t=${header}.${payload}.${b64u.enc(sig)}, k=${publicKey}`;
}
async function encryptPayload(subscription, plaintext) {
  const uaPublic = b64u.dec(subscription.keys.p256dh);
  const authSecret = b64u.dec(subscription.keys.auth);
  const local = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(te.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const data = typeof plaintext === "string" ? te.encode(plaintext) : plaintext;
  const record = concat(data, new Uint8Array([2]));
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, record));
  const rs = new Uint8Array([0, 0, 16, 0]);
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}
async function sendPush(subscription, message, vapid2, { ttl = 600, urgency = "high", topic } = {}) {
  const body = await encryptPayload(subscription, JSON.stringify(message));
  const headers = {
    Authorization: await vapidAuth(subscription.endpoint, vapid2),
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(ttl),
    Urgency: urgency
  };
  if (topic) headers.Topic = topic.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  const res = await fetch(subscription.endpoint, { method: "POST", headers, body, signal: AbortSignal.timeout(8e3) });
  let reason = "";
  if (!res.ok) {
    try {
      reason = (await res.text()).slice(0, 200);
    } catch {
    }
  }
  return { ok: res.ok, status: res.status, gone: res.status === 404 || res.status === 410, reason };
}
async function checkVapid({ publicKey, privateKey, subject }) {
  if (!publicKey || !privateKey) return "missing";
  let pub;
  try {
    pub = b64u.dec(publicKey);
  } catch {
    return "VAPID_PUBLIC_KEY is not valid base64url";
  }
  if (pub.length !== 65 || pub[0] !== 4) return "VAPID_PUBLIC_KEY is not a P-256 public key (expected 65 bytes)";
  let d;
  try {
    d = b64u.dec(privateKey);
  } catch {
    return "VAPID_PRIVATE_KEY is not valid base64url";
  }
  if (d.length !== 32) return `VAPID_PRIVATE_KEY should be 32 bytes, got ${d.length} (paste just the key from make-vapid-keys.mjs)`;
  const data = te.encode("home-time-check");
  let sig;
  try {
    const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)), d: privateKey, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, data);
  } catch {
    return "VAPID_PRIVATE_KEY can't be used with VAPID_PUBLIC_KEY (they're probably not a pair)";
  }
  const verifyKey = await crypto.subtle.importKey("raw", pub, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, sig, data);
  if (!ok) return "VAPID_PRIVATE_KEY and VAPID_PUBLIC_KEY don't match (they're not a pair)";
  if (subject && !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(subject)) return "VAPID_SUBJECT must look like mailto:you@example.com (Apple rejects anything else)";
  return "ok";
}

// worker/src/memory.js
var AlertMemory = class {
  constructor(ctx) {
    this.storage = ctx.storage;
  }
  async fetch(request) {
    if (request.method === "GET") return Response.json(await this.storage.get("doc") || { v: 0, state: null });
    const { v, state } = await request.json();
    if (((await this.storage.get("doc"))?.v || 0) !== v) return new Response("changed by another run", { status: 409 });
    await this.storage.put("doc", { v: v + 1, state });
    return new Response("saved");
  }
};
var KV_KEY = "alert-state";
async function openMemory(env) {
  const old = async () => await env.SUBS.get(KV_KEY, "json") || {};
  if (!env.ALERT_MEMORY) {
    const state2 = await old();
    return { state: state2, save: async () => {
      await env.SUBS.put(KV_KEY, JSON.stringify(state2));
      return true;
    } };
  }
  const box = env.ALERT_MEMORY.get(env.ALERT_MEMORY.idFromName("alerts"));
  const r = await box.fetch("https://memory/");
  if (!r.ok) throw new Error(`alert memory: ${r.status}`);
  let { v, state } = await r.json();
  state ||= await old();
  return {
    state,
    save: async () => {
      const w = await box.fetch("https://memory/", { method: "PUT", body: JSON.stringify({ v, state }) });
      if (w.status === 409) return false;
      if (!w.ok) throw new Error(`alert memory: ${w.status}`);
      v++;
      return true;
    }
  };
}

// worker/src/spread.js
var SPREAD_KV = "spread";
var MAX_BYTES = 1e5;
var MIN_KEY = 24;
var MAX_ROUTES = 40;
var CELL = /^(exact|near|timetable|train)\|(0-5|5-10|10-20|20\+)$/;
var LINE = /^[A-Z0-9]{1,8}$/;
var secret = (env) => typeof env.SPREAD_KEY === "string" ? env.SPREAD_KEY.trim() : "";
var spreadReady = (env) => secret(env).length >= MIN_KEY && !!env.SUBS;
async function spreadHealth(env) {
  if (!secret(env)) return "off (SPREAD_KEY is not set)";
  if (secret(env).length < MIN_KEY) return `off (SPREAD_KEY is shorter than ${MIN_KEY} characters)`;
  if (!env.SUBS) return "off (no SUBS storage)";
  try {
    const t = await env.SUBS.get(SPREAD_KV, "json");
    return t ? `ok, made ${t.made} from ${t.days} days` : "on, nothing received yet";
  } catch {
    return "on, but storage could not be read";
  }
}
async function keyMatches(request, env) {
  const given = /^Bearer (\S{1,512})$/.exec(request.headers.get("Authorization") || "")?.[1] || "";
  const hash = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([hash(given), hash(secret(env))]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
async function readLimited(request) {
  if (Number(request.headers.get("Content-Length")) > MAX_BYTES) return null;
  if (!request.body) return "";
  const reader = request.body.getReader(), decoder = new TextDecoder();
  let size = 0, text2 = "";
  for (; ; ) {
    const { done, value } = await reader.read();
    if (done) return text2 + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BYTES) {
      reader.cancel().catch(() => {
      });
      return null;
    }
    text2 += decoder.decode(value, { stream: true });
  }
}
var isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
var only = (o, keys) => Object.keys(o).every((k) => keys.includes(k));
function checkCells(cells) {
  if (!isObject(cells)) return "cells must be an object";
  for (const [k, c] of Object.entries(cells)) {
    if (!CELL.test(k)) return "unknown cell name";
    if (!isObject(c) || !only(c, ["n", "q"])) return `${k}: needs n and q only`;
    if (!Number.isInteger(c.n) || c.n < 1 || c.n > 1e7) return `${k}: n must be a whole number`;
    if (!Array.isArray(c.q) || c.q.length !== 19 || !c.q.every((x) => Number.isFinite(x) && Math.abs(x) <= 180)) return `${k}: q must be 19 numbers of minutes`;
    if (c.q.some((x, i) => i && x < c.q[i - 1])) return `${k}: q must not go down`;
  }
  return null;
}
function checkSpread(t) {
  if (!isObject(t) || !only(t, ["v", "made", "days", "cells", "routes"])) return "needs v, made, days, cells and routes only";
  if (t.v !== 1) return "v must be 1";
  const made = typeof t.made === "string" && /^\d{4}-\d\d-\d\d$/.test(t.made) ? /* @__PURE__ */ new Date(`${t.made}T00:00:00Z`) : null;
  if (!made || Number.isNaN(+made) || made.toISOString().slice(0, 10) !== t.made) return "made must be a date like 2026-12-25";
  if (!Number.isInteger(t.days) || t.days < 1 || t.days > 366) return "days must be 1 to 366";
  const bad = checkCells(t.cells);
  if (bad) return bad;
  if (!isObject(t.routes)) return "routes must be an object";
  const lines = Object.keys(t.routes);
  if (lines.length > MAX_ROUTES) return "too many routes";
  for (const line of lines) {
    if (!LINE.test(line)) return "route names must be capitals and digits, like Y1";
    const wrong = checkCells(t.routes[line]);
    if (wrong) return `a route: ${wrong}`;
  }
  return null;
}
async function putSpread(request, env, json2) {
  const headers = { "Cache-Control": "no-store" };
  if (!spreadReady(env)) return json2({ error: "learnt spreads are not set up on this worker" }, 501, headers);
  if (!await keyMatches(request, env)) return json2({ error: "wrong key" }, 401, headers);
  const text2 = await readLimited(request);
  if (text2 == null) return json2({ error: "too large" }, 413, headers);
  let table2;
  try {
    table2 = JSON.parse(text2);
  } catch {
    return json2({ error: "bad JSON" }, 400, headers);
  }
  const wrong = checkSpread(table2);
  if (wrong) return json2({ error: wrong }, 400, headers);
  await env.SUBS.put(SPREAD_KV, JSON.stringify(table2));
  return json2({ ok: true, cells: Object.keys(table2.cells).length, routes: Object.keys(table2.routes).length }, 200, headers);
}
async function getSpread(url, env, json2, cors) {
  if (!spreadReady(env)) return json2({ error: "learnt spreads are not set up on this worker" }, 501, cors);
  const line = (url.searchParams.get("line") || "").trim().toUpperCase();
  if (!LINE.test(line)) return json2({ error: "line must be a route number like Y1" }, 400, cors);
  const t = await env.SUBS.get(SPREAD_KV, "json") || { v: 1, made: null, days: 0, cells: {}, routes: {} };
  const routes = Object.hasOwn(t.routes, line) ? { [line]: t.routes[line] } : {};
  return json2({ v: t.v, made: t.made, days: t.days, cells: t.cells, routes }, 200, { ...cors, "Cache-Control": "private, max-age=3600" });
}

// worker/src/usage.js
var KEEP_DAYS = 60;
var FROM_APP = ["plan", "trip", "geocode", "place"];
var MAX_EACH = 1e3;
var dayOf = (t) => new Date(t).toISOString().slice(0, 10);
var UsageCounter = class {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, counts TEXT NOT NULL) WITHOUT ROWID");
  }
  async fetch(request) {
    if (request.method === "POST") {
      const { day, counts } = await request.json();
      const had = this.sql.exec("SELECT counts FROM days WHERE day = ?", day).toArray()[0];
      const all = had ? JSON.parse(had.counts) : {};
      for (const [k, n] of Object.entries(counts)) all[k] = (all[k] || 0) + n;
      this.sql.exec("INSERT OR REPLACE INTO days (day, counts) VALUES (?, ?)", day, JSON.stringify(all));
      if (!had) this.sql.exec("DELETE FROM days WHERE day < ?", dayOf(Date.parse(day) - KEEP_DAYS * 864e5));
      return new Response(null, { status: 204 });
    }
    const rows = this.sql.exec("SELECT day, counts FROM days ORDER BY day DESC").toArray();
    return Response.json(Object.fromEntries(rows.map((r) => [r.day, JSON.parse(r.counts)])));
  }
};
var counter = (env) => env.USAGE.get(env.USAGE.idFromName("all"));
function tally(env) {
  const counts = {};
  return {
    add(name, n = 1) {
      counts[name] = (counts[name] || 0) + n;
    },
    async save(now = Date.now()) {
      if (!env.USAGE || !Object.keys(counts).length) return;
      try {
        await counter(env).fetch("https://usage.invalid/", { method: "POST", body: JSON.stringify({ day: dayOf(now), counts }) });
      } catch {
      }
    }
  };
}
async function getUsage(env, json2, cors) {
  if (!env.USAGE) return json2({ error: "counting is not set up on this worker" }, 501, cors);
  const days = await (await counter(env).fetch("https://usage.invalid/")).json();
  return json2({ days, now: (/* @__PURE__ */ new Date()).toISOString() }, 200, { ...cors, "Cache-Control": "no-store" });
}
async function countRoute(request, used, json2, cors) {
  const text2 = await request.text();
  let body = null;
  if (text2.length <= 500) try {
    body = JSON.parse(text2);
  } catch {
  }
  if (!body || typeof body !== "object") return json2({ error: "bad JSON" }, 400, cors);
  for (const k of FROM_APP) if (Number.isInteger(body[k]) && body[k] > 0) used.add(k, Math.min(body[k], MAX_EACH));
  return new Response(null, { status: 204, headers: cors });
}

// worker/src/index.js
var WORKER_VERSION = "2026-12-30b";
var CACHE_SECONDS = 10;
var TRAIN_CACHE_SECONDS = 30;
var BACKUP_SECONDS = 300;
var MAX_SPAN_DEG = 0.6;
var SUBS_KEY = "subs";
var MEM_HOURS = 6;
var RETRY_MIN = 5;
var MAX_SUBS = 10;
var MAX_LEGS = 6;
var MAX_BODY = 4e5;
var LOOKAHEAD_MIN = 90;
var LATE_MIN = 45;
var PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
var index_default = {
  async fetch(request, env, ctx) {
    const used = tally(env);
    used.add("worker");
    const res = await answer(request, env, ctx, used);
    if (env.USAGE) ctx.waitUntil(used.save());
    return res;
  },
  async scheduled(event, env, ctx) {
    const used = tally(env);
    ctx.waitUntil(runAlerts(env, Date.now(), used).finally(() => used.save()).then((r) => repeatAlerts(env, r.repeat)));
  }
};
async function answer(request, env, ctx, used) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const originOk = allowed.length === 0 || allowed.includes(origin);
  const cors = {
    "Access-Control-Allow-Origin": originOk && origin ? origin : allowed[0] || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin"
  };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const isHealth = request.method === "GET" && (url.pathname === "/" || url.pathname === "/health" || url.pathname === "/usage");
  const isUpload = request.method === "PUT" && url.pathname === "/spread";
  if (!originOk && !isHealth && !isUpload) return json({ error: "origin not allowed" }, 403, cors);
  try {
    if (isUpload) return await putSpread(request, env, json);
    if (request.method === "GET") {
      if (url.pathname === "/" || url.pathname === "/health") {
        return json(await health(env, used), 200, cors);
      }
      if (url.pathname === "/usage") return await getUsage(env, json, cors);
      if (url.pathname === "/vehicles") return await vehiclesRoute(url, env, ctx, cors, used);
      if (url.pathname === "/trains") return await trainsRoute(url, env, ctx, cors, used);
      if (url.pathname === "/spread") return await getSpread(url, env, json, cors);
      if (url.pathname === "/push/key") {
        if (!pushReady(env)) return json({ error: "push alerts are not set up on this worker" }, 501, cors);
        return json({ publicKey: vapid(env).publicKey }, 200, cors);
      }
    }
    if (request.method === "POST" && url.pathname === "/count") return await countRoute(request, used, json, cors);
    if (request.method === "POST" && url.pathname.startsWith("/push/")) {
      if (!pushReady(env)) return json({ error: "push alerts are not set up on this worker" }, 501, cors);
      const text2 = await request.text();
      if (text2.length > MAX_BODY) return json({ error: "too large" }, 413, cors);
      let body;
      try {
        body = JSON.parse(text2);
      } catch {
        return json({ error: "bad JSON" }, 400, cors);
      }
      if (url.pathname === "/push/subscribe") return await subscribeRoute(body, env, cors);
      if (url.pathname === "/push/unsubscribe") return await unsubscribeRoute(body, env, cors);
      if (url.pathname === "/push/test") return await testRoute(body, env, cors, ctx);
    }
    return json({ error: "not found" }, 404, cors);
  } catch (e) {
    return json({ error: e.status ? `BODS replied ${e.status}` : "server error" }, e.status ? 502 : 500, cors);
  }
}
async function health(env, used) {
  const checks = {
    BODS_API_KEY: !!env.BODS_API_KEY,
    ALLOWED_ORIGINS: !!(env.ALLOWED_ORIGINS || "").trim(),
    VAPID_PUBLIC_KEY: !!env.VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY: !!env.VAPID_PRIVATE_KEY,
    VAPID_SUBJECT: !!env.VAPID_SUBJECT,
    SUBS_storage: !!env.SUBS
  };
  const missing = Object.keys(checks).filter((k) => !checks[k]);
  return {
    ok: true,
    version: WORKER_VERSION,
    keyConfigured: checks.BODS_API_KEY,
    liveTrains: await checkRail(env, Date.now(), () => used.add("rail")),
    learntSpread: await spreadHealth(env),
    pushConfigured: pushReady(env),
    alertMemory: !env.ALERT_MEMORY ? "KV only: an alert may sometimes repeat (add the ALERT_MEMORY binding)" : await openMemory(env).then(() => "ok", () => "not answering: no lock-screen alerts until it does"),
    checks,
    missing,
    pushKeys: pushReady(env) ? await checkVapid(vapid(env)) : "not set up",
    note: "The every-minute cron trigger cannot be checked from here: see Settings \u2192 Trigger events."
  };
}
var pushReady = (env) => !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.SUBS);
var clean2 = (v) => typeof v === "string" ? v.replace(/\s+/g, "") : v;
var vapid = (env) => ({ publicKey: clean2(env.VAPID_PUBLIC_KEY), privateKey: clean2(env.VAPID_PRIVATE_KEY), subject: (env.VAPID_SUBJECT || "mailto:alerts@example.invalid").trim() });
async function vehiclesRoute(url, env, ctx, cors, used) {
  if (!env.BODS_API_KEY) return json({ error: "BODS_API_KEY is not set on the worker" }, 500, cors);
  const line = (url.searchParams.get("line") || "").trim();
  if (!/^[A-Za-z0-9]{1,8}$/.test(line)) return json({ error: "line must be a route number like Y1" }, 400, cors);
  const bbox = parseBbox(url.searchParams.get("bbox"));
  if (!bbox) return json({ error: `bbox must be minLat,maxLat,minLon,maxLon inside Great Britain, at most ${MAX_SPAN_DEG}\xB0 across` }, 400, cors);
  const r = (v, dir) => (dir < 0 ? Math.floor(v * 50) : Math.ceil(v * 50)) / 50;
  const box = [r(bbox[0], -1), r(bbox[1], 1), r(bbox[2], -1), r(bbox[3], 1)];
  const cacheKey = new Request(`https://bods-cache.invalid/v?line=${line.toUpperCase()}&bbox=${box.join(",")}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return withHeaders(hit, cors);
  const backupKey = new Request(`${cacheKey.url}&backup=1`);
  let vehicles;
  try {
    vehicles = await fetchVehicles(env.BODS_API_KEY, line, box, { cacheTtl: CACHE_SECONDS, onCall: () => used.add("bods") });
  } catch (e) {
    const backup = await cache.match(backupKey);
    if (backup) {
      const old = await backup.json();
      return json({ ...old, stale: true }, 200, { ...cors, "Cache-Control": "no-store" });
    }
    return json({ error: e.status ? `BODS replied ${e.status}` : "could not reach BODS" }, 502, cors);
  }
  const body = { vehicles, fetchedAt: (/* @__PURE__ */ new Date()).toISOString() };
  const res = json(body, 200, { "Cache-Control": `public, max-age=${CACHE_SECONDS}` });
  ctx.waitUntil(Promise.all([
    cache.put(cacheKey, res.clone()),
    cache.put(backupKey, json(body, 200, { "Cache-Control": `public, max-age=${BACKUP_SECONDS}` }))
  ]));
  return withHeaders(res, cors);
}
async function trainsRoute(url, env, ctx, cors, used) {
  if (!env.RAIL_API_KEY) return json({ error: "live trains are not set up on this worker" }, 501, cors);
  const from = url.searchParams.get("from"), to = url.searchParams.get("to");
  const a = crsFor(from), b = crsFor(to);
  if (!a || !b || a === b) return json({ error: "from and to must be two station codes like BRSTLTM" }, 400, cors);
  const cache = caches.default;
  const cacheKey = new Request(`https://rail-cache.invalid/t?from=${a}&to=${b}`);
  const hit = await cache.match(cacheKey);
  if (hit) return withHeaders(hit, cors);
  let trains;
  try {
    trains = await fetchTrains(env, from, to, () => used.add("rail"));
  } catch (e) {
    return json({ error: e.status ? e.message : "could not reach National Rail" }, 502, cors);
  }
  const res = json({ trains, fetchedAt: (/* @__PURE__ */ new Date()).toISOString() }, 200, { "Cache-Control": `public, max-age=${TRAIN_CACHE_SECONDS}` });
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return withHeaders(res, cors);
}
function parseBbox(s) {
  const n = (s || "").split(",").map(Number);
  if (n.length !== 4 || n.some((x) => !Number.isFinite(x))) return null;
  const [minLat, maxLat, minLon, maxLon] = n;
  if (minLat >= maxLat || minLon >= maxLon) return null;
  if (maxLat - minLat > MAX_SPAN_DEG || maxLon - minLon > MAX_SPAN_DEG) return null;
  if (minLat < 49 || maxLat > 61 || minLon < -9 || maxLon > 2.5) return null;
  return n;
}
async function loadSubs(env) {
  return await env.SUBS.get(SUBS_KEY, "json") || {};
}
async function saveSubs(env, subs) {
  await env.SUBS.put(SUBS_KEY, JSON.stringify(subs));
}
function validSubscription(s) {
  if (!s || typeof s.endpoint !== "string" || !s.keys || typeof s.keys.p256dh !== "string" || typeof s.keys.auth !== "string") return false;
  let u;
  try {
    u = new URL(s.endpoint);
  } catch {
    return false;
  }
  return u.protocol === "https:" && PUSH_HOSTS.test(u.hostname) && s.keys.p256dh.length < 200 && s.keys.auth.length < 100;
}
var str = (v, max) => typeof v === "string" && v.length <= max;
function cleanTrainLeg(l) {
  if (!str(l.key, 300) || !str(l.name, 60) || !str(l.stop, 120) || !str(l.at, 5)) return null;
  if (!str(l.from, 12) || !str(l.to, 12) || !crsFor(l.from) || !crsFor(l.to)) return null;
  if (!Number.isFinite(l.sched) || !Number.isFinite(l.arrive) || l.arrive < l.sched) return null;
  return { kind: "train", key: l.key, name: l.name, stop: l.stop, at: l.at, from: l.from, to: l.to, sched: l.sched, arrive: l.arrive, offStop: str(l.offStop, 120) ? l.offStop : null, ...walkInfo(l) };
}
function walkInfo(l) {
  return {
    leaveAt: Number.isFinite(l.leaveAt) ? l.leaveAt : null,
    walkMin: Number.isFinite(l.walkMin) && l.walkMin >= 0 && l.walkMin < 120 ? Math.round(l.walkMin) : null,
    // Older copies of the app don't send these two; their reminders then come at the old time, as their screen says.
    walkSec: Number.isFinite(l.walkSec) && l.walkSec >= 0 && l.walkSec < 7200 ? l.walkSec : null,
    gapMin: Number.isFinite(l.gapMin) && l.gapMin > 0 ? Math.min(l.gapMin, 1440) : null,
    // to the next one that would do
    belled: l.belled === true,
    told: toldInfo(l.told)
  };
}
function toldInfo(t) {
  const a = t && t.alert;
  const known = a && ["late", "early", "ontime", "delayed", "gone", "cancelled"].includes(a.type);
  return {
    alert: known ? { type: a.type, delay: Number.isFinite(a.delay) ? a.delay : 0, early: a.early === true, recovered: a.recovered === true, delayed: a.delayed === true } : null,
    leave: t && Number.isFinite(t.leave) ? t.leave : null,
    off: !!t && t.off === true
  };
}
function cleanLeg(l) {
  if (l && l.kind === "train") return cleanTrainLeg(l);
  const p = l && l.profile;
  if (!str(l.key, 300) || !/^[A-Za-z0-9]{1,8}$/.test(l.line || "") || !str(l.name, 60) || !str(l.stop, 120) || !str(l.at, 5)) return null;
  if (!p || !Array.isArray(p.pts) || p.pts.length < 2 || p.pts.length > 3e3 || !Array.isArray(p.stops) || !p.stops.length || p.stops.length > 300) return null;
  if (!p.pts.every((q) => Array.isArray(q) && q.length === 2 && q.every(Number.isFinite))) return null;
  if (!p.stops.every((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon) && Number.isFinite(s.sched) && str(s.name || "", 120))) return null;
  if (!Number.isFinite(p.startSched) || !Number.isFinite(p.boardSched)) return null;
  return {
    key: l.key,
    line: l.line,
    name: l.name,
    stop: l.stop,
    at: l.at,
    ...walkInfo(l),
    offStop: str(l.offStop, 120) ? l.offStop : null,
    withYou: l.withYou === true,
    // you're at its stop or on it
    directionId: /^[01]$/.test(String(l.directionId ?? "")) ? String(l.directionId) : null,
    headsign: str(l.headsign, 120) ? l.headsign : null,
    profile: {
      pts: p.pts,
      startSched: p.startSched,
      boardSched: p.boardSched,
      originId: str(p.originId, 120) ? p.originId : null,
      destId: str(p.destId, 120) ? p.destId : null,
      boardStopId: str(p.boardStopId, 120) ? p.boardStopId : null,
      alightSched: Number.isFinite(p.alightSched) ? p.alightSched : null,
      alightStopId: str(p.alightStopId, 120) ? p.alightStopId : null,
      stops: p.stops.map((s) => ({ name: s.name || "", stopId: str(s.stopId, 120) ? s.stopId : null, lat: s.lat, lon: s.lon, sched: s.sched }))
    }
  };
}
async function subscribeRoute(body, env, cors) {
  if (!validSubscription(body.subscription)) return json({ error: "not a supported push subscription" }, 400, cors);
  const legs = (Array.isArray(body.legs) ? body.legs : []).slice(0, MAX_LEGS).map(cleanLeg).filter(Boolean);
  const min = [1, 2, 3, 5, 10].includes(body.min) ? body.min : 2;
  const subs = await loadSubs(env);
  const { endpoint, keys } = body.subscription;
  const prev = subs[endpoint];
  if (!prev && Object.keys(subs).length >= MAX_SUBS) {
    const oldest = Object.values(subs).sort((a, b) => a.updatedAt - b.updatedAt)[0];
    delete subs[oldest.endpoint];
  }
  subs[endpoint] = { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, min, legs, updatedAt: Date.now() };
  await saveSubs(env, subs);
  return json({ ok: true, watching: legs.length }, 200, cors);
}
async function unsubscribeRoute(body, env, cors) {
  const subs = await loadSubs(env);
  if (body && subs[body.endpoint]) {
    delete subs[body.endpoint];
    await saveSubs(env, subs);
  }
  return json({ ok: true }, 200, cors);
}
async function testRoute(body, env, cors, ctx) {
  const subs = await loadSubs(env);
  const sub = body && subs[body.endpoint];
  if (!sub) return json({ error: "subscribe first" }, 404, cors);
  const keys = await checkVapid(vapid(env));
  if (keys !== "ok") return json({ error: `push keys problem: ${keys}` }, 500, cors);
  const message = { title: "Home Time alerts are working", body: "This one buzzes twice, as it will when it's time to get off.", tag: "test", type: "alight" };
  let r;
  try {
    r = await sendPush(sub, message, vapid(env), { ttl: 120 });
  } catch (e) {
    return json({ error: `could not send to the push service: ${String(e && e.message || e).slice(0, 120)}` }, 502, cors);
  }
  if (r.gone) {
    delete subs[sub.endpoint];
    await saveSubs(env, subs);
    return json({ error: "this phone's subscription has expired: turn Delay alerts off and on again" }, 410, cors);
  }
  if (!r.ok) return json({ error: `push service refused it (HTTP ${r.status}) ${r.reason}`.trim() }, 502, cors);
  ctx?.waitUntil?.(repeatAlerts(env, [{ sub, message }]));
  return json({ ok: true }, 200, cors);
}
var LEAVE_CHECK_MIN = 20;
async function leaveTimeFor(leg, { sched, eta, match, route }, learnt, now) {
  const due = Number.isFinite(eta) ? eta : sched;
  if (leg.walkSec == null || now < Math.min(due, sched) - leg.walkSec * 1e3 - LEAVE_CHECK_MIN * 6e4) return null;
  const plain = leg.leaveAt + import_live.default.leaveShift(eta, sched);
  const plan = import_odds.default.leaveTime({ due, walkSec: leg.walkSec, gapMin: leg.gapMin, match, route, model: await learnt(), plain });
  return { ...plan, why: import_odds.default.leaveWhy(plan, plain, now) };
}
var clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
var fmt = (t) => clock.format(new Date(t));
async function runAlerts(env, now = Date.now(), used = tally(env)) {
  const summary = { subs: 0, tracked: 0, requests: 0, pushed: 0, removed: 0, saved: false, repeat: [] };
  if (!pushReady(env) || !env.BODS_API_KEY) return summary;
  const subs = await loadSubs(env);
  const memory = await openMemory(env), { state } = memory;
  let changed = false, table2;
  const learnt = () => table2 ||= env.SUBS.get(SPREAD_KV, "json").catch(() => null);
  const pushes = [];
  for (const [endpoint, s] of Object.entries(state)) {
    for (const [k, v] of Object.entries(s.mem)) if (now - v.at > MEM_HOURS * 36e5) {
      delete s.mem[k];
      changed = true;
    }
    if (s.outbox.length) changed = true;
    if (subs[endpoint]) {
      for (const o of s.outbox) if (now - o.at <= RETRY_MIN * 6e4) pushes.push({ endpoint, ...o });
    }
    s.outbox = [];
    if (!subs[endpoint] && !Object.keys(s.mem).length) {
      delete state[endpoint];
      changed = true;
    }
  }
  const queue = (endpoint, message) => {
    for (let i = pushes.length - 1; i >= 0; i--) if (pushes[i].endpoint === endpoint && pushes[i].message.tag === message.tag) pushes.splice(i, 1);
    pushes.push({ endpoint, message, at: now });
  };
  const jobs = [];
  const trainJobs = [];
  for (const sub of Object.values(subs)) {
    summary.subs++;
    const mine = state[sub.endpoint] ||= { mem: {}, lastLeave: 0, outbox: [] };
    for (const leg of sub.legs) {
      const trip = import_live.default.tripKey(leg.key), { alert, leave, off } = leg.told || {};
      const seen = (k, v) => {
        if (v && !mine.mem[k]) {
          mine.mem[k] = { ...v, at: now };
          changed = true;
          return true;
        }
      };
      seen(trip, alert);
      if (seen(`${trip}#leave`, leave && { type: "leave" })) mine.lastLeave = Math.max(mine.lastLeave, leave);
      seen(offKey(leg), off && { type: "alight" });
      if (leg.kind === "train") {
        const late = mine.mem[`${import_live.default.tripKey(leg.key)}#arr`]?.delay || 0;
        if (leg.sched <= now + LOOKAHEAD_MIN * 6e4 && now <= leg.arrive + (late + 5) * 6e4) trainJobs.push({ sub, mine, leg });
        continue;
      }
      const until = leg.profile.alightSched ? leg.profile.alightSched + (mine.mem[offKey(leg)] ? 5 : LATE_MIN) * 6e4 : leg.profile.boardSched + 2 * 6e4;
      if (leg.profile.boardSched > now + LOOKAHEAD_MIN * 6e4 || now > until) continue;
      const { profile, boardIdx, alightIdx } = import_live.default.restoreProfile(leg.profile);
      const onBoard = alightIdx > boardIdx && now >= leg.profile.boardSched - 2 * 6e4;
      jobs.push({ sub, mine, leg, profile, boardIdx, alightIdx, box: import_live.default.searchBox(profile, onBoard ? alightIdx : boardIdx) });
    }
  }
  summary.tracked = jobs.length + trainJobs.length;
  const groups = /* @__PURE__ */ new Map();
  for (const j of jobs) {
    const k = j.leg.line.toUpperCase();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(j);
  }
  const byLine = [];
  for (const [line, js] of groups) {
    const u = import_live.default.unionBox(js.map((j) => j.box));
    if (u[1] - u[0] <= MAX_SPAN_DEG && u[3] - u[2] <= MAX_SPAN_DEG) byLine.push({ lines: [line], box: u, js });
    else for (const j of js) byLine.push({ lines: [line], box: j.box, js: [j] });
  }
  const area = (b) => (b[1] - b[0]) * (b[3] - b[2]);
  const requests = [];
  for (const r of byLine) {
    const same = requests.find((q) => {
      const u = import_live.default.unionBox([q.box, r.box]);
      return u[1] - u[0] <= MAX_SPAN_DEG && u[3] - u[2] <= MAX_SPAN_DEG && area(u) < area(q.box) + area(r.box);
    });
    if (!same) {
      requests.push(r);
      continue;
    }
    same.box = import_live.default.unionBox([same.box, r.box]);
    same.lines = [.../* @__PURE__ */ new Set([...same.lines, ...r.lines])];
    same.js.push(...r.js);
  }
  summary.requests = requests.length;
  const answers = await Promise.all(requests.map((r) => fetchVehicles(env.BODS_API_KEY, r.lines, r.box, { onCall: () => used.add("bods") }).catch(() => null)));
  for (const [i, r] of requests.entries()) {
    const vehicles = answers[i];
    for (const j of r.js) {
      const v = vehicles && import_live.default.matchVehicle(vehicles, { routeShortName: j.leg.line, directionId: j.leg.directionId, headsign: j.leg.headsign }, j.profile, now);
      const sure = v && (v.matchedBy === "time" || v.matchedBy === "ref");
      const st = sure ? import_live.default.liveStatus(j.profile, j.boardIdx, v, now) : null;
      const near = v && !sure ? import_live.default.liveStatus(j.profile, j.boardIdx, v, now) : null;
      const quiet = !j.leg.belled && now - j.mine.lastLeave < import_live.default.LEAVE_QUIET_MS;
      if (j.leg.leaveAt && !j.mine.mem[`${import_live.default.tripKey(j.leg.key)}#leave`] && !quiet) {
        const { leaveAt, profile: { boardSched } } = j.leg;
        const heldKey = `${import_live.default.tripKey(j.leg.key)}#held`, held = st?.state === "gone" ? null : j.mine.mem[heldKey];
        const coming = st?.state === "coming";
        const guess = !coming && !held && near?.state === "coming" ? near : null;
        const eta = coming ? st.eta : held ? boardSched + held.delay * 6e4 : guess ? guess.eta : void 0;
        const time = (eta2, match) => leaveTimeFor(j.leg, { sched: boardSched, eta: eta2, match, route: j.leg.line }, learnt, now);
        const plan = await time(eta, coming || held ? "exact" : guess ? "near" : "timetable");
        const r2 = import_live.default.leaveReminder({ leaveAt, boardSched, eta, held: !!held, at: guess ? Math.min(plan?.at ?? leaveAt, leaveAt) : plan?.at }, now);
        const usual = coming ? Math.min(leaveAt, (await time(void 0, "timetable"))?.at ?? leaveAt) : leaveAt;
        if (coming && now >= usual - 2 * 6e4 && now < r2.at - 3e4 && r2.at > usual && held?.delay !== st.delayMin) {
          j.mine.mem[heldKey] = { delay: st.delayMin, at: now };
          changed = true;
        }
        if (r2.due) {
          j.mine.mem[`${import_live.default.tripKey(j.leg.key)}#leave`] = { type: "leave", at: now };
          j.mine.lastLeave = now;
          changed = true;
          const delay = coming ? st.delayMin : held ? held.delay : 0;
          const m2 = import_live.default.alertMessage("leave", delay, { name: j.leg.name, at: j.leg.at, stop: j.leg.stop, walkMin: j.leg.walkMin, why: plan?.why });
          queue(j.sub.endpoint, { title: m2.title, body: m2.body, tag: `${import_live.default.tripKey(j.leg.key)}#leave`, type: "leave" });
        }
      }
      if (j.alightIdx > j.boardIdx && j.leg.profile.alightSched && !j.mine.mem[`${offKey(j.leg)}`]) {
        const stAl = st && st.state === "gone" ? import_live.default.liveStatus(j.profile, j.alightIdx, v, now) : null;
        const known = j.mine.mem[import_live.default.tripKey(j.leg.key)];
        const delayMin = stAl && stAl.state === "coming" ? stAl.delayMin : st && st.state === "coming" ? st.delayMin : known && Number.isFinite(known.delay) ? known.delay : 0;
        const r3 = import_live.default.alightReminder({
          departAt: j.leg.profile.boardSched,
          arriveAt: j.leg.profile.alightSched,
          delayMs: delayMin * 6e4,
          stopsAway: stAl && stAl.state === "coming" ? stAl.stopsAway : void 0
        }, now);
        if (r3.due) {
          j.mine.mem[`${offKey(j.leg)}`] = { type: "alight", at: now };
          changed = true;
          const stopsAway = stAl && stAl.state === "coming" ? stAl.stopsAway : void 0;
          const m2 = import_live.default.alertMessage("alight", delayMin, { name: j.leg.name, stop: j.leg.offStop || "your stop", stopsAway, due: fmt(stAl && stAl.state === "coming" ? stAl.eta : r3.arrive) });
          queue(j.sub.endpoint, { title: m2.title, body: m2.body, tag: `${offKey(j.leg)}`, type: "alight" });
        }
      }
      if (!st) continue;
      let cur = null;
      if (st.state === "gone") cur = !j.leg.withYou && now < j.leg.profile.boardSched - 6e4 ? { state: "gone" } : null;
      else if (st.state === "coming") cur = { state: "live", delay: st.delayMin, eta: st.eta };
      if (!cur) continue;
      const prev = j.mine.mem[import_live.default.tripKey(j.leg.key)] || null;
      const { alert, memory: memory2 } = import_live.default.decideAlert(prev, cur, j.sub.min);
      if (memory2 !== prev) {
        j.mine.mem[import_live.default.tripKey(j.leg.key)] = { ...memory2, at: now };
        changed = true;
      }
      if (!alert) continue;
      const m = import_live.default.alertMessage(alert, cur.delay, { name: j.leg.name, at: j.leg.at, stop: j.leg.stop, due: cur.eta ? fmt(cur.eta) : "" });
      queue(j.sub.endpoint, { title: m.title, body: m.body, tag: import_live.default.tripKey(j.leg.key), type: alert });
    }
  }
  if (trainJobs.length && await checkTrains(env, trainJobs, queue, now, summary, learnt, used)) changed = true;
  if (changed) {
    if (!await memory.save()) return summary;
    summary.saved = true;
  }
  let after = false;
  const gone = [];
  for (const p of pushes) {
    const sub = subs[p.endpoint];
    if (!sub) continue;
    let retry = true;
    try {
      const r = await sendPush(sub, p.message, vapid(env), { ttl: 600, topic: `${p.message.type}${p.message.tag}` });
      retry = !r.ok && (r.status >= 500 || r.status === 429);
      if (r.ok) summary.pushed++;
      if (r.ok && p.message.type === "alight") summary.repeat.push({ sub, message: p.message });
      if (r.gone) {
        delete subs[p.endpoint];
        delete state[p.endpoint];
        gone.push(p.endpoint);
        summary.removed++;
        after = true;
      }
    } catch (e) {
      if (e?.name === "TimeoutError") retry = false;
    }
    if (retry) {
      state[p.endpoint].outbox.push({ message: p.message, at: p.at });
      after = true;
    }
  }
  if (gone.length) {
    const latest = await loadSubs(env);
    for (const e of gone) delete latest[e];
    await saveSubs(env, latest);
  }
  if (after && await memory.save()) summary.saved = true;
  return summary;
}
var REPEATS = 1;
var REPEAT_GAP_MS = 4e3;
async function repeatAlerts(env, list, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const going = new Set(list || []);
  for (let again = 1; again <= REPEATS && going.size; again++) {
    await wait(REPEAT_GAP_MS);
    await Promise.all([...going].map(async (x) => {
      const r = await sendPush(x.sub, { ...x.message, again }, vapid(env), { ttl: 30, topic: `${x.message.type}${x.message.tag}` }).catch(() => null);
      if (!r?.ok) going.delete(x);
    }));
  }
}
var offKey = (leg) => `${import_live.default.tripKey(leg.key)}|${leg.offStop || ""}#off`;
async function checkTrains(env, jobs, queue, now, summary, learnt, used) {
  let changed = false;
  const remember = (j, k, v) => {
    j.mine.mem[k] = { ...v, at: now };
    changed = true;
  };
  const boards = /* @__PURE__ */ new Map();
  for (const j of jobs) {
    const { leg } = j, trip = import_live.default.tripKey(leg.key);
    const pair = `${leg.from}|${leg.to}`;
    const lastDelay = j.mine.mem[`${trip}#arr`]?.delay || 0;
    if (env.RAIL_API_KEY && now < leg.sched + (Math.max(0, lastDelay) + 3) * 6e4 && !boards.has(pair)) {
      summary.requests++;
      boards.set(pair, fetchTrains(env, leg.from, leg.to, () => used.add("rail")).catch(() => null));
    }
    const st = import_live.default.trainStatus(await boards.get(pair), leg, now);
    const send = (type, delay, info, tag = trip) => {
      const m = import_live.default.alertMessage(type, delay, { name: leg.name, at: leg.at, stop: leg.stop, walkMin: leg.walkMin, ...info });
      queue(j.sub.endpoint, { title: m.title, body: m.body, tag, type });
    };
    const cancelled = st ? st.cancelled : j.mine.mem[trip]?.type === "cancelled";
    const quiet = !leg.belled && now - j.mine.lastLeave < import_live.default.LEAVE_QUIET_MS;
    const wanted = leg.leaveAt && !j.mine.mem[`${trip}#leave`] && !quiet && !cancelled;
    const plan = wanted ? await leaveTimeFor(leg, { sched: leg.sched, match: "train" }, learnt, now) : null;
    if (wanted && import_live.default.leaveReminder({ leaveAt: leg.leaveAt, boardSched: leg.sched, at: plan?.at }, now).due) {
      remember(j, `${trip}#leave`, { type: "leave" });
      j.mine.lastLeave = now;
      send("leave", 0, { why: plan?.why }, `${trip}#leave`);
    }
    const arrives = st && !st.cancelled ? st.arrDelayMin ?? st.atLeast : null;
    if (Number.isFinite(arrives) && arrives !== j.mine.mem[`${trip}#arr`]?.delay) remember(j, `${trip}#arr`, { delay: arrives });
    const arrDelay = j.mine.mem[`${trip}#arr`]?.delay || 0;
    const known = j.mine.mem[trip];
    if (!j.mine.mem[`${offKey(leg)}`] && known?.type !== "cancelled") {
      const off = import_live.default.alightReminder({ departAt: leg.sched, arriveAt: leg.arrive, delayMs: arrDelay * 6e4 }, now);
      if (off.due) {
        remember(j, `${offKey(leg)}`, { type: "alight" });
        send("alight", 0, { stop: leg.offStop || "your station", due: fmt(off.arrive) }, `${offKey(leg)}`);
      }
    }
    if (!st) continue;
    const plat = j.mine.mem[`${trip}#plat`]?.platform;
    if (st.platform && !st.cancelled && st.platform !== plat) {
      remember(j, `${trip}#plat`, { platform: st.platform });
      if (plat) send("platform", 0, { platform: st.platform, was: plat }, `${trip}#plat`);
    }
    const prev = known || null;
    const { alert, memory } = import_live.default.decideAlert(prev, { state: st.cancelled ? "cancelled" : st.delayed ? "delayed" : "live", delay: st.delayMin }, j.sub.min);
    if (memory !== prev) remember(j, trip, memory);
    if (alert) send(alert, st.delayMin, { due: fmt(st.eta) });
  }
  return changed;
}
function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...headers } });
}
function withHeaders(res, headers) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) r.headers.set(k, v);
  return r;
}
export {
  AlertMemory,
  UsageCounter,
  index_default as default,
  repeatAlerts,
  runAlerts
};
