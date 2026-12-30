/**
 * How many calls the app and this Worker make to other people's services each day, so we can see them coming close to a limit.
 *   GET  /usage   totals per day (UTC). Only totals are kept: nothing about who called, from where or for what.
 *   POST /count   { plan, trip, geocode, place }: calls phones made straight to the planner and the place finder,
 *                 which this Worker would otherwise never see.
 * Kept in a Durable Object (binding USAGE), because the free plan's 1,000 storage writes a day are needed for alerts.
 * Without the binding nothing is counted and everything else works as before. Counting must never hold up or break an answer.
 */
const KEEP_DAYS = 60;
const FROM_APP = ['plan', 'trip', 'geocode', 'place'];
const MAX_EACH = 1000; // in one report from one phone
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

/** One day per row, so that a report costs one write however many things it counts. */
export class UsageCounter {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, counts TEXT NOT NULL) WITHOUT ROWID');
  }
  async fetch(request) {
    if (request.method === 'POST') {
      const { day, counts } = await request.json();
      // No awaits from here on, so two reports can't overwrite each other.
      const had = this.sql.exec('SELECT counts FROM days WHERE day = ?', day).toArray()[0];
      const all = had ? JSON.parse(had.counts) : {};
      for (const [k, n] of Object.entries(counts)) all[k] = (all[k] || 0) + n;
      this.sql.exec('INSERT OR REPLACE INTO days (day, counts) VALUES (?, ?)', day, JSON.stringify(all));
      if (!had) this.sql.exec('DELETE FROM days WHERE day < ?', dayOf(Date.parse(day) - KEEP_DAYS * 86400e3));
      return new Response(null, { status: 204 });
    }
    const rows = this.sql.exec('SELECT day, counts FROM days ORDER BY day DESC').toArray();
    return Response.json(Object.fromEntries(rows.map((r) => [r.day, JSON.parse(r.counts)])));
  }
}

const counter = (env) => env.USAGE.get(env.USAGE.idFromName('all'));

/** Counts for one request or one run of the timer, sent together at the end. */
export function tally(env) {
  const counts = {};
  return {
    add(name, n = 1) { counts[name] = (counts[name] || 0) + n; },
    async save(now = Date.now()) {
      if (!env.USAGE || !Object.keys(counts).length) return;
      try {
        await counter(env).fetch('https://usage.invalid/', { method: 'POST', body: JSON.stringify({ day: dayOf(now), counts }) });
      } catch { /* a lost count is better than a lost answer */ }
    },
  };
}

export async function getUsage(env, json, cors) {
  if (!env.USAGE) return json({ error: 'counting is not set up on this worker' }, 501, cors);
  const days = await (await counter(env).fetch('https://usage.invalid/')).json();
  return json({ days, now: new Date().toISOString() }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

export async function countRoute(request, used, json, cors) {
  const text = await request.text();
  let body = null;
  if (text.length <= 500) try { body = JSON.parse(text); } catch { /* refused below */ }
  if (!body || typeof body !== 'object') return json({ error: 'bad JSON' }, 400, cors);
  for (const k of FROM_APP) if (Number.isInteger(body[k]) && body[k] > 0) used.add(k, Math.min(body[k], MAX_EACH));
  return new Response(null, { status: 204, headers: cors });
}
