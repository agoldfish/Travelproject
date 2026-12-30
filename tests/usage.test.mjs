// Counting calls to other services: worker/src/usage.js, with Node's SQLite standing in for the Durable Object's.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker, { UsageCounter } from '../worker/src/index.js';
import { openPhone, closeAll, available } from './helpers/browser.mjs';
import { Run, T, MIN, journey } from './helpers/runs.mjs';

after(closeAll);
const ORIGIN = 'https://agoldfish.github.io';
const BUS = '/vehicles?line=Y1&bbox=51.40,51.60,-2.70,-2.40';
const today = () => new Date().toISOString().slice(0, 10);

function setup() {
  const db = new DatabaseSync(':memory:');
  const sql = { exec: (q, ...a) => { const s = db.prepare(q); const rows = /^SELECT/.test(q) ? s.all(...a) : (s.run(...a), []); return { toArray: () => rows }; } };
  const object = new UsageCounter({ storage: { sql } });
  const env = { BODS_API_KEY: 'k', ALLOWED_ORIGINS: ORIGIN, USAGE: { idFromName: (n) => n, get: () => ({ fetch: (u, o) => object.fetch(new Request(u, o)) }) } };
  const store = new Map();
  globalThis.caches = { default: { match: async (r) => store.get(r.url)?.clone(), put: async (r, res) => { store.set(r.url, res); } } };
  const ask = async (path, { origin = ORIGIN, ...o } = {}) => {
    const waits = [];
    const r = await worker.fetch(new Request(`https://w.example${path}`, { headers: origin ? { Origin: origin } : {}, ...o }), env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    return r;
  };
  return { env, ask, object, days: async () => (await (await ask('/usage', { origin: null })).json()).days };
}

test('counts each call to BODS, but not answers it already had', async () => {
  const { ask, days } = setup();
  globalThis.fetch = async () => new Response('<Siri/>');
  await ask(BUS); await ask(BUS);
  const d = (await days())[today()];
  assert.equal(d.bods, 1);
  assert.equal(d.worker, 2);
});

test('a retry counts as a second call', async () => {
  const { ask, days } = setup();
  let n = 0;
  globalThis.fetch = async () => (n++ ? new Response('<Siri/>') : new Response('', { status: 503 }));
  await ask(BUS);
  assert.equal((await days())[today()].bods, 2);
});

test('adds up what phones report, and ignores anything odd', async () => {
  const { ask, days } = setup();
  const post = (body, o) => ask('/count', { method: 'POST', body, ...o });
  assert.equal((await post('{"plan":10,"trip":3}')).status, 204);
  await post('{"plan":5,"bods":999,"geocode":-4,"place":1.5}');
  await post('{"plan":99999999}');
  assert.equal((await post('nonsense')).status, 400);
  assert.equal((await post('null')).status, 400);
  assert.equal((await post('{"plan":7}', { origin: 'https://evil.example' })).status, 403);
  const d = (await days())[today()];
  assert.equal(d.plan, 1015);
  assert.equal(d.trip, 3);
  assert.deepEqual([d.bods, d.geocode, d.place], [undefined, undefined, undefined]);
});

test('old days are dropped', async () => {
  const { object } = setup();
  const add = (day) => object.fetch(new Request('https://u.invalid/', { method: 'POST', body: JSON.stringify({ day, counts: { plan: 1 } }) }));
  await add('2026-01-01'); await add('2026-12-01'); await add('2026-12-30');
  const kept = await (await object.fetch(new Request('https://u.invalid/'))).json();
  assert.deepEqual(Object.keys(kept), ['2026-12-30', '2026-12-01']);
});

test('buses still work when counting fails or is not set up', async () => {
  const { ask, env } = setup();
  globalThis.fetch = async () => new Response('<Siri/>');
  env.USAGE.get = () => ({ fetch: async () => { throw new Error('over the limit'); } });
  assert.equal((await ask(BUS)).status, 200);
  delete env.USAGE;
  assert.equal((await ask(BUS)).status, 200);
  assert.equal((await ask('/usage')).status, 501);
});

test('the app reports its own calls, numbers only', { skip: !available && 'Playwright is not installed' }, async () => {
  const run = new Run('A', T);
  const p = await openPhone({ runs: [run], plan: () => [journey(run.leg(10, 20))] });
  try {
    await p.open();
    await p.go(11 * MIN);
    const sum = (k) => p.sim.counts.reduce((n, c) => n + (c[k] || 0), 0);
    assert.ok(p.sim.counts.length >= 2);
    for (const c of p.sim.counts) for (const [k, v] of Object.entries(c)) assert.ok(['plan', 'trip', 'geocode', 'place'].includes(k) && Number.isInteger(v), k);
    // Everything up to the last report, and nothing twice: at most a minute or two of calls is still to come.
    assert.ok(sum('plan') <= p.sim.plans.length && sum('plan') >= p.sim.plans.length - 6, `${sum('plan')} of ${p.sim.plans.length}`);
    assert.ok(sum('trip') >= 1);
    assert.deepEqual(p.sim.errors, []);
  } finally { await p.close(); }
});
