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
  (`alertMessage`). `journeyOutlook` spots a late bus missing its connection; the app then asks the planner for the
  next way home from that stop (`findConnections`, `outlook`). The app keeps the journey you're on (`riding()`) watched until you arrive.
- `odds.js`: how sure we are (`HomeOdds`; no DOM, shared with the Worker). `leaveTime` is the one sum for when to leave: due time minus walk
  minus minutes in hand, more if missing it gets you home much later or the time is uncertain, and never later than the planner says. The ring, cards, alert and Worker reminder all use it;
  the app sends `walkSec` and `gapMin` with the watch list. `leavePlan` in `app.js` keeps it steady (later only by a minute or more).
  The planner (MOTIS) adds no slack of its own, but rounds the walk to the stop up to a whole minute (read in its source, not checked live).
  `tightChange` warns of a change you may miss, and `findConnections` asks what follows it beforehand (at most 3 journeys, every 10 min).
  `stopAdvice` is the one instruction at the stop. `learnSpreads` fetches `/spread` once a day per route; all works without it.
- `sw.js`: offline shell, push handler, notification click. Files are served from one saved version, so phones only get a change
  when `VERSION` in `sw.js` is bumped, and show it the second time the app is opened. A test fails, with the fingerprint to paste, if you forget.
- `worker/src/`: the Cloudflare Worker. `/vehicles` is the BODS proxy, `/push/*` handles push
  subscriptions, and a once-a-minute cron (`runAlerts`) sends Web Push. KV has `subs`, written only by
  phones. What's been alerted, plus failed pushes to retry, is written only by the cron, in a Durable Object (`worker/src/memory.js`): KV reads
  can be a minute or more old, so the cron could miss what it had just sent and send it again. Never keep that in KV. `worker/dist/hometime-worker.js` is
  the single paste-ready file; rebuild it with `npm run build:worker` (a test fails if it's stale). Bump
  `WORKER_VERSION` in `worker/src/index.js` when the Worker changes; `/health` shows it and lists missing settings.
- Live trains: `worker/src/rail.js` asks National Rail (Rail Data Marketplace, secret `RAIL_API_KEY`) and `/trains` serves the
  app; `stations.js` maps the planner's TIPLOC codes to CRS. `trainStatus` in `live.js` finds your train on the board.
  Without the key `/trains` answers 501 and the app shows timetable times. `/health` → `liveTrains` says if the key works.
  Checked against the real service on 29 Dec 2026: 181 of 182 planned trains around Bristol were found on the live boards, and
  real planner stop ids work. A train shows "Live" and the green dot while its board is under 3 min old (`trainLive`); boards cover 2 hours.
- `worker/src/usage.js`: `GET /usage` shows calls per day to each outside service (totals only, public). Phones report their own planner calls to
  `POST /count` every 5 min and when hidden (`countCall`, `sendCalls` in `app.js`). Durable Object `USAGE`; without it nothing is counted.
  Transitous asks to be told above roughly 720 `/plan` calls a day in total: an open app makes about 120 an hour (two a minute).
- `recorder/`: for the owner's Raspberry Pi (Docker). `recorder.py` polls BODS every 30 s into SQLite; `learner.py` runs nightly.
  `learn.mjs` replays the recording through `live.js`, so the bus maths exists once; don't copy it into Python. Errors are actual minus
  predicted, in minutes; `n` counts buses, not readings, and each bus weighs the same. Moments when the app still showed a bus that had
  just gone count; a bus standing at the stop doesn't. Real config, `.env` and recordings are git-ignored: they'd show the owner's routes.
- `worker/src/spread.js`: `PUT /spread` (from the Pi, secret `SPREAD_KEY`) and `GET /spread?line=X`. Another KV document, `spread`,
  written only by the PUT. Without the secret both answer 501; `/health` → `learntSpread` says so.
- `alex/`: "Alex's version", for Brighton & Hove. The same `app.js`, `style.css` and Worker; `alex/edition.js` (`HOME_EDITION`) sets
  the search centre, its own storage keys (`hometime-alex.*`) and no learnt timings (the recorder's are Bristol's, and route numbers clash).
  It registers `sw.js?edition=alex`, so alerts open it. `alex/index.html` is a copy of `index.html`: change both.
- `vendor/`: Leaflet 1.9.4, hosted here and loaded last so a slow site can't hold up the app.
- Who notifies: the Worker, for a bus or train on the last watch list it accepted (`serverSends`); otherwise the app, which then
  tells the Worker what it has said (`told`) so nothing is said twice. Bus cancellations are always the app's: the Worker can't see them.
- `tests/`: run `npm install` once, then `npm test` (about 2 min). The real Y1 trip is a fixture. `app.test.mjs` runs the real
  app in Chromium with everything faked, and is skipped without Playwright (local or global); encryption is cross-checked with
  Mozilla `http_ece`. The recorder's Python tests run too (skipped without Python 3.11).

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
    outbound/inbound = planner `directionId` 0/1; `sameWay` refuses a mismatch unless the destinations agree.
    If a bus sends no direction, `directionFit` works it out from its first/last stop codes, then its bearing.
    Before that (50 min replay, 22 Dec 2026), 321 of 2,253 matches followed a bus going the other way.
  - The planner's timetable can differ from the one being run (Christmas week: route 8 planned 17:18/17:30/17:42,
    ran 17:23/17:36/17:49). `matchedBy: 'near'` then uses the closest same-way run within 7 min as a best match;
    like `'guess'`, it never sets off alerts.
  - Arrival error in that replay (up to 20 min ahead): 1.7 min on average for exact matches, 2.5 for best matches.
    Letting a delay fade with distance helped half the buses and not the other half, so it isn't used.

