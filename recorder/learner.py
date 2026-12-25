"""The night's work: replay yesterday's buses, make the table of usual errors, send it, get today's timetable, tidy up.

The bus maths is not here. learn.mjs runs the app's own live.js over the recording; this file feeds it and adds up."""
import datetime as dt
import hashlib
import json
import os
import random
import re
import subprocess
import zlib
from pathlib import Path

from common import (VERSION, FetchError, day_after, day_start, fetch, fetch_json, get_meta, parse_time, service_day, set_meta, write_file, writing)

HERE = Path(__file__).resolve().parent
REPLAY = HERE / "learn.mjs"
LIVE = HERE.parent / "live.js"
MIN_BUSES = 60  # the app ignores a cell with fewer, so it isn't sent
MIN_KEY = 24


def night(cfg, db, now, log, stop):
    """True if there's nothing left to try again tonight."""
    today, ok = service_day(now), True
    for step in (score_days, publish, get_timetable, tidy):
        if stop.is_set():
            return False
        try:
            step(cfg, db, now, today, log, stop)
        except (FetchError, OSError, subprocess.SubprocessError, ReplayError) as e:
            log(f"{step.__name__.replace('_', ' ')}: {e}; will try again")
            ok = False
    if ok and not stop.is_set():
        with writing(db):
            set_meta(db, "night", today)
    return ok


# ---------------- replaying ----------------

class ReplayError(Exception):
    pass


def maths():
    """Changes when the sums change, so old days are worked out again from the recording."""
    return hashlib.sha256(LIVE.read_bytes() + REPLAY.read_bytes()).hexdigest()[:12]


def score_days(cfg, db, now, today, log, stop):
    m, since = maths(), day_after(today, -cfg["learn_days"])
    todo = db.execute("""SELECT DISTINCT p.day, p.line FROM plan p LEFT JOIN scored s ON s.day = p.day AND s.line = p.line
                         WHERE p.day < ? AND p.day >= ? AND (s.maths IS NULL OR s.maths <> ?) ORDER BY p.day DESC""", (today, since, m)).fetchall()
    for day, line in todo:
        if stop.is_set():
            return
        score(db, day, line, m, log)


def score(db, day, line, m, log):
    a, b = day_start(day), day_start(day_after(day))
    runs = []
    for r in db.execute("SELECT id, line_ref, operator, direction, start_aimed, journey_ref, vehicle, origin_ref, dest_ref, dest FROM run WHERE day=? AND line=?", (day, line)).fetchall():
        names = ("run", "lineRef", "operator", "direction", "originAimedDeparture", "journeyRef", "vehicleRef", "originRef", "destinationRef", "destination")
        runs.append({**dict(zip(names, r)), "line": line, "pings": db.execute("SELECT t, got, lat, lon, bearing FROM ping WHERE run=? ORDER BY t", (r[0],)).fetchall()})
    plans, trips = [], {}
    for key, leg in db.execute("SELECT trip, leg FROM plan WHERE day=? AND line=? ORDER BY start, trip_id", (day, line)).fetchall():
        trip = load_trip(db, key)
        if trip:
            trips[key] = trip[1]
        leg = json.loads(leg)
        fits = trip and trip_fits(trip, day, leg)
        plans.append({"leg": leg, "trip": key if fits else None, "shift": shift_ms(trip[0], day) if fits else 0})
    up = db.execute("SELECT a, b FROM span WHERE b >= ? AND a <= ? ORDER BY a", (a - 7200, b + 7200)).fetchall()
    answers = replay({"line": line, "up": up, "runs": runs, "plans": plans, "trips": trips})

    tally = {"no_shape": 0, "seen": 0, "not_seen": 0, "unsure": 0}
    rows = []
    for i, ans in enumerate(answers):
        # A run nobody saw is only "not seen" if we were listening all the way through it.
        tally["no_shape" if ans["seen"] is None else "seen" if ans["seen"] != "none" else "not_seen" if ans["up"] >= 0.95 else "unsure"] += 1
        rows += [(day, line, i, cell, json.dumps(e)) for cell, e in ans["errors"].items()]
    with writing(db):
        db.execute("DELETE FROM score WHERE day=? AND line=?", (day, line))
        db.executemany("INSERT INTO score VALUES (?,?,?,?,?)", rows)
        db.execute("INSERT OR REPLACE INTO scored VALUES (?,?,?,?,?,?,?,?)", (day, line, m, len(plans), tally["no_shape"], tally["seen"], tally["not_seen"], tally["unsure"]))
    log(f"{day}: of {len(plans)} timetabled runs on one route, {tally['seen']} seen, {tally['not_seen']} not seen, {tally['unsure']} can't say, {tally['no_shape']} without a route shape yet")


def replay(job):
    r = subprocess.run([os.environ.get("NODE", "node"), str(REPLAY)], input=json.dumps(job).encode(), capture_output=True, timeout=3600,
                       env={"PATH": os.environ.get("PATH", "")})  # it needs no keys, so it isn't given any
    if r.returncode:
        raise ReplayError("the replay failed: " + (r.stderr.decode(errors="replace").strip().splitlines() or ["no message"])[-1][:300])
    return json.loads(r.stdout)


