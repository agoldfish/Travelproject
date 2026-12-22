/**
 * Home Time — Cloudflare Worker.
 *
 * 1. Live bus proxy: keeps your Bus Open Data Service (BODS) key secret and returns the
 *    buses on one route as small JSON.
 *      GET  /vehicles?line=Y1&bbox=minLat,maxLat,minLon,maxLon
 * 2. Lock-screen delay alerts (Web Push): your phone registers the buses you're watching;
 *    a once-a-minute timer checks them against BODS and sends a notification when one is
 *    late, early, back on time or has left your stop early, even with the app closed.
 *      GET  /push/key            public key the phone needs to subscribe
 *      POST /push/subscribe      { subscription, legs, min }
 *      POST /push/unsubscribe    { endpoint }
 *      POST /push/test           { endpoint }  sends a test notification
 *
 * Settings (Cloudflare dashboard → your Worker → Settings), see worker/README.md:
 *   BODS_API_KEY       Secret  your key from https://data.bus-data.dft.gov.uk/account/
 *   ALLOWED_ORIGINS    Text    e.g. https://agoldfish.github.io (requests from other sites are refused)
 *   VAPID_PUBLIC_KEY   Text    } made once with worker/make-vapid-keys.mjs
 *   VAPID_PRIVATE_KEY  Secret  }
 *   VAPID_SUBJECT      Text    mailto: address push services can contact about this server
 *   SUBS               KV namespace binding (stores push subscriptions)
 *   Cron trigger       * * * * *
 */
import HomeLive from '../../live.js';
import { fetchVehicles } from './siri.js';
import { sendPush, checkVapid } from './webpush.js';

export const WORKER_VERSION = '2026-12-22a'; // bump when the Worker changes, so /health shows which copy is running
const CACHE_SECONDS = 10;  // BODS updates roughly every 10–30 s
const BACKUP_SECONDS = 300; // last good answer, served if BODS fails (the app ages the positions itself)
const MAX_SPAN_DEG = 0.6;  // biggest box we accept (~40 km), keeps responses small
const SUBS_KEY = 'subs';
const MAX_SUBS = 10;
const MAX_LEGS = 6;
const MAX_BODY = 400_000;
const LOOKAHEAD_MIN = 90;  // only track buses due within this time
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const originOk = allowed.length === 0 || allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': originOk && origin ? origin : allowed[0] || '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      Vary: 'Origin',
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    // /health only shows yes/no checks (never values), so it opens anywhere, including typed into a
    // phone's browser, which sends no Origin. Bus data and push stay limited to ALLOWED_ORIGINS.
    const isHealth = request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health');
    if (!originOk && !isHealth) return json({ error: 'origin not allowed' }, 403, cors);

    try {
      if (request.method === 'GET') {
        if (url.pathname === '/' || url.pathname === '/health') {
          return json(await health(env), 200, cors);
        }
        if (url.pathname === '/vehicles') return await vehiclesRoute(url, env, ctx, cors);
        if (url.pathname === '/push/key') {
          if (!pushReady(env)) return json({ error: 'push alerts are not set up on this worker' }, 501, cors);
          return json({ publicKey: vapid(env).publicKey }, 200, cors);
        }
      }
      if (request.method === 'POST' && url.pathname.startsWith('/push/')) {
        if (!pushReady(env)) return json({ error: 'push alerts are not set up on this worker' }, 501, cors);
        const text = await request.text();
        if (text.length > MAX_BODY) return json({ error: 'too large' }, 413, cors);
        let body;
        try { body = JSON.parse(text); } catch { return json({ error: 'bad JSON' }, 400, cors); }
        if (url.pathname === '/push/subscribe') return await subscribeRoute(body, env, cors);
        if (url.pathname === '/push/unsubscribe') return await unsubscribeRoute(body, env, cors);
        if (url.pathname === '/push/test') return await testRoute(body, env, cors);
      }
      return json({ error: 'not found' }, 404, cors);
    } catch (e) {
      return json({ error: e.status ? `BODS replied ${e.status}` : 'server error' }, e.status ? 502 : 500, cors);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAlerts(env));
  },
};

