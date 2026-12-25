/**
 * How far out the arrival estimates usually are, learnt each night by the recorder on the owner's Raspberry Pi
 * (see recorder/README.md). The Pi sends one table; the app asks for one route's part of it.
 *   PUT /spread            Authorization: Bearer <SPREAD_KEY>   replaces the table
 *   GET /spread?line=Y1    the overall figures plus that route's only, so a reply never lists the routes recorded
 * Without the SPREAD_KEY secret the feature is off and both answer 501.
 */
export const SPREAD_KV = 'spread'; // its own KV document, written only by PUT /spread
const MAX_BYTES = 100_000;
const MIN_KEY = 24; // the web address is public, so a short key could be guessed
const MAX_ROUTES = 40;
const CELL = /^(exact|near|timetable|train)\|(0-5|5-10|10-20|20\+)$/;
const LINE = /^[A-Z0-9]{1,8}$/;

const secret = (env) => (typeof env.SPREAD_KEY === 'string' ? env.SPREAD_KEY.trim() : '');
export const spreadReady = (env) => secret(env).length >= MIN_KEY && !!env.SUBS;

/** One line for /health. Never throws, and never shows the key or a route. */
export async function spreadHealth(env) {
  if (!secret(env)) return 'off (SPREAD_KEY is not set)';
  if (secret(env).length < MIN_KEY) return `off (SPREAD_KEY is shorter than ${MIN_KEY} characters)`;
  if (!env.SUBS) return 'off (no SUBS storage)';
  try {
    const t = await env.SUBS.get(SPREAD_KV, 'json');
    return t ? `ok, made ${t.made} from ${t.days} days` : 'on, nothing received yet';
  } catch { return 'on, but storage could not be read'; }
}

/** Same time taken whatever the guess: both sides are hashed to 32 bytes and every byte is compared. */
async function keyMatches(request, env) {
  const given = /^Bearer (\S{1,512})$/.exec(request.headers.get('Authorization') || '')?.[1] || '';
  const hash = async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([hash(given), hash(secret(env))]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** The body as text, or null once it passes MAX_BYTES (whatever Content-Length claims). */
async function readLimited(request) {
  if (Number(request.headers.get('Content-Length')) > MAX_BYTES) return null;
  if (!request.body) return '';
  const reader = request.body.getReader(), decoder = new TextDecoder();
  let size = 0, text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BYTES) { reader.cancel().catch(() => {}); return null; }
    text += decoder.decode(value, { stream: true });
  }
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (o, keys) => Object.keys(o).every((k) => keys.includes(k));

function checkCells(cells) {
  if (!isObject(cells)) return 'cells must be an object';
  for (const [k, c] of Object.entries(cells)) {
    if (!CELL.test(k)) return 'unknown cell name';
    if (!isObject(c) || !only(c, ['n', 'q'])) return `${k}: needs n and q only`;
    if (!Number.isInteger(c.n) || c.n < 1 || c.n > 1e7) return `${k}: n must be a whole number`;
    if (!Array.isArray(c.q) || c.q.length !== 19 || !c.q.every((x) => Number.isFinite(x) && Math.abs(x) <= 180)) return `${k}: q must be 19 numbers of minutes`;
    if (c.q.some((x, i) => i && x < c.q[i - 1])) return `${k}: q must not go down`;
  }
  return null;
}

/** What's wrong with a table, or null if it's fine. */
export function checkSpread(t) {
  if (!isObject(t) || !only(t, ['v', 'made', 'days', 'cells', 'routes'])) return 'needs v, made, days, cells and routes only';
  if (t.v !== 1) return 'v must be 1';
  const made = typeof t.made === 'string' && /^\d{4}-\d\d-\d\d$/.test(t.made) ? new Date(`${t.made}T00:00:00Z`) : null;
  if (!made || Number.isNaN(+made) || made.toISOString().slice(0, 10) !== t.made) return 'made must be a date like 2026-12-25';
  if (!Number.isInteger(t.days) || t.days < 1 || t.days > 366) return 'days must be 1 to 366';
  const bad = checkCells(t.cells);
  if (bad) return bad;
  if (!isObject(t.routes)) return 'routes must be an object';
  const lines = Object.keys(t.routes);
  if (lines.length > MAX_ROUTES) return 'too many routes';
  for (const line of lines) {
    if (!LINE.test(line)) return 'route names must be capitals and digits, like Y1';
    const wrong = checkCells(t.routes[line]);
    if (wrong) return `a route: ${wrong}`;
  }
  return null;
}

export async function putSpread(request, env, json) {
  const headers = { 'Cache-Control': 'no-store' };
  if (!spreadReady(env)) return json({ error: 'learnt spreads are not set up on this worker' }, 501, headers);
  if (!(await keyMatches(request, env))) return json({ error: 'wrong key' }, 401, headers);
  const text = await readLimited(request);
  if (text == null) return json({ error: 'too large' }, 413, headers);
  let table;
  try { table = JSON.parse(text); } catch { return json({ error: 'bad JSON' }, 400, headers); }
  const wrong = checkSpread(table);
  if (wrong) return json({ error: wrong }, 400, headers);
  await env.SUBS.put(SPREAD_KV, JSON.stringify(table));
  return json({ ok: true, cells: Object.keys(table.cells).length, routes: Object.keys(table.routes).length }, 200, headers);
}

export async function getSpread(url, env, json, cors) {
  if (!spreadReady(env)) return json({ error: 'learnt spreads are not set up on this worker' }, 501, cors);
  const line = (url.searchParams.get('line') || '').trim().toUpperCase();
  if (!LINE.test(line)) return json({ error: 'line must be a route number like Y1' }, 400, cors);
  const t = (await env.SUBS.get(SPREAD_KV, 'json')) || { v: 1, made: null, days: 0, cells: {}, routes: {} };
  const routes = Object.hasOwn(t.routes, line) ? { [line]: t.routes[line] } : {};
  return json({ v: t.v, made: t.made, days: t.days, cells: t.cells, routes }, 200, { ...cors, 'Cache-Control': 'private, max-age=3600' });
}
