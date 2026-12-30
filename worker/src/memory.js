/**
 * What the timer has already alerted about, kept where the next run is sure to see it.
 *
 * KV can hand back a copy a minute or more old, and the timer runs every minute, perhaps in another place each time. So a
 * run could miss what the one before had just sent, and send it again. A Durable Object has one copy: a read
 * always gives the last save. It also refuses a save from a run that started from an older copy, so two runs at once can't
 * both send the same thing.
 *
 * A plain class with fetch(), rather than Cloudflare's base class, so the tests can load this file in Node.
 */
export class AlertMemory {
  constructor(ctx) { this.storage = ctx.storage; }
  async fetch(request) {
    if (request.method === 'GET') return Response.json((await this.storage.get('doc')) || { v: 0, state: null });
    const { v, state } = await request.json();
    // Nothing else can run between this read and the write: Cloudflare holds other requests back while storage is busy.
    if (((await this.storage.get('doc'))?.v || 0) !== v) return new Response('changed by another run', { status: 409 });
    await this.storage.put('doc', { v: v + 1, state });
    return new Response('saved');
  }
}

const KV_KEY = 'alert-state'; // where it was kept before, still used without the ALERT_MEMORY binding

/** { state, save }. `save` answers false if another run got there first, and throws if the memory can't be saved. */
export async function openMemory(env) {
  const old = async () => (await env.SUBS.get(KV_KEY, 'json')) || {};
  if (!env.ALERT_MEMORY) {
    const state = await old();
    return { state, save: async () => { await env.SUBS.put(KV_KEY, JSON.stringify(state)); return true; } };
  }
  const box = env.ALERT_MEMORY.get(env.ALERT_MEMORY.idFromName('alerts'));
  const r = await box.fetch('https://memory/');
  if (!r.ok) throw new Error(`alert memory: ${r.status}`);
  let { v, state } = await r.json();
  state ||= await old(); // the first run after moving from KV
  return {
    state,
    save: async () => {
      const w = await box.fetch('https://memory/', { method: 'PUT', body: JSON.stringify({ v, state }) });
      if (w.status === 409) return false;
      if (!w.ok) throw new Error(`alert memory: ${w.status}`);
      v++;
      return true;
    },
  };
}
