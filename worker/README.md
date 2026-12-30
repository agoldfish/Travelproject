# Home Time Worker: live buses and lock-screen alerts

A small free **Cloudflare Worker** does two jobs for the app:

1. **Live bus tracking.** It asks the government's **Bus Open Data Service (BODS)** where buses are,
   keeping your BODS key secret. The app then shows *3 stops away · 2 min late · due 18:22* and a
   moving 🚌 on the map.
2. **Lock-screen alerts: time to leave, and delays.** Your phone tells the Worker which buses you're watching. Once a
   minute the Worker checks them itself and sends a notification when it's **time to leave** for the
   stop (later if the bus is running late), when the bus is late, gets later, is early, is back on
   time or has left your stop early, and **when you're nearly at your stop** ("get off soon", once the
   bus is 2 stops away). **This works even when the app is closed.**

Setup takes about 15 minutes in the Cloudflare dashboard, and nothing needs installing apart from
running one Node command on your Mac.

## 1. Get a BODS API key (free)
1. Register at <https://data.bus-data.dft.gov.uk/> as a **data consumer**.
2. Sign in, open **Account settings**, and copy your **API key**.

## 2. Make push keys (once)
These let your Worker sign notifications. On your Mac, in this repo, run:

```
node worker/make-vapid-keys.mjs
```

It prints a `VAPID_PUBLIC_KEY` and a `VAPID_PRIVATE_KEY`. Keep the private one secret.
Don't paste it into chats or commit it.

## 3. Create the Worker (free)
The Worker deploys **automatically from this GitHub repo**. The file `wrangler.toml` at the top of the repo tells
Cloudflare to run `worker/src/index.js`, keep your settings, connect the `SUBS` storage and run the
every-minute timer. Every merge to `main` updates the Worker.

1. Go to <https://dash.cloudflare.com/> → **Workers & Pages → Create → Import a repository**. Pick
   `agoldfish/Travelproject` and keep the defaults: root directory `/`, deploy command `npx wrangler deploy`.
   The Worker is named `travelproject` by `wrangler.toml`.
2. **Settings → Variables and Secrets.** Add:

   | Name | Type | Value |
   | --- | --- | --- |
   | `BODS_API_KEY` | Secret | your BODS key |
   | `VAPID_PRIVATE_KEY` | Secret | from step 2 |
   | `VAPID_PUBLIC_KEY` | Text | from step 2 |
   | `VAPID_SUBJECT` | Text | `mailto:` followed by an email address push services can contact about this server |

   For live train times and platforms, also add (optional):

   | Name | Type | Value |
   | --- | --- | --- |
   | `RAIL_API_KEY` | Secret | the *Consumer key* from your **Live Departure Board** subscription on <https://raildata.org.uk> |

   `/health` then shows `"liveTrains":"ok"`, or says what's wrong. Its answer can be up to 5 minutes old.

   `ALLOWED_ORIGINS`, the storage and the timer come from `wrangler.toml`, so you don't add them by hand.
3. Check it: open `https://<your-worker>.workers.dev/health`. You should see `"missing":[]`. Anything listed
   there still needs adding. Values are never shown.

**Without the GitHub link:** you can create a plain Worker and paste in `worker/dist/hometime-worker.js`
instead. In that case you add the KV binding `SUBS`, the Durable Object binding `ALERT_MEMORY` (class `AlertMemory`; without it alerts work but may repeat), the cron trigger `* * * * *` and `ALLOWED_ORIGINS` yourself.
**Don't do both.** A Worker linked to the repo replaces pasted code on the next merge.

## 4. Tell the app where the Worker is
Set `BODS_PROXY` near the top of `app.js` to your Worker address and push. The address isn't secret.
Alternatively, open the app once as `…/Travelproject/?proxy=https://hometime-bods.YOURNAME.workers.dev`
and the phone will remember it.

## 5. Turn on lock-screen alerts on your iPhone
1. Open the app in **Safari**, tap **Share → Add to Home Screen**, then **open it from the home screen**.
   iPhones only allow notifications for web apps opened this way.
2. Tap **Delay alerts** and choose **Allow** when asked about notifications.
3. The line under the button should say *🔒 Bus alerts reach your lock screen*. Tap
   **Send a test alert** to check.

The app always watches your next journey. Tap 🔔 on other journeys to watch them too (up to 6 buses).
Trains are watched too once `RAIL_API_KEY` is set. Without it, train alerts need the app open.

## Optional: learnt arrival errors
The Raspberry Pi recorder ([recorder/README.md](../recorder/README.md)) can send a small table of how wrong arrival times
usually are. Add a secret `SPREAD_KEY` (24 characters or more) here and the same one on the Pi. Without it the feature is
off. The app is only ever given one route's figures at a time, but someone who tried every route number could
work out which are recorded.

The Worker uses the table for its own "time to leave" reminders and gives the app each route's figures once a day. Until a group
has 60 buses behind it, both use built-in estimates. *Change* (or *Options* in the plain view) says which.

## How it works
- **Live tracking:** the journey planner (Transitous) gives the trip's route shape and timetable. The
  Worker returns the buses on that route near you, and the app picks the bus whose first-stop departure
  time matches your trip. It places that bus on the route and compares its position with the timetable
  to get the delay.
- **Alerts:** when the watch list changes, the app sends a slimmed-down copy of each watched route (about
  2 KB) with your phone's push address. Every minute the Worker does the same maths and decides whether
  anything is worth telling you; small wobbles around your threshold don't trigger repeats. It then
  sends an encrypted Web Push message (RFC 8291) through Apple's push service.

## Free-plan limits
- **Requests:** the timer uses about 1,440 of the 100,000 free requests a day.
- **Storage writes:** the Worker only writes to storage when something changes (a new watch list or an
  alert), which stays well inside the 1,000 free writes a day.
- **Counting calls:** `/usage` shows how many calls went to each service each day (UTC): `plan`, `trip`, `geocode` (Transitous,
  which asks to be told about more than roughly 720 `plan` calls a day), `place` (Nominatim), `bods`, `rail`, and `worker` (requests to
  this Worker). It keeps totals only, in a Durable Object: each request to the Worker uses 1 of its 100,000 free writes a day.
- **CPU time:** each run must finish within the free plan's 10 ms of CPU time. Most of it goes on reading
  BODS's answer (every bus in the area), so routes over the same ground share one download. If the Worker's logs
  show "exceeded CPU" errors (for example while watching several routes at once), the $5-a-month
  Workers Paid plan removes the problem.

## Code
- `src/index.js`: routes and the once-a-minute check
- `src/siri.js`: BODS fetching and parsing
- `src/webpush.js`: Web Push encryption and signing
- `src/spread.js`: the learnt table from the Pi
- `src/usage.js`: counts calls to other services
- `../live.js`: the bus maths, shared with the app
- `../odds.js`: when to leave, shared with the app
- `dist/hometime-worker.js`: all of the above in one file for pasting. Rebuild with
  `npm run build:worker`; a test fails if it's out of date.
