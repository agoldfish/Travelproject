// The real app in Chromium, with a fake planner, buses, trains, Worker, clock and phone. Needs Playwright, which isn't
// a dependency of this repo: without it `available` is false and the tests that use it are skipped.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, T, at, iso } from './runs.mjs';

const require = createRequire(import.meta.url);
function playwright() {
  try { return require('playwright'); } catch { /* maybe installed globally */ }
  try { return require(path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), 'playwright')); } catch { return null; }
}
const pw = playwright();
let browser = null;
try { browser = await pw?.chromium.launch(); } catch { /* no browser installed */ }
export const available = !!browser;
export const closeAll = () => browser?.close();

const APP = 'https://app.test/'; // served from this repo, so that storage works as it does on a real site
const ROOT = new URL('../../', import.meta.url);
const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', webmanifest: 'application/json' };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A phone with the app on it. `world` is what's out there, and can change as the test goes on:
 *   { spread: (line) => /spread answer, runs: [Run], plan: (query) => itineraries, trains: (now) => /trains answer, plannerDown, busDown, workerDown }
 */
export async function openPhone(world, { start = T, pos = at(10), push = false, storage = {}, page: file = 'index.html' } = {}) {
  const ctx = await browser.newContext({ geolocation: { latitude: pos[0], longitude: pos[1], accuracy: 10 }, permissions: ['geolocation'], timezoneId: 'Europe/London', viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const sim = { now: start, plans: [], subs: [], spreads: [], counts: [], errors: [] };
  let page;
  await ctx.addInitScript(({ push, storage }) => {
    const first = { 'hometime.alerts': { on: true, min: 2, sound: false }, ...storage };
    for (const [k, v] of Object.entries(first)) if (!localStorage[k]) localStorage[k] = JSON.stringify(v);
    window.__notes = [];
    if (!push) return;
    const sub = { endpoint: 'https://web.push.apple.com/x', toJSON: () => ({ endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'a', auth: 'b' } }), unsubscribe: async () => true };
    const reg = { pushManager: { getSubscription: async () => sub, subscribe: async () => sub }, showNotification: async (title, o) => window.__notes.push({ title, ...o }) };
    Object.defineProperty(navigator, 'serviceWorker', { value: { getRegistration: async () => reg, register: async () => reg } });
    window.PushManager = function () {};
    window.Notification = { permission: 'granted' };
  }, { push, storage });
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, body: JSON.stringify(body) });
  await ctx.route(/^https:/, async (r) => {
    const u = new URL(r.request().url());
    if (u.href.startsWith(APP)) {
      const name = u.pathname.slice(1);
      return r.fulfill({ contentType: TYPES[name.split('.').pop()], body: fs.readFileSync(new URL(name, ROOT)) });
    }
    if (u.pathname.endsWith('/plan')) {
      const onward = u.searchParams.has('time');
      const q = { from: u.searchParams.get('fromPlace').split(',').map(Number), time: onward ? Date.parse(u.searchParams.get('time')) : sim.now, onward };
      sim.plans.push(q);
      return world.plannerDown ? r.abort() : json(r, { itineraries: world.plan(q), direct: [] });
    }
    if (u.pathname.endsWith('/trip')) return json(r, world.runs.find((x) => x.id === u.searchParams.get('tripId')).trip());
    if (u.pathname === '/vehicles') return world.busDown ? r.abort() : json(r, { vehicles: world.runs.filter((x) => !x.hidden).map((x) => x.vehicle(sim.now)) });
    if (u.pathname === '/trains') return world.trains ? json(r, { trains: world.trains(sim.now) }) : json(r, { error: 'not set up' }, 501);
    if (u.pathname === '/spread') {
      sim.spreads.push(u.searchParams.get('line'));
      return world.spread ? json(r, world.spread(u.searchParams.get('line'))) : json(r, { error: 'not set up' }, 501);
    }
    if (u.pathname === '/count') { sim.counts.push(JSON.parse(r.request().postData())); return r.fulfill({ status: 204 }); }
    if (u.pathname === '/push/subscribe') {
      if (world.workerDown) return json(r, { error: 'storage is full' }, 500);
      sim.subs.push(JSON.parse(r.request().postData()));
      return json(r, { ok: true });
    }
    if (u.host.includes('nominatim')) return json(r, { address: { road: 'Test Road' } });
    return r.abort();
  });
  const phone = {
    sim,
    /** Open the app, or, the second time, close it and open it again. */
    async open() {
      await page?.close();
      page = await ctx.newPage();
      page.on('pageerror', (e) => sim.errors.push(e.message));
      await page.clock.install({ time: new Date(sim.now) });
      await page.goto(`${APP}${file}?home=${HOME.lat},${HOME.lon}&proxy=https://proxy.test`);
      await pause(150);
      await phone.go(2000);
    },
    /** Let time pass, in 5-second steps so that replies arrive in between. */
    async go(ms) {
      for (let d = 0; d < ms; d += 5000) { const step = Math.min(5000, ms - d); sim.now += step; await page.clock.runFor(step); await pause(25); }
      await pause(100);
    },
    until: (t) => phone.go(t - sim.now),
    async move(p, accuracy = 10) { await ctx.setGeolocation({ latitude: p[0], longitude: p[1], accuracy }); await pause(100); },
    /** Sit on this bus for `ms`. */
    async ride(run, ms, step = 10e3) { for (let d = 0; d < ms; d += step) { await phone.move(at(run.pos(sim.now))); await phone.go(step); } },
    /** The top of the screen: label | ring | detail | home by. */
    hero: () => page.evaluate(() => ['heroLabel', 'heroBig', 'heroSub', 'homeBy'].map((i) => document.getElementById(i).textContent).join(' | ')),
    text: (s) => page.evaluate((s) => document.querySelector(s)?.innerText || '', s),
    banners: () => page.evaluate(() => [...document.querySelectorAll('.alert')].map((x) => x.innerText.replace(/\n/g, ' '))),
    notes: () => page.evaluate(() => window.__notes.map((n) => n.title)),
    js: (f) => page.evaluate(f),
    shot: (path) => page.screenshot({ path }),
    /** The buses and trains the Worker was last told to watch. */
    watching: () => sim.subs.at(-1)?.legs.map((l) => l.key.split('|')[0]),
    close: () => ctx.close(),
  };
  return phone;
}
