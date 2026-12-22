# Notes for Claude: Home Time (Travelproject)

A phone web app (PWA) showing live bus and train journeys from wherever you are to the owner's home, near
Bristol. It's graphical and fun: countdown ring, emoji, a sky that changes with the time of day. Live at
https://agoldfish.github.io/Travelproject/ (GitHub Pages).

## Hard rules
- **Never** put the owner's home address or its coordinates in code, commits, tests, fixtures or docs.
  Home is set in the app and stored only on the device (`localStorage`). The repo history was rewritten
  once to remove it.
- Keep keys out of the repo. The BODS API key and VAPID private key are Cloudflare Worker secrets.
  Scratch copies go only in the session scratchpad, and get deleted after use.
- Explain things to the owner in plain English. Say what was tested and what wasn't.

## Layout
- `index.html`, `style.css`, `app.js`: the app. Journey plans come from Transitous; it has a countdown,
  map, tabs, delay alerts (banners, chime, notifications) and the push subscription.
- `live.js`: bus maths shared by the app and the Worker. It matches the BODS vehicle to the trip, gives
  delay, stops away and ETA, decides alerts (`decideAlert`, with hysteresis), times the walk-to-the-stop
  reminder (`leaveReminder`, one at a time via `LEAVE_QUIET_MS`), times the "get off soon" alert
  (`alightReminder`, with `alightingIndex` and the route copy reaching the get-off stop) and words them
  (`alertMessage`). The app keeps the journey you're on (`riding()`) watched until you arrive.
- `sw.js`: offline shell, push handler, notification click. Bump `CACHE` when shell files change.
- `worker/src/`: the Cloudflare Worker. `/vehicles` is the BODS proxy, `/push/*` handles push
  subscriptions, and a once-a-minute cron (`runAlerts`) sends Web Push. `worker/dist/hometime-worker.js` is
  the single paste-ready file; rebuild it with `npm run build:worker` (a test fails if it's stale). Bump
  `WORKER_VERSION` in `worker/src/index.js` when the Worker changes; `/health` shows it and lists missing settings.
- `tests/`: run `npm install` once, then `npm test`. There are 47 Node tests, with the real Y1 trip as a
  fixture; encryption is cross-checked with Mozilla `http_ece`.

## Data quirks (already learned the hard way)
- Transitous (`api.transitous.org/api/v1`) has mostly timetable data in the UK.
  - Non-browser clients need a non-generic User-Agent.
  - `trip` can chain a whole day of runs, so trim with `tripFrom`/`tripTo`.
  - Polyline precision varies (6 or 7).
- BODS:
  - `boundingBox` order is **minLon,minLat,maxLon,maxLat**.
  - It answers 406 to `Accept: application/xml`.
  - It returns some stale reports (13% over 5 min old in a Dec 2026 sample); the Worker drops anything over
    10 min old, and the app marks fixes over 3 min as stale and holds the last fix through gaps (`keepLast`).
  - Match buses by route number plus `OriginAimedDepartureTime`; when missing, `DatedVehicleJourneyRef` as HHMM.
  - **Direction matters.** Both ends of a route often start a bus at the same minute. BODS `DirectionRef`
    outbound/inbound = planner `directionId` 0/1; `wrongWay` refuses a mismatch unless the destinations agree.
    Before that (50 min replay, 22 Dec 2026), 321 of 2,253 matches followed a bus going the other way.
  - The planner's timetable can differ from the one being run (Christmas week: route 8 planned 17:18/17:30/17:42,
    ran 17:23/17:36/17:49). `matchedBy: 'near'` then uses the closest same-way run within 7 min as a best match;
    like `'guess'`, it never sets off alerts.
  - Arrival error in that replay (up to 20 min ahead): 1.7 min on average for exact matches, 2.5 for best matches.
    Letting a delay fade with distance helped half the buses and not the other half, so it isn't used.

## Testing tips
- Playwright with Chromium is preinstalled. Load `file:///…/index.html?home=LAT,LON&proxy=https://proxy.test`,
  fake the proxy with `page.route`, and fake geolocation in the context. Use made-up or public places for
  home, never the real one.
