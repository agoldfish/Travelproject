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
      function onSegment(p, a, b) {
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const len2 = dx * dx + dy * dy;
        const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
        const x = a[0] + t * dx, y = a[1] + t * dy;
        return { t, off: Math.hypot(p[0] - x, p[1] - y) };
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
        for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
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
        const out = { pts, stops, startSched: profile.startSched, boardStopId: board.stopId, boardSched: board.sched };
        if (alight) {
          out.alightStopId = alight.stopId;
          out.alightSched = alight.sched;
        }
        return out;
      }
      function restoreProfile(c) {
        const profile = profileFromPoints(c.pts, c.stops);
        profile.startSched = c.startSched;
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
      const wrongWay = (v, leg) => sameWay(v, leg) === false;
      function sameWay(v, leg) {
        const dir = /^(in|out)bound$/i.exec(String(v.direction || "").trim());
        const id = String(leg.directionId ?? "");
        if (!dir || id !== "0" && id !== "1") return null;
        if (dir[1].toLowerCase() === "out" === (id === "0")) return true;
        const want = words(leg.headsign), got = words(v.destination);
        return !!(want && got && (got.startsWith(want) || want.startsWith(got)));
      }
      function matchVehicle(vehicles, leg, profile, now = Date.now()) {
        const line = String(leg.routeShortName || "").toLowerCase();
        const start = profile.startSched ?? profile.stops[0].sched;
        const onLine = (vehicles || []).filter((v) => String(v.line || "").toLowerCase() === line || String(v.lineRef || "").toLowerCase() === line);
        const found = [], nearRuns = [];
        const consider = (v, diff, by) => {
          if (diff > NEAR_RUN_S) return;
          const way = sameWay(v, leg);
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
          const gap = (f) => f.gap ??= (() => {
            const seen = ms(f.v.recordedAt) || now;
            const w = locateOnRoute(profile, f.v.lat, f.v.lon, seen);
            return w ? Math.abs(w.d - distAtTime(profile, seen)) : Infinity;
          })();
          const newest = (a, b) => (ms(b.v.recordedAt) || 0) - (ms(a.v.recordedAt) || 0);
          const near = (a, b) => gap(a) === gap(b) ? 0 : gap(a) - gap(b);
          const best = found.reduce((a, b) => (a.diff - b.diff || (a.v.vehicleRef === b.v.vehicleRef ? 0 : near(a, b)) || newest(a, b)) <= 0 ? a : b);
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
          if (wrongWay(v, leg)) continue;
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
        if (!Number.isFinite(d)) return { alert: null, memory: prev };
        if (d >= min) {
          if (was !== "late") return { alert: "late", memory: { type: "late", delay: d } };
          if (d >= prev.delay + 2) return { alert: "later", memory: { type: "late", delay: d } };
          return { alert: null, memory: prev };
        }
        if (d <= -min) return was === "early" ? { alert: null, memory: prev } : { alert: "early", memory: { type: "early", delay: d } };
        if ((was === "late" || was === "early") && Math.abs(d) <= Math.max(0, min - 2)) return { alert: "recovered", memory: { type: "ontime", delay: d } };
        return { alert: null, memory: prev };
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
          case "early":
            return { icon: "\u26A1", title: `${t} is ${-delay} min early!`, body: `Now due at ${info.stop} at ${info.due}. Don't miss it!` };
          case "recovered":
            return { icon: "\u2705", title: `${t} is back on time`, body: `Due at ${info.stop} at ${info.due || info.at}.` };
          case "gone":
            return { icon: "\u{1F62C}", title: `${t} has already left ${info.stop}`, body: `It left early.${alt}` };
          case "cancelled":
            return { icon: "\u274C", title: `${t} is cancelled`, body: `It was due from ${info.stop}.${alt}` };
          case "alight": {
            const left = info.stopsAway === 0 ? "Next stop!" : info.stopsAway === 1 ? "1 stop to go" : info.stopsAway ? `${info.stopsAway} stops to go` : "Nearly there";
            return { icon: "\u{1F6CE}\uFE0F", title: `Get off soon: ${info.stop}`, body: `${left} on the ${info.name}${info.due ? ` \xB7 due ${info.due}` : ""}.` };
          }
          case "leave": {
            const walk = info.walkMin ? `Walk ${info.walkMin} min to ${info.stop}.` : `Head to ${info.stop}.`;
            const live = delay > 0 ? ` It's running ${delay} min late, and this already allows for that.` : delay < 0 ? ` It's running ${-delay} min early.` : "";
            return { icon: "\u{1F6B6}", title: `Time to leave for the ${t}`, body: walk + live };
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
      function leaveReminder({ leaveAt, boardSched, eta }, now = Date.now()) {
        if (!Number.isFinite(leaveAt) || !Number.isFinite(boardSched)) return { at: NaN, due: false };
        const shift = leaveShift(eta, boardSched);
        const at = leaveAt + shift;
        const due = now >= at - 3e4 && now <= at + 3 * 6e4 && now < boardSched + shift;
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
      const LEAVE_QUIET_MS = 8 * 6e4;
      const api = { FRESH_S, HOLD_S, keepLast, alightingIndex, alightReminder, LEAVE_QUIET_MS, leaveReminder, leaveShift, ukMinutes, alertMessage, compactProfile, restoreProfile, profileFromPoints, decideAlert, decodePolyline, buildProfile, schedAt, distAtTime, locateOnRoute, boardingIndex, matchVehicle, liveStatus, searchBox, unionBox, wrongWay, stopStrip };
      if (typeof module !== "undefined" && module.exports) module.exports = api;
      else root.HomeLive = api;
    })(typeof self !== "undefined" ? self : exports);
  }
});

