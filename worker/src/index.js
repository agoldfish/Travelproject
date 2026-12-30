/**
 * Home Time — Cloudflare Worker.
 *
 * 1. Live bus proxy: keeps your Bus Open Data Service (BODS) key secret and returns the
 *    buses on one route as small JSON.
 *      GET  /vehicles?line=Y1&bbox=minLat,maxLat,minLon,maxLon
 *    Live trains, the same way with your Rail Data Marketplace key: trains from one station to another.
 *      GET  /trains?from=BRSTLTM&to=BRSTPWY   (the journey planner's station codes)
 *    How far out arrival estimates usually are, learnt by the recorder on a Raspberry Pi (spread.js):
 *      GET  /spread?line=Y1      PUT /spread (from the Pi, with SPREAD_KEY)
 *    How many calls are made to other services each day (usage.js):
 *      GET  /usage               POST /count (from the app)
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
 *   RAIL_API_KEY       Secret  optional, for live trains: Live Departure Board at https://raildata.org.uk
 *   SPREAD_KEY         Secret  optional, 24+ characters: lets the Pi's recorder send what it learnt
 *   ALLOWED_ORIGINS    Text    e.g. https://agoldfish.github.io (requests from other sites are refused)
 *   VAPID_PUBLIC_KEY   Text    } made once with worker/make-vapid-keys.mjs
 *   VAPID_PRIVATE_KEY  Secret  }
 *   VAPID_SUBJECT      Text    mailto: address push services can contact about this server
 *   SUBS               KV namespace binding (stores push subscriptions)
 *   ALERT_MEMORY       Durable Object binding, class AlertMemory (what's been alerted, see memory.js)
 *   Cron trigger       * * * * *
 */
import HomeLive from '../../live.js';
import HomeOdds from '../../odds.js';
import { fetchVehicles } from './siri.js';
import { fetchTrains, checkRail } from './rail.js';
import { crsFor } from './stations.js';
import { sendPush, checkVapid } from './webpush.js';
import { openMemory } from './memory.js';
import { putSpread, getSpread, spreadHealth, SPREAD_KV } from './spread.js';
import { UsageCounter, tally, getUsage, countRoute } from './usage.js';

export { UsageCounter };
export { AlertMemory } from './memory.js'; // Cloudflare finds both Durable Objects by these names

const WORKER_VERSION = '2026-12-30b'; // bump when the Worker changes, so /health shows which copy is running. Not exported: Cloudflare's runtime may refuse to start with an export that isn't a function
const CACHE_SECONDS = 10;  // BODS updates roughly every 10–30 s
const TRAIN_CACHE_SECONDS = 30;
const BACKUP_SECONDS = 300; // last good answer, served if BODS fails (the app ages the positions itself)
const MAX_SPAN_DEG = 0.6;  // biggest box we accept (~40 km), keeps responses small
// Documents with one writer each, so the timer can never overwrite a watch list the phone has just sent.
// (A third, 'spread', is written only by PUT /spread: see spread.js.)
const SUBS_KEY = 'subs';         // written when a phone subscribes: { endpoint: { keys, min, legs, ... } }
// What's been alerted is written only by the timer, in memory.js: { endpoint: { mem, lastLeave, outbox } }
const MEM_HOURS = 6;             // forget what we've alerted about after this long
const RETRY_MIN = 5;             // keep retrying a failed notification for this long; after that it's old news
const MAX_SUBS = 10;
const MAX_LEGS = 6;
const MAX_BODY = 400_000;
const LOOKAHEAD_MIN = 90;  // only track buses due within this time
const LATE_MIN = 45;       // keep following a bus this long after its timetabled arrival, until you've been told to get off
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

export default {
  async fetch(request, env, ctx) {
    const used = tally(env);
    used.add('worker');
    const res = await answer(request, env, ctx, used);
    if (env.USAGE) ctx.waitUntil(used.save());
    return res;
  },

  async scheduled(event, env, ctx) {
    const used = tally(env);
    ctx.waitUntil(runAlerts(env, Date.now(), used).finally(() => used.save()).then((r) => repeatAlerts(env, r.repeat)));
  },
};