/** What's set up and what's missing, in plain words, for checking from a phone. Never shows values. */
async function health(env) {
  const checks = {
    BODS_API_KEY: !!env.BODS_API_KEY,
    ALLOWED_ORIGINS: !!(env.ALLOWED_ORIGINS || '').trim(),
    VAPID_PUBLIC_KEY: !!env.VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY: !!env.VAPID_PRIVATE_KEY,
    VAPID_SUBJECT: !!env.VAPID_SUBJECT,
    SUBS_storage: !!env.SUBS,
  };
  const missing = Object.keys(checks).filter((k) => !checks[k]);
  return {
    ok: true,
    version: WORKER_VERSION,
    keyConfigured: checks.BODS_API_KEY,
    pushConfigured: pushReady(env),
    checks,
    missing,
    pushKeys: pushReady(env) ? await checkVapid(vapid(env)) : 'not set up',
    note: 'The every-minute cron trigger cannot be checked from here: see Settings → Trigger events.',
  };
}

const pushReady = (env) => !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.SUBS);
// Trim stray spaces/new lines that sneak in when keys are pasted into the dashboard.
const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, '') : v);
const vapid = (env) => ({ publicKey: clean(env.VAPID_PUBLIC_KEY), privateKey: clean(env.VAPID_PRIVATE_KEY), subject: (env.VAPID_SUBJECT || 'mailto:alerts@example.invalid').trim() });

/* ---------------- /vehicles ---------------- */

