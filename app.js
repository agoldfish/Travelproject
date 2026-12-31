/* Home Time — live bus & train journeys from wherever you are to home.
   Home is set inside the app and saved only on this device (never in the code). */
(() => {
  'use strict';

  const API = 'https://api.transitous.org/api/v1';
  // Another version of the app (e.g. alex/) sets window.HOME_EDITION before this file loads:
  // { id, centre: { lat, lon }, learnt: false }. Each keeps its own settings, as all versions share one site's storage.
  const EDITION = window.HOME_EDITION || {};
  const CENTRE = EDITION.centre || { lat: 51.4545, lon: -2.5879 }; // where to search first until home is set (Bristol)
  const KEYS = EDITION.id ? `hometime-${EDITION.id}` : 'hometime';
  const REFRESH_MS = 60_000;
  const LIVE_MS = 20_000;
  const COUNT_MS = 5 * 60_000;
  // Your Cloudflare Worker address (see worker/README.md), e.g. 'https://hometime-bods.you.workers.dev'.
  // Leave empty to turn live bus tracking off. Opening the app once with ?proxy=URL also works.
  const BODS_PROXY = 'https://travelproject.fpgwyz676j.workers.dev';
  const PROXY_KEY = `${KEYS}.proxy`;
  const ALERT_PREF_KEY = `${KEYS}.alerts`;
  const ALERTED_KEY = `${KEYS}.alerted`;
  const WATCH_KEY = `${KEYS}.watch`;
  const PUSH_SYNC_KEY = `${KEYS}.pushSync`;
  const RIDE_KEY = `${KEYS}.riding`;
  const SPREAD_CACHE_KEY = `${KEYS}.spread`;
  const STORE_KEY = `${KEYS}.from`;
  const HOME_KEY = `${KEYS}.home`;

  const RAIL = new Set(['RAIL', 'REGIONAL_RAIL', 'REGIONAL_FAST_RAIL', 'LONG_DISTANCE', 'HIGHSPEED_RAIL', 'NIGHT_RAIL', 'SUBURBAN', 'METRO', 'SUBWAY']);
  const MODE = {
    WALK: { e: '🚶', c: 'var(--walk)', label: 'Walk' },
    BIKE: { e: '🚲', c: '#2f9e44', label: 'Cycle' },
    BUS: { e: '🚌', c: 'var(--bus)', label: 'Bus' },
    COACH: { e: '🚍', c: '#7048e8', label: 'Coach' },
    TRAM: { e: '🚊', c: '#1c7ed6', label: 'Tram' },
    FERRY: { e: '⛴️', c: '#1098ad', label: 'Ferry' },
    RAIL: { e: '🚆', c: 'var(--train)', label: 'Train' },
  };
  const modeInfo = (m) => MODE[m] || (RAIL.has(m) ? MODE.RAIL : MODE.BUS);
  const isRail = (m) => RAIL.has(m);
  const isTransit = (m) => m !== 'WALK' && m !== 'BIKE' && m !== 'CAR';

  const $ = (id) => document.getElementById(id);
  const TIMELINE = !document.body.classList.contains('compact'); // the full view: bus strip, step-by-step card, one-line rows
  const state = {
    from: null,          // {lat, lon, name, source}
    all: [],             // merged itineraries
    filter: 'all',
    selected: 0,
    pick: null,          // full view: the journey you tapped open, if any
    editing: 'from',   // which place the search box is setting
    lastFetch: 0,
    loading: false,
    slower: [],          // journeys left out of the list: a later one gets you home sooner
    live: new Map(),     // "tripId|stopId" → live bus status
    ride: new Map(),     // same key → live status up to where you get off, for the bus you're on
  };
  let proxyUrl = BODS_PROXY;
  try { proxyUrl = localStorage.getItem(PROXY_KEY) || BODS_PROXY; } catch { /* ignore */ }

  /* ---------------- helpers ---------------- */
  const store = {
    get() { try { return JSON.parse(localStorage.getItem(STORE_KEY)); } catch { return null; } },
    set(v) { try { v ? localStorage.setItem(STORE_KEY, JSON.stringify(v)) : localStorage.removeItem(STORE_KEY); } catch { /* ignore */ } },
  };
  function loadHome() {
    try { const h = JSON.parse(localStorage.getItem(HOME_KEY)); return h && isFinite(h.lat) && isFinite(h.lon) ? h : null; } catch { return null; }
  }
  function saveHome(h) {
    HOME = h;
    try { localStorage.setItem(HOME_KEY, JSON.stringify(h)); } catch { /* ignore */ }
    $('homeName').textContent = h.name; setHomeBtn();
    state.all = []; state.lastFetch = 0;
    if (state.from) refresh(true); else startFromGps();
  }
  let HOME = loadHome();
  // Near home counts as home, except while you're still on the bus that goes past it (until it reaches your stop).
  const atHome = () => {
    if (!(HOME && state.from && distM(state.from, HOME) < 250)) return false;
    const r = typeof riding === 'function' ? riding() : null;
    const lastRide = r && [...r.legs].reverse().find((l) => isTransit(l.mode));
    return !(lastRide && Date.now() < +new Date(lastRide.to.scheduledArrival || lastRide.endTime) + Math.max(0, lateMs(lastRide) || 0) + 60e3);
  };

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ukTime = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }); // slow to create, so made once
  const fmtTime = (d) => ukTime.format(d);
  const minsUntil = (d) => (d - Date.now()) / 60000;
  const fmtDur = (sec) => {
    const m = Math.round(sec / 60);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}`;
  };
  const distM = (a, b) => {
    const R = 6371e3, toR = Math.PI / 180;
    const dLat = (b.lat - a.lat) * toR, dLon = (b.lon - a.lon) * toR;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  };
  const light = (hex) => [16, 8, 0].reduce((sum, sh, i) => {
    const v = ((parseInt(hex, 16) >> sh) & 255) / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  }, 0);
  /** How far apart two colours are, 1 to 21. Small text needs 4.5 to be readable. */
  const contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
  const textOn = (hex) => (contrast(hex, 'ffffff') >= 4.5 || contrast(hex, 'ffffff') > contrast(hex, '23233f') ? '#fff' : '#23233f');
  const legColor = (leg) => (leg.routeColor && /^[0-9a-f]{6}$/i.test(leg.routeColor) ? `#${leg.routeColor}` : modeInfo(leg.mode).c);
  const legText = (leg) => (leg.routeColor && /^[0-9a-f]{6}$/i.test(leg.routeColor) ? (/^[0-9a-f]{6}$/i.test(leg.routeTextColor) && contrast(leg.routeTextColor, leg.routeColor) >= 4.5 ? `#${leg.routeTextColor}` : textOn(leg.routeColor)) : '#fff');
  const legName = (leg) => {
    if (isRail(leg.mode)) return leg.routeShortName && leg.routeShortName.length <= 4 ? leg.routeShortName : (leg.agencyName || 'Train');
    return leg.routeShortName || leg.displayName || modeInfo(leg.mode).label;
  };

  const decodePolyline = HomeLive.decodePolyline;

  async function getJSON(url, signal, timeoutMs = 0) {
    // A request that hangs (weak signal, phone waking up) would otherwise stall live updates forever.
    if (timeoutMs && AbortSignal.timeout) signal = signal && AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : signal || AbortSignal.timeout(timeoutMs);
    countCall(url);
    const r = await fetch(url, { signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }

  /* How many calls go straight to the planner and the place finder, whose free services ask apps to go easy. Only the
   * numbers are sent to the Worker, which adds up everyone's (see worker/src/usage.js): no places, no phone, no name. */
  let calls = {};
  function countCall(url) {
    const kind = url.startsWith(`${API}/`) ? /^\w+/.exec(url.slice(API.length + 1))?.[0] : url.startsWith('https://nominatim.') ? 'place' : null;
    if (kind) calls[kind] = (calls[kind] || 0) + 1;
  }
  function sendCalls() {
    if (!proxyUrl || !Object.keys(calls).length) return;
    // As plain text it needs no permission check first, and a beacon still goes if the app is being closed.
    try { if (navigator.sendBeacon?.(`${proxyBase()}/count`, JSON.stringify(calls))) calls = {}; } catch { /* try again next time */ }
  }

  /* ---------------- location ---------------- */
  function locate() {
    return new Promise((resolve, reject) => {
      if (!('geolocation' in navigator)) return reject(new Error('No GPS on this device'));
      navigator.geolocation.getCurrentPosition(
        (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy, name: 'your location', source: 'gps' }),
        (e) => reject(new Error(e.code === 1 ? 'Location permission denied' : 'Could not get your location')),
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }
      );
    });
  }

  async function nameFor(p) {
    try {
      const d = await getJSON(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=17&lat=${p.lat}&lon=${p.lon}`);
      const a = d.address || {};
      const parts = [a.road || a.pedestrian || a.amenity, a.suburb || a.village || a.town || a.city].filter(Boolean);
      return parts.length ? `near ${parts.join(', ')}` : 'your location';
    } catch { return 'your location'; }
  }

  let watchId = null;
  let plannedFrom = null; // where the current journey plans start
  /** Follow the phone's position so the app notices when you reach your stop. */
  function watchGps() {
    if (watchId != null || !('geolocation' in navigator)) return;
    watchId = navigator.geolocation.watchPosition((pos) => {
      if (!state.from || state.from.source === 'manual') return;
      state.from.source = 'gps'; // a Shortcut's starting point becomes live once the phone's own position arrives
      state.from.lat = pos.coords.latitude;
      state.from.lon = pos.coords.longitude;
      state.from.accuracy = pos.coords.accuracy;
      state.from.at = Date.now();
      moveMe();
      // On a bus or train you're 300 m further on in no time: once a minute is enough to plan again.
      if (plannedFrom && distM(state.from, plannedFrom) > 300 && !(onBus() && Date.now() - state.lastFetch < REFRESH_MS)) {
        const f = state.from;
        nameFor(f).then((n) => { if (state.from === f) { f.name = n; $('fromName').textContent = n; } });
        refresh(true);
      }
      tick();
    }, () => {}, { enableHighAccuracy: true, maximumAge: 10000 });
  }

  async function startFromGps() {
    setHero('Finding you…', '…', 'Allow location for live trips');
    try {
      const p = await locate();
      setFrom(p);
      watchGps();
      nameFor(p).then((n) => { if (state.from === p) { p.name = n; $('fromName').textContent = n; } });
    } catch (e) {
      // Often just the phone waking up: where you were a moment ago beats a place you once typed.
      if (state.from && state.from.source !== 'manual') { watchGps(); refresh(true); return; }
      const saved = store.get();
      if (saved) { setFrom(saved); status(`${e.message} — using ${saved.name}`); }
      else if (!HOME) { promptForHome(); status(e.message + '. Search for home below.', true); }
      else { openFromForm('from'); setHero('Where are you?', '?', 'Type a place below'); status(e.message + '. Type where you are instead.', true); }
    }
  }

  function setFrom(p) {
    state.from = p;
    $('fromName').textContent = p.name;
    if (p.source === 'manual') store.set(p);
    refresh(true);
  }

  /* ---------------- search box ---------------- */
  function openFromForm(mode = 'from') {
    state.editing = mode;
    openSettings(true);
    $('fromForm').hidden = false;
    $('fromInput').placeholder = mode === 'home' ? 'Home address or postcode' : 'Type a place, stop or postcode';
    $('useGps').textContent = mode === 'home' ? "I'm at home now" : 'Use my location';
    $('fromInput').focus();
  }
  function setHomeBtn() {
    $('changeHome').textContent = 'Change';
    $('changeHome').setAttribute('aria-label', 'Change home');
  }
  function openSettings(open) {
    if (!$('setPanel')) return;
    $('setPanel').hidden = !open;
    $('setBtn').textContent = open ? 'Done' : 'Options';
    $('setBtn').setAttribute('aria-expanded', String(open));
  }
  let suggestTimer, suggestCtl;
  function onSuggestInput() {
    clearTimeout(suggestTimer);
    const q = $('fromInput').value.trim();
    if (q.length < 3) { $('suggestions').innerHTML = ''; return; }
    suggestTimer = setTimeout(async () => {
      suggestCtl?.abort(); suggestCtl = new AbortController();
      try {
        const list = await getJSON(`${API}/geocode?text=${encodeURIComponent(q)}&place=${(HOME || state.from || CENTRE).lat},${(HOME || state.from || CENTRE).lon}&placeBias=4`, suggestCtl.signal);
        const gb = list.filter((x) => x.country === 'GB' || !x.country).slice(0, 6);
        $('suggestions').innerHTML = gb.map((x, i) => {
          const area = (x.areas || []).filter((a) => a.adminLevel >= 6 && a.adminLevel <= 10).map((a) => a.name).slice(0, 2).join(', ');
          const kind = x.type === 'STOP' ? ((x.modes || []).some(isRail) ? 'Station' : 'Stop') : '';
          return `<li data-i="${i}"><button type="button">${esc(x.name)}<small>${[kind, area].filter(Boolean).map(esc).join(' · ')}</small></button></li>`;
        }).join('');
        $('suggestions').querySelectorAll('li').forEach((li) => li.addEventListener('click', () => {
          const x = gb[+li.dataset.i];
          pickPlace({ lat: x.lat, lon: x.lon, name: x.name, source: 'manual' });
        }));
      } catch (e) { if (e.name !== 'AbortError') $('suggestions').innerHTML = ''; }
    }, 280);
  }
  function pickPlace(p) {
    $('suggestions').innerHTML = '';
    $('fromInput').value = '';
    $('fromForm').hidden = true;
    openSettings(false);
    if (state.editing === 'home') saveHome({ lat: p.lat, lon: p.lon, name: p.name });
    else setFrom(p);
  }

  /* ---------------- fetching ---------------- */
  let fetchCtl;
  async function refresh(force = false) {
    if (!state.from) return;
    if (!HOME) { promptForHome(); return; }
    if (!force && Date.now() - state.lastFetch < 20_000) return;
    fetchCtl?.abort(); fetchCtl = new AbortController();
    const signal = fetchCtl.signal;
    state.loading = true; $('refreshBtn').classList.add('spin');

    if (atHome()) {
      state.loading = false; $('refreshBtn').classList.remove('spin');
      state.all = []; render(); return;
    }
    if (!state.all.length) $('journeys').innerHTML = '<li class="skeleton"></li><li class="skeleton"></li>';

    plannedFrom = { lat: state.from.lat, lon: state.from.lon };
    const base = `${API}/plan?fromPlace=${state.from.lat},${state.from.lon}&toPlace=${HOME.lat},${HOME.lon}&numItineraries=6&maxPreTransitTime=1500&maxPostTransitTime=1500`;
    try {
      const [any, bus] = await Promise.allSettled([
        getJSON(base, signal, 20000), // one stuck request mustn't hold up the other
        getJSON(`${base}&transitModes=BUS,COACH`, signal, 20000),
      ]);
      if (signal.aborted) return;
      if (any.status === 'rejected' && bus.status === 'rejected') throw any.reason;
      const its = [];
      const direct = [];
      for (const r of [any, bus]) {
        if (r.status !== 'fulfilled') continue;
        its.push(...(r.value.itineraries || []));
        direct.push(...(r.value.direct || []));
      }
      state.all = dedupe([...its, ...stillComing(its)]);
      state.direct = direct[0] || null;
      state.lastFetch = Date.now();
      const kept = new Set(state.all.map(itKey));
      for (const k of steady.keys()) if (!kept.has(k)) steady.delete(k);
      status('');
      $('updated').textContent = `Updated ${fmtTime(new Date())}`;
      render();
    } catch (e) {
      if (e.name === 'AbortError') return;
      status(navigator.onLine ? `Couldn't reach the journey planner (${e.message}). Retrying soon…` : 'You are offline', true);
      if (!state.all.length) {
        $('journeys').innerHTML = '';
        // Don't leave the ring saying "Finding you…": we found you, the planner is what failed.
        setHero('No connection', '–', navigator.onLine ? 'Journey planner not answering' : 'You are offline');
        $('homeBy').innerHTML = '';
      }
    } finally {
      if (!signal.aborted) { state.loading = false; $('refreshBtn').classList.remove('spin'); }
    }
  }

  /**
   * The planner goes by the timetable, so it drops a late bus once its planned time has passed. These are the journeys
   * it left out whose first bus is live, still on its way, and one you can get to in time.
   */
  function stillComing(its) {
    const now = Date.now(), offered = new Set(its.map(itKey));
    return state.all.filter((it) => {
      const b = firstBus(it), ls = b && state.live.get(liveKey(b));
      if (ls?.state !== 'coming' || ls.guess || offered.has(itKey(it))) return false;
      // An old position can't show that the bus has gone by, so go by when it should have.
      if (ls.stale && ls.sched + ls.delayMin * 60e3 < now - 60e3) return false;
      const m = distM(state.from, { lat: b.from.lat, lon: b.from.lon });
      return m <= 150 || m / 1.2 <= (ls.eta - now) / 1000 + 60;
    });
  }

  function dedupe(its) {
    const seen = new Map();
    for (const it of its) {
      const key = it.legs.filter((l) => isTransit(l.mode)).map((l) => `${l.tripId}|${l.from.stopId}`).join('>') || `walk${it.startTime}`;
      if (!seen.has(key)) seen.set(key, it);
    }
    const list = [...seen.values()];
    // drop journeys that leave earlier AND arrive later than another (strictly worse), unless that one is cancelled
    const keep = list.filter((a) => !list.some((b) => b !== a && !b.legs.some(isOff) && new Date(b.startTime) >= new Date(a.startTime) && new Date(b.endTime) < new Date(a.endTime) && sameKind(a, b)));
    state.slower = list.filter((a) => !keep.includes(a));
    return keep.sort((a, b) => new Date(a.startTime) - new Date(b.startTime));
  }
  const hasRail = (it) => it.legs.some((l) => isRail(l.mode));
  const sameKind = (a, b) => hasRail(a) === hasRail(b);

  const inFilter = (it) => state.filter === 'all' || hasRail(it) === (state.filter === 'train');
  function visible() {
    const now = Date.now() - 60_000;
    return state.all
      .filter((it) => +new Date(it.endTime) + Math.max(0, shiftOf(it)) > now)
      .filter(inFilter)
      .filter(worthIt)
      .slice(0, 6);
  }

  /*
   * The owner would rather wait a few minutes than change more often. So a journey is left out when one with fewer
   * changes, that you can still catch, gets you home less than CHANGE_WORTH_MS later for each change saved. That one
   * may also leave earlier, by up to as much. Goes by live times, with some slack so journeys don't come and go.
   */
  const CHANGE_WORTH_MS = 10 * 60e3, CHANGE_SLACK_MS = 2 * 60e3;
  const changesIn = (it) => it.transfers ?? Math.max(0, it.legs.filter((l) => isTransit(l.mode)).length - 1);
  const fiddly = new Set(); // itKeys being left out
  function worthIt(it, _, list) {
    const key = itKey(it), end = outlook(it).end, now = Date.now(), n = changesIn(it);
    // Never the one you're on, tapped open or asked to be told about.
    const mine = key === state.pick || watched.has(key) || (ridingNow && itKey(ridingNow.it) === key);
    const out = n > 0 && !mine && !!end && list.some((b) => {
      const saved = n - changesIn(b);
      if (saved <= 0 || busGone(b) || plainLeave(b) < now - 60e3) return false;
      const o = outlook(b), most = saved * CHANGE_WORTH_MS + (fiddly.has(key) ? CHANGE_SLACK_MS : 0);
      return !!o.end && !o.missed && o.end - end < most && plainLeave(it) - plainLeave(b) < most;
    });
    if (out) fiddly.add(key); else fiddly.delete(key);
    return !out;
  }
  /** The journeys left out: their buses are still followed, in case you get on one. */
  const leftOut = () => state.all.filter((it) => fiddly.has(itKey(it)) && inFilter(it) && +new Date(it.endTime) > Date.now());

  /** The journeys on screen: the one you're on (if any), then the ones you could take. */
  function listed() {
    const ride = TIMELINE && !atHome() ? onBus() : null;
    let list = visible();
    if (TIMELINE) {
      // Leave out buses and trains that have already gone from your stop.
      const still = list.filter((it) => { const l = it.legs.find((x) => isTransit(x.mode)); return !l || l.cancelled || arrivalAt(l).t > Date.now() - 2 * 60e3; });
      if (still.length) list = still;
    }
    return ride ? [ride.it, ...list.filter((it) => itKey(it) !== itKey(ride.it))] : list;
  }

  /** Which card to open: the one you tapped, else the journey the top of the screen is about. */
  function openIndex(list) {
    const at = (key) => list.findIndex((it) => itKey(it) === key);
    if (state.pick && at(state.pick) >= 0) return at(state.pick);
    if (rideKey) return 0;
    const here = departuresHere(list);
    return Math.max(0, at(itKey(here.length ? stopAdvice(list, here).main.it : nextJourney(list))));
  }

  /* ---------------- rendering ---------------- */
  function status(msg, err = false) {
    const s = $('status'); s.textContent = msg; s.classList.toggle('err', !!err);
  }

  /** One short line under the leave time (why then), or at the stop (which bus). */
  function setWhy(text) {
    const el = $('heroWhy');
    if (el && el.textContent !== text) { el.textContent = text; el.hidden = !text; }
  }

  function setHero(label, big, sub, frac = 0, urgent = false, atStop = false) {
    $('hero').classList.toggle('at-stop', atStop);
    $('heroLabel').textContent = label;
    $('heroBig').innerHTML = big;
    // A clock time ("18:45") is wider than a countdown, so it gets a smaller size to fit the ring.
    $('heroBig').classList.toggle('clock', /^\d{2}:\d{2}$/.test($('heroBig').textContent));
    $('heroSub').textContent = sub || ' ';
    setWhy('');
    $('ringFg').style.strokeDashoffset = String(326.7 * (1 - Math.max(0, Math.min(1, frac))));
    $('hero').classList.toggle('urgent', urgent);
  }

  function delayInfo(place, kind) {
    const act = place[kind], sch = place['scheduled' + kind[0].toUpperCase() + kind.slice(1)];
    if (!act || !sch) return null;
    return Math.round((new Date(act) - new Date(sch)) / 60000);
  }

  let rideKey = '';
  let shown = []; // the journeys on the cards, in order
  function render() {
    const list = listed();
    const ol = $('journeys');
    rideKey = TIMELINE && !atHome() && onBus() ? itKey(list[0]) : '';

    if (atHome()) {
      setHero("You're home", 'Home', 'Kettle on?', 1);
      $('homeBy').innerHTML = '';
      ol.innerHTML = '<li class="empty"><div class="big">🎉</div><b>Welcome home!</b></li>';
      drawMap(null); return;
    }

    if (!list.length && TIMELINE && state.lastFetch && state.direct) {
      ol.innerHTML = '<li class="empty"><b>Close enough to walk</b></li>'; // tickView shows how long it takes
      drawMap(state.direct); tick(); return;
    }
    if (!list.length) {
      ol.innerHTML = state.all.length || state.lastFetch
        ? `<li class="empty"><div class="big">🦗</div><b>No ${state.filter === 'train' ? 'train ' : state.filter === 'bus' ? 'bus ' : ''}journeys found right now.</b><br>${state.filter !== 'all' ? 'Try the ✨ Best tab.' : 'Services may have finished for the night — try a taxi 🚕'}</li>`
        : '';
      if (state.lastFetch) setHero('No trips', '–', 'Nothing running soon');
      $('homeBy').innerHTML = '';
      drawMap(null); return;
    }

    if (TIMELINE) state.selected = openIndex(list);
    if (state.selected >= list.length) state.selected = 0;
    shown = list;
    ol.innerHTML = TIMELINE
      ? list.map((it, i) => (i === 1 ? `<li class="later">${rideKey ? 'Other ways home' : 'Later'}</li>` : '') + (i === state.selected ? stepCardHTML(it) : rowHTML(it))).join('')
      : list.map(cardHTML).join('');
    ol.querySelectorAll('.card').forEach((el, i) => {
      el.style.animationDelay = `${i * 60}ms`;
      el.addEventListener('click', () => {
        if (!TIMELINE) { state.selected = i; markSelected(); drawMap(list[i]); return; }
        if (state.selected === i) return;
        state.pick = itKey(list[i]); render();
        document.querySelector('.card.selected .js-leave')?.focus({ preventScroll: true }); // VoiceOver carries on from the card you opened
      });
      el.querySelector('.bell')?.addEventListener('click', (e) => { e.stopPropagation(); toggleWatch(list[i]); });
    });
    markSelected();
    drawMap(list[state.selected]);
    updateLiveUI();
    updateBells();
    checkAlerts();
    tick();
    learnSpreads();
    findConnections().then(tickView);
    trackLive();
    trackTrains();
  }

  function markSelected() {
    document.querySelectorAll('.card').forEach((el, i) => { el.classList.toggle('selected', i === state.selected); el.querySelector('.pick')?.setAttribute('aria-expanded', String(i === state.selected)); });
  }

  function cardHTML(it) {
    const start = new Date(it.startTime), end = new Date(it.endTime);
    const total = (end - start) / 1000;
    const live = it.legs.some((l) => l.realTime);
    const cancelled = it.legs.some((l) => l.cancelled);

    const ribbon = it.legs.map((l) => {
      const w = Math.max(4, (l.duration / total) * 100);
      const m = modeInfo(l.mode);
      if (!isTransit(l.mode)) return `<div class="seg walk" style="flex:${w}" title="${m.label} ${fmtDur(l.duration)}"></div>`;
      return `<div class="seg" data-mode="${isRail(l.mode) ? 'train' : 'bus'}" style="flex:${w};background:${legColor(l)};color:${legText(l)}" title="${esc(legName(l))}">${w > 10 ? esc(legName(l)) : ''}</div>`;
    }).join('');

    const legs = it.legs.filter((l) => isTransit(l.mode) || l.duration > 180).map((l) => {
      const m = modeInfo(l.mode);
      const dep = new Date(l.startTime);
      if (!isTransit(l.mode)) {
        const dist = l.distance ? ` · ${(l.distance / 1000).toFixed(1)} km` : '';
        return `<li class="leg walk"><span class="what">Walk ${fmtDur(l.duration)}<span class="muted">${dist}</span> to ${esc(l.to.name === 'END' ? 'home' : l.to.name)}</span><span class="when${l === it.legs[0] ? ' js-start' : ''}">${fmtTime(dep)}</span></li>`;
      }
      const d = delayInfo(l.from, 'departure');
      let tag;
      if (l.cancelled) tag = '<small class="late cancel-tag">Cancelled</small>';
      else if (l.realTime && d != null) tag = d > 0 ? `<small class="late">+${d} min late</small>` : d < 0 ? `<small class="ontime">${-d} min early</small>` : '<small class="ontime">On time</small>';
      else tag = '<small style="color:var(--muted)">timetable</small>';
      if (proxyUrl && isBusLeg(l) && !l.cancelled) tag = ''; // the live line underneath says it
      const track = l.from.track ? `<span class="js-plat"> · plat ${esc(l.from.track)}</span>` : '';
      const liveLine = proxyUrl && isBusLeg(l) ? `<span class="live-line" data-key="${esc(liveKey(l))}">looking for this bus…</span>` : isTrain(l) ? `<span class="live-line train" data-rail="${esc(liveKey(l))}"></span>` : '';
      return `<li class="leg">
        <span class="badge" data-mode="${isRail(l.mode) ? 'train' : 'bus'}" style="background:${legColor(l)};color:${legText(l)}">${esc(legName(l))}</span>
        <span class="what"><b>${esc(l.from.name)}</b>${track}<small>→ ${esc(l.headsign || l.to.name)} · off at ${esc(l.to.name)}</small>${liveLine}</span>
        <span class="when ${l.cancelled ? 'cancel' : ''}">${fmtTime(dep)}${tag}</span>
      </li>`;
    }).join('');

    const fb = firstBus(it);
    return `<li class="card" data-key="${esc(itKey(it))}" data-bus="${fb ? esc(liveKey(fb)) : ''}">
      <div class="card-top">
        <div class="leave"><button class="pick js-leave">${leaveText(start)}</button><small><span class="js-start">${fmtTime(start)}</span> · <span class="js-dur">${fmtDur(total)}</span> · ${it.transfers ? `${it.transfers} change${it.transfers === 1 ? '' : 's'}` : 'direct'}</small></div>
        <div class="arrive"><small>Home by</small><span class="t"><span class="chip js-chip" role="img" title="${cancelled ? 'disrupted' : live ? 'live times' : 'timetable times'}"><span class="dot ${live ? 'live' : 'sched'}"></span></span><span class="js-home">${fmtTime(end)}</span></span></div>
        <button class="bell" data-watch="${esc(itKey(it))}" aria-label="Alert me about this journey"><svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M12 22a2.4 2.4 0 0 0 2.4-2.4H9.6A2.4 2.4 0 0 0 12 22Zm7.2-6V11a7.2 7.2 0 0 0-5.4-7V3.2a1.8 1.8 0 1 0-3.6 0V4a7.2 7.2 0 0 0-5.4 7v5L3 17.8v1h18v-1L19.2 16Z"/></svg></button>
      </div>
      <div class="ribbon">${ribbon}<div class="progress-dot" hidden></div></div>
      <div class="missed js-missed" hidden></div>
      <ul class="legs">${legs}</ul>
    </li>`;
  }

  /* ---- full view: the selected journey step by step, the others as one line each ---- */
  const cardAttrs = (it) => { const fb = firstBus(it); return `data-bus="${fb ? esc(liveKey(fb)) : ''}"`; };
  const homeByHTML = (it) => {
    const live = it.legs.some((l) => l.realTime);
    return `<div class="arrive"><small class="js-by">Home by</small><span class="t"><span class="chip js-chip" role="img" title="${it.legs.some((l) => l.cancelled) ? 'disrupted' : live ? 'live times' : 'timetable times'}"><span class="dot ${live ? 'live' : 'sched'}"></span></span><span class="js-home">${fmtTime(new Date(it.endTime))}</span></span><small class="js-or" hidden></small></div>`;
  };
  const badgeHTML = (l) => `<span class="badge" style="background:${legColor(l)};color:${legText(l)}">${esc(legName(l))}</span>`;
  const BELL = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M12 22a2.4 2.4 0 0 0 2.4-2.4H9.6A2.4 2.4 0 0 0 12 22Zm7.2-6V11a7.2 7.2 0 0 0-5.4-7V3.2a1.8 1.8 0 1 0-3.6 0V4a7.2 7.2 0 0 0-5.4 7v5L3 17.8v1h18v-1L19.2 16Z"/></svg>';

  function stepCardHTML(it) {
    return `<li class="card" ${cardAttrs(it)}>
      <div class="card-top"><div class="leave"><span class="js-leave" tabindex="-1">${leaveText(new Date(it.startTime))}</span></div>${homeByHTML(it)}
        <button class="bell" data-watch="${esc(itKey(it))}" aria-label="Alert me about this journey">${BELL}</button></div>
      <div class="missed js-missed" hidden></div>
      <ol class="steps">${stepsHTML(it)}</ol>
    </li>`;
  }

  /** Each step with its best current time; when that differs from the timetable, the old time is crossed out. */
  function stepsHTML(it) {
    const step = (t, sched, title, sub, color) => {
      const now = fmtTime(new Date(t)), was = fmtTime(new Date(sched));
      return `<li${color ? ` style="--c:${color}"` : ''}><div class="at">${now}${was !== now ? `<s><span class="vh">was </span>${was}</s>` : ''}</div><div class="do">${title}${sub ? `<small>${sub}</small>` : ''}</div></li>`;
    };
    const ride = onBus();
    const riding = ride && itKey(ride.it) === itKey(it);
    const out = [];
    // If a late bus misses its connection, the rest is the next way home from there.
    const o = outlook(it);
    const legs = o.missed?.from ? [...it.legs.slice(0, it.legs.indexOf(o.missed.from) + 1), ...(o.next?.legs || [])] : it.legs;
    const late = legDelays(legs);
    const last = legs[legs.length - 1];
    let prevEnd = null;
    for (const [i, l] of legs.entries()) {
      if (!isTransit(l.mode)) {
        if (l === last && out.length) continue; // the walk home is part of the last line
        if (riding || l.duration < 60) continue;
        const next = legs[i + 1];
        const t = prevEnd ?? leaveAtOf(it);
        const spare = next && isTransit(next.mode) ? Math.floor((arrivalAt(next).t - t - l.duration * 1000) / 60000) : 0;
        out.push(step(t, t, `<b>${modeInfo(l.mode).label} ${fmtDur(l.duration)}</b>`, `to ${esc(l.to.name === 'END' ? 'home' : l.to.name)}${spare >= 1 ? ` · ${spare} min in hand` : ''}`));
        continue;
      }
      const sched = +new Date(l.from.scheduledDeparture || l.startTime);
      const tr = trainNow(l);
      const track = l.from.track && !tr?.platform ? ` · plat ${esc(l.from.track)}` : ''; // the live line has it
      const on = riding && l === ride.l;
      let info;
      if (l.cancelled) info = '<span class="late">Cancelled</span>';
      else if (on) info = aheadHTML(l);
      else if (tr) info = `${trainLive(tr) && !tr.cancelled ? '<span class="dot live"></span> ' : ''}${trainText(tr)}`;
      else if (proxyUrl && isBusLeg(l)) info = `<span class="live-line" data-key="${esc(liveKey(l))}">looking for this bus…</span>`;
      else { const d = l.realTime ? delayInfo(l.from, 'departure') : null; info = d == null ? 'timetable time' : d > 0 ? `<span class="late">${d} min late</span>` : '<span class="ontime">on time</span>'; }
      out.push(step(on ? sched + (lastDelay.get(liveKey(l)) || 0) : arrivalAt(l).t, sched, `${badgeHTML(l)}<b>${esc(l.from.name)}</b>${track}`, `to ${esc(l.headsign || l.to.name)}<br>${info}`, legColor(l)));
      const off = on && onRoute.has(liveKey(l)) ? onRoute.get(liveKey(l)).eta : on && ride.rl?.state === 'coming' ? ride.rl.eta : +new Date(l.endTime) + Math.max(0, late.get(l));
      const n = (l.intermediateStops || []).length + 1;
      out.push(step(off, +new Date(l.to.scheduledArrival || l.endTime), `<b>Get off at ${esc(l.to.name)}</b>`, on ? (alertPrefs.on ? 'you\'ll get an alert before it' : '') : `${n} stop${n === 1 ? '' : 's'}`));
      prevEnd = off;
    }
    if (o.end) out.push(step(o.end, +new Date(last.endTime), '<b>Home</b>', !isTransit(last.mode) && out.length ? `after a ${fmtDur(last.duration)} walk` : ''));
    else out.push('<li><div class="at">–</div><div class="do"><b>Home</b></div></li>');
    return out.join('');
  }

  /** On board: the next few stops and when you should reach them. */
  function aheadHTML(l) {
    const me = onRoute.get(liveKey(l)), stops = me?.ahead.slice(0, -1) || [];
    if (!stops.length) return me ? 'Your stop is next' : 'You\'re on this one';
    const show = stops.slice(0, 3), more = stops.length - show.length;
    return `You're on this one<ul class="ahead">${show.map((s) => `<li><span>${fmtTime(new Date(s.eta))}</span> ${esc(s.name)}</li>`).join('')}${more ? `<li>and ${more} more before yours</li>` : ''}</ul>`;
  }

  function rowHTML(it) {
    const l = it.legs.find((x) => isTransit(x.mode));
    return `<li class="card mini" ${cardAttrs(it)}>
      ${l ? badgeHTML(l) : '<span class="badge">Walk</span>'}
      <button class="mid pick"><b class="js-leave">${leaveText(new Date(it.startTime))}</b><small class="js-row">${rowText(it)}</small></button>${homeByHTML(it)}
    </li>`;
  }

  /** One line on when the first bus or train goes and how sure we are. */
  function rowText(it) {
    const l = it.legs.find((x) => isTransit(x.mode));
    if (!l) return '';
    if (l.cancelled || trainNow(l)?.cancelled) return '<span class="late">Cancelled</span>';
    const o = outlook(it);
    if (o.missed) return `<span class="late">${o.missed.cancelled ? `the ${esc(legName(o.missed.leg))} is cancelled` : `too late for the ${esc(legName(o.missed.leg))}`}</span>${o.next ? ' · next one found' : ''}`;
    const a = arrivalAt(l);
    const d = a.src === 'live' ? a.ls.delayMin : a.src === 'realtime' ? a.delay : null;
    const how = a.src === 'live' && a.ls.guess ? 'best match' : a.train?.delayed ? '<span class="late">delayed</span>' : d == null ? 'timetable' : d > 0 ? `<span class="late">${d} min late</span>` : d < 0 ? `<span class="ontime">${-d} min early</span>` : '<span class="ontime">on time</span>';
    const change = it.transfers ? ` · ${it.transfers} change${it.transfers === 1 ? '' : 's'}` : '';
    return `${modeInfo(l.mode).label.toLowerCase()} due ${fmtTime(new Date(a.t))} · ${how}${change}`;
  }

  function leaveText(start) {
    const m = minsUntil(start);
    if (m < -0.5) return 'On the way';
    if (m < 1) return 'Leave now!';
    if (m < 60) return `Leave in ${Math.floor(m)} min`;
    return `Leave at ${fmtTime(start)}`;
  }

  /* Per-second updates: countdowns, hero ring, progress dot, and the iPhone Live Activity */
  function tick() {
    tickView();
    syncNative();
    if (HOME && !atHome()) { updateRiding(visible()); followMe(); }
    const ride = TIMELINE && HOME && !atHome() ? onBus() : null;
    if (TIMELINE && shown.length && (ride ? itKey(ride.it) : '') !== rideKey) { state.pick = null; render(); return; } // got on or off
    if (TIMELINE && shown.length && openIndex(shown) !== state.selected) { render(); return; } // the countdown moved on
    checkLeave();
    checkAlight();
  }

  function tickView() {
    const list = visible();
    drawStrip(null);
    $('routeLine') && ($('routeLine').innerHTML = `<b>${esc((state.from?.name || 'Finding you…').replace(/^near /, '').split(',')[0])}</b><span>to <b>${HOME ? 'Home' : '…'}</b></span>`);
    document.querySelectorAll('.card').forEach((el, i) => {
      const it = shown[i];
      if (!it) return;
      const s = leaveAtOf(it), out = outlook(it), e = out.end;
      el.querySelector('.js-leave').textContent = cancelledFirst(it) && !(rideKey && i === 0) ? 'Cancelled' : state.live.get(el.dataset.bus)?.state === 'gone' && Date.now() < s ? 'Bus has gone' : rideKey && i === 0 ? (e ? toGoText(e) : 'On the way') : leaveText(new Date(s));
      el.querySelectorAll('.js-start').forEach((x) => { x.textContent = fmtTime(new Date(s)); }); // plain view
      if (e && el.querySelector('.js-dur')) el.querySelector('.js-dur').textContent = fmtDur((e - s) / 1000);
      const homeBy = el.querySelector('.js-home');
      if (homeBy) homeBy.textContent = homeByText(out);
      const missed = el.querySelector('.js-missed');
      const tight = tightChange(it), said = out.missed ? missedText(out) : tight ? tightText(tight) : '';
      if (missed) { missed.hidden = !said; missed.textContent = said; missed.classList.toggle('tight', !out.missed); }
      const or = el.querySelector('.js-or'), later = or && laterHome(it);
      if (or) { el.querySelector('.js-by').textContent = later ? 'Home' : 'Home by'; or.hidden = !later; or.textContent = later ? `or ${fmtTime(new Date(later))}` : ''; }
      const dot = el.querySelector('.progress-dot');
      if (!dot) return;
      const now = Date.now();
      if (e && now > s && now < e) { dot.hidden = false; dot.style.left = `calc(${((now - s) / (e - s)) * 100}% - 2px)`; }
      else dot.hidden = true;
    });

    if (!state.from || !HOME || atHome()) return;
    if (TIMELINE && showOnBus()) return;
    if (!list.length) {
      if (!TIMELINE || !state.lastFetch || !state.direct) return;
      const secs = state.direct.duration || (new Date(state.direct.endTime) - new Date(state.direct.startTime)) / 1000;
      setHero('Walk home', `${Math.max(1, Math.round(secs / 60))}<small>min</small>`, "You're close enough to walk", 1);
      $('homeBy').textContent = `Home by ${fmtTime(new Date(Date.now() + secs * 1000))}`;
      return;
    }
    if (showAtStop(list)) return;
    const next = nextJourney(list);
    const ride = riding();
    if (busGone(next) && !(ride && itKey(ride) === itKey(next))) { // nothing left that you can take
      const l = next.legs.find((x) => isTransit(x.mode));
      setHero(cancelledFirst(next) ? 'Cancelled' : 'Already gone', '–', `the ${legLabel(l)} from ${l.from.name}`);
      $('homeBy').textContent = 'Home by –';
      return;
    }
    const start = new Date(leaveAtOf(next));
    const m = minsUntil(start);
    const firstT = next.legs.find((l) => isTransit(l.mode));
    const ls = firstT && isBusLeg(firstT) ? state.live.get(liveKey(firstT)) : null;
    let liveTxt = ls?.state === 'coming' ? (ls.delayMin > 0 ? ` · ${ls.delayMin} min late` : ls.delayMin < 0 ? ` · ${-ls.delayMin} min early` : ' · on time') : '';
    const tr = firstT && trainNow(firstT);
    if (trainLive(tr) && !tr.cancelled) liveTxt = tr.delayed ? ' · delayed' : tr.delayMin > 0 ? ` · ${tr.delayMin} min late` : tr.delayMin < 0 ? ` · ${-tr.delayMin} min early` : ' · on time';
    if (ls?.state === 'coming') drawStrip(ls.strip, legName(firstT), awayText(ls), `Your stop, due ${fmtTime(new Date(ls.eta))}`);
    const catchTxt = firstT && TIMELINE ? `for the ${legName(firstT)} from ${firstT.from.name}${liveTxt.replace(' · ', ', ')}` : firstT ? `for the ${legName(firstT)} ${modeInfo(firstT.mode).label.toLowerCase()}${liveTxt}` : 'walk home';

    if (m <= 0.5) {
      setHero('Leave now', 'Go', TIMELINE ? catchTxt : `${catchTxt} from ${firstT ? firstT.from.name : 'here'}`, 1, true);
    } else if (m < 60) {
      const mm = Math.floor(m), ss = Math.floor((m - mm) * 60);
      const big = m < 10 ? `${mm}:${String(ss).padStart(2, '0')}` : `${mm}<small>min</small>`;
      setHero('Leave in', big, catchTxt, 1 - m / 30, m < 3);
    } else {
      setHero('Next trip', fmtTime(start), catchTxt, 0);
    }
    setWhy(leaveWhy(next));
    $('homeBy').textContent = homeByLine(next);
  }

  /* ---------------- the bus strip, and being on the bus (full view) ---------------- */
  const awayText = (ls) => (ls.waiting ? 'Waiting to start' : ls.stopsAway === 0 ? 'At your stop now' : ls.stopsAway === 1 ? 'Your stop is next' : `${ls.stopsAway} stops away`);
  const toGoText = (home) => { const m = Math.max(1, Math.ceil(minsUntil(home))); return `Home in ${fmtDur(m * 60)}`; };

  /** The line of stops with the bus on it. strip comes from HomeLive.stopStrip; null hides it. */
  function drawStrip(strip, name, left, right) {
    const box = $('strip');
    if (!box) return;
    box.hidden = !strip;
    box.classList.toggle('many', strip?.count > 12);
    if (!strip) return;
    const pct = (x) => (4 + x * 92).toFixed(1);
    const stops = Array.from({ length: strip.count }, (_, i) => {
      const at = strip.count > 1 ? i / (strip.count - 1) : 1;
      return `<i class="${i === strip.count - 1 ? 'you' : at <= strip.pos ? 'past' : ''}" style="left:${pct(at)}%"></i>`;
    }).join('');
    const html = `<div class="line"><span class="done" style="width:${(strip.pos * 92).toFixed(1)}%"></span>${stops}<b style="left:${pct(strip.pos)}%">${esc(name)}</b></div><div class="ends"><span>${esc(left)}</span><span>${esc(right)}</span></div>`;
    if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
  }

  /**
   * The bus or train you're on: { it, l, rl } or null. Only when we're fairly sure: you were seen waiting at its
   * stop and have left it, or you've been moving along with its live position (see updateRiding).
   */
  function onBus() {
    const it = riding();
    if (!it || !ridingNow.seen || !state.from || state.from.source === 'manual') return null;
    const now = Date.now();
    const l = it.legs.find((x) => isTransit(x.mode) && (now >= +new Date(x.from.scheduledDeparture || x.startTime) - 60e3 || leftEarly(it, x))
      && now < +new Date(x.to.scheduledArrival || x.endTime) + Math.max(0, lateMs(x) || 0) + 2 * 60e3);
    if (!l) return null;
    if (distM(state.from, { lat: l.from.lat, lon: l.from.lon }) < 150) return null; // still at the stop
    const rl = state.ride.get(liveKey(l));
    if (rl?.state === 'gone') return null; // past your stop: you're off it
    if (freshRide(rl) && distM(state.from, rl) > 1500) return null; // it went without you
    return { it, l, rl };
  }

  const onRoute = new Map(); // leg key → HomeLive.followRide's answer for the bus or train you're on
  const rideProfiles = new Map();
  function rideProfile(l) {
    const k = liveKey(l);
    if (!rideProfiles.has(k)) { let p = null; try { p = HomeLive.rideProfile(l); } catch { /* no usable route */ } rideProfiles.set(k, p); }
    return rideProfiles.get(k);
  }
  let askedGps = 0, lastAhead = '';
  /** Every second while you're on board: work out where you are on the route from the phone's position. */
  function followMe() {
    const r = onBus();
    if (!r) { lastAhead = ''; return; }
    const now = Date.now(), k = liveKey(r.l), p = rideProfile(r.l), f = state.from;
    if (!p) return;
    // A phone that isn't moving may send nothing new, so ask before deciding that the signal has gone.
    if (f.at && now - f.at > 15e3 && now - askedGps > 15e3) {
      askedGps = now;
      navigator.geolocation.getCurrentPosition((pos) => {
        if (state.from !== f) return;
        f.lat = pos.coords.latitude; f.lon = pos.coords.longitude; f.accuracy = pos.coords.accuracy; f.at = Date.now();
      }, () => {}, { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 });
    }
    const at = HomeLive.followRide(p, f.at ? f : null, onRoute.get(k) || null, now);
    if (at) onRoute.set(k, at); else if (!(now - onRoute.get(k)?.fixAt < 60e3)) onRoute.delete(k);
    const next = at ? `${k}|${at.stopsAway}` : '';
    if (next !== lastAhead) { lastAhead = next; updateLiveUI(); } // the steps list what's coming up
  }
  const farText = (m) => (m < 400 ? `${Math.max(50, Math.round(m / 50) * 50)} m` : `${(m / 1609.34).toFixed(1)} miles`);

  function showOnBus() {
    const r = onBus();
    if (!r) return false;
    const { it, l, rl } = r;
    const me = onRoute.get(liveKey(l));
    if (me) {
      const m = Math.max(0, (me.eta - Date.now()) / 60000), next = me.ahead[0];
      const big = me.arrivedAt ? 'Now' : me.stopsAway > 1 ? `${me.stopsAway}<small>stops</small>` : m >= 1.5 ? `${Math.round(m)}<small>min</small>` : 'Next';
      setHero(`You're on the ${legName(l)}`, big, me.arrivedAt ? `Get off here: ${l.to.name}` : `Get off at ${l.to.name}, about ${fmtTime(new Date(me.eta))}`, me.frac, me.arrivedAt || (me.stopsAway === 1 && m < 1.5), true);
      if (!me.arrivedAt) setWhy(`${me.stopsAway > 1 ? `Next: ${next.name}` : 'Your stop is next'} · ${farText(me.toGoM)} to go${me.est ? ' (estimated, no GPS signal)' : ''}`);
      $('homeBy').textContent = homeByLine(it);
      drawStrip(me.strip, legName(l), me.along < 100 ? `Left ${me.strip.near}` : `Passed ${me.strip.near}`, 'Get off here');
      return true;
    }
    const live = rl?.state === 'coming';
    const off = live ? rl.eta : +new Date(l.to.scheduledArrival || l.endTime) + Math.max(0, lateMs(l) || 0);
    const m = Math.max(0, (off - Date.now()) / 60000);
    const big = live ? (rl.stopsAway <= 1 ? 'Next' : `${rl.stopsAway}<small>stops</small>`) : m < 1 ? 'Now' : `${Math.ceil(m)}<small>min</small>`;
    const start = +new Date(l.from.scheduledDeparture || l.startTime);
    setHero(`You're on the ${legName(l)}`, big, `Get off at ${l.to.name}, about ${fmtTime(new Date(off))}`, (Date.now() - start) / Math.max(1, off - start), live ? rl.stopsAway <= 1 : m < 2, true);
    $('homeBy').textContent = homeByLine(it);
    if (live) drawStrip(rl.strip, legName(l), `Near ${rl.strip.near}`, 'Get off here');
    return true;
  }

  /* ---------------- at the stop ---------------- */
  const AT_STOP_M = 80; // this close to your bus stop counts as being there

  /** Best estimate of when this bus or train reaches its stop, and where that estimate comes from. */
  function arrivalAt(l) {
    const ls = isBusLeg(l) ? state.live.get(liveKey(l)) : null;
    if (ls?.state === 'coming') return { t: ls.eta, src: 'live', ls };
    const tr = trainNow(l);
    if (tr) return { t: tr.eta, src: 'realtime', delay: tr.delayMin, train: tr };
    if (l.realTime && l.from.departure) return { t: +new Date(l.from.departure), src: 'realtime', delay: delayInfo(l.from, 'departure') };
    return { t: +new Date(l.from.scheduledDeparture || l.startTime), src: 'timetable' };
  }

  /** Journeys whose first bus or train leaves from the stop you're standing at, soonest first. */
  function departuresHere(list) {
    if (!state.from || state.from.source === 'manual') return []; // a typed-in place isn't where you are
    const out = [];
    for (const it of list) {
      const l = it.legs.find((x) => isTransit(x.mode));
      if (!l || l.cancelled || trainNow(l)?.cancelled) continue;
      if (distM(state.from, { lat: l.from.lat, lon: l.from.lon }) > AT_STOP_M) continue;
      if (isBusLeg(l) && state.live.get(liveKey(l))?.state === 'gone') continue;
      const a = arrivalAt(l);
      if (a.t < Date.now() - 2 * 60e3) continue;
      out.push({ it, l, a });
    }
    return out.sort((x, y) => x.a.t - y.a.t);
  }

  const BOTH_SOON_MS = 10 * 60e3; // two different buses this close together: worth saying either will do
  let letGo = { key: '', off: 0 }; // the advice being shown, and when it was last taken back
  /**
   * Which one to take from the stop you're at: { main, text }. `main` is the one the header is about, normally the
   * soonest. HomeOdds decides, and only lets one go for a bus we're sure of. Full view only.
   */
  function stopAdvice(list, here = departuresHere(list)) {
    if (!TIMELINE || !here.length) return { main: here[0], text: '' };
    const now = Date.now(), others = [...new Set([...list, ...leftOut(), ...state.slower])]; // any of these is another way home
    const slow = departuresHere(state.slower).filter((x) => !here.some((y) => y.l.tripId === x.l.tripId));
    const all = [...here, ...slow].sort((x, y) => x.a.t - y.a.t);
    const options = all.map((x) => ({
      x, eta: x.a.t, home: outlook(x.it).end, match: x.a.ls ? (x.a.ls.guess ? 'near' : 'exact') : 'timetable',
      live: x.a.src === 'live' && !tightChange(x.it), stale: !!x.a.ls?.stale, held: !!x.a.ls?.held,
      // Only `false` counts as knowing there's another way home after it.
      last: !others.some((o) => !busGone(o) && outlook(o).end && plainLeave(o) >= x.a.t && o.legs.find((y) => isTransit(y.mode))?.tripId !== x.l.tripId), // another journey on this same bus is no help
    })).filter((o) => o.home);
    const adv = HomeOdds.boardingAdvice(options), name = (o) => legName(o.x.l);
    if (adv.action === 'let-go') {
      const key = adv.take.x.l.tripId;
      if (letGo.key === key || now - letGo.off > 2 * 60e3) { // once taken back, not straight back again
        letGo.key = key;
        const names = [...new Set(adv.skip.map(name))];
        const same = names.includes(name(adv.take)); // two buses with one number: tell them apart by time
        const skip = same ? `the ${fmtTime(new Date(adv.skip[0].eta))} ${name(adv.skip[0])}` : `the ${names.join(' and the ')}`;
        const take = same ? `the ${fmtTime(new Date(adv.take.eta))}` : `the ${name(adv.take)}`;
        return { main: adv.take.x, text: `Let ${skip} go: ${take} gets you home ${adv.soonerMin} min sooner`, letGo: true };
      }
    } else if (letGo.key) letGo = { key: '', off: now };
    const near = options.filter((o) => here.includes(o.x) && o.eta - here[0].a.t <= BOTH_SOON_MS);
    const either = adv.action === 'first' && adv.take.x === here[0] && new Set(near.map(name)).size > 1;
    return { main: here[0], text: either ? 'Take whichever comes first' : '' };
  }

  /** If you're at the stop, show the most accurate arrival for it in the big ring. Returns true if shown. */
  function showAtStop(list) {
    const here = departuresHere(list);
    if (!here.length) return false;
    const advice = stopAdvice(list, here);
    const { it, l, a } = advice.main;
    const more = advice.text ? [] : here.slice(1); // the advice already says what else is coming
    const now = Date.now();
    const m = (a.t - now) / 60000;
    const name = legName(l);
    let detail;
    if (a.src === 'live') {
      const ls = a.ls;
      const away = ls.waiting ? 'waiting to start' : ls.stopsAway === 0 ? 'at the stop' : ls.stopsAway === 1 ? '1 stop away' : `${ls.stopsAway} stops away`;
      const late = ls.delayMin > 0 ? `${ls.delayMin} min late` : ls.delayMin < 0 ? `${-ls.delayMin} min early` : 'on time';
      detail = `${away} · ${late}`;
    } else if (a.src === 'realtime') {
      const plat = a.train?.platform ? `platform ${a.train.platform} · ` : '';
      detail = `${plat}${a.train?.delayed ? 'delayed, no time given yet' : a.delay > 0 ? `${a.delay} min late · live time` : a.delay == null ? 'timetable time' : 'on time · live time'}`;
    } else {
      detail = 'timetable time';
    }
    const big = m <= 0.25 ? 'Due' : m < 10 ? `${Math.floor(m)}:${String(Math.floor((m % 1) * 60)).padStart(2, '0')}` : m < 60 ? `${Math.round(m)}<small>min</small>` : fmtTime(new Date(a.t));
    setHero(`At ${l.from.name}`, big, `${name} · ${detail}`, 1 - Math.max(0, m) / 15, m < 1, true);
    if (a.src === 'live') drawStrip(a.ls.strip, name, awayText(a.ls), `Your stop, due ${fmtTime(new Date(a.t))}`);
    const then = more[0] ? ` · then ${legName(more[0].l)} ${fmtTime(new Date(more[0].a.t))}` : '';
    setWhy(advice.text);
    $('homeBy').textContent = `${homeByLine(it)}${then}`;
    return true;
  }

  /* ---------------- native iPhone app: Live Activity bridge ----------------
   * When Home Time runs inside the native iOS app (iOS-thing/home-time-live-activity), the app exposes
   * window.webkit.messageHandlers.liveActivity. We send it the journey you're about to take, and it shows
   * it on the lock screen and in the Dynamic Island. In a normal browser this does nothing.
   *   { action: 'start' | 'update' | 'end', id, attributes: {...}, state: {...} }   (times are epoch ms)
   */
  const nativeLA = () => window.webkit?.messageHandlers?.liveActivity;
  const LA_WINDOW_MIN = 60; // only show journeys leaving within the hour
  let laSent = { id: null, json: '' };
  const cssHex = (c) => ({ 'var(--bus)': '#e4007c', 'var(--train)': '#0a493e', 'var(--walk)': '#9aa0b4' }[c] || c);

  /** The journey and leg the Live Activity should show right now, or null. Mirrors the countdown. */
  function laJourney(list) {
    if (!list.length || !state.from || !HOME || atHome()) return null;
    const here = departuresHere(list);
    if (here.length) return { ...stopAdvice(list, here).main, atStop: true };
    const it = nextJourney(list);
    const l = it && it.legs.find((x) => isTransit(x.mode));
    if (!l || +new Date(it.endTime) < Date.now()) return null;
    return { it, l, a: arrivalAt(l), atStop: false };
  }

  function laPayload(j) {
    const { it, l, a, atStop } = j;
    const now = Date.now();
    const ls = isBusLeg(l) ? state.live.get(liveKey(l)) : null;
    const leaveAt = leaveAtOf(it);
    let status;
    if (l.cancelled || trainNow(l)?.cancelled) status = 'cancelled';
    else if (ls?.state === 'gone') status = 'gone';
    else if (ls?.waiting) status = 'waiting';
    else if (atStop) status = a.t - now <= 30e3 ? 'due' : 'atStop';
    else if (leaveAt > now) status = 'walking';
    else status = 'coming';
    const delay = a.src === 'live' ? a.ls.delayMin : a.src === 'realtime' ? (a.delay || 0) : 0;
    return {
      action: 'update',
      id: itKey(it),
      attributes: {
        line: legName(l),
        lineColorHex: cssHex(legColor(l)).replace('#', ''),
        mode: isRail(l.mode) ? 'train' : 'bus',
        boardStop: l.from.name,
        headsign: l.headsign || l.to.name,
      },
      state: {
        status,
        leaveAt: !atStop && leaveAt > now ? leaveAt : null, // no 'leave at' once you're at the stop
        dueAt: a.t,
        homeBy: outlook(it).end || +new Date(it.endTime), // the native app needs a time even while we look for one
        delayMin: delay,
        stopsAway: ls?.state === 'coming' ? ls.stopsAway : null,
        // How far through the wait we are: 0 when 30 min out, 1 when the bus is due.
        progress: Math.max(0, Math.min(1, 1 - (a.t - now) / (30 * 60e3))),
        live: a.src !== 'timetable' && !(ls && ls.guess),
      },
    };
  }

  /** Tell the native app about the journey, only when something meaningful changed. */
  function syncNative() {
    const bridge = nativeLA();
    if (!bridge) return;
    const j = laJourney(visible());
    const show = j && (j.atStop || (j.a.t - Date.now()) / 60000 <= LA_WINDOW_MIN);
    if (!show) {
      if (laSent.id) { bridge.postMessage({ action: 'end', id: laSent.id }); laSent = { id: null, json: '' }; }
      return;
    }
    const msg = laPayload(j);
    // progress changes every second; the Live Activity animates time itself, so leave it out of the comparison.
    const key = JSON.stringify({ ...msg.state, progress: Math.round(msg.state.progress * 10) / 10 }) + JSON.stringify(msg.attributes);
    if (msg.id === laSent.id && key === laSent.json) return;
    if (laSent.id && laSent.id !== msg.id) bridge.postMessage({ action: 'end', id: laSent.id });
    msg.action = msg.id === laSent.id ? 'update' : 'start';
    bridge.postMessage(msg);
    laSent = { id: msg.id, json: key };
  }

  /* ---------------- when to leave ----------------
   * HomeOdds.leaveTime does the sum, here and in the Worker. This finds what it needs and keeps the answer steady.
   */
  const steady = new Map(); // itKey → { at, gap } as last shown, and when we first had one (since)
  /** How many minutes later you'd be home if you missed this journey's bus and took the best one after it, or null if that isn't known. */
  function gapAfter(it, l) {
    const t = arrivalAt(l).t, home = outlook(it).end;
    if (!home) return null;
    let best = Infinity;
    for (const other of state.all) {
      const b = other.legs.find((x) => isTransit(x.mode));
      if (!b || b.tripId === l.tripId || !inFilter(other) || busGone(other)) continue;
      const wait = arrivalAt(b).t - t, end = outlook(other).end;
      if (end && wait > 0 && distM(l.from, b.from) / 1.2 <= wait / 1000) best = Math.min(best, (end - home) / 60e3);
    }
    return best < Infinity ? Math.max(1, Math.round(best)) : null;
  }
  /** { at, latest, gapMin, match } for a journey that starts with a walk to a stop, else null. */
  function leavePlan(it) {
    const l = it.legs.find((x) => isTransit(x.mode)), walk = it.legs[0];
    if (!l || walk.mode !== 'WALK' || walk.duration < 60) return null;
    const key = itKey(it), was = steady.get(key);
    let gap = gapAfter(it, l);
    if (was?.gap && gap && Math.abs(gap - was.gap) < 2) gap = was.gap;
    const ls = isBusLeg(l) ? state.live.get(liveKey(l)) : null;
    const live = ls?.state === 'coming' ? ls : null;
    const match = isRail(l.mode) ? 'train' : live ? (live.guess ? 'near' : 'exact') : 'timetable';
    const sched = +new Date(l.from.scheduledDeparture || l.startTime);
    const plan = HomeOdds.leaveTime({ due: live ? live.eta : sched, walkSec: walk.duration, gapMin: gap, match, route: l.routeShortName, model: spreadModel(l), plain: plainLeave(it) });
    if (!plan) return null;
    // Earlier at once, but later only by a minute or more, so the countdown doesn't wobble.
    if (was && plan.at > was.at && plan.at < was.at + 60e3) plan.at = was.at;
    steady.set(key, { at: plan.at, gap, since: was?.since ?? Date.now() });
    return { ...plan, match };
  }
  /** What today's timetable and live times alone would say, and the time to leave for journeys with no walk. */
  const plainLeave = (it) => +new Date(it.startTime) + shiftOf(it);
  /** When to leave (ms). Never in the past while walking would still get you there. */
  function leaveAtOf(it) {
    const p = leavePlan(it);
    return p ? HomeOdds.leaveBy(p, Date.now()) : plainLeave(it);
  }
  const leaveWhy = (it) => HomeOdds.leaveWhy(leavePlan(it), plainLeave(it), Date.now());

  const shiftOf = (it) => { const b = firstBus(it); return b ? liveShift(liveKey(b)) : 0; };
  /** You can't take this one: its first bus has gone, or its first bus or train is cancelled. */
  const busGone = (it) => {
    const b = firstBus(it);
    return (b && state.live.get(liveKey(b))?.state === 'gone') || cancelledFirst(it);
  };
  const isOff = (l) => !!(l.cancelled || trainNow(l)?.cancelled);
  const cancelledFirst = (it) => { const l = it.legs.find((x) => isTransit(x.mode)); return !!l && isOff(l); };
  /** The journey the countdown is for: the first one you can still make. */
  function nextJourney(list = visible()) {
    return list.find((it) => !busGone(it) && minsUntil(leaveAtOf(it)) > -0.5) || list.find((it) => !busGone(it)) || list[0];
  }

  /* ---------------- sky ---------------- */
  /** How many degrees the sun is above the horizon, to within a degree or so, and whether it's still morning. */
  function sunAt(t, { lat, lon }) {
    const rad = Math.PI / 180, d = t / 864e5 + 2440587.5 - 2451545;
    const g = (357.529 + 0.98560028 * d) * rad;
    const q = 280.459 + 0.98564736 * d;
    const l = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad, e = 23.439 * rad;
    const ra = Math.atan2(Math.cos(e) * Math.sin(l), Math.cos(l)) / rad, dec = Math.asin(Math.sin(e) * Math.sin(l));
    const h = ((((280.4606 + 360.9856474 * d + lon - ra) % 360) + 540) % 360) - 180; // 0 at midday
    return { up: Math.asin(Math.sin(lat * rad) * Math.sin(dec) + Math.cos(lat * rad) * Math.cos(dec) * Math.cos(h * rad)) / rad, rising: h < 0 };
  }

  function paintSky() {
    const sun = sunAt(Date.now(), state.from || HOME || CENTRE);
    const sky = $('sky');
    sky.classList.remove('night', 'dawn', 'day', 'dusk');
    sky.classList.add(sun.up < -6 ? 'night' : sun.up > 5 ? 'day' : sun.rising ? 'dawn' : 'dusk');
    sky.classList.toggle('set', sun.up < -0.8 && sun.up >= -6);
  }

  /* ---------------- map ---------------- */
  let map, layer, me;
  /** Your pin follows you between redraws, and the map with it if you'd go off the edge. */
  function moveMe() {
    if (!me || !state.from) return;
    me.setLatLng([state.from.lat, state.from.lon]);
    if (onBus() && !map.getBounds().contains(me.getLatLng())) map.panTo(me.getLatLng());
  }
  function drawMap(it, keepView = false) {
    if (!window.L) return;
    if (!map) {
      map = L.map('map', { zoomControl: false, attributionControl: false }).setView([CENTRE.lat, CENTRE.lon], 11);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(map);
      layer = L.layerGroup().addTo(map);
    }
    layer.clearLayers(); me = null;
    const pin = (e) => L.divIcon({ html: `<div class="pin">${e}</div>`, className: '', iconSize: [30, 30], iconAnchor: [15, 28] });
    const pts = [];
    if (HOME) { L.marker([HOME.lat, HOME.lon], { icon: pin('🏡') }).addTo(layer); pts.push([HOME.lat, HOME.lon]); }
    if (state.from) { me = L.marker([state.from.lat, state.from.lon], { icon: pin('📍') }).addTo(layer); pts.push([state.from.lat, state.from.lon]); }
    if (it) {
      for (const l of it.legs) {
        if (!l.legGeometry?.points) continue;
        const line = decodePolyline(l.legGeometry.points, l.legGeometry.precision ?? 6);
        const transit = isTransit(l.mode);
        L.polyline(line, { color: '#fff', weight: transit ? 9 : 6, opacity: 0.9 }).addTo(layer);
        L.polyline(line, { color: transit ? legColor(l).replace('var(--bus)', '#e4007c').replace('var(--train)', '#0a493e') : '#7a7f99', weight: transit ? 5 : 3, dashArray: transit ? null : '4 7' }).addTo(layer);
        if (transit) {
          L.marker([l.from.lat, l.from.lon], { icon: pin(modeInfo(l.mode).e) }).bindTooltip(`${legName(l)} from ${l.from.name} · ${fmtTime(new Date(l.startTime))}`).addTo(layer);
        }
        pts.push(...line);
        const ls = isBusLeg(l) ? state.live.get(liveKey(l)) : null;
        if (ls && ls.state === 'coming') {
          const icon = L.divIcon({ html: `<div class="live-bus">🚌<span>${esc(legName(l))}</span></div>`, className: '', iconSize: [44, 44], iconAnchor: [22, 22] });
          L.marker([ls.lat, ls.lon], { icon, zIndexOffset: 1000 }).bindTooltip(liveText(ls, true)).addTo(layer);
          pts.push([ls.lat, ls.lon]);
        }
      }
    }
    if (pts.length && !keepView) map.fitBounds(L.latLngBounds(pts), { padding: [30, 30], maxZoom: 15 });
  }

  /* ---------------- live bus tracking (BODS via your worker) ---------------- */
  const isBusLeg = (l) => (l.mode === 'BUS' || l.mode === 'COACH') && !!l.tripId && !!l.routeShortName;
  const liveKey = (l) => `${l.tripId}|${l.from.stopId}`;
  const firstBus = (it) => { const t = it.legs.find((l) => isTransit(l.mode)); return t && isBusLeg(t) ? t : null; };
  /** How much later (or, if negative, earlier) than planned to leave, because your first bus is running late or early. */
  function liveShift(key) {
    const ls = key && state.live.get(key);
    return ls && ls.state === 'coming' && ls.shift ? ls.shift : 0;
  }

  /** Each bus or train → how late (ms) it should get you to where you get off, for the step-by-step times. */
  function legDelays(legs) {
    const out = new Map();
    let late = 0, prev = null;
    for (const l of legs) {
      if (!isTransit(l.mode)) continue;
      const wait = prev ? Math.max(0, new Date(l.startTime) - new Date(prev.endTime) - walkBetween(legs, prev, l)) : 0;
      late = lateMs(l) ?? Math.max(0, late - wait);
      out.set(l, late);
      prev = l;
    }
    return out;
  }
  const walkBetween = (legs, a, b) => legs.slice(legs.indexOf(a) + 1, legs.indexOf(b)).reduce((t, l) => t + (l.duration || 0) * 1000, 0);
  /* ---------------- connections ----------------
   * A late bus can miss the train (or bus) it connects with. Then the planned "home by" is wrong, so ask the
   * planner for the next way home from that stop.
   */
  const onward = new Map(); // `${itKey}|${missed leg's tripId}` → { arrive, at, busy, options: itineraries, soonest home first }
  /** Live delay of a bus in ms, or null. Kept once you're on board; a "best match" bus isn't sure enough. */
  function legDelay(l, guesses = false) {
    if (l.cancelled) return { cancelled: true };
    const me = onRoute.get(liveKey(l));
    if (me) return { dep: me.late, arr: me.late }; // you're on it, so your own position knows best
    const tr = trainNow(l);
    if (tr) return tr.cancelled ? { cancelled: true } : tr.arrDelayMin == null ? null : { dep: tr.delayMin == null ? null : tr.delayMin * 60e3, arr: tr.arrDelayMin * 60e3 };
    if (!isBusLeg(l)) return null;
    const ls = state.ride.has(liveKey(l)) ? null : state.live.get(liveKey(l)); // on board, its status at your stop is out of date
    if (ls?.state === 'coming') return ls.guess && !guesses ? null : ls.eta - ls.sched;
    return lastDelay.get(liveKey(l)) ?? null;
  }
  /** The same as one number: how late (ms) at your get-off stop, best matches included. Null if unknown or cancelled. */
  function lateMs(l) {
    const d = legDelay(l, true), n = d?.arr ?? d?.dep ?? d;
    return Number.isFinite(n) ? n : null;
  }
  const onwardKey = (it, missed) => `${itKey(it)}|${missed.leg.tripId}`;
  /** A train that's "Delayed" with no time given, so nobody knows when it gets in. */
  const noTime = (legs) => legs.some((l) => { const t = trainNow(l); return t?.delayed && t.arrDelayMin == null; });
  /** { end, missed, next, looking }: when you'll really be home. `end` is null if that isn't known: you miss a connection and there's no later one, or a train is delayed with no time given. */
  function outlook(it) {
    const o = HomeLive.journeyOutlook(it.legs, legDelay);
    if (!o.missed) {
      // A best-match bus is good enough to move the time, but not to say you'll miss a connection.
      const g = HomeLive.journeyOutlook(it.legs, (l) => legDelay(l, true));
      const best = g.missed ? o : g;
      return noTime(it.legs) ? { ...best, end: null } : best;
    }
    const found = onward.get(onwardKey(it, o.missed));
    // Don't offer an answer that the bus has since become too late for.
    const next = found?.options.find((x) => +new Date(x.startTime) >= o.missed.arrive - 60e3 && !x.legs.some((l) => l.cancelled || trainNow(l)?.cancelled)) || null;
    return { ...o, next, looking: !next && !!o.missed.from && (!found || found.busy), end: next && !noTime(next.legs) ? +new Date(next.endTime) : null };
  }
  /**
   * The change you're most likely to miss, if it's worth saying so: { from, leg, miss, state, next }, else null.
   * `next` is the way home from there if you do miss it, once the planner has told us.
   */
  const risky = new Map(); // onwardKey → the chance last shown, so the words don't flicker
  function tightChange(it) {
    if (outlook(it).missed) return null;
    const rides = it.legs.filter((l) => isTransit(l.mode)), late = legDelays(it.legs), now = Date.now();
    const spread = (l, t, live) => HomeOdds.spreadFor(spreadModel(l), { match: isRail(l.mode) ? 'train' : live, route: l.routeShortName, aheadMin: (t - now) / 60e3 });
    let worst = null;
    for (let i = 1; i < rides.length; i++) {
      const from = rides[i - 1], leg = rides[i];
      const off = +new Date(from.to.scheduledArrival || from.endTime) + Math.max(0, late.get(from)), dep = arrivalAt(leg);
      if (dep.t < now) continue;
      const seen = state.live.get(liveKey(from)), known = lateMs(from) != null;
      const c = HomeOdds.connection({
        arrive: off, depart: dep.t, changeSec: walkBetween(it.legs, from, leg) / 1000,
        arriveSpread: spread(from, off, !known ? 'timetable' : seen?.state === 'coming' && seen.guess ? 'near' : 'exact'),
        departSpread: spread(leg, dep.t, dep.src === 'live' ? (dep.ls.guess ? 'near' : 'exact') : 'timetable'),
      });
      if (c.chance == null) continue;
      const key = onwardKey(it, { leg });
      let miss = 1 - c.chance;
      const was = risky.get(key);
      if (c.state === 'safe' && !(was && miss > 0.07)) { risky.delete(key); continue; }
      if (was && Math.abs(miss - was) < 0.05) miss = was;
      risky.set(key, miss);
      if (!worst || miss > worst.miss) worst = { from, leg, miss, depart: dep.t, arrive: dep.t - walkBetween(it.legs, from, leg) + 60e3 };
    }
    if (!worst) return null;
    // Only a bus or train that goes after the one you'd miss.
    const next = onward.get(onwardKey(it, worst))?.options.find((x) => {
      const l = x.legs.find((y) => isTransit(y.mode));
      return !x.legs.some(isOff) && (!l || +new Date(l.startTime) > worst.depart);
    }) || null;
    return { ...worst, next, state: worst.miss > 0.5 ? 'unlikely' : 'tight' };
  }
  function tightText(r) {
    const l = r.next?.legs.find((x) => isTransit(x.mode));
    const next = !r.next ? '' : ` Next is ${l ? `the ${fmtTime(new Date(l.from.scheduledDeparture || l.startTime))}` : 'a walk'}, home ${fmtTime(new Date(r.next.endTime))}.`;
    return `${r.state === 'tight' ? 'Tight' : 'Unlikely'} change: ${HomeOdds.missWords(r.miss)}.${next}`;
  }
  /** When you'd be home (ms) if you miss a tight change, or null if that's not later or not known. */
  function laterHome(it) {
    const end = outlook(it).end, next = tightChange(it)?.next;
    return next && end && +new Date(next.endTime) >= end + 60e3 ? +new Date(next.endTime) : null;
  }
  function homeByLine(it) {
    const o = outlook(it), later = TIMELINE ? laterHome(it) : null;
    return later ? `Home ${homeByText(o)}, or ${fmtTime(new Date(later))} if you miss the change` : `Home by ${homeByText(o)}`;
  }
  const homeByText = (o) => (o.end ? fmtTime(new Date(o.end)) : '–');
  const legLabel = (l) => `${fmtTime(new Date(l.from.scheduledDeparture || l.startTime))} ${legName(l)} ${modeInfo(l.mode).label.toLowerCase()}`;
  function missedText(o) {
    const lost = o.missed.cancelled ? `The ${legLabel(o.missed.leg)} is cancelled.` : `Too late for the ${legLabel(o.missed.leg)}.`;
    if (!o.missed.from) return lost; // you haven't set off: the other journeys are the alternatives
    if (o.looking) return `${lost} Looking for the next one…`;
    if (!o.next) return `${lost} No later connection found.`;
    const l = o.next.legs.find((x) => isTransit(x.mode));
    return `${lost} ${l ? `Next: ${legLabel(l)} from ${l.from.name}${trainNow(l)?.platform || l.from.track ? `, plat ${trainNow(l)?.platform || l.from.track}` : ''}` : 'Walk from there'}, home by ${homeByText(o)}.`;
  }
  /** The journeys you could take, and the one you're on: its connections still matter. */
  function withRide() {
    const r = riding(), list = visible();
    return r && !list.some((it) => itKey(it) === itKey(r)) ? [r, ...list] : list;
  }
  const TIGHT_ASKS = 3; // look up what follows a tight change for this many journeys, soonest first
  async function findConnections() {
    let asks = 0;
    await Promise.all(withRide().map(async (it) => {
      const out = HomeLive.journeyOutlook(it.legs, legDelay).missed;
      const missed = out || (asks < TIGHT_ASKS && tightChange(it));
      if (!missed?.from) return;
      if (!out) asks++;
      const key = onwardKey(it, missed), had = onward.get(key), now = Date.now();
      // A change you may yet make is only worth asking about now and then.
      const [moved, age] = out ? [60e3, 3 * 60e3] : [5 * 60e3, 10 * 60e3];
      if (had && (had.busy || (Math.abs(had.arrive - missed.arrive) < moved && now - had.at < age))) return;
      const entry = { arrive: missed.arrive, at: now, busy: true, options: had?.options || [] };
      onward.set(key, entry);
      const s = missed.from.to;
      try {
        const r = await getJSON(`${API}/plan?fromPlace=${s.lat},${s.lon}&toPlace=${HOME.lat},${HOME.lon}&time=${encodeURIComponent(new Date(missed.arrive).toISOString())}&numItineraries=4&maxPreTransitTime=1500&maxPostTransitTime=1500${hasRail(it) ? '' : '&transitModes=BUS,COACH'}`, undefined, 15000);
        const options = [...(r.itineraries || []), ...(r.direct || [])].filter((x) => +new Date(x.startTime) >= missed.arrive - 60e3 && !x.legs.some((l) => l.cancelled || l.tripId === missed.leg.tripId));
        entry.options = options.sort((a, b) => (new Date(a.endTime) - new Date(b.endTime)) + (changesIn(a) - changesIn(b)) * CHANGE_WORTH_MS); // see worthIt
        entry.busy = false;
      } catch { onward.delete(key); /* planner trouble: still looking, ask again next time round */ }
    }));
    for (const [k, v] of onward) if (Date.now() - v.at > 3600e3) { onward.delete(k); risky.delete(k); }
  }


  /* ---------------- learnt spreads ----------------
   * How far out times usually are, learnt by the Pi and served by the Worker, asked for at most once a day per route.
   * Without it (no Pi, no Worker, offline) HomeOdds uses its built-in estimates and nothing else changes.
   */
  let spreads = null; // line → { at, model }
  const spreadLine = (l) => (isBusLeg(l) ? l.routeShortName.trim().toUpperCase() : '');
  const learnt = () => (spreads ||= readJSON(SPREAD_CACHE_KEY, {}) || {});
  const spreadModel = (l) => learnt()[spreadLine(l)]?.model || null;
  async function learnSpreads() {
    if (!proxyUrl || EDITION.learnt === false) return;
    const now = Date.now(), lines = new Set(withRide().flatMap((it) => it.legs).map(spreadLine));
    const due = [...lines].filter((x) => /^[A-Z0-9]{1,8}$/.test(x) && !(now - learnt()[x]?.at < 24 * 3600e3));
    if (!due.length) return;
    for (const line of due) spreads[line] = { ...spreads[line], at: now }; // before asking, so it's only asked once
    await Promise.all(due.map(async (line) => {
      try {
        const m = await getJSON(`${proxyBase()}/spread?line=${line}`, undefined, 10000);
        if (m?.v === 1) spreads[line].model = m;
      } catch { /* keep the last one, and ask again tomorrow */ }
    }));
    for (const [k, v] of Object.entries(spreads)) if (now - v.at > 30 * 24 * 3600e3) delete spreads[k];
    writeJSON(SPREAD_CACHE_KEY, spreads);
    showLearnt();
  }
  function showLearnt() {
    const n = HomeOdds.learntFrom(Object.values(learnt()).map((x) => x?.model));
    if ($('oddsNote')) $('oddsNote').textContent = n ? `Chances are based on ${n} recorded buses` : 'Chances are rough estimates for now. They improve as more buses are recorded.';
  }

  const profiles = new Map(); // tripId → Promise<profile>
  const lastDelay = new Map(); // leg key → last live delay in ms (used once you're on board)
  const lastFix = new Map();   // leg key → last matched BODS vehicle (kept through short feed gaps)
  function getProfile(leg) {
    const tripId = leg.tripId;
    if (!profiles.has(tripId)) {
      const p = getJSON(`${API}/trip?tripId=${encodeURIComponent(tripId)}`, undefined, 15000).then((t) => HomeLive.buildProfile(t.legs.find((l) => l.mode !== 'WALK'), leg));
      p.catch(() => profiles.delete(tripId));
      profiles.set(tripId, p);
    }
    return profiles.get(tripId);
  }

  let liveBusy = false;
  async function trackLive() {
    if (!proxyUrl || liveBusy || !HOME || (document.hidden && !alertPrefs.on)) return;
    liveBusy = true;
    try {
      const now = Date.now();
      const legs = [];
      const seen = new Set();
      for (const it of [...withRide(), ...leftOut()]) {
        for (const l of it.legs) {
          if (!isBusLeg(l) || seen.has(liveKey(l))) continue;
          const dep = +new Date(l.from.scheduledDeparture || l.startTime);
          if ((dep < now - 10 * 60e3 && state.live.get(liveKey(l))?.state !== 'coming') || dep > now + 90 * 60e3) continue;
          seen.add(liveKey(l)); legs.push(l);
        }
      }
      // The bus you're on is followed to where you get off.
      const rides = (riding()?.legs || []).filter((l) => isBusLeg(l) && (+new Date(l.from.scheduledDeparture || l.startTime) < now + 2 * 60e3 || leftEarly(riding(), l))
        && now < +new Date(l.to.scheduledArrival || l.endTime) + Math.max(0, lateMs(l) || 0) + 5 * 60e3);
      const jobs = (await Promise.allSettled([...legs.map((l) => ({ l })), ...rides.map((l) => ({ l, ride: true }))].map(async ({ l, ride }) => {
        const profile = await getProfile(l);
        let boardIdx = HomeLive.boardingIndex(profile, l);
        if (ride) boardIdx = HomeLive.alightingIndex(profile, l, boardIdx);
        if (boardIdx < 0) throw new Error('stop not found');
        return { l, ride, profile, boardIdx, box: HomeLive.searchBox(profile, boardIdx) };
      }))).filter((r) => r.status === 'fulfilled').map((r) => r.value);

      // One request per route number when the boxes fit together; otherwise one per leg.
      const groups = new Map();
      for (const j of jobs) {
        const k = j.l.routeShortName.toUpperCase();
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(j);
      }
      const requests = [];
      for (const [line, js] of groups) {
        const u = HomeLive.unionBox(js.map((j) => j.box));
        if (u[1] - u[0] <= 0.58 && u[3] - u[2] <= 0.58) requests.push({ line, box: u, js });
        else js.forEach((j) => requests.push({ line, box: j.box, js: [j] }));
      }
      await Promise.all(requests.map(async (r) => {
        let vehicles = null;
        try {
          const bbox = r.box.map((x) => x.toFixed(4)).join(',');
          vehicles = (await getJSON(`${proxyUrl.replace(/\/$/, '')}/vehicles?line=${encodeURIComponent(r.line)}&bbox=${bbox}`, undefined, 10000)).vehicles;
        } catch { /* leave as no signal */ }
        for (const j of r.js) {
          const key = liveKey(j.l);
          const start = j.profile.stops[0].sched;
          const sched = j.profile.stops[j.boardIdx].sched;
          let v = vehicles && HomeLive.matchVehicle(vehicles, j.l, j.profile);
          // A best match that's already past your stop tells you nothing about your bus.
          if (v && !j.ride && (v.matchedBy === 'near' || v.matchedBy === 'guess') && HomeLive.liveStatus(j.profile, j.boardIdx, v).state === 'gone') v = null;
          if (v) lastFix.set(key, v);
          if (j.ride) {
            const board = j.profile.stops[HomeLive.boardingIndex(j.profile, j.l)];
            let rl = v ? HomeLive.liveStatus(j.profile, j.boardIdx, v) : null;
            if (!rl || rl.state === 'unknown') rl = HomeLive.keepLast(lastFix.get(key), j.profile, j.boardIdx);
            if (rl?.guess) rl = null; // a best guess isn't good enough to say when to get off
            if (rl?.state === 'coming') { rl.left = rl.along > board.dist + 40; rl.strip = HomeLive.stopStrip(j.profile, j.boardIdx, rl.along); lastDelay.set(key, rl.eta - sched); }
            if (rl) state.ride.set(key, { ...rl, at: Date.now() }); else state.ride.delete(key);
            continue;
          }
          let st = v ? HomeLive.liveStatus(j.profile, j.boardIdx, v) : null;
          if (!st || st.state === 'unknown') {
            // Feed gap or proxy hiccup: keep the last fix for a few minutes rather than flicker.
            const held = HomeLive.keepLast(lastFix.get(key), j.profile, j.boardIdx);
            const prev = state.live.get(key);
            if (held) st = held;
            else if (prev?.state === 'gone') continue; // once gone, stay gone
            else if (!st) {
              state.live.set(key, { state: !vehicles ? 'error' : Date.now() < start ? 'notyet' : 'nosignal', sched });
              continue;
            }
          }
          st.sched = sched;
          if (st.state === 'coming') st.strip = HomeLive.stopStrip(j.profile, j.boardIdx, st.along);
          if (st.state === 'coming') st.shift = HomeLive.leaveShift(st.eta, j.profile.stops[j.boardIdx].sched); // later if late, earlier if early, a minute in hand
          if (st.state === 'coming' && !st.guess) lastDelay.set(key, st.eta - sched);
          state.live.set(key, st);
        }
      }));
      findConnections().then(tickView);
      updateLiveUI();
      checkAlerts();
      syncPush();
      const list = listed();
      if (window.L && list[state.selected]) drawMap(list[state.selected], true);
    } finally { liveBusy = false; }
  }

  /* ---------------- live trains (National Rail via your worker) ---------------- */
  const isTrain = (l) => isRail(l.mode) && !!l.tripId && !!HomeLive.stationCode(l.from.stopId) && !!HomeLive.stationCode(l.to.stopId);
  const rail = new Map(); // leg key → HomeLive.trainStatus(), kept once the train has left
  const trainNow = (l) => (isTrain(l) ? rail.get(liveKey(l)) || null : null);
  const RAIL_FRESH_MS = 3 * 60e3;
  /** National Rail has told us how this train is doing, and recently: its time is live, not the timetable's. */
  const trainLive = (t) => !!t && Date.now() - t.at < RAIL_FRESH_MS && (t.cancelled || t.delayed || t.delayMin != null);
  let railReady = false;   // the worker has answered with live trains
  let railOffUntil = 0;    // it has no rail key, so don't keep asking
  let railAsked = { at: 0, sig: '' };
  async function trackTrains() {
    const now = Date.now();
    if (!proxyUrl || !HOME || now < railOffUntil || (document.hidden && !alertPrefs.on)) return;
    const pairs = new Map(), seen = new Set();
    for (const it of withRide()) {
      const plans = [it, outlook(it).next].filter(Boolean);
      for (const l of plans.flatMap((p) => p.legs)) {
        if (!isTrain(l) || seen.has(liveKey(l))) continue;
        const dep = +new Date(l.from.scheduledDeparture || l.startTime);
        if (dep < now - 60 * 60e3 || dep > now + 115 * 60e3) continue; // boards cover the next two hours
        seen.add(liveKey(l));
        const pair = `from=${HomeLive.stationCode(l.from.stopId)}&to=${HomeLive.stationCode(l.to.stopId)}`;
        if (!pairs.has(pair)) pairs.set(pair, []);
        pairs.get(pair).push(l);
      }
    }
    const sig = [...seen].sort().join();
    if (!pairs.size || (sig === railAsked.sig && now - railAsked.at < 30e3)) return;
    railAsked = { at: now, sig };
    await Promise.all([...pairs].map(async ([pair, legs]) => {
      let trains;
      try { trains = (await getJSON(`${proxyBase()}/trains?${pair}`, undefined, 10000)).trains; } catch (e) {
        if (/ 501$/.test(e.message)) railOffUntil = Date.now() + 10 * 60e3;
        return; // keep what we last knew
      }
      railReady = true;
      for (const l of legs) {
        const st = HomeLive.trainStatus(trains, { sched: +new Date(l.from.scheduledDeparture || l.startTime), arrive: +new Date(l.to.scheduledArrival || l.endTime) });
        if (st) rail.set(liveKey(l), { ...st, at: Date.now() });
      }
    }));
    for (const [k, v] of rail) if (now - v.sched > 6 * 3600e3) rail.delete(k);
    findConnections().then(tickView);
    updateLiveUI(); updateBells(); checkAlerts(); syncPush();
  }
  function trainText(t) {
    if (t.cancelled) return `<span class="late">Cancelled</span>${t.reason ? ` · ${esc(t.reason)}` : ''}`;
    const plat = t.platform ? `<b>Platform ${esc(t.platform)}</b> · ` : '';
    // Say it's live, as "on time" alone looks just like the timetable; or how old it is, if the updates have stopped.
    const lead = trainLive(t) ? 'Live · ' : '', age = lead ? '' : ` · last checked ${fmtTime(new Date(t.at))}`;
    if (t.delayed) return `${lead}${plat}<span class="late">Delayed</span>, no time given yet${age}`;
    if (t.delayMin == null) return `${plat}timetable time`;
    const late = t.delayMin > 0 ? `<span class="late">${t.delayMin} min late</span>` : t.delayMin < 0 ? `<span class="ontime">${-t.delayMin} min early</span>` : '<span class="ontime">on time</span>';
    return `${lead}${plat}${late} · due ${fmtTime(new Date(t.eta))}${age}`;
  }

  function liveText(ls, plain = false) {
    const b = (t) => (plain ? t : `<b>${t}</b>`);
    // Without a live fix, say plainly that the time shown is the timetable's.
    const sch = (x) => (Number.isFinite(x.sched) ? `Scheduled ${fmtTime(new Date(x.sched))} · ` : 'Scheduled · ');
    switch (ls?.state) {
      case 'coming': {
        const late = ls.delayMin > 0 ? `<span class="late">${ls.delayMin} min late</span>` : ls.delayMin < 0 ? `<span class="ontime">${-ls.delayMin} min early</span>` : '<span class="ontime">on time</span>';
        const away = ls.waiting ? 'waiting to start' : ls.stopsAway === 0 ? 'at your stop now!' : ls.stopsAway === 1 ? '1 stop away' : `${ls.stopsAway} stops away`;
        const age = ls.stale ? ` · last seen ${Math.round(ls.ageSec / 60)} min ago` : '';
        // On the card a green dot (CSS) says "live"; a best-match guess or an old fix is spelled out.
        const lead = plain ? (ls.guess ? 'Live (best match) · ' : ls.stale ? 'Last live fix · ' : 'Live · ') : ls.guess ? 'best match · ' : '';
        const txt = `${lead}${b(away)} · ${late} · due ${fmtTime(new Date(ls.eta))}${age}`;
        return plain ? txt.replace(/<[^>]+>/g, '') : txt;
      }
      case 'gone': return 'This bus has already left your stop';
      case 'notyet': return `${sch(ls)}Not on the road yet. Tracking starts when it sets off`;
      case 'nosignal': return `${sch(ls)}no live signal from this bus`;
      case 'unknown': return 'Bus is off its usual route (diversion?)';
      case 'error': return `${sch(ls)}live tracking unavailable right now`;
      default: return 'looking for this bus…';
    }
  }

  function updateLiveUI() {
    if (TIMELINE) document.querySelectorAll('.card').forEach((el, i) => {
      const it = shown[i], steps = el.querySelector('.steps'), row = el.querySelector('.js-row');
      if (it && steps) steps.innerHTML = stepsHTML(it);
      if (it && row) row.innerHTML = rowText(it);
    });
    document.querySelectorAll('.card').forEach((card, i) => {
      const ls = state.live.get(card.dataset.bus);
      const chip = card.querySelector('.js-chip');
      const first = shown[i]?.legs.find((l) => isTransit(l.mode));
      if (((ls?.state === 'coming' && !ls.stale) || (first && trainLive(trainNow(first)))) && chip && chip.title !== 'disrupted') { chip.innerHTML = '<span class="dot live"></span>'; chip.title = 'live times'; }
    });
    document.querySelectorAll('[data-rail]').forEach((el) => {
      const t = rail.get(el.dataset.rail);
      if (!t) return;
      el.className = `live-line train ${t.cancelled ? 'gone' : t.delayMin == null ? '' : 'coming'}${trainLive(t) ? '' : ' stale'}`;
      el.innerHTML = trainText(t);
      const plat = el.closest('.leg').querySelector('.js-plat');
      if (plat && t.platform) plat.remove(); // the live line has it
      const tag = el.closest('.leg').querySelector('.when small');
      if (tag) {
        tag.removeAttribute('style');
        tag.className = t.cancelled || t.delayed || t.delayMin > 0 ? 'late cancel-tag' : 'ontime cancel-tag';
        tag.textContent = t.cancelled ? 'Cancelled' : t.delayed ? 'Delayed' : t.delayMin == null ? '' : t.delayMin > 0 ? `+${t.delayMin} min` : t.delayMin < 0 ? `${-t.delayMin} min early` : 'on time';
      }
    });
    document.querySelectorAll('.live-line[data-key]').forEach((el) => {
      const ls = state.live.get(el.dataset.key);
      el.className = `live-line ${ls?.state || ''}${ls?.stale ? ' stale' : ''}`;
      const tag = el.closest('.leg')?.querySelector('.when small');
      if (tag && ls?.state === 'coming' && !tag.classList.contains('cancel-tag')) {
        tag.className = ls.delayMin > 0 ? 'late' : 'ontime';
        tag.textContent = ls.delayMin > 0 ? `+${ls.delayMin} min` : ls.delayMin < 0 ? `${-ls.delayMin} min early` : 'on time';
      }
      el.innerHTML = liveText(ls);
    });
  }

  /* ---------------- delay alerts ---------------- */
  const readJSON = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };
  const alertPrefs = { on: false, min: 2, sound: true, ...readJSON(ALERT_PREF_KEY, {}) };
  let alerted = readJSON(ALERTED_KEY, {});   // leg key → { type, delay, at }
  let watched = new Set(readJSON(WATCH_KEY, []));
  const itKey = (it) => it.legs.filter((l) => isTransit(l.mode)).map((l) => l.tripId).join('+') || `walk${it.startTime}`;

  const startsBefore = (a, b) => +new Date(a.startTime) < +new Date(b.startTime);
  /** You've tapped 🔔 on a later journey than this one, and it's still running: so you're not taking this one. */
  const passedOver = (it, list) => list.some((x) => watched.has(itKey(x)) && startsBefore(it, x) && !busGone(x) && !x.legs.some((l) => isTransit(l.mode) && isOff(l)));

  function toggleWatch(it) {
    const k = itKey(it);
    if (watched.has(k)) watched.delete(k);
    else {
      // The latest 🔔 is the plan: stop alerts for earlier journeys, and stop assuming you took one.
      for (const x of state.all) if (startsBefore(x, it)) watched.delete(itKey(x));
      if (ridingNow && !ridingNow.seen && startsBefore(ridingNow.it, it)) setRiding(null);
      watched.add(k);
    }
    writeJSON(WATCH_KEY, [...watched]);
    if (watched.has(k) && !alertPrefs.on) setAlertsOn(true);
    updateBells();
    checkAlerts();
    syncPush();
  }

  function updateBells() {
    const list = visible(), first = list.length ? nextJourney(list) : null;
    const next = first && !passedOver(first, list) ? itKey(first) : null;
    document.querySelectorAll('.bell').forEach((b) => {
      const auto = b.dataset.watch === next;
      const on = alertPrefs.on && (auto || watched.has(b.dataset.watch));
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
      b.title = !alertPrefs.on ? 'Turn on delay alerts' : auto ? 'Your next journey is always watched' : on ? 'Watching for delays: tap to stop' : 'Tap to watch for delays';
    });
  }

  /** Current delay picture for a leg: live bus tracking first, then the planner's real-time data. */
  function legNow(l) {
    const tr = trainNow(l);
    if (l.cancelled || tr?.cancelled) return { state: 'cancelled' };
    if (tr?.delayed) return { state: 'delayed' };
    if (tr) return Number.isFinite(tr.delayMin) ? { state: 'live', delay: tr.delayMin, eta: tr.eta } : null;
    const sched = +new Date(l.from.scheduledDeparture || l.startTime);
    if (isBusLeg(l)) {
      const ls = state.live.get(liveKey(l));
      // "Gone" only matters if it left before you'd expect to be on it.
      if (ls?.state === 'gone') return Date.now() < sched - 60e3 ? { state: 'gone' } : null;
      if (ls?.state === 'coming' && !ls.guess) return { state: 'live', delay: ls.delayMin, eta: ls.eta };
    }
    if (l.realTime) {
      const d = delayInfo(l.from, 'departure');
      if (d != null) return { state: 'live', delay: d, eta: +new Date(l.startTime) };
    }
    return null;
  }

  /** Your next journey (unless you've tapped 🔔 on a later one) plus any you've tapped 🔔 on. */
  function watchedJourneys(list = visible()) {
    const out = [];
    if (list.length) {
      const next = riding() && ridingNow.seen ? null : nextJourney(list); // on a bus: later ones don't matter
      const advised = letGo.key && next ? stopAdvice(list) : null;
      out.push(...list.filter((it) => watched.has(itKey(it)) || ((it === next || (advised?.letGo && it === advised.main.it)) && !passedOver(it, list))));
    }
    // The journey you're on stays watched until you arrive, even after re-planning from the bus.
    const r = riding();
    if (r && !out.some((it) => itKey(it) === itKey(r))) out.push(r);
    return out;
  }

  /* ---------------- the journey you're on ----------------
   * When the countdown moves on from a journey because its start time has passed, assume you took it,
   * and keep it until 10 minutes after it should arrive. Used for "get off soon".
   */
  let ridingNow = readJSON(RIDE_KEY, null);   // { it, until, … }, saved because iOS often restarts the app mid-journey
  function setRiding(r) { ridingNow = r; writeJSON(RIDE_KEY, r); }
  let lastNext = null;
  function riding() {
    // If it has got later since you boarded, keep it for longer.
    if (ridingNow && Date.now() > Math.max(ridingNow.until, (outlook(ridingNow.it).end || 0) + 10 * 60e3)) setRiding(null);
    return ridingNow ? ridingNow.it : null;
  }
  let waitingAt = null;   // { it, l, at } the bus you're standing at the stop for, and when we last saw that
  /** A live position recent enough to compare with where you are now. */
  const freshRide = (rl) => rl?.state === 'coming' && !rl.stale && Date.now() - rl.at < 60e3;
  /** The bus you set off on (not one you change to) has gone from your stop, perhaps before its time. */
  const leftEarly = (it, l) => firstBus(it) === l && state.live.get(liveKey(l))?.state === 'gone';
  const BOARDING_MS = 3 * 60e3; // after you were last seen at the stop, how long to allow for working out if you got on
  /** You're at the stop for this bus or have only just left it, or it's the one you set off on: no news that it has gone. */
  function withYou(l) {
    const r = riding() && ridingNow.seen && ridingNow.it.legs.find((x) => isTransit(x.mode));
    const w = waitingAt && Date.now() - waitingAt.at < BOARDING_MS && waitingAt.l;
    return [r, w].some((x) => x && alertKey(x) === alertKey(l));
  }
  /** With the bus: it has left your boarding stop, so have you, and its fresh live position is close to yours. */
  /** Moving along the route itself, faster than on foot or most bikes: for trains, and buses with no live signal. */
  let track = null; // { key, along, at } where we first had you on it
  function alongRoute(it) {
    const f = state.from, now = Date.now();
    const l = it.legs.find((x) => isTransit(x.mode) && now >= +new Date(x.from.scheduledDeparture || x.startTime) - 60e3 && now < +new Date(x.to.scheduledArrival || x.endTime) + Math.max(0, lateMs(x) || 0));
    const p = l && f.at && now - f.at < 20e3 && !(f.accuracy > 60) && rideProfile(l), w = p && HomeLive.locateOnRoute(p, f.lat, f.lon, now);
    if (!w || w.off > 40 || w.d < p.stops[0].dist + 300) { track = null; return false; }
    if (track?.key !== liveKey(l)) track = { key: liveKey(l), along: w.d, at: now };
    return now - track.at < 10e3 || (w.d - track.along) / ((now - track.at) / 1000) > 6;
  }
  function withBus() {
    const it = riding();
    if (!it || !state.from || state.from.source === 'manual') return false;
    if (alongRoute(it)) return true;
    return it.legs.some((l) => {
      const rl = isBusLeg(l) && state.ride.get(liveKey(l));
      return rl && freshRide(rl) && rl.left && distM(state.from, rl) <= 500
        && distM(state.from, { lat: l.from.lat, lon: l.from.lon }) > 150;
    });
  }
  /**
   * A bus or train with no live signal is given up on soon after it's due, but it may just be late. These are the ones
   * you were waiting for in the last 20 minutes. If you leave the stop at speed along the route of one, that's the one you're on.
   */
  let lately = [];
  const LATELY_MS = 20 * 60e3;
  function lateOne() {
    const now = Date.now(), f = state.from;
    return lately.find(({ l }) => {
      const ago = now - +new Date(l.from.scheduledDeparture || l.startTime);
      if (ago < 0 || ago > LATELY_MS || isOff(l) || state.live.get(liveKey(l))?.state === 'gone') return false;
      const p = rideProfile(l), w = p && HomeLive.locateOnRoute(p, f.lat, f.lon, now - ago);
      return !!w && w.off <= 40 && w.d >= p.stops[0].dist + 100;
    });
  }
  function updateRiding(list) {
    const now = Date.now();
    // Best signal: you were at the stop for a bus, it's due or gone, and now you've moved away.
    // (Being past your leave time only suggests you're on it, so keep looking until you've been seen at a stop.)
    riding();
    // Checked first: at the next stop along, the same bus shows up as one you could catch there.
    // A rough position (over 100 m out) can't show that you've moved.
    if (waitingAt && state.from && !(state.from.accuracy > 100) && !ridingNow?.seen) {
      const { it, l, at } = waitingAt;
      const stop = { lat: l.from.lat, lon: l.from.lon };
      const live = state.live.get(liveKey(l));
      const away = distM(state.from, stop);
      if (away > 150) {
        const coming = live?.state === 'coming' && !live.stale, gone = live?.state === 'gone';
        const due = now >= (coming ? live.eta : +new Date(l.from.scheduledDeparture || l.startTime)) - 60e3;
        // With no live bus to go by, or one that went early, you must be moving faster than on foot (2.5 m/s).
        const fast = (away - AT_STOP_M) / ((now - at) / 1000) > 2.5;
        const on = (due && (coming || gone)) || ((due || gone) && fast);
        const until = (outlook(it).end || +new Date(it.endTime)) + 10 * 60e3; // allows for a late bus
        const before = !on && fast && lateOne();
        if (before) {
          setRiding({ it: before.it, until: +new Date(before.it.endTime) + (now - +new Date(before.l.from.scheduledDeparture || before.l.startTime)) + 10 * 60e3, seen: true });
          waitingAt = null; lately = [];
          syncPush();
          return;
        }
        if (on && now < until) {
          setRiding({ it, until, seen: true });
          syncPush();
        }
        // Not on it, so not waiting there any more. (If it could be a slow start, keep looking for a bit.)
        if (on || !(due || gone) || now - at > BOARDING_MS) waitingAt = null;
      }
    }
    const here = ridingNow?.seen ? [] : departuresHere([...list, ...leftOut()]);
    if (here.length) {
      // As your bus pulls away, GPS can still say "at the stop" for a bit. Don't take that as waiting for the
      // next one until two minutes have gone by.
      // (Unless we said to let that one go: then you are.)
      const left = waitingAt && letGo.key !== here[0].l.tripId && here[0].l.tripId !== waitingAt.l.tripId && now - waitingAt.at < 2 * 60e3
        && (state.live.get(liveKey(waitingAt.l))?.state === 'gone' || arrivalAt(waitingAt.l).t <= now + 30e3);
      if (!left && waitingAt && liveKey(waitingAt.l) !== liveKey(here[0].l)) lately = [waitingAt, ...lately].slice(0, 4);
      if (!left) waitingAt = { it: here[0].it, l: here[0].l, at: now };
    }
    // Never saw you at the stop, but you've kept up with the bus for 40 seconds: you're on it.
    if (ridingNow && !ridingNow.seen) {
      if (!withBus()) ridingNow.near = 0;
      else if (!ridingNow.near) ridingNow.near = now;
      else if (now - ridingNow.near >= 40e3) { setRiding({ ...ridingNow, seen: true }); waitingAt = null; }
    }
    // Fallback when we never saw you at the stop: the countdown moved past a journey, so assume you took it.
    const next = list.length ? nextJourney(list) : null;
    const already = ridingNow && itKey(ridingNow.it) === (lastNext && itKey(lastNext));
    if (!waitingAt && !ridingNow && lastNext && !already && !passedOver(lastNext, list) && (!next || itKey(next) !== itKey(lastNext)) && now >= +new Date(lastNext.startTime) && now < +new Date(lastNext.endTime)) {
      setRiding({ it: lastNext, until: (outlook(lastNext).end || +new Date(lastNext.endTime)) + 10 * 60e3, startedFrom: state.from ? { lat: state.from.lat, lon: state.from.lon } : null });
      syncPush();
    }
    lastNext = next && minsUntil(new Date(next.startTime)) > -0.5 ? next : lastNext;
  }

  /** What we've alerted about is remembered per bus or train, so it isn't repeated when your nearest stop changes. */
  const alertKey = (l) => HomeLive.tripKey(liveKey(l));
  function checkAlerts() {
    if (!alertPrefs.on || !HOME || atHome()) return;
    const list = visible();
    if (!list.length && !riding()) return;
    const now = Date.now();
    for (const it of watchedJourneys(list)) {
      it.legs.forEach((l) => {
        if (!isTransit(l.mode)) return;
        if (+new Date(l.from.scheduledDeparture || l.startTime) < now - 2 * 60e3) return; // already on it
        const tr = trainNow(l), pk = `${alertKey(l)}#plat`;
        if (tr?.platform && !tr.cancelled && alerted[pk]?.platform !== tr.platform) {
          const was = alerted[pk]?.platform;
          alerted[pk] = { type: 'platform', platform: tr.platform, at: now };
          if (was) fireAlert('platform', l, { delay: 0, platform: tr.platform, was }, it, list);
        }
        const cur = legNow(l);
        if (!cur || (cur.state === 'gone' && withYou(l))) return;
        const key = alertKey(l);
        const { alert, memory } = HomeLive.decideAlert(alerted[key] || null, cur, alertPrefs.min);
        if (memory) alerted[key] = { ...memory, at: now, ...(alert && !serverSends(l) && { own: true }) };
        if (alert) fireAlert(alert, l, cur, it, list);
      });
    }
    // Forget alerts for journeys more than 6 hours old.
    for (const [k, v] of Object.entries(alerted)) if (now - v.at > 6 * 3600e3) delete alerted[k];
    writeJSON(ALERTED_KEY, alerted);
  }

  /** "Time to leave" for the walk to the stop, for your next journey and any you've tapped 🔔 on. */
  function leaveInfo(it) {
    const l = it.legs.find((x) => isTransit(x.mode));
    const walk = it.legs[0];
    if (!l || !walk || walk.mode !== 'WALK' || walk.duration < 60) return null; // no walk, nothing to remind
    return { l, leaveAt: +new Date(it.startTime), walkMin: Math.round(walk.duration / 60), boardSched: +new Date(l.from.scheduledDeparture || l.startTime) };
  }

  function checkLeave() {
    if (!alertPrefs.on || !HOME || !state.from || atHome()) return;
    // Already at a stop or on a bus: no "time to leave" for other journeys.
    if (riding() || waitingAt || departuresHere(visible()).length) return;
    const now = Date.now();
    for (const it of watchedJourneys()) {
      const info = leaveInfo(it);
      if (!info) continue;
      const { l } = info;
      if (busGone(it)) continue;
      const key = `${alertKey(l)}#leave`;
      if (alerted[key]) continue;
      if (distM(state.from, { lat: l.from.lat, lon: l.from.lon }) <= AT_STOP_M) continue; // already there
      // One reminder at a time: don't follow up with the next option a minute later, unless you tapped 🔔 on it.
      const last = alerted['#lastLeave']?.at || 0;
      if (now - last < HomeLive.LEAVE_QUIET_MS && !watched.has(itKey(it))) continue;
      const ls = isBusLeg(l) ? state.live.get(liveKey(l)) : null;
      const sure = ls?.state === 'coming' && !ls.guess;
      const plan = leavePlan(it);
      // Just opened: the bus may be late, so hear where it is before going by the timetable.
      if (proxyUrl && isBusLeg(l) && !ls && plan && now - steady.get(itKey(it)).since < 20e3) continue;
      const r = HomeLive.leaveReminder({ ...info, eta: ls?.state === 'coming' ? ls.eta : undefined, at: ls?.guess && plan ? Math.min(plan.at, info.leaveAt) : plan?.at }, now); // a best match may be the wrong bus, so it never puts this off
      if (!r.due) continue;
      alerted[key] = { type: 'leave', at: now, own: !serverSends(l) };
      alerted['#lastLeave'] = { type: 'leave', at: now };
      writeJSON(ALERTED_KEY, alerted);
      const name = `${legName(l)} ${modeInfo(l.mode).label.toLowerCase()}`;
      const m = HomeLive.alertMessage('leave', sure ? ls.delayMin : 0, { name, at: fmtTime(new Date(info.boardSched)), stop: l.from.name, walkMin: info.walkMin, why: leaveWhy(it) });
      showBanner('leave', m.icon, m.title, m.body);
      // With lock-screen alerts on, the Worker sends bus reminders; don't double up.
      if (!serverSends(l)) notify(m.title, m.body, key); // notifications are plain text: no emoji
      if (alertPrefs.sound) chime('leave');
      try { navigator.vibrate?.([200, 100, 200, 100, 200]); } catch { /* ignore */ }
    }
  }

  function checkAlight() {
    if (!alertPrefs.on || !HOME || !state.from || atHome()) return;
    const r = riding();
    const journeys = r ? [r] : [];
    // Also belled journeys that are under way.
    for (const it of watchedJourneys()) if (it !== r && watched.has(itKey(it)) && Date.now() >= +new Date(it.startTime)) journeys.push(it);
    const now = Date.now();
    const here = state.from.source === 'gps' ? state.from : null; // only a position that follows you
    for (const it of journeys) {
      // If you haven't moved from where the journey started, you probably didn't take it.
      if (it === r && ridingNow?.startedFrom && here && distM(here, ridingNow.startedFrom) < 250 && now > +new Date(it.startTime) + 5 * 60e3) continue;
      for (const l of it.legs) {
        if (!isTransit(l.mode)) continue;
        const key = `${l.tripId}|${l.to.stopId}#off`;
        if (alerted[key]) continue;
        const rl = it === r ? state.ride.get(liveKey(l)) : null;
        const aboard = onBus()?.l === l, live = freshRide(rl) && aboard, me = aboard ? onRoute.get(liveKey(l)) : null;
        const stopsAway = me && !me.est && isBusLeg(l) ? me.stopsAway : live ? rl.stopsAway : undefined; // two stations can be a long way
        const res = HomeLive.alightReminder({
          departAt: +new Date(l.from.scheduledDeparture || l.startTime),
          arriveAt: me ? me.eta : +new Date(l.to.scheduledArrival || l.endTime),
          delayMs: me ? 0 : isBusLeg(l) ? lastDelay.get(liveKey(l)) || 0 : trainNow(l) ? (trainNow(l).arrDelayMin ?? trainNow(l).atLeast ?? 0) * 60e3 : (delayInfo(l.to, 'arrival') || 0) * 60e3,
          stopsAway,
          distanceM: here ? distM(here, { lat: l.to.lat, lon: l.to.lon }) : undefined,
        }, now);
        if (!res.due) continue;
        alerted[key] = { type: 'alight', at: now, own: !serverSends(l) };
        writeJSON(ALERTED_KEY, alerted);
        const name = `${legName(l)} ${modeInfo(l.mode).label.toLowerCase()}`;
        const m = HomeLive.alertMessage('alight', 0, { name, stop: l.to.name, stopsAway, due: fmtTime(new Date(res.arrive)) });
        showBanner('alight', m.icon, m.title, m.body);
        if (!serverSends(l)) notify(m.title, m.body, key); // notifications are plain text: no emoji
        if (alertPrefs.sound) chime('leave');
        buzzUntilSeen(now);
      }
    }
  }

  /**
   * Get off: a strong vibration, over and over until you touch the screen, but not for more than a minute.
   * iPhones ignore this on web pages (there the Worker sends the alert several times); the iPhone app passes it on.
   */
  const BUZZ = [700, 150, 700, 150, 700], BUZZ_EVERY_MS = 3500, BUZZ_FOR_MS = 60e3;
  let buzzing = null;
  function stopBuzz() {
    if (!buzzing) return;
    clearInterval(buzzing); buzzing = null;
    try { navigator.vibrate?.(0); } catch { /* ignore */ }
  }
  function buzzUntilSeen(since) {
    stopBuzz();
    const buzz = () => { try { navigator.vibrate?.(BUZZ); } catch { /* ignore */ } };
    buzz();
    buzzing = setInterval(() => { if (Date.now() - since >= BUZZ_FOR_MS) stopBuzz(); else buzz(); }, BUZZ_EVERY_MS);
  }
  for (const e of ['pointerdown', 'keydown']) document.addEventListener(e, stopBuzz, true);

  function fireAlert(type, l, cur, it, list) {
    const name = `${legName(l)} ${modeInfo(l.mode).label.toLowerCase()}`;
    const at = fmtTime(new Date(l.from.scheduledDeparture || l.startTime));
    const stop = l.from.name;
    const due = cur.eta ? fmtTime(new Date(cur.eta)) : '';
    const first = it.legs.find((x) => isTransit(x.mode)) === l;
    const leaveAt = first && isBusLeg(l) && cur.delay > 0 ? fmtTime(new Date(leaveAtOf(it))) : '';
    const later = list.find((x) => x !== it && +new Date(x.startTime) > Date.now() && !busGone(x));
    const alt = later ? `leave ${fmtTime(new Date(leaveAtOf(later)))}, home by ${fmtTime(new Date(later.endTime))}` : '';
    const m = HomeLive.alertMessage(type, cur.delay, { name, at, stop, due, leaveAt, alt, platform: cur.platform, was: cur.was });
    const msg = [m.icon, m.title, m.body];
    showBanner(type, ...msg);
    // With lock-screen alerts on, the Worker sends these; don't double up. It can't tell that a bus is cancelled.
    if (!serverSends(l) || (type === 'cancelled' && isBusLeg(l))) notify(msg[1], msg[2], `${alertKey(l)}${type === 'platform' ? '#plat' : ''}`); // no emoji in notifications
    if (alertPrefs.sound) chime(type === 'recovered' ? 'good' : 'bad');
    try { navigator.vibrate?.(type === 'recovered' ? 80 : [120, 60, 120]); } catch { /* ignore */ }
  }

  function showBanner(type, icon, title, body) {
    const box = $('alerts');
    const el = document.createElement('div');
    el.className = `alert a-${type}`;
    el.setAttribute('role', 'alert');
    el.innerHTML = `<span class="a-icon">${icon}</span><span class="a-text"><b>${esc(title)}</b><small>${esc(body)}</small><small class="a-time">${fmtTime(new Date())}</small></span><button class="a-x" aria-label="Dismiss">×</button>`;
    el.querySelector('.a-x').addEventListener('click', () => el.remove());
    box.prepend(el);
    while (box.children.length > 3) box.lastElementChild.remove();
  }

  async function notify(title, body, tag) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const opts = { body, tag, renotify: true, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png' };
    try {
      // Home-screen apps (iOS) must notify through the service worker.
      const reg = await navigator.serviceWorker?.getRegistration?.();
      if (reg) return void (await reg.showNotification(title, opts));
    } catch { /* fall back below */ }
    try { new Notification(title, opts); } catch { /* banner already shown */ }
  }

  let audio;
  function chime(kind) {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const notes = kind === 'good' ? [523, 784] : kind === 'leave' ? [523, 659, 784] : [659, 523];
      notes.forEach((f, i) => {
        const o = audio.createOscillator(), g = audio.createGain();
        const t = audio.currentTime + i * 0.18;
        o.frequency.value = f; o.type = 'sine';
        g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.25, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
        o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 0.4);
      });
    } catch { /* no sound */ }
  }

  async function setAlertsOn(on) {
    alertPrefs.on = on;
    writeJSON(ALERT_PREF_KEY, alertPrefs);
    if (on) {
      // Runs from a tap, which is when browsers allow sound and notification prompts.
      try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); audio.resume?.(); } catch { /* ignore */ }
      if ('Notification' in window && Notification.permission === 'default') {
        try { await Notification.requestPermission(); } catch { /* ignore */ }
      }
    }
    renderAlertControls();
    // Lock-screen setup runs in the background; in-app alerts never wait for it.
    if (on) enablePush(); else disablePush();
    updateBells();
    if (on) { checkAlerts(); trackLive(); trackTrains(); }
  }

  function renderAlertControls() {
    const btn = $('alertToggle');
    btn.classList.toggle('on', alertPrefs.on);
    btn.textContent = alertPrefs.on ? 'Alerts on' : 'Alert me';
    btn.setAttribute('aria-label', alertPrefs.on ? 'Alerts on. Turn off' : 'Alert me');
    $('alertMin').value = String(alertPrefs.min);
    $('alertMin').disabled = !alertPrefs.on;
    const perm = 'Notification' in window ? Notification.permission : 'unsupported';
    $('pushTest').hidden = !(alertPrefs.on && push.active);
    // Short, one line: the top of the screen is for the countdown.
    $('alertHint').textContent = !alertPrefs.on ? 'Time to leave, delays and your stop.'
      : push.active && !push.error ? 'Also on your lock screen.'
      : push.error ? `In the app only (lock screen: ${push.error}).`
      : perm === 'granted' ? 'In the app and as notifications.'
      : perm === 'denied' ? 'In the app only: notifications are blocked.'
      : 'In the app only. Add it to your home screen for notifications.';
  }

  function setupAlertControls() {
    $('alertToggle').addEventListener('click', () => setAlertsOn(!alertPrefs.on));
    $('alertMin').addEventListener('change', (e) => { alertPrefs.min = +e.target.value; writeJSON(ALERT_PREF_KEY, alertPrefs); checkAlerts(); syncPush(); });
    $('pushTest').addEventListener('click', sendTestPush);
    renderAlertControls();
    if (alertPrefs.on) enablePush(); // quietly reconnect lock-screen alerts after a restart
  }

  /* ---------------- lock-screen alerts (Web Push via your worker) ---------------- */
  const push = { active: false, sub: null, error: '', resend: false }; // resend: send the watch list even if it hasn't changed
  let lastSync = readJSON(PUSH_SYNC_KEY, ''); // the last watch list the Worker accepted: [endpoint, min, ["leg key@…"]] as text
  /** The Worker is watching this bus or train, so it sends the lock-screen notifications and the app mustn't as well. */
  function serverSends(l) {
    if (!push.active || !lastSync) return false;
    const [endpoint, , keys] = JSON.parse(lastSync);
    return endpoint === push.sub.endpoint && keys.some((k) => HomeLive.tripKey(k) === alertKey(l));
  }
  /** What the app has notified you about itself (`own`), so the Worker doesn't say it again when it takes over. */
  function toldAbout(l) {
    const own = (k) => (alerted[k]?.own ? alerted[k] : null);
    return { alert: own(alertKey(l)), leave: own(`${alertKey(l)}#leave`)?.at, off: !!own(`${l.tripId}|${l.to.stopId}#off`) };
  }
  const proxyBase = () => proxyUrl.replace(/\/$/, '');
  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && window.isSecureContext;
  const b64uBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  async function postJSON(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) {
      let why = '';
      try { why = (await r.json()).error || ''; } catch { /* not JSON */ }
      throw new Error(why || `HTTP ${r.status}`);
    }
    return r.json();
  }

  async function enablePush() {
    push.error = '';
    try {
      if (!proxyUrl) { push.error = 'set up the live bus worker first'; return; }
      if (!pushSupported()) { push.error = /iPhone|iPad/.test(navigator.userAgent) ? 'add the app to your home screen first' : 'not supported in this browser'; return; }
      if (Notification.permission !== 'granted') { push.error = 'notifications are not allowed'; return; }
      // getRegistration() answers straight away; .ready would wait forever if none was registered.
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) { push.error = 'open the app from your home screen'; return; }
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        const { publicKey } = await getJSON(`${proxyBase()}/push/key`);
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uBytes(publicKey) });
      }
      push.sub = sub.toJSON();
      push.active = true;
      await syncPush(true);
    } catch (e) {
      push.active = false;
      push.error = /501/.test(e.message) ? 'not set up on the worker yet' : 'could not connect';
    } finally { renderAlertControls(); }
  }

  async function disablePush() {
    try {
      const reg = pushSupported() && (await navigator.serviceWorker.getRegistration());
      const sub = reg && (await reg.pushManager.getSubscription());
      if (sub) {
        await postJSON(`${proxyBase()}/push/unsubscribe`, { endpoint: sub.endpoint }).catch(() => {});
        await sub.unsubscribe();
      }
    } catch { /* ignore */ }
    push.active = false; push.sub = null;
    lastSync = ''; writeJSON(PUSH_SYNC_KEY, '');
  }

  /** Tell the worker which buses to watch. Only sends when the list changes (storage writes are limited). */
  let syncing = false, syncAgain = false; // syncAgain: something changed while the last list was being sent
  async function syncPush(force = false) {
    if (force) push.resend = true;
    if (syncing) { syncAgain = true; return; }
    if (!push.active || !HOME) return;
    // Nothing planned yet: leave the Worker watching what it has, rather than wiping its list until a plan arrives.
    if (!state.lastFetch && lastSync && !atHome()) return;
    syncing = true;
    const was = push.error;
    try {
      const now = Date.now(), rideNow = riding() && itKey(riding()); // already left for that one: no need to resend it as the wait for the next changes
      const legs = [];
      for (const it of watchedJourneys()) {
        const info = leaveInfo(it);
        for (const l of it.legs) {
          const train = railReady && isTrain(l);
          if (!isBusLeg(l) && !train) continue;
          if (l.cancelled && !train) continue; // the Worker can't tell that a bus is cancelled, and would remind you about it
          const sched = +new Date(l.from.scheduledDeparture || l.startTime);
          const arrive = +new Date(l.to.scheduledArrival || l.endTime);
          if (arrive + Math.max(0, lateMs(l) || 0) < now - 5 * 60e3 || sched > now + 3 * 3600e3) continue; // keep it until you've got off
          const leave = info && info.l === l && !isOff(l) ? { leaveAt: info.leaveAt, walkMin: info.walkMin, walkSec: it.legs[0].duration, gapMin: (itKey(it) !== rideNow && leavePlan(it)?.gapMin) || null, belled: watched.has(itKey(it)) } : {};
          if (train) {
            legs.push({ kind: 'train', key: liveKey(l), name: `${legName(l)} train`, stop: l.from.name, at: fmtTime(new Date(sched)), sched, arrive, from: HomeLive.stationCode(l.from.stopId), to: HomeLive.stationCode(l.to.stopId), offStop: l.to.name, told: toldAbout(l), ...leave });
            continue;
          }
          try {
            const profile = await getProfile(l);
            const boardIdx = HomeLive.boardingIndex(profile, l);
            const alightIdx = HomeLive.alightingIndex(profile, l, boardIdx);
            legs.push({ key: liveKey(l), line: l.routeShortName, name: `${legName(l)} ${modeInfo(l.mode).label.toLowerCase()}`, stop: l.from.name, at: fmtTime(new Date(sched)), offStop: l.to.name, directionId: l.directionId, headsign: l.headsign, withYou: withYou(l), told: toldAbout(l), ...leave, profile: HomeLive.compactProfile(profile, boardIdx, alightIdx) });
          } catch { /* skip this leg */ }
        }
      }
      legs.splice(6); // the most it takes
      const told = (t) => `${t.alert ? 'a' : ''}${t.leave ? 'l' : ''}${t.off ? 'o' : ''}`;
      const sig = JSON.stringify([push.sub.endpoint, alertPrefs.min, legs.map((l) => `${l.key}@${l.leaveAt || ''}${l.leaveAt ? `/${l.gapMin ?? ''}/${l.walkSec}` : ''}${l.withYou ? '+' : ''}${told(l.told)}`).sort()]);
      if (!push.resend && sig === lastSync) { push.error = ''; return; }
      await postJSON(`${proxyBase()}/push/subscribe`, { subscription: push.sub, legs, min: alertPrefs.min });
      push.resend = false; push.error = '';
      lastSync = sig; writeJSON(PUSH_SYNC_KEY, sig);
    } catch { push.error = 'could not connect'; /* try again on the next refresh */ } finally { syncing = false; if (push.error !== was) renderAlertControls(); }
    if (syncAgain) { syncAgain = false; await syncPush(); }
  }

  async function sendTestPush() {
    $('pushTest').disabled = true;
    try { await postJSON(`${proxyBase()}/push/test`, { endpoint: push.sub.endpoint }); status('Test alert sent. Check your lock screen.'); }
    catch (e) { status(`Could not send a test alert: ${e.message}`, true); }
    finally { $('pushTest').disabled = false; }
  }

  function promptForHome() {
    setHero("Where's home?", '?', 'Set it once below. It stays on this phone.');
    $('homeBy').innerHTML = '';
    $('journeys').innerHTML = '<li class="empty"><div class="big">🗺️</div><b>Tell me where home is</b><br>Tap “I\'m at home now” when you\'re there, or search for your address.</li>';
    status('');
    if ($('fromForm').hidden || state.editing !== 'home') openFromForm('home');
  }

  /* ---------------- boot ---------------- */
  /** Text at about 1.5 times the usual size or more needs a different layout. */
  function fitText() { document.documentElement.classList.toggle('big-text', parseFloat(getComputedStyle(document.documentElement).fontSize) >= 24); }

  function boot() {
    fitText();
    window.addEventListener('resize', fitText);
    paintSky();
    $('setBtn')?.addEventListener('click', () => openSettings($('setPanel').hidden));
    $('refreshBtn').addEventListener('click', () => { state.from?.source === 'gps' ? startFromGps() : refresh(true); });
    $('changeFrom').addEventListener('click', () => { const f = $('fromForm'); !f.hidden && state.editing === 'from' ? (f.hidden = true) : openFromForm('from'); });
    $('changeHome').addEventListener('click', () => { const f = $('fromForm'); !f.hidden && state.editing === 'home' ? (f.hidden = true) : openFromForm('home'); });
    if (HOME) { $('homeName').textContent = HOME.name; setHomeBtn(); }
    $('fromInput').addEventListener('input', onSuggestInput);
    $('fromForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const first = $('suggestions').querySelector('li');
      if (first) first.click(); else onSuggestInput();
    });
    $('useGps').addEventListener('click', async () => {
      if (state.editing === 'home') {
        try {
          const p = await locate();
          $('fromForm').hidden = true;
          state.from = p; $('fromName').textContent = 'home';
          saveHome({ lat: p.lat, lon: p.lon, name: 'Home' });
          status('Home saved on this phone.');
        } catch (e) { status(e.message, true); }
        return;
      }
      store.set(null); $('fromForm').hidden = true; startFromGps();
    });
    document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((x) => { x.classList.toggle('active', x === t); x.setAttribute('aria-pressed', String(x === t)); });
      state.filter = t.dataset.filter; state.selected = 0; state.pick = null; render();
    }));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { fitText(); paintSky(); state.from?.source === 'gps' ? startFromGps() : refresh(); } });
    document.addEventListener('visibilitychange', () => { if (document.hidden) sendCalls(); });
    setInterval(sendCalls, COUNT_MS);
    setInterval(tick, 1000);
    setInterval(() => { paintSky(); if (!document.hidden || alertPrefs.on) refresh(true); }, REFRESH_MS);
    setupAlertControls();
    showLearnt();

    // ?proxy=URL remembers your live-bus worker on this device (?proxy=off forgets it).
    const pq = new URLSearchParams(location.search).get('proxy');
    if (pq === 'off') { proxyUrl = BODS_PROXY; try { localStorage.removeItem(PROXY_KEY); } catch { /* ignore */ } }
    else if (pq && /^https:\/\/[^\s/]+(\/\S*)?$/.test(pq)) { proxyUrl = pq; try { localStorage.setItem(PROXY_KEY, pq); } catch { /* ignore */ } }
    setInterval(() => { trackLive(); trackTrains(); }, LIVE_MS);

    // ?home=lat,lon sets home (handy for a Shortcut); it's saved on this device only.
    const hq = new URLSearchParams(location.search).get('home');
    const hm = hq && hq.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (hm) { HOME = { lat: +hm[1], lon: +hm[2], name: 'Home' }; try { localStorage.setItem(HOME_KEY, JSON.stringify(HOME)); } catch { /* ignore */ } $('homeName').textContent = 'Home'; setHomeBtn(); }

    // ?from=lat,lon lets an iOS Shortcut pass in the current location directly.
    const q = new URLSearchParams(location.search).get('from');
    const m = q && q.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (m) {
      const p = { lat: +m[1], lon: +m[2], name: 'your location', source: 'url' };
      setFrom(p);
      watchGps(); // then follow you; if location isn't allowed, stay with the Shortcut's position
      nameFor(p).then((n) => { if (state.from === p) { p.name = n; $('fromName').textContent = n; } });
    } else {
      startFromGps();
    }

    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      // An edition has its own copy of the worker, so its alerts open it and its saved files are its own.
      const own = EDITION.id && [`../sw.js?edition=${EDITION.id}`, { scope: './' }];
      navigator.serviceWorker.register(...(own || ['sw.js'])).catch(() => {});
    }
  }

  boot();
  // The map library loads after everything else, so a slow one never holds up the countdown.
  window.addEventListener('map-ready', () => { const list = listed(); drawMap(list[state.selected] || null); });
})();