async function answer(request, env, ctx, used) {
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
  const isHealth = request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health' || url.pathname === '/usage'); // /usage is only totals
  // The Pi isn't a browser, so it sends no Origin; its key is checked instead.
  const isUpload = request.method === 'PUT' && url.pathname === '/spread';
  if (!originOk && !isHealth && !isUpload) return json({ error: 'origin not allowed' }, 403, cors);

  try {
    if (isUpload) return await putSpread(request, env, json);
    if (request.method === 'GET') {
      if (url.pathname === '/' || url.pathname === '/health') {
        return json(await health(env, used), 200, cors);
      }
      if (url.pathname === '/usage') return await getUsage(env, json, cors);
      if (url.pathname === '/vehicles') return await vehiclesRoute(url, env, ctx, cors, used);
      if (url.pathname === '/trains') return await trainsRoute(url, env, ctx, cors, used);
      if (url.pathname === '/spread') return await getSpread(url, env, json, cors);
      if (url.pathname === '/push/key') {
        if (!pushReady(env)) return json({ error: 'push alerts are not set up on this worker' }, 501, cors);
        return json({ publicKey: vapid(env).publicKey }, 200, cors);
      }
    }
    if (request.method === 'POST' && url.pathname === '/count') return await countRoute(request, used, json, cors);
    if (request.method === 'POST' && url.pathname.startsWith('/push/')) {
      if (!pushReady(env)) return json({ error: 'push alerts are not set up on this worker' }, 501, cors);
      const text = await request.text();
      if (text.length > MAX_BODY) return json({ error: 'too large' }, 413, cors);
      let body;
      try { body = JSON.parse(text); } catch { return json({ error: 'bad JSON' }, 400, cors); }
      if (url.pathname === '/push/subscribe') return await subscribeRoute(body, env, cors);
      if (url.pathname === '/push/unsubscribe') return await unsubscribeRoute(body, env, cors);
      if (url.pathname === '/push/test') return await testRoute(body, env, cors, ctx);
    }
    return json({ error: 'not found' }, 404, cors);
  } catch (e) {
    return json({ error: e.status ? `BODS replied ${e.status}` : 'server error' }, e.status ? 502 : 500, cors);
  }
}

