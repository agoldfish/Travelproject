// Run with: node --test tests/
// PUT and GET /spread: the table of usual errors the Pi sends and the app reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/src/index.js';

const ORIGIN = 'https://agoldfish.github.io';
const KEY = 'made-up-key-for-tests-0123456789';
const kv = () => ({ store: new Map(), puts: [], async get(k) { const v = this.store.get(k); return v ? JSON.parse(v) : null; }, async put(k, v) { this.puts.push(k); this.store.set(k, v); } });
const setup = (more = {}) => ({ ALLOWED_ORIGINS: ORIGIN, SPREAD_KEY: KEY, SUBS: kv(), ...more });
const ctx = { waitUntil: (p) => p };
const q = Array.from({ length: 19 }, (_, i) => i / 2 - 4);
const table = (more = {}) => ({ v: 1, made: '2026-12-25', days: 14, cells: { 'exact|10-20': { n: 412, q } }, routes: { Y1: { 'exact|0-5': { n: 80, q } }, 8: { 'near|20+': { n: 61, q } } }, ...more });
const put = (env, body = table(), auth = `Bearer ${KEY}`, more = {}) => worker.fetch(new Request('https://w.example/spread', { method: 'PUT', headers: auth ? { Authorization: auth } : {}, body: typeof body === 'string' ? body : JSON.stringify(body), ...more }), env, ctx);
const get = (env, path = '/spread?line=Y1', origin = ORIGIN) => worker.fetch(new Request(`https://w.example${path}`, { headers: origin ? { Origin: origin } : {} }), env, ctx);

test('the Pi can send a table, and the app gets the overall figures plus one route', async () => {
  const env = setup();
  assert.equal((await put(env)).status, 200);
  assert.deepEqual(env.SUBS.puts, ['spread']); // one document, and nobody else's
  const r = await get(env, '/spread?line=y1');
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  const body = await r.json();
  assert.deepEqual(body, { ...table(), routes: { Y1: table().routes.Y1 } });
  assert.ok(!('8' in body.routes));
});

test('a route with nothing learnt gets the overall figures and no hint of the others', async () => {
  const env = setup();
  await put(env);
  assert.deepEqual((await (await get(env, '/spread?line=X9')).json()).routes, {});
  assert.deepEqual((await (await get(env, '/spread?line=constructor')).json()).error, 'line must be a route number like Y1');
  assert.equal((await get(env, '/spread')).status, 400);
  assert.equal((await get(env, '/spread?line=Y1', 'https://evil.example')).status, 403);
});

test('before the first upload the app gets an empty table, not an error', async () => {
  assert.deepEqual(await (await get(setup())).json(), { v: 1, made: null, days: 0, cells: {}, routes: {} });
});

test('a wrong, missing or oddly written key is refused and saves nothing', async () => {
  const env = setup();
  for (const auth of [null, 'Bearer ', 'Bearer nope', `Bearer ${KEY}x`, `Bearer ${KEY.slice(0, -1)}`, `Basic ${KEY}`, KEY]) assert.equal((await put(env, table(), auth)).status, 401, String(auth));
  assert.equal(env.SUBS.puts.length, 0);
});

test('without the secret, or with a short one, the feature is off and nothing else changes', async () => {
  for (const [key, why] of [[undefined, /not set/], ['', /not set/], ['short', /shorter/]]) {
    const env = setup({ SPREAD_KEY: key });
    assert.equal((await put(env, table(), `Bearer ${key}`)).status, 501);
    assert.equal((await get(env)).status, 501);
    const h = await (await get(env, '/health', null)).json();
    assert.equal(h.ok, true);
    assert.match(h.learntSpread, why);
    assert.ok(!h.missing.includes('SPREAD_KEY')); // optional, so not "missing"
  }
});

test('/health says what it has, without the key or the routes', async () => {
  const env = setup();
  assert.match((await (await get(env, '/health', null)).json()).learntSpread, /nothing received yet/);
  await put(env);
  const text = await (await get(env, '/health', null)).text();
  assert.match(text, /made 2026-12-25 from 14 days/);
  assert.ok(!text.includes(KEY) && !text.includes('Y1'));
  env.SUBS.get = async () => { throw new Error('storage down'); };
  assert.equal((await get(env, '/health', null)).status, 200);
});

test('refuses anything that is not exactly the agreed table, and keeps the old one', async () => {
  const env = setup();
  await put(env);
  const cell = (c) => table({ cells: { 'exact|0-5': c } });
  const bad = {
    'not JSON': '{', 'a list': [], 'null': null, 'old version': table({ v: 2 }), 'no date': table({ made: undefined }), 'impossible date': table({ made: '2026-02-30' }),
    'no days': table({ days: 0 }), 'extra field': { ...table(), stops: ['x'] }, 'unknown cell': table({ cells: { 'guess|0-5': { n: 5, q } } }),
    '18 numbers': cell({ n: 80, q: q.slice(1) }), 'going down': cell({ n: 80, q: [...q].reverse() }), 'text in q': cell({ n: 80, q: q.map(String) }),
    'null in q': cell({ n: 80, q: [...q.slice(1), null] }), 'absurd minutes': cell({ n: 80, q: [...q.slice(1), 9999] }), 'half a bus': cell({ n: 1.5, q }),
    'extra in cell': cell({ n: 80, q, stop: 'x' }), 'odd route': table({ routes: { 'Y1 ': {} } }), 'no routes': table({ routes: undefined }),
    'too many routes': table({ routes: Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`R${i}`, {}])) }),
  };
  for (const [name, body] of Object.entries(bad)) assert.equal((await put(env, body === null ? 'null' : body)).status, 400, name);
  assert.equal(env.SUBS.puts.length, 1);
});

test('refuses a huge body, even one that does not say how big it is', async () => {
  const env = setup();
  assert.equal((await put(env, ' '.repeat(100_001))).status, 413);
  const stream = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(60_000)); } }); // never ends
  assert.equal((await put(env, table(), `Bearer ${KEY}`, { body: stream, duplex: 'half' })).status, 413);
  assert.equal(env.SUBS.puts.length, 0);
});