# ---------------- the table ----------------

def percentiles(groups):
    """5th, 10th … 95th percentile, each bus counting once however many readings it gave."""
    pts = sorted((e, 1 / len(g)) for g in groups for e in g)
    total, at, places = sum(w for _, w in pts), 0, []
    for e, w in pts:
        places.append(((at + w / 2) / total, e))
        at += w
    out, i = [], 0
    for k in range(1, 20):
        want = k / 20
        while i < len(places) - 1 and places[i][0] < want:
            i += 1
        (p1, e1), (p0, e0) = places[i], places[max(0, i - 1)]
        out.append(e1 if p1 <= want or p1 == p0 else e0 + (e1 - e0) * max(0, (want - p0) / (p1 - p0)))
    return [round(x, 2) + 0.0 for x in out]


def make_table(cfg, db, today):
    since, overall, routes, days = day_after(today, -cfg["learn_days"]), {}, {}, set()
    for day, line, cell, e in db.execute("SELECT day, line, cell, e FROM score WHERE day >= ?", (since,)):
        e = json.loads(e)
        days.add(day)
        overall.setdefault(cell, []).append(e)
        routes.setdefault(line, {}).setdefault(cell, []).append(e)
    cells = lambda g: {k: {"n": len(v), "q": percentiles(v)} for k, v in sorted(g.items()) if len(v) >= MIN_BUSES}
    return {"v": 1, "made": today, "days": len(days), "cells": cells(overall), "routes": {r: c for r, g in sorted(routes.items()) if (c := cells(g))}}