/** What's set up and what's missing, in plain words, for checking from a phone. Never shows values. */
async function health(env, used) {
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
    liveTrains: await checkRail(env, Date.now(), () => used.add('rail')),
    learntSpread: await spreadHealth(env),
    pushConfigured: pushReady(env),
    alertMemory: !env.ALERT_MEMORY ? 'KV only: an alert may sometimes repeat (add the ALERT_MEMORY binding)'
      : await openMemory(env).then(() => 'ok', () => 'not answering: no lock-screen alerts until it does'),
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

async function vehiclesRoute(url, env, ctx, cors, used) {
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
    vehicles = await fetchVehicles(env.BODS_API_KEY, line, box, { cacheTtl: CACHE_SECONDS, onCall: () => used.add('bods') });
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

/* ---------------- /trains ---------------- */

async function trainsRoute(url, env, ctx, cors, used) {
  if (!env.RAIL_API_KEY) return json({ error: 'live trains are not set up on this worker' }, 501, cors);
  const from = url.searchParams.get('from'), to = url.searchParams.get('to');
  const a = crsFor(from), b = crsFor(to);
  if (!a || !b || a === b) return json({ error: 'from and to must be two station codes like BRSTLTM' }, 400, cors);
  const cache = caches.default;
  const cacheKey = new Request(`https://rail-cache.invalid/t?from=${a}&to=${b}`);
  const hit = await cache.match(cacheKey);
  if (hit) return withHeaders(hit, cors);
  let trains;
  try { trains = await fetchTrains(env, from, to, () => used.add('rail')); } catch (e) {
    return json({ error: e.status ? e.message : 'could not reach National Rail' }, 502, cors);
  }
  const res = json({ trains, fetchedAt: new Date().toISOString() }, 200, { 'Cache-Control': `public, max-age=${TRAIN_CACHE_SECONDS}` });
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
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
function validSubscription(s) {
  if (!s || typeof s.endpoint !== 'string' || !s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') return false;
  let u;
  try { u = new URL(s.endpoint); } catch { return false; }
  return u.protocol === 'https:' && PUSH_HOSTS.test(u.hostname) && s.keys.p256dh.length < 200 && s.keys.auth.length < 100;
}

const str = (v, max) => typeof v === 'string' && v.length <= max;
function cleanTrainLeg(l) {
  if (!str(l.key, 300) || !str(l.name, 60) || !str(l.stop, 120) || !str(l.at, 5)) return null;
  if (!str(l.from, 12) || !str(l.to, 12) || !crsFor(l.from) || !crsFor(l.to)) return null;
  if (!Number.isFinite(l.sched) || !Number.isFinite(l.arrive) || l.arrive < l.sched) return null;
  return { kind: 'train', key: l.key, name: l.name, stop: l.stop, at: l.at, from: l.from, to: l.to, sched: l.sched, arrive: l.arrive, offStop: str(l.offStop, 120) ? l.offStop : null, ...walkInfo(l) };
}
/** When to set off for this leg, if it's the first of the journey, and what you've been told. */
function walkInfo(l) {
  return {
    leaveAt: Number.isFinite(l.leaveAt) ? l.leaveAt : null,
    walkMin: Number.isFinite(l.walkMin) && l.walkMin >= 0 && l.walkMin < 120 ? Math.round(l.walkMin) : null,
    // Older copies of the app don't send these two; their reminders then come at the old time, as their screen says.
    walkSec: Number.isFinite(l.walkSec) && l.walkSec >= 0 && l.walkSec < 7200 ? l.walkSec : null,
    gapMin: Number.isFinite(l.gapMin) && l.gapMin > 0 ? Math.min(l.gapMin, 1440) : null, // to the next one that would do
    belled: l.belled === true,
    told: toldInfo(l.told),
  };
}
/** What the phone has already said about this leg itself, before the Worker was watching it. */
function toldInfo(t) {
  const a = t && t.alert;
  const known = a && ['late', 'early', 'ontime', 'delayed', 'gone', 'cancelled'].includes(a.type);
  return {
    alert: known ? { type: a.type, delay: Number.isFinite(a.delay) ? a.delay : 0, early: a.early === true, recovered: a.recovered === true, delayed: a.delayed === true } : null,
    leave: t && Number.isFinite(t.leave) ? t.leave : null,
    off: !!t && t.off === true,
  };
}
function cleanLeg(l) {
  if (l && l.kind === 'train') return cleanTrainLeg(l);
  const p = l && l.profile;
  if (!str(l.key, 300) || !/^[A-Za-z0-9]{1,8}$/.test(l.line || '') || !str(l.name, 60) || !str(l.stop, 120) || !str(l.at, 5)) return null;
  if (!p || !Array.isArray(p.pts) || p.pts.length < 2 || p.pts.length > 3000 || !Array.isArray(p.stops) || !p.stops.length || p.stops.length > 300) return null;
  if (!p.pts.every((q) => Array.isArray(q) && q.length === 2 && q.every(Number.isFinite))) return null;
  if (!p.stops.every((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon) && Number.isFinite(s.sched) && str(s.name || '', 120))) return null;
  if (!Number.isFinite(p.startSched) || !Number.isFinite(p.boardSched)) return null;
  return {
    key: l.key, line: l.line, name: l.name, stop: l.stop, at: l.at, ...walkInfo(l),
    offStop: str(l.offStop, 120) ? l.offStop : null, withYou: l.withYou === true, // you're at its stop or on it
    directionId: /^[01]$/.test(String(l.directionId ?? '')) ? String(l.directionId) : null, headsign: str(l.headsign, 120) ? l.headsign : null,
    profile: {
      pts: p.pts, startSched: p.startSched, boardSched: p.boardSched, originId: str(p.originId, 120) ? p.originId : null, destId: str(p.destId, 120) ? p.destId : null,
      boardStopId: str(p.boardStopId, 120) ? p.boardStopId : null,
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
  // What we've already alerted about lives in memory.js, so changing the watch list doesn't repeat alerts.
  subs[endpoint] = { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, min, legs, updatedAt: Date.now() };
  await saveSubs(env, subs);
  return json({ ok: true, watching: legs.length }, 200, cors);
}

async function unsubscribeRoute(body, env, cors) {
  const subs = await loadSubs(env);
  if (body && subs[body.endpoint]) { delete subs[body.endpoint]; await saveSubs(env, subs); }
  return json({ ok: true }, 200, cors);
}

async function testRoute(body, env, cors, ctx) {
  const subs = await loadSubs(env);
  const sub = body && subs[body.endpoint];
  if (!sub) return json({ error: 'subscribe first' }, 404, cors);
  const keys = await checkVapid(vapid(env));
  if (keys !== 'ok') return json({ error: `push keys problem: ${keys}` }, 500, cors);
  // Repeats like the real "Get off soon", so you can feel what that's like.
  const message = { title: 'Home Time alerts are working', body: "This one buzzes twice, as it will when it's time to get off.", tag: 'test', type: 'alight' };
  let r;
  try {
    r = await sendPush(sub, message, vapid(env), { ttl: 120 });
  } catch (e) {
    return json({ error: `could not send to the push service: ${String(e && e.message || e).slice(0, 120)}` }, 502, cors);
  }
  if (r.gone) {
    delete subs[sub.endpoint]; await saveSubs(env, subs);
    return json({ error: 'this phone\'s subscription has expired: turn Delay alerts off and on again' }, 410, cors);
  }
  if (!r.ok) return json({ error: `push service refused it (HTTP ${r.status}) ${r.reason}`.trim() }, 502, cors);
  ctx?.waitUntil?.(repeatAlerts(env, [{ sub, message }]));
  return json({ ok: true }, 200, cors);
}

/* ---------------- the once-a-minute check ---------------- */

const LEAVE_CHECK_MIN = 20; // more than the most we'd ever have you wait at the stop
/**
 * When to set off for this leg: the same sum as the app's countdown (HomeOdds.leaveTime), or null for the old one.
 * `learnt` reads the Pi's table, and is only called when a reminder could be close, to save CPU time.
 */
async function leaveTimeFor(leg, { sched, eta, match, route }, learnt, now) {
  const due = Number.isFinite(eta) ? eta : sched;
  if (leg.walkSec == null || now < Math.min(due, sched) - leg.walkSec * 1000 - LEAVE_CHECK_MIN * 60e3) return null;
  const plain = leg.leaveAt + HomeLive.leaveShift(eta, sched);
  const plan = HomeOdds.leaveTime({ due, walkSec: leg.walkSec, gapMin: leg.gapMin, match, route, model: await learnt(), plain });
  return { ...plan, why: HomeOdds.leaveWhy(plan, plain, now) };
}

const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }); // slow to create, so made once
const fmt = (t) => clock.format(new Date(t));

/** Check every watched bus and push alerts. Returns a summary (used by tests and logs). */
export async function runAlerts(env, now = Date.now(), used = tally(env)) {
  const summary = { subs: 0, tracked: 0, requests: 0, pushed: 0, removed: 0, saved: false, repeat: [] };
  if (!pushReady(env) || !env.BODS_API_KEY) return summary;
  const subs = await loadSubs(env);
  const memory = await openMemory(env), { state } = memory;
  let changed = false, table;
  const learnt = () => (table ||= env.SUBS.get(SPREAD_KV, 'json').catch(() => null)); // once a run at most
  const pushes = [];
  for (const [endpoint, s] of Object.entries(state)) {
    for (const [k, v] of Object.entries(s.mem)) if (now - v.at > MEM_HOURS * 3600e3) { delete s.mem[k]; changed = true; }
    // Notifications the push service didn't take last time get another go, unless they're old news.
    if (s.outbox.length) changed = true;
    if (subs[endpoint]) for (const o of s.outbox) if (now - o.at <= RETRY_MIN * 60e3) pushes.push({ endpoint, ...o });
    s.outbox = [];
    if (!subs[endpoint] && !Object.keys(s.mem).length) { delete state[endpoint]; changed = true; }
  }
  const queue = (endpoint, message) => {
    // Newer news about the same thing replaces an unsent older message.
    for (let i = pushes.length - 1; i >= 0; i--) if (pushes[i].endpoint === endpoint && pushes[i].message.tag === message.tag) pushes.splice(i, 1);
    pushes.push({ endpoint, message, at: now });
  };

  // Work out which bus legs need checking now.
  const jobs = [];
  const trainJobs = [];
  for (const sub of Object.values(subs)) {
    summary.subs++;
    const mine = (state[sub.endpoint] ||= { mem: {}, lastLeave: 0, outbox: [] });
    for (const leg of sub.legs) {
      // Don't repeat what the phone has said itself.
      const trip = HomeLive.tripKey(leg.key), { alert, leave, off } = leg.told || {};
      const seen = (k, v) => { if (v && !mine.mem[k]) { mine.mem[k] = { ...v, at: now }; changed = true; return true; } };
      seen(trip, alert);
      if (seen(`${trip}#leave`, leave && { type: 'leave' })) mine.lastLeave = Math.max(mine.lastLeave, leave);
      seen(offKey(leg), off && { type: 'alight' });
      if (leg.kind === 'train') {
        const late = mine.mem[`${HomeLive.tripKey(leg.key)}#arr`]?.delay || 0;
        if (leg.sched <= now + LOOKAHEAD_MIN * 60e3 && now <= leg.arrive + (late + 5) * 60e3) trainJobs.push({ sub, mine, leg });
        continue;
      }
      const until = leg.profile.alightSched ? leg.profile.alightSched + (mine.mem[offKey(leg)] ? 5 : LATE_MIN) * 60e3 : leg.profile.boardSched + 2 * 60e3;
      if (leg.profile.boardSched > now + LOOKAHEAD_MIN * 60e3 || now > until) continue;
      const { profile, boardIdx, alightIdx } = HomeLive.restoreProfile(leg.profile);
      // Before boarding, look for the bus up to your stop; once it should have left, up to where you get off.
      const onBoard = alightIdx > boardIdx && now >= leg.profile.boardSched - 2 * 60e3;
      jobs.push({ sub, mine, leg, profile, boardIdx, alightIdx, box: HomeLive.searchBox(profile, onBoard ? alightIdx : boardIdx) });
    }
  }
  summary.tracked = jobs.length + trainJobs.length;

  // One BODS request per route number when the boxes fit together.
  const groups = new Map();
  for (const j of jobs) {
    const k = j.leg.line.toUpperCase();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(j);
  }
  const byLine = [];
  for (const [line, js] of groups) {
    const u = HomeLive.unionBox(js.map((j) => j.box));
    if (u[1] - u[0] <= MAX_SPAN_DEG && u[3] - u[2] <= MAX_SPAN_DEG) byLine.push({ lines: [line], box: u, js });
    else for (const j of js) byLine.push({ lines: [line], box: j.box, js: [j] });
  }
  // BODS sends every route's buses in a box, so ask once for routes that cover much the same ground:
  // reading its answer is most of a run's processor time.
  const area = (b) => (b[1] - b[0]) * (b[3] - b[2]);
  const requests = [];
  for (const r of byLine) {
    const same = requests.find((q) => {
      const u = HomeLive.unionBox([q.box, r.box]);
      return u[1] - u[0] <= MAX_SPAN_DEG && u[3] - u[2] <= MAX_SPAN_DEG && area(u) < area(q.box) + area(r.box);
    });
    if (!same) { requests.push(r); continue; }
    same.box = HomeLive.unionBox([same.box, r.box]);
    same.lines = [...new Set([...same.lines, ...r.lines])];
    same.js.push(...r.js);
  }

  // Ask for everything at once, so a slow answer for one doesn't hold up the others' alerts.
  summary.requests = requests.length;
  const answers = await Promise.all(requests.map((r) => fetchVehicles(env.BODS_API_KEY, r.lines, r.box, { onCall: () => used.add('bods') }).catch(() => null))); // null: leave reminders still work on the timetable
  for (const [i, r] of requests.entries()) {
    const vehicles = answers[i];
    for (const j of r.js) {
      const v = vehicles && HomeLive.matchVehicle(vehicles, { routeShortName: j.leg.line, directionId: j.leg.directionId, headsign: j.leg.headsign }, j.profile, now);
      const sure = v && (v.matchedBy === 'time' || v.matchedBy === 'ref'); // only trust a bus we're sure is yours
      const st = sure ? HomeLive.liveStatus(j.profile, j.boardIdx, v, now) : null;
      const near = v && !sure ? HomeLive.liveStatus(j.profile, j.boardIdx, v, now) : null; // a best match: times the walk, as on screen, but sets off nothing else

      // "Time to leave" reminder (walk to the stop), shifted later or earlier if your bus is live and late or early.
      const quiet = !j.leg.belled && now - j.mine.lastLeave < HomeLive.LEAVE_QUIET_MS; // one reminder at a time
      if (j.leg.leaveAt && !j.mine.mem[`${HomeLive.tripKey(j.leg.key)}#leave`] && !quiet) {
        // While a late bus is putting the reminder off, remember how late it was, so one missed report doesn't undo that.
        const { leaveAt, profile: { boardSched } } = j.leg;
        const heldKey = `${HomeLive.tripKey(j.leg.key)}#held`, held = st?.state === 'gone' ? null : j.mine.mem[heldKey];
        const coming = st?.state === 'coming';
        const guess = !coming && !held && near?.state === 'coming' ? near : null;
        const eta = coming ? st.eta : held ? boardSched + held.delay * 60e3 : guess ? guess.eta : undefined;
        const time = (eta, match) => leaveTimeFor(j.leg, { sched: boardSched, eta, match, route: j.leg.line }, learnt, now);
        const plan = await time(eta, coming || held ? 'exact' : guess ? 'near' : 'timetable');
        const r2 = HomeLive.leaveReminder({ leaveAt, boardSched, eta, held: !!held, at: guess ? Math.min(plan?.at ?? leaveAt, leaveAt) : plan?.at }, now); // a best match may be the wrong bus, so it never puts this off
        const usual = coming ? Math.min(leaveAt, (await time(undefined, 'timetable'))?.at ?? leaveAt) : leaveAt; // without live news
        if (coming && now >= usual - 2 * 60e3 && now < r2.at - 30e3 && r2.at > usual && held?.delay !== st.delayMin) {
          j.mine.mem[heldKey] = { delay: st.delayMin, at: now };
          changed = true;
        }
        if (r2.due) {
          j.mine.mem[`${HomeLive.tripKey(j.leg.key)}#leave`] = { type: 'leave', at: now };
          j.mine.lastLeave = now;
          changed = true;
          const delay = coming ? st.delayMin : held ? held.delay : 0;
          const m = HomeLive.alertMessage('leave', delay, { name: j.leg.name, at: j.leg.at, stop: j.leg.stop, walkMin: j.leg.walkMin, why: plan?.why });
          queue(j.sub.endpoint, { title: m.title, body: m.body, tag: `${HomeLive.tripKey(j.leg.key)}#leave`, type: 'leave' });
        }
      }

      // "Get off soon": live stops-away to where you get off once the bus has passed your boarding stop,
      // otherwise the timetable plus the last delay we saw.
      if (j.alightIdx > j.boardIdx && j.leg.profile.alightSched && !j.mine.mem[`${offKey(j.leg)}`]) {
        const stAl = st && st.state === 'gone' ? HomeLive.liveStatus(j.profile, j.alightIdx, v, now) : null;
        const known = j.mine.mem[HomeLive.tripKey(j.leg.key)];
        const delayMin = stAl && stAl.state === 'coming' ? stAl.delayMin : st && st.state === 'coming' ? st.delayMin : known && Number.isFinite(known.delay) ? known.delay : 0;
        const r3 = HomeLive.alightReminder({
          departAt: j.leg.profile.boardSched,
          arriveAt: j.leg.profile.alightSched,
          delayMs: delayMin * 60e3,
          stopsAway: stAl && stAl.state === 'coming' ? stAl.stopsAway : undefined,
        }, now);
        if (r3.due) {
          j.mine.mem[`${offKey(j.leg)}`] = { type: 'alight', at: now };
          changed = true;
          const stopsAway = stAl && stAl.state === 'coming' ? stAl.stopsAway : undefined;
          const m = HomeLive.alertMessage('alight', delayMin, { name: j.leg.name, stop: j.leg.offStop || 'your stop', stopsAway, due: fmt(stAl && stAl.state === 'coming' ? stAl.eta : r3.arrive) });
          queue(j.sub.endpoint, { title: m.title, body: m.body, tag: `${offKey(j.leg)}`, type: 'alight' });
        }
      }

      if (!st) continue;
      let cur = null;
      if (st.state === 'gone') cur = !j.leg.withYou && now < j.leg.profile.boardSched - 60e3 ? { state: 'gone' } : null;
      else if (st.state === 'coming') cur = { state: 'live', delay: st.delayMin, eta: st.eta };
      if (!cur) continue;
      const prev = j.mine.mem[HomeLive.tripKey(j.leg.key)] || null;
      const { alert, memory } = HomeLive.decideAlert(prev, cur, j.sub.min);
      if (memory !== prev) { j.mine.mem[HomeLive.tripKey(j.leg.key)] = { ...memory, at: now }; changed = true; }
      if (!alert) continue;
      const m = HomeLive.alertMessage(alert, cur.delay, { name: j.leg.name, at: j.leg.at, stop: j.leg.stop, due: cur.eta ? fmt(cur.eta) : '' });
      queue(j.sub.endpoint, { title: m.title, body: m.body, tag: HomeLive.tripKey(j.leg.key), type: alert });
    }
  }

  if (trainJobs.length && (await checkTrains(env, trainJobs, queue, now, summary, learnt, used))) changed = true;

  // Save what we're about to say before saying it. If storage is full or down, stay quiet: sending without
  // remembering would send the same alert again every minute.
  // If another run has saved since we read it, that run is dealing with these.
  if (changed) { if (!(await memory.save())) return summary; summary.saved = true; }

  let after = false; // anything new to save once they're sent
  const gone = [];
  for (const p of pushes) {
    const sub = subs[p.endpoint];
    if (!sub) continue;
    let retry = true; // unless we learn otherwise: network trouble, or the push service is busy or down
    try {
      const r = await sendPush(sub, p.message, vapid(env), { ttl: 600, topic: `${p.message.type}${p.message.tag}` });
      retry = !r.ok && (r.status >= 500 || r.status === 429);
      if (r.ok) summary.pushed++;
      if (r.ok && p.message.type === 'alight') summary.repeat.push({ sub, message: p.message });
      if (r.gone) { delete subs[p.endpoint]; delete state[p.endpoint]; gone.push(p.endpoint); summary.removed++; after = true; }
    } catch (e) {
      if (e?.name === 'TimeoutError') retry = false; // it may well have arrived, so don't risk sending it twice
    }
    if (retry) { state[p.endpoint].outbox.push({ message: p.message, at: p.at }); after = true; }
  }

  if (gone.length) {
    // The only time the timer touches the phones' document: re-read it, then remove just the expired phones.
    const latest = await loadSubs(env);
    for (const e of gone) delete latest[e];
    await saveSubs(env, latest);
  }
  if (after && (await memory.save())) summary.saved = true;
  return summary;
}

const REPEATS = 1, REPEAT_GAP_MS = 4000;
/**
 * Send these once more, seconds later, so the phone buzzes twice: an iPhone web app can't vibrate by itself. (The owner found four too many.)
 * Nothing is saved: these are extras, and one that fails is dropped. Out of date after 30 s.
 */
export async function repeatAlerts(env, list, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const going = new Set(list || []);
  for (let again = 1; again <= REPEATS && going.size; again++) {
    await wait(REPEAT_GAP_MS);
    await Promise.all([...going].map(async (x) => {
      const r = await sendPush(x.sub, { ...x.message, again }, vapid(env), { ttl: 30, topic: `${x.message.type}${x.message.tag}` }).catch(() => null);
      if (!r?.ok) going.delete(x);
    }));
  }
}

/** "Get off soon" is remembered per bus or train and the stop you get off at. */
const offKey = (leg) => `${HomeLive.tripKey(leg.key)}|${leg.offStop || ''}#off`;

/** The same alerts for trains, from National Rail's departure boards. Returns true if anything needs saving. */
async function checkTrains(env, jobs, queue, now, summary, learnt, used) {
  let changed = false;
  const remember = (j, k, v) => { j.mine.mem[k] = { ...v, at: now }; changed = true; };
  const boards = new Map(); // one request per pair of stations
  for (const j of jobs) {
    const { leg } = j, trip = HomeLive.tripKey(leg.key);
    const pair = `${leg.from}|${leg.to}`;
    // Once it has left it drops off the board, so there's nothing to ask for.
    const lastDelay = j.mine.mem[`${trip}#arr`]?.delay || 0;
    if (env.RAIL_API_KEY && now < leg.sched + (Math.max(0, lastDelay) + 3) * 60e3 && !boards.has(pair)) {
      summary.requests++;
      boards.set(pair, fetchTrains(env, leg.from, leg.to, () => used.add('rail')).catch(() => null)); // reminders still work on the timetable
    }
    const st = HomeLive.trainStatus(await boards.get(pair), leg, now);
    const send = (type, delay, info, tag = trip) => {
      const m = HomeLive.alertMessage(type, delay, { name: leg.name, at: leg.at, stop: leg.stop, walkMin: leg.walkMin, ...info });
      queue(j.sub.endpoint, { title: m.title, body: m.body, tag, type });
    };

    // Trains often make up time, so a late one doesn't move the reminder.
    const cancelled = st ? st.cancelled : j.mine.mem[trip]?.type === 'cancelled'; // no answer this time: go by what we last said
    const quiet = !leg.belled && now - j.mine.lastLeave < HomeLive.LEAVE_QUIET_MS;
    const wanted = leg.leaveAt && !j.mine.mem[`${trip}#leave`] && !quiet && !cancelled;
    const plan = wanted ? await leaveTimeFor(leg, { sched: leg.sched, match: 'train' }, learnt, now) : null;
    if (wanted && HomeLive.leaveReminder({ leaveAt: leg.leaveAt, boardSched: leg.sched, at: plan?.at }, now).due) {
      remember(j, `${trip}#leave`, { type: 'leave' });
      j.mine.lastLeave = now;
      send('leave', 0, { why: plan?.why }, `${trip}#leave`);
    }

    const arrives = st && !st.cancelled ? st.arrDelayMin ?? st.atLeast : null; // "Delayed" with no time: at least as late as it is now
    if (Number.isFinite(arrives) && arrives !== j.mine.mem[`${trip}#arr`]?.delay) remember(j, `${trip}#arr`, { delay: arrives });
    const arrDelay = j.mine.mem[`${trip}#arr`]?.delay || 0;
    const known = j.mine.mem[trip];
    if (!j.mine.mem[`${offKey(leg)}`] && known?.type !== 'cancelled') {
      const off = HomeLive.alightReminder({ departAt: leg.sched, arriveAt: leg.arrive, delayMs: arrDelay * 60e3 }, now);
      if (off.due) {
        remember(j, `${offKey(leg)}`, { type: 'alight' });
        send('alight', 0, { stop: leg.offStop || 'your station', due: fmt(off.arrive) }, `${offKey(leg)}`);
      }
    }

    if (!st) continue;
    const plat = j.mine.mem[`${trip}#plat`]?.platform;
    if (st.platform && !st.cancelled && st.platform !== plat) {
      remember(j, `${trip}#plat`, { platform: st.platform });
      if (plat) send('platform', 0, { platform: st.platform, was: plat }, `${trip}#plat`);
    }
    const prev = known || null;
    const { alert, memory } = HomeLive.decideAlert(prev, { state: st.cancelled ? 'cancelled' : st.delayed ? 'delayed' : 'live', delay: st.delayMin }, j.sub.min);
    if (memory !== prev) remember(j, trip, memory);
    if (alert) send(alert, st.delayMin, { due: fmt(st.eta) });
  }
  return changed;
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