async function vehiclesRoute(url, env, ctx, cors) {
  if (!env.BODS_API_KEY) return json({ error: 'BODS_API_KEY is not set on the worker' }, 500, cors);
  const line = (url.searchParams.get('line') || '').trim();
  if (!/^[A-Za-z0-9]{1,8}$/.test(line)) return json({ error: 'line must be a route number like Y1' }, 400, cors);
  const bbox = parseBbox(url.searchParams.get('bbox'));
  if (!bbox) return json({ error: `bbox must be minLat,maxLat,minLon,maxLon inside Great Britain, at most ${MAX_SPAN_DEG}° across` }, 400, cors);

  // Round the box so nearby requests share the cache.
  const r = (v, dir) => (dir < 0 ? Math.floor(v * 50) : Math.ceil(v * 50)) / 50;
  const box = [r(bbox[0], -1), r(bbox[1], 1), r(bbox[2], -1), r(bbox[3], 1)];
  const cacheKey = new Request(`https://bods-cache.invalid/v?line=${line.toUpperCase()}&bbox=${box.join(',')}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return withHeaders(hit, cors);

  // A second, longer-lived copy of the last good answer, served (marked stale) if BODS fails.
  const backupKey = new Request(`${cacheKey.url}&backup=1`);
  let vehicles;
  try {
    vehicles = await fetchVehicles(env.BODS_API_KEY, line, box, { cacheTtl: CACHE_SECONDS });
  } catch (e) {
    const backup = await cache.match(backupKey);
    if (backup) {
      const old = await backup.json();
      return json({ ...old, stale: true }, 200, { ...cors, 'Cache-Control': 'no-store' });
    }
    return json({ error: e.status ? `BODS replied ${e.status}` : 'could not reach BODS' }, 502, cors);
  }
  const body = { vehicles, fetchedAt: new Date().toISOString() };
  const res = json(body, 200, { 'Cache-Control': `public, max-age=${CACHE_SECONDS}` });
  ctx.waitUntil(Promise.all([
    cache.put(cacheKey, res.clone()),
    cache.put(backupKey, json(body, 200, { 'Cache-Control': `public, max-age=${BACKUP_SECONDS}` })),
  ]));
  return withHeaders(res, cors);
}

function parseBbox(s) {
  const n = (s || '').split(',').map(Number);
  if (n.length !== 4 || n.some((x) => !Number.isFinite(x))) return null;
  const [minLat, maxLat, minLon, maxLon] = n;
  if (minLat >= maxLat || minLon >= maxLon) return null;
  if (maxLat - minLat > MAX_SPAN_DEG || maxLon - minLon > MAX_SPAN_DEG) return null;
  if (minLat < 49 || maxLat > 61 || minLon < -9 || maxLon > 2.5) return null;
  return n;
}

/* ---------------- push subscriptions ---------------- */

async function loadSubs(env) {
  return (await env.SUBS.get(SUBS_KEY, 'json')) || {};
}
async function saveSubs(env, subs) {
  await env.SUBS.put(SUBS_KEY, JSON.stringify(subs));
}
/**
 * Save after the once-a-minute check. The phone may have changed its watch list (or turned alerts off)
 * while we were waiting on BODS, so start from what's stored now and add only what the check learned:
 * what's been alerted, finished journeys, expired phones.
 */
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
    for (const [k, m] of Object.entries(mine.mem)) if (keep.has(k.split('#')[0])) cur.mem[k] = m;
    cur.lastLeave = Math.max(cur.lastLeave || 0, mine.lastLeave || 0);
  }
  await saveSubs(env, latest);
}

function validSubscription(s) {
  if (!s || typeof s.endpoint !== 'string' || !s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') return false;
  let u;
  try { u = new URL(s.endpoint); } catch { return false; }
  return u.protocol === 'https:' && PUSH_HOSTS.test(u.hostname) && s.keys.p256dh.length < 200 && s.keys.auth.length < 100;
}

const str = (v, max) => typeof v === 'string' && v.length <= max;
function cleanLeg(l) {
  const p = l && l.profile;
  if (!str(l.key, 300) || !/^[A-Za-z0-9]{1,8}$/.test(l.line || '') || !str(l.name, 60) || !str(l.stop, 120) || !str(l.at, 5)) return null;
  if (!p || !Array.isArray(p.pts) || p.pts.length < 2 || p.pts.length > 3000 || !Array.isArray(p.stops) || !p.stops.length || p.stops.length > 300) return null;
  if (!p.pts.every((q) => Array.isArray(q) && q.length === 2 && q.every(Number.isFinite))) return null;
  if (!p.stops.every((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon) && Number.isFinite(s.sched) && str(s.name || '', 120))) return null;
  if (!Number.isFinite(p.startSched) || !Number.isFinite(p.boardSched)) return null;
  const leaveAt = Number.isFinite(l.leaveAt) ? l.leaveAt : null;
  const walkMin = Number.isFinite(l.walkMin) && l.walkMin >= 0 && l.walkMin < 120 ? Math.round(l.walkMin) : null;
  return {
    key: l.key, line: l.line, name: l.name, stop: l.stop, at: l.at, leaveAt, walkMin, belled: l.belled === true,
    offStop: str(l.offStop, 120) ? l.offStop : null,
    directionId: /^[01]$/.test(String(l.directionId ?? '')) ? String(l.directionId) : null, headsign: str(l.headsign, 120) ? l.headsign : null,
    profile: {
      pts: p.pts, startSched: p.startSched, boardSched: p.boardSched, boardStopId: str(p.boardStopId, 120) ? p.boardStopId : null,
      alightSched: Number.isFinite(p.alightSched) ? p.alightSched : null, alightStopId: str(p.alightStopId, 120) ? p.alightStopId : null,
      stops: p.stops.map((s) => ({ name: s.name || '', stopId: str(s.stopId, 120) ? s.stopId : null, lat: s.lat, lon: s.lon, sched: s.sched })),
    },
  };
}

async function subscribeRoute(body, env, cors) {
  if (!validSubscription(body.subscription)) return json({ error: 'not a supported push subscription' }, 400, cors);
  const legs = (Array.isArray(body.legs) ? body.legs : []).slice(0, MAX_LEGS).map(cleanLeg).filter(Boolean);
  const min = [1, 2, 3, 5, 10].includes(body.min) ? body.min : 2;
  const subs = await loadSubs(env);
  const { endpoint, keys } = body.subscription;
  const prev = subs[endpoint];
  if (!prev && Object.keys(subs).length >= MAX_SUBS) {
    // Make room by dropping the longest-unused subscription.
    const oldest = Object.values(subs).sort((a, b) => a.updatedAt - b.updatedAt)[0];
    delete subs[oldest.endpoint];
  }
  // Keep what we've already alerted about, so changing the watch list doesn't repeat alerts.
  const keep = new Set(legs.map((l) => l.key));
  const mem = Object.fromEntries(Object.entries(prev?.mem || {}).filter(([k]) => keep.has(k.split('#')[0])));
  subs[endpoint] = { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, min, legs, mem, lastLeave: prev?.lastLeave || 0, updatedAt: Date.now() };
  await saveSubs(env, subs);
  return json({ ok: true, watching: legs.length }, 200, cors);
}

async function unsubscribeRoute(body, env, cors) {
  const subs = await loadSubs(env);
  if (body && subs[body.endpoint]) { delete subs[body.endpoint]; await saveSubs(env, subs); }
  return json({ ok: true }, 200, cors);
}

async function testRoute(body, env, cors) {
  const subs = await loadSubs(env);
  const sub = body && subs[body.endpoint];
  if (!sub) return json({ error: 'subscribe first' }, 404, cors);
  const keys = await checkVapid(vapid(env));
  if (keys !== 'ok') return json({ error: `push keys problem: ${keys}` }, 500, cors);
  let r;
  try {
    r = await sendPush(sub, { title: 'Home Time alerts are working', body: "You'll get delay alerts here, even with the app closed.", tag: 'test' }, vapid(env), { ttl: 120 });
  } catch (e) {
    return json({ error: `could not send to the push service: ${String(e && e.message || e).slice(0, 120)}` }, 502, cors);
  }
  if (r.gone) {
    delete subs[sub.endpoint]; await saveSubs(env, subs);
    return json({ error: 'this phone\'s subscription has expired: turn Delay alerts off and on again' }, 410, cors);
  }
  if (!r.ok) return json({ error: `push service refused it (HTTP ${r.status}) ${r.reason}`.trim() }, 502, cors);
  return json({ ok: true }, 200, cors);
}

/* ---------------- the once-a-minute check ---------------- */

const fmt = (t) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }).format(new Date(t));

/** Check every watched bus and push alerts. Returns a summary (used by tests and logs). */
export async function runAlerts(env, now = Date.now()) {
  const summary = { subs: 0, tracked: 0, requests: 0, pushed: 0, removed: 0, saved: false };
  if (!pushReady(env) || !env.BODS_API_KEY) return summary;
  const subs = await loadSubs(env);
  let changed = false;

  // Work out which bus legs need checking now.
  const jobs = [];
  for (const sub of Object.values(subs)) {
    summary.subs++;
    const before = sub.legs.length;
    // Drop journeys that are over: 10 min after you get off (or after boarding, if we don't know where).
    sub.legs = sub.legs.filter((l) => (l.profile.alightSched || l.profile.boardSched) > now - 10 * 60e3);
    if (sub.legs.length !== before) {
      changed = true;
      const keep = new Set(sub.legs.map((l) => l.key));
      for (const k of Object.keys(sub.mem)) if (!keep.has(k.split('#')[0])) delete sub.mem[k];
    }
    for (const leg of sub.legs) {
      const until = leg.profile.alightSched ? leg.profile.alightSched + 5 * 60e3 : leg.profile.boardSched + 2 * 60e3;
      if (leg.profile.boardSched > now + LOOKAHEAD_MIN * 60e3 || now > until) continue;
      const { profile, boardIdx, alightIdx } = HomeLive.restoreProfile(leg.profile);
      // Before boarding, look for the bus up to your stop; once it should have left, up to where you get off.
      const onBoard = alightIdx > boardIdx && now >= leg.profile.boardSched - 2 * 60e3;
      jobs.push({ sub, leg, profile, boardIdx, alightIdx, box: HomeLive.searchBox(profile, onBoard ? alightIdx : boardIdx) });
    }
  }
  summary.tracked = jobs.length;

  // One BODS request per route number when the boxes fit together.
  const groups = new Map();
  for (const j of jobs) {
    const k = j.leg.line.toUpperCase();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(j);
  }
  const requests = [];
  for (const [line, js] of groups) {
    const u = HomeLive.unionBox(js.map((j) => j.box));
    if (u[1] - u[0] <= MAX_SPAN_DEG && u[3] - u[2] <= MAX_SPAN_DEG) requests.push({ line, box: u, js });
    else for (const j of js) requests.push({ line, box: j.box, js: [j] });
  }

  const pushes = [];
  // Ask for every route at once, so a slow answer for one doesn't hold up the others' alerts.
  summary.requests = requests.length;
  const answers = await Promise.all(requests.map((r) => fetchVehicles(env.BODS_API_KEY, r.line, r.box).catch(() => null))); // null: leave reminders still work on the timetable
  for (const [i, r] of requests.entries()) {
    const vehicles = answers[i];
    for (const j of r.js) {
      const v = vehicles && HomeLive.matchVehicle(vehicles, { routeShortName: j.leg.line, directionId: j.leg.directionId, headsign: j.leg.headsign }, j.profile, now);
      const sure = v && (v.matchedBy === 'time' || v.matchedBy === 'ref'); // only trust a bus we're sure is yours
      const st = sure ? HomeLive.liveStatus(j.profile, j.boardIdx, v, now) : null;

      // "Time to leave" reminder (walk to the stop), shifted later or earlier if your bus is live and late or early.
      const quiet = !j.leg.belled && now - (j.sub.lastLeave || 0) < HomeLive.LEAVE_QUIET_MS; // one reminder at a time
      if (j.leg.leaveAt && !j.sub.mem[`${j.leg.key}#leave`] && !quiet) {
        const eta = st && st.state === 'coming' ? st.eta : undefined;
        const r2 = HomeLive.leaveReminder({ leaveAt: j.leg.leaveAt, boardSched: j.leg.profile.boardSched, eta }, now);
        if (r2.due) {
          const { sub, leg } = j, lastLeave = sub.lastLeave;
          const undo = () => { delete sub.mem[`${leg.key}#leave`]; sub.lastLeave = lastLeave; };
          sub.mem[`${leg.key}#leave`] = { type: 'leave' };
          sub.lastLeave = now;
          changed = true;
          const delay = st && st.state === 'coming' ? st.delayMin : 0;
          const m = HomeLive.alertMessage('leave', delay, { name: j.leg.name, at: j.leg.at, stop: j.leg.stop, walkMin: j.leg.walkMin });
          pushes.push({ sub: j.sub, message: { title: m.title, body: m.body, tag: `${j.leg.key}#leave`, type: 'leave' }, undo });
        }
      }

      // "Get off soon": live stops-away to where you get off once the bus has passed your boarding stop,
      // otherwise the timetable plus the last delay we saw.
      if (j.alightIdx > j.boardIdx && j.leg.profile.alightSched && !j.sub.mem[`${j.leg.key}#off`]) {
        const stAl = st && st.state === 'gone' ? HomeLive.liveStatus(j.profile, j.alightIdx, v, now) : null;
        const known = j.sub.mem[j.leg.key];
        const delayMin = stAl && stAl.state === 'coming' ? stAl.delayMin : st && st.state === 'coming' ? st.delayMin : known && Number.isFinite(known.delay) ? known.delay : 0;
        const r3 = HomeLive.alightReminder({
          departAt: j.leg.profile.boardSched,
          arriveAt: j.leg.profile.alightSched,
          delayMs: delayMin * 60e3,
          stopsAway: stAl && stAl.state === 'coming' ? stAl.stopsAway : undefined,
        }, now);
        if (r3.due) {
          const { sub, leg } = j;
          const undo = () => { delete sub.mem[`${leg.key}#off`]; };
          sub.mem[`${leg.key}#off`] = { type: 'alight' };
          changed = true;
          const stopsAway = stAl && stAl.state === 'coming' ? stAl.stopsAway : undefined;
          const m = HomeLive.alertMessage('alight', delayMin, { name: j.leg.name, stop: j.leg.offStop || 'your stop', stopsAway, due: fmt(stAl && stAl.state === 'coming' ? stAl.eta : r3.arrive) });
          pushes.push({ sub: j.sub, message: { title: m.title, body: m.body, tag: `${j.leg.key}#off`, type: 'alight' }, undo });
        }
      }

      if (!st) continue;
      let cur = null;
      if (st.state === 'gone') cur = now < j.leg.profile.boardSched - 60e3 ? { state: 'gone' } : null;
      else if (st.state === 'coming') cur = { state: 'live', delay: st.delayMin, eta: st.eta };
      if (!cur) continue;
      const prev = j.sub.mem[j.leg.key] || null;
      const { alert, memory } = HomeLive.decideAlert(prev, cur, j.sub.min);
      if (memory !== prev) { j.sub.mem[j.leg.key] = memory; changed = true; }
      if (!alert) continue;
      const m = HomeLive.alertMessage(alert, cur.delay, { name: j.leg.name, at: j.leg.at, stop: j.leg.stop, due: cur.eta ? fmt(cur.eta) : '' });
      pushes.push({ sub: j.sub, message: { title: m.title, body: m.body, tag: j.leg.key, type: alert }, undo: () => { if (prev) j.sub.mem[j.leg.key] = prev; else delete j.sub.mem[j.leg.key]; } });
    }
  }

  const removed = new Set();
  for (const p of pushes) {
    if (!subs[p.sub.endpoint]) continue;
    try {
      const r = await sendPush(p.sub, p.message, vapid(env), { ttl: 600, topic: `${p.message.type}${p.message.tag}` });
      if (r.ok) summary.pushed++;
      else if (r.gone) { delete subs[p.sub.endpoint]; removed.add(p.sub.endpoint); summary.removed++; changed = true; }
      else if (r.status === 429 || r.status >= 500) p.undo(); // busy: forget we sent it, so next minute tries again
    } catch { p.undo(); /* no answer: same */ }
  }

  if (changed) { await saveChecked(env, subs, removed); summary.saved = true; }
  return summary;
}

/* ---------------- helpers ---------------- */

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}
function withHeaders(res, headers) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) r.headers.set(k, v);
  return r;
}