def publish(cfg, db, now, today, log, stop):
    table = make_table(cfg, db, today)
    if not table["cells"]:
        log(f"not enough buses for a table yet ({table['days']} day(s) scored; a cell needs {MIN_BUSES} buses)")
        return
    text = json.dumps(table, separators=(",", ":"))
    out = Path(cfg["db"]).with_name("spread.json")
    if not out.exists() or out.read_text() != text:
        write_file(out, text)
    key = os.environ.get("SPREAD_KEY", "").strip()
    if not cfg["upload_url"] or not key or get_meta(db, "sent") == today:
        return
    if len(key) < MIN_KEY:
        log(f"not sent: SPREAD_KEY must be at least {MIN_KEY} characters")
        return
    fetch(cfg["upload_url"], method="PUT", body=text.encode(), headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json", "User-Agent": f"HomeTimeRecorder/{VERSION}"})
    with writing(db):
        set_meta(db, "sent", today)
    log(f"sent the table: {len(table['cells'])} overall cells from {table['days']} days")


# ---------------- timetables and route shapes ----------------

def trip_key(trip_id):
    """The planner's trip ids start with the date ("20261126_18:15_…"). Without it, one saved trip serves every day it runs."""
    return re.sub(r"^\d{8}_", "", trip_id)


def shift_ms(saved_day, day):
    return (day_start(day) - day_start(saved_day)) * 1000  # by the clock on the wall, so summer time is allowed for


def load_trip(db, key):
    row = db.execute("SELECT day, body FROM trip WHERE key=?", (key,)).fetchone()
    return (row[0], json.loads(zlib.decompress(row[1]))) if row else None


def trip_fits(trip, day, leg):
    """Does a saved trip, moved to this day, still call at the stop at the timetabled minute?"""
    saved_day, body = trip
    want = parse_time(leg["from"].get("scheduledDeparture"))
    if want is None:
        return False
    shift = shift_ms(saved_day, day) / 1000
    for s in (body["from"], *body.get("intermediateStops", []), body["to"]):
        t = parse_time(s.get("scheduledDeparture") or s.get("scheduledArrival"))
        if s.get("stopId") == leg["from"].get("stopId") and t is not None and abs(t + shift - want) <= 60:
            return True
    return False


PLACE = ("name", "stopId", "lat", "lon", "scheduledDeparture", "scheduledArrival", "departure", "arrival")
slim = lambda p, keys=PLACE: {k: p[k] for k in keys if p.get(k) is not None} if p else None


class Planner:
    """Transitous, asked slowly and no more than so many times a night. It is run by volunteers for everyone.

    Its rules (transitous.org/api, read December 2026): say who you are with a name, version and contact; don't scrape."""
    def __init__(self, cfg, asked, stop):
        self.cfg, self.asked, self.stop = cfg, asked, stop
        self.agent = f"HomeTimeRecorder/{VERSION} ({cfg['contact'].strip()})"

    @property
    def spent(self):
        return self.asked >= self.cfg["planner_requests_a_night"]

    def get(self, path, params):
        if self.stop.wait(self.cfg["planner_gap_seconds"]):
            raise FetchError("stopping")
        self.asked += 1
        return fetch_json(f"{self.cfg['planner_url']}/{path}", params, {"User-Agent": self.agent, "Accept": "application/json"}, limit=20_000_000)


def get_timetable(cfg, db, now, today, log, stop):
    contact = cfg["contact"].strip()
    if not contact or not contact.isascii() or not contact.isprintable():
        log("no timetable: set contact in config.toml (an email or web address) so the planner's volunteers can reach you")
        return
    said = (get_meta(db, "asked") or "").split()
    planner = Planner(cfg, int(said[1]) if len(said) == 2 and said[0] == today else 0, stop)
    try:
        for route in cfg["route"]:
            line = route["line"]
            if db.execute("SELECT 1 FROM plan WHERE day=? AND line=?", (today, line)).fetchone():
                continue
            legs = {}
            for stop_id in route["stops"]:
                for x in departures(planner, stop_id, line, today):
                    legs[x["trip_id"], x["start"]] = x
            if not legs:
                log(f"no departures found today for one route (number {cfg['route'].index(route) + 1} in config.toml): check its stop ids")
            with writing(db):
                db.executemany("INSERT OR REPLACE INTO plan VALUES (?,?,?,?,?,?)", [(today, line, x["trip_id"], x["start"], trip_key(x["trip_id"]), json.dumps(x["leg"])) for x in legs.values()])
        get_shapes(planner, db, today, log)
    except FetchError as e:
        if e.status != 429:
            raise
        log("the planner asked us to slow down: leaving it until tomorrow")
    finally:
        with writing(db):
            set_meta(db, "asked", f"{today} {planner.asked}")


def departures(planner, stop_id, line, day):
    """Today's runs of one line from one stop."""
    end, cursor = day_start(day_after(day)), None
    start = dt.datetime.fromtimestamp(day_start(day), dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    while not planner.spent:
        page = planner.get("stoptimes", {"stopId": stop_id, "time": start, "n": 200, "radius": 0, "exactRadius": "true", **({"pageCursor": cursor} if cursor else {})})
        times = page.get("stopTimes") or []
        for s in times:
            at = parse_time(s["place"].get("scheduledDeparture"))
            if at is None or at >= end or str(s.get("routeShortName") or s.get("displayName") or "").upper() != line:
                continue
            first = slim(s.get("tripFrom"))
            yield {"trip_id": s["tripId"], "start": (first or {}).get("scheduledDeparture") or s["place"]["scheduledDeparture"],
                   "leg": {"routeShortName": line, "directionId": s.get("directionId"), "headsign": s.get("headsign"), "from": slim(s["place"]), "tripFrom": first, "tripTo": slim(s.get("tripTo"))}}
        last = max((parse_time(s["place"].get("scheduledDeparture")) or 0 for s in times), default=end)
        if last >= end or page.get("nextPageCursor") in (None, "", cursor):
            return
        cursor = page["nextPageCursor"]


def get_shapes(planner, db, today, log):
    """Fetch the route shapes we lack. If that's too many for one night, take a mix from across the day and carry on tomorrow."""
    want = {}
    for trip_id, key, leg in db.execute("SELECT trip_id, trip, leg FROM plan WHERE day=?", (today,)).fetchall():
        saved = load_trip(db, key)
        if not saved or not trip_fits(saved, today, json.loads(leg)):
            want[key] = trip_id
    order = sorted(want)
    random.Random(today).shuffle(order)
    got = []
    try:
        for key in order:
            if planner.spent:
                break
            try:
                legs = planner.get("trip", {"tripId": want[key]}).get("legs") or []
                leg = next(x for x in legs if x.get("mode") != "WALK")  # the same choice as getProfile in app.js
                body = {"mode": leg.get("mode"), "from": slim(leg["from"]), "to": slim(leg["to"]), "intermediateStops": [slim(s) for s in leg.get("intermediateStops") or []], "legGeometry": leg["legGeometry"]}
                got.append((key, today, zlib.compress(json.dumps(body).encode(), 9)))
            except (StopIteration, KeyError, TypeError):
                continue  # no shape for this one
            except FetchError as e:
                if e.status in (400, 404):
                    continue  # it doesn't know this trip
                raise
    finally:
        if got:
            with writing(db):
                db.executemany("INSERT OR REPLACE INTO trip VALUES (?,?,?)", got)
    log(f"timetable: {len(got)} route shapes fetched, {len(order) - len(got)} still to get")


# ---------------- tidying ----------------

def tidy(cfg, db, now, today, log, stop):
    old = day_after(today, -cfg["keep_days"])
    with writing(db):
        db.execute("DELETE FROM ping WHERE run IN (SELECT id FROM run WHERE day < ?)", (old,))
        for t in ("run", "plan", "score", "scored", "counter"):
            db.execute(f"DELETE FROM {t} WHERE day < ?", (old,))
        db.execute("DELETE FROM span WHERE b < ?", (day_start(old),))
        db.execute("DELETE FROM trip WHERE key NOT IN (SELECT trip FROM plan)")
    # The file doesn't shrink, but the space is used again. Shrinking it would mean rewriting it all, which wears an SD card.