- Brighton (checked live 27 Dec 2026): Transitous has the timetables and BODS the live buses. Stagecoach, Compass and Metrobus
  send `OriginAimedDepartureTime`, so match exactly. **Brighton & Hove Buses (`BHBC`) sends no start time**, and its journey
  numbers (outbound even, inbound odd, in time order) aren't in the BODS timetable (`vj_158`), so its buses are only ever
  `'guess'`: live position and arrival, but no delay alerts and no "get off soon" from the live bus.
  - The way to match them exactly (not built yet): the operator's TransXChange has `TicketMachine/JourneyCode` = BODS `journeyRef`, with
    `DepartureTime`. https://data.discoverpassenger.com/operator/brightonhove (`/dataset/current/download/txc`, 9 MB, no key). All 64
    buses on 8 routes had one run that day and fitted its times. Numbers mean different runs on different days, and a new timetable
    came with nearly every date over New Year, so it needs refreshing daily. Too big for the Worker to unpack itself.

## Fewer changes (owner's request, 27 Dec 2026)
- The owner would rather wait a few minutes for a simpler journey. `worthIt` in `app.js` leaves out a journey if one with fewer changes
  gets home less than 10 min later per change saved (`CHANGE_WORTH_MS`). The next way home after a missed connection is picked the same way.

## Alerts for a later trip (owner's request, 30 Dec 2026)
- Tapping the bell on a journey stops alerts for every earlier one: earlier bells go off and the next journey is no longer watched by itself
  (`passedOver` in `app.js`). They come back if that bell is turned off, or that journey is cancelled or gone. An earlier bell tapped afterwards counts too.

## Getting off (owner's request, 27 Dec 2026)
- "Get off soon" must buzz hard and repeatedly. In the app, `buzzUntilSeen` vibrates until you touch the screen (1 min at most).
  iPhones have no vibration for web pages, so the Worker sends the alert twice, 4 s apart (`repeatAlerts`, nothing saved; it was four until the owner asked for two on 30 Dec),
  and `sw.js` closes the last one first. "Send a test alert" repeats the same way. iOS decides how strong each buzz is.

## On board (owner's request, 27 Dec 2026)
- `followRide` in `live.js` puts the phone's GPS on the shape of the route from the plan (`rideProfile`), so it works for trains and buses
  with no live signal: stops to go, next stop, distance, times, and how late you are. `followMe` in `app.js` runs it each second into
  `onRoute`, which beats every other source for that leg (`legDelay`, `checkAlight`, `showOnBus`, `aheadHTML`). With no fix for 30 s it moves on
  at the timetable's pace, marked `est`, for up to 5 min. Web pages stop when the phone is locked: then only the Worker's alerts work.
- `lateOne`: an untracked bus over 2 min late is dropped from the list, so buses you were just waiting for are remembered (`lately`).
- Simulated on 93 real Bristol rides, 6 min late with 10 m wobble: 17 of 7,707 positions lost or over 200 m out, on two routes that double back.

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
- Home by comes from `outlook`; if a connection is missed, the open card's steps continue with the next way home.
- Repeating alerts (owner's report, 23 Dec 2026): alerts were remembered per bus *and stop*, so re-planning on the move
  started them again, and a wobbling delay sent late/back on time/late. Now remembered per bus (`tripKey`), with one
  "early" and one "back on time" each (`decideAlert`). The Worker saves alert memory before sending, and sends nothing
  if the save fails. Two sessions had changed the same code that day: fetch `main` before starting work.
- Apple guidelines pass (26 Dec 2026, owner chose all 15 changes): text sizes are in rem, which follows the iPhone's text size
  setting (`-apple-system-body` on `html`; `fitText` adds `.big-text` from 1.5 times). Coloured words use `--link`/`--good`, white
  words sit on `--fill`; `--accent` and `--live` are for shapes only (too pale to read). Every control takes a 44 px finger through
  an invisible `::after`; a test checks each one, so leave room between neighbours. The sky follows the real sun (`sunAt`).
- The native iOS app (Live Activity) is in `agoldfish/iOS-thing` (`home-time-live-activity/`): Phase 1 code is
  written but has never been compiled (no Mac reachable from cloud sessions). PR #2 there is open.

## Deploy hiccups (known, not caused by code)
- **GitHub Pages:** "pages build and deployment" sometimes fails pulling `ghcr.io/actions/jekyll-build-pages`
  (EOF). It's on GitHub's side. A re-run can sit "queued" for a long time; the next merge to `main` also
  republishes. Check with `gh api repos/agoldfish/Travelproject/actions/runs?per_page=3`.
  - 30 Dec 2026: publishes sat queued for hours, with no machine given to them. Re-running a cancelled one made it worse: it stuck as "a re-run
    that has not yet queued", which can't be cancelled or re-run. Don't re-run; merge something to `main`, which starts a fresh publish.
- **Cloudflare "Workers Builds" check on PR branches** fails instantly with an empty log (branch preview
  builds). Production builds from `main` work. Ignore it, or turn off non-production branch builds in the
  Worker's Settings → Build.
- Merging uses `gh api -X PUT repos/agoldfish/Travelproject/pulls/N/merge` (REST; GraphQL `gh pr` is unavailable).