// worker/src/index.js
var import_live = __toESM(require_live(), 1);

// worker/src/siri.js
var BODS = "https://data.bus-data.dft.gov.uk/api/v1/datafeed/";
var MAX_AGE_MIN = 10;
var TIMEOUT_MS = 8e3;
async function fetchVehicles(apiKey, line, box, { cacheTtl, now = Date.now() } = {}) {
  const [minLat, maxLat, minLon, maxLon] = box;
  const url = `${BODS}?boundingBox=${minLon},${minLat},${maxLon},${maxLat}&api_key=${encodeURIComponent(apiKey)}`;
  const get = () => fetch(url, {
    headers: { Accept: "text/xml, */*" },
    // BODS answers 406 to application/xml
    signal: AbortSignal.timeout(TIMEOUT_MS),
    // BODS sometimes hangs; don't hold the request open
    ...cacheTtl ? { cf: { cacheTtl } } : {}
  });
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
  const want = String(line).toLowerCase();
  const oldest = now - MAX_AGE_MIN * 6e4;
  return parseSiriVm(await res.text(), want).filter((v) => !(Date.parse(v.recordedAt) < oldest));
}
function parseSiriVm(xml, want) {
  const out = [];
  const blocks = xml.match(/<(?:\w+:)?VehicleActivity\b[^>]*>[\s\S]*?<\/(?:\w+:)?VehicleActivity>/g) || [];
  for (const b of blocks) {
    const lineRef = tag(b, "LineRef");
    const line = tag(b, "PublishedLineName") || lineRef || "";
    if (want && line.toLowerCase() !== want && String(lineRef || "").toLowerCase() !== want) continue;
    const lat = num(tag(b, "Latitude"));
    const lon = num(tag(b, "Longitude"));
    if (lat == null || lon == null || lat === 0 && lon === 0) continue;
    out.push({
      line,
      lineRef,
      direction: tag(b, "DirectionRef"),
      operator: tag(b, "OperatorRef"),
      origin: clean(tag(b, "OriginName")),
      destination: clean(tag(b, "DestinationName")),
      originAimedDeparture: tag(b, "OriginAimedDepartureTime"),
      lat,
      lon,
      bearing: num(tag(b, "Bearing")),
      recordedAt: tag(b, "RecordedAtTime"),
      vehicleRef: tag(b, "VehicleRef"),
      journeyRef: tag(b, "DatedVehicleJourneyRef") || tag(b, "VehicleJourneyRef")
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
var tagRe = /* @__PURE__ */ new Map();
function tag(s, name) {
  let re = tagRe.get(name);
  if (!re) tagRe.set(name, re = new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>([^<]*)</(?:\\w+:)?${name}>`));
  const m = re.exec(s);
  return m ? decode(m[1].trim()) : null;
}
var num = (v) => v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);
var clean = (v) => v ? v.replace(/_/g, " ") : v;
var decode = (v) => v.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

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

// worker/src/index.js
var WORKER_VERSION = "2026-12-22a";
var CACHE_SECONDS = 10;
var BACKUP_SECONDS = 300;
var MAX_SPAN_DEG = 0.6;
var SUBS_KEY = "subs";
var MAX_SUBS = 10;
var MAX_LEGS = 6;
var MAX_BODY = 4e5;
var LOOKAHEAD_MIN = 90;
var PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
var index_default = {
  async fetch(request, env, ctx) {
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
    const isHealth = request.method === "GET" && (url.pathname === "/" || url.pathname === "/health");
    if (!originOk && !isHealth) return json({ error: "origin not allowed" }, 403, cors);
    try {
      if (request.method === "GET") {
        if (url.pathname === "/" || url.pathname === "/health") {
          return json(await health(env), 200, cors);
        }
        if (url.pathname === "/vehicles") return await vehiclesRoute(url, env, ctx, cors);
        if (url.pathname === "/push/key") {
          if (!pushReady(env)) return json({ error: "push alerts are not set up on this worker" }, 501, cors);
          return json({ publicKey: vapid(env).publicKey }, 200, cors);
        }
      }
      if (request.method === "POST" && url.pathname.startsWith("/push/")) {
        if (!pushReady(env)) return json({ error: "push alerts are not set up on this worker" }, 501, cors);
        const text = await request.text();
        if (text.length > MAX_BODY) return json({ error: "too large" }, 413, cors);
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          return json({ error: "bad JSON" }, 400, cors);
        }
        if (url.pathname === "/push/subscribe") return await subscribeRoute(body, env, cors);
        if (url.pathname === "/push/unsubscribe") return await unsubscribeRoute(body, env, cors);
        if (url.pathname === "/push/test") return await testRoute(body, env, cors);
      }
      return json({ error: "not found" }, 404, cors);
    } catch (e) {
      return json({ error: e.status ? `BODS replied ${e.status}` : "server error" }, e.status ? 502 : 500, cors);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAlerts(env));
  }
};
async function health(env) {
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
    pushConfigured: pushReady(env),
    checks,
    missing,
    pushKeys: pushReady(env) ? await checkVapid(vapid(env)) : "not set up",
    note: "The every-minute cron trigger cannot be checked from here: see Settings \u2192 Trigger events."
  };
}
var pushReady = (env) => !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.SUBS);
var clean2 = (v) => typeof v === "string" ? v.replace(/\s+/g, "") : v;
var vapid = (env) => ({ publicKey: clean2(env.VAPID_PUBLIC_KEY), privateKey: clean2(env.VAPID_PRIVATE_KEY), subject: (env.VAPID_SUBJECT || "mailto:alerts@example.invalid").trim() });
async function vehiclesRoute(url, env, ctx, cors) {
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
    vehicles = await fetchVehicles(env.BODS_API_KEY, line, box, { cacheTtl: CACHE_SECONDS });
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
async function saveChecked(env, subs, removed) {
  const latest = await loadSubs(env);
  for (const [endpoint, cur] of Object.entries(latest)) {
    const mine = subs[endpoint];
    if (cur.updatedAt === mine?.updatedAt || !mine) {
      if (mine) latest[endpoint] = mine;
      else if (removed.has(endpoint)) delete latest[endpoint];
      continue;
    }
    const keep = new Set(cur.legs.map((l) => l.key));
    for (const [k, m] of Object.entries(mine.mem)) if (keep.has(k.split("#")[0])) cur.mem[k] = m;
    cur.lastLeave = Math.max(cur.lastLeave || 0, mine.lastLeave || 0);
  }
  await saveSubs(env, latest);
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
function cleanLeg(l) {
  const p = l && l.profile;
  if (!str(l.key, 300) || !/^[A-Za-z0-9]{1,8}$/.test(l.line || "") || !str(l.name, 60) || !str(l.stop, 120) || !str(l.at, 5)) return null;
  if (!p || !Array.isArray(p.pts) || p.pts.length < 2 || p.pts.length > 3e3 || !Array.isArray(p.stops) || !p.stops.length || p.stops.length > 300) return null;
  if (!p.pts.every((q) => Array.isArray(q) && q.length === 2 && q.every(Number.isFinite))) return null;
  if (!p.stops.every((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon) && Number.isFinite(s.sched) && str(s.name || "", 120))) return null;
  if (!Number.isFinite(p.startSched) || !Number.isFinite(p.boardSched)) return null;
  const leaveAt = Number.isFinite(l.leaveAt) ? l.leaveAt : null;
  const walkMin = Number.isFinite(l.walkMin) && l.walkMin >= 0 && l.walkMin < 120 ? Math.round(l.walkMin) : null;
  return {
    key: l.key,
    line: l.line,
    name: l.name,
    stop: l.stop,
    at: l.at,
    leaveAt,
    walkMin,
    belled: l.belled === true,
    offStop: str(l.offStop, 120) ? l.offStop : null,
    directionId: /^[01]$/.test(String(l.directionId ?? "")) ? String(l.directionId) : null,
    headsign: str(l.headsign, 120) ? l.headsign : null,
    profile: {
      pts: p.pts,
      startSched: p.startSched,
      boardSched: p.boardSched,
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
  const keep = new Set(legs.map((l) => l.key));
  const mem = Object.fromEntries(Object.entries(prev?.mem || {}).filter(([k]) => keep.has(k.split("#")[0])));
  subs[endpoint] = { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, min, legs, mem, lastLeave: prev?.lastLeave || 0, updatedAt: Date.now() };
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
async function testRoute(body, env, cors) {
  const subs = await loadSubs(env);
  const sub = body && subs[body.endpoint];
  if (!sub) return json({ error: "subscribe first" }, 404, cors);
  const keys = await checkVapid(vapid(env));
  if (keys !== "ok") return json({ error: `push keys problem: ${keys}` }, 500, cors);
  let r;
  try {
    r = await sendPush(sub, { title: "Home Time alerts are working", body: "You'll get delay alerts here, even with the app closed.", tag: "test" }, vapid(env), { ttl: 120 });
  } catch (e) {
    return json({ error: `could not send to the push service: ${String(e && e.message || e).slice(0, 120)}` }, 502, cors);
  }
  if (r.gone) {
    delete subs[sub.endpoint];
    await saveSubs(env, subs);
    return json({ error: "this phone's subscription has expired: turn Delay alerts off and on again" }, 410, cors);
  }
  if (!r.ok) return json({ error: `push service refused it (HTTP ${r.status}) ${r.reason}`.trim() }, 502, cors);
  return json({ ok: true }, 200, cors);
}
var fmt = (t) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }).format(new Date(t));
async function runAlerts(env, now = Date.now()) {
  const summary = { subs: 0, tracked: 0, requests: 0, pushed: 0, removed: 0, saved: false };
  if (!pushReady(env) || !env.BODS_API_KEY) return summary;
  const subs = await loadSubs(env);
  let changed = false;
  const jobs = [];
  for (const sub of Object.values(subs)) {
    summary.subs++;
    const before = sub.legs.length;
    sub.legs = sub.legs.filter((l) => (l.profile.alightSched || l.profile.boardSched) > now - 10 * 6e4);
    if (sub.legs.length !== before) {
      changed = true;
      const keep = new Set(sub.legs.map((l) => l.key));
      for (const k of Object.keys(sub.mem)) if (!keep.has(k.split("#")[0])) delete sub.mem[k];
    }
    for (const leg of sub.legs) {
      const until = leg.profile.alightSched ? leg.profile.alightSched + 5 * 6e4 : leg.profile.boardSched + 2 * 6e4;
      if (leg.profile.boardSched > now + LOOKAHEAD_MIN * 6e4 || now > until) continue;
      const { profile, boardIdx, alightIdx } = import_live.default.restoreProfile(leg.profile);
      const onBoard = alightIdx > boardIdx && now >= leg.profile.boardSched - 2 * 6e4;
      jobs.push({ sub, leg, profile, boardIdx, alightIdx, box: import_live.default.searchBox(profile, onBoard ? alightIdx : boardIdx) });
    }
  }
  summary.tracked = jobs.length;
  const groups = /* @__PURE__ */ new Map();
  for (const j of jobs) {
    const k = j.leg.line.toUpperCase();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(j);
  }
  const requests = [];
  for (const [line, js] of groups) {
    const u = import_live.default.unionBox(js.map((j) => j.box));
    if (u[1] - u[0] <= MAX_SPAN_DEG && u[3] - u[2] <= MAX_SPAN_DEG) requests.push({ line, box: u, js });
    else for (const j of js) requests.push({ line, box: j.box, js: [j] });
  }
  const pushes = [];
  summary.requests = requests.length;
  const answers = await Promise.all(requests.map((r) => fetchVehicles(env.BODS_API_KEY, r.line, r.box).catch(() => null)));
  for (const [i, r] of requests.entries()) {
    const vehicles = answers[i];
    for (const j of r.js) {
      const v = vehicles && import_live.default.matchVehicle(vehicles, { routeShortName: j.leg.line, directionId: j.leg.directionId, headsign: j.leg.headsign }, j.profile, now);
      const sure = v && (v.matchedBy === "time" || v.matchedBy === "ref");
      const st = sure ? import_live.default.liveStatus(j.profile, j.boardIdx, v, now) : null;
      const quiet = !j.leg.belled && now - (j.sub.lastLeave || 0) < import_live.default.LEAVE_QUIET_MS;
      if (j.leg.leaveAt && !j.sub.mem[`${j.leg.key}#leave`] && !quiet) {
        const eta = st && st.state === "coming" ? st.eta : void 0;
        const r2 = import_live.default.leaveReminder({ leaveAt: j.leg.leaveAt, boardSched: j.leg.profile.boardSched, eta }, now);
        if (r2.due) {
          const { sub, leg } = j, lastLeave = sub.lastLeave;
          const undo = () => {
            delete sub.mem[`${leg.key}#leave`];
            sub.lastLeave = lastLeave;
          };
          sub.mem[`${leg.key}#leave`] = { type: "leave" };
          sub.lastLeave = now;
          changed = true;
          const delay = st && st.state === "coming" ? st.delayMin : 0;
          const m2 = import_live.default.alertMessage("leave", delay, { name: j.leg.name, at: j.leg.at, stop: j.leg.stop, walkMin: j.leg.walkMin });
          pushes.push({ sub: j.sub, message: { title: m2.title, body: m2.body, tag: `${j.leg.key}#leave`, type: "leave" }, undo });
        }
      }
      if (j.alightIdx > j.boardIdx && j.leg.profile.alightSched && !j.sub.mem[`${j.leg.key}#off`]) {
        const stAl = st && st.state === "gone" ? import_live.default.liveStatus(j.profile, j.alightIdx, v, now) : null;
        const known = j.sub.mem[j.leg.key];
        const delayMin = stAl && stAl.state === "coming" ? stAl.delayMin : st && st.state === "coming" ? st.delayMin : known && Number.isFinite(known.delay) ? known.delay : 0;
        const r3 = import_live.default.alightReminder({
          departAt: j.leg.profile.boardSched,
          arriveAt: j.leg.profile.alightSched,
          delayMs: delayMin * 6e4,
          stopsAway: stAl && stAl.state === "coming" ? stAl.stopsAway : void 0
        }, now);
        if (r3.due) {
          const { sub, leg } = j;
          const undo = () => {
            delete sub.mem[`${leg.key}#off`];
          };
          sub.mem[`${leg.key}#off`] = { type: "alight" };
          changed = true;
          const stopsAway = stAl && stAl.state === "coming" ? stAl.stopsAway : void 0;
          const m2 = import_live.default.alertMessage("alight", delayMin, { name: j.leg.name, stop: j.leg.offStop || "your stop", stopsAway, due: fmt(stAl && stAl.state === "coming" ? stAl.eta : r3.arrive) });
          pushes.push({ sub: j.sub, message: { title: m2.title, body: m2.body, tag: `${j.leg.key}#off`, type: "alight" }, undo });
        }
      }
      if (!st) continue;
      let cur = null;
      if (st.state === "gone") cur = now < j.leg.profile.boardSched - 6e4 ? { state: "gone" } : null;
      else if (st.state === "coming") cur = { state: "live", delay: st.delayMin, eta: st.eta };
      if (!cur) continue;
      const prev = j.sub.mem[j.leg.key] || null;
      const { alert, memory } = import_live.default.decideAlert(prev, cur, j.sub.min);
      if (memory !== prev) {
        j.sub.mem[j.leg.key] = memory;
        changed = true;
      }
      if (!alert) continue;
      const m = import_live.default.alertMessage(alert, cur.delay, { name: j.leg.name, at: j.leg.at, stop: j.leg.stop, due: cur.eta ? fmt(cur.eta) : "" });
      pushes.push({ sub: j.sub, message: { title: m.title, body: m.body, tag: j.leg.key, type: alert }, undo: () => {
        if (prev) j.sub.mem[j.leg.key] = prev;
        else delete j.sub.mem[j.leg.key];
      } });
    }
  }
  const removed = /* @__PURE__ */ new Set();
  for (const p of pushes) {
    if (!subs[p.sub.endpoint]) continue;
    try {
      const r = await sendPush(p.sub, p.message, vapid(env), { ttl: 600, topic: `${p.message.type}${p.message.tag}` });
      if (r.ok) summary.pushed++;
      else if (r.gone) {
        delete subs[p.sub.endpoint];
        removed.add(p.sub.endpoint);
        summary.removed++;
        changed = true;
      } else if (r.status === 429 || r.status >= 500) p.undo();
    } catch {
      p.undo();
    }
  }
  if (changed) {
    await saveChecked(env, subs, removed);
    summary.saved = true;
  }
  return summary;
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
  WORKER_VERSION,
  index_default as default,
  runAlerts
};