- A bus waiting at its first stop before its start time is correctly "on time". Choose test times and
  destinations where buses are already mid-route.

## Status (22 Dec 2026)
- Done and live: journey planner UI, live bus tracking, "at the stop" view, alerts (delays, time to leave,
  get off soon) in the app and as lock-screen Web Push via the Worker, Live Activity bridge for the iOS app,
  compact journey cards.
- Owner's style choices (2–4 Dec): compact layout. No emoji in lock-screen notifications, live status lines,
  journey cards (the bell is an SVG) or anywhere in the top area (sky header, countdown ring, From/To,
  Alerts row, tabs). Only the in-app alert banners, map pins and empty-list messages keep emoji. A test fails
  if a notification contains emoji. The header is ~170 px: small title, ring (104 px) with details beside it.
- "On the bus" (`riding()`): set when you were at a stop for a bus (`waitingAt`) and move >150 m away once
  it's due; falls back to "the countdown moved past it". While riding: no leave reminders, and being near
  home doesn't count as home until that bus reaches your stop.
- Worker deployed (29 Nov 2026) at https://travelproject.fpgwyz676j.workers.dev, with the BODS key, push
  keys, KV storage and cron set up; `BODS_PROXY` in `app.js` points to it.
- Real-data finding: First West of England often omits `OriginAimedDepartureTime`, but
  `DatedVehicleJourneyRef` is the run's start time as HHMM, so `matchVehicle` uses it. With that, 12 of 12
  started runs matched in a live test.
- The Worker deploys automatically from this repo (Cloudflare Workers Builds, linked to GitHub) using the
  root `wrangler.toml`. Without that file Cloudflare deployed the repo as a static site and wiped bindings.
  `keep_vars = true` keeps dashboard vars; secrets persist; `SUBS` KV is declared without an id (wrangler
  provisions it).
- Verified 29 Nov 2026: a real test alert reached the owner's iPhone (home-screen app, Web Push via the Worker).
  If alerts break, check `/health` first: `pushKeys` must be "ok" (it caught a truncated private key once).
  After changing VAPID keys, the phone must turn Delay alerts off and on to re-subscribe.
- Full view (22 Dec 2026, owner approved the mockup): bus strip in the header (`stopStrip`), the open journey as
  timed steps with old times crossed out, others as one-line rows, settings behind "Change". `TIMELINE` in
  `app.js` is true for the full view only; `/compact/` keeps ribbon cards. `openIndex` keeps the open card on
  the journey the header is about unless you tapped another.
- "On the bus" is confirmed (`ridingNow.seen`) by leaving the stop you were seen at once your bus was due, or by
  moving with the bus's live position for 40 s. Only then does the header say "You're on the …" (`onBus`), and
  `state.ride` follows the bus to your get-off stop.
- Home by = plan + the last bus's delay (`legDelays`); a late first bus only counts past the wait at the change.
- The Worker re-reads storage before saving (`saveChecked`) and retries a push next minute if the service was busy.
- The native iOS app (Live Activity) is in `agoldfish/iOS-thing` (`home-time-live-activity/`): Phase 1 code is
  written but has never been compiled (no Mac reachable from cloud sessions). PR #2 there is open.

## Deploy hiccups (known, not caused by code)
- **GitHub Pages:** "pages build and deployment" sometimes fails pulling `ghcr.io/actions/jekyll-build-pages`
  (EOF). It's on GitHub's side. A re-run can sit "queued" for a long time; the next merge to `main` also
  republishes. Check with `gh api repos/agoldfish/Travelproject/actions/runs?per_page=3`.
- **Cloudflare "Workers Builds" check on PR branches** fails instantly with an empty log (branch preview
  builds). Production builds from `main` work. Ignore it, or turn off non-production branch builds in the
  Worker's Settings → Build.
- Merging uses `gh api -X PUT repos/agoldfish/Travelproject/pulls/N/merge` (REST; GraphQL `gh pr` is unavailable).
