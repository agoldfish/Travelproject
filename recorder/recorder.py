"""Home Time recorder: notes where the buses on your routes are, every 30 seconds, in a small database.

  python recorder.py run      record, and learn once a night (what the container does)
  python recorder.py learn    do the night's work now
  python recorder.py status   what's been recorded
  python recorder.py health   exit 0 if it's working (for Docker)

The BODS key comes from BODS_API_KEY in the environment, never the command line. See README.md.
"""
import io
import json
import os
import shutil
import signal
import sqlite3
import sys
import threading
import time
import xml.etree.ElementTree as ET
from collections import Counter
from pathlib import Path

import learner
from common import ConfigError, FetchError, day_start, fetch, get_meta, load_config, open_db, parse_time, service_day, writing

STALE_S = 600    # the app ignores reports older than this (MAX_AGE_MIN in worker/src/siri.js), so they're no use here
FUTURE_S = 120   # a bus whose clock is this far ahead can't be trusted to time anything
CLOCK_S = 60     # nor can we, if we disagree with the BODS server by this much (a Pi that just started)
GAP_S = 90       # recording has a hole if this long passes between good answers
HOLD_S = 48 * 3600  # if the disk is full, keep this much in memory
STATUS = Path(os.environ.get("STATUS_FILE", "/tmp/hometime-status.json"))  # in memory in the container, not on the disk

FIELDS = {"line_ref": "LineRef", "operator": "OperatorRef", "direction": "DirectionRef", "start_aimed": "OriginAimedDepartureTime",
          "vehicle": "VehicleRef", "block": "BlockRef", "origin_ref": "OriginRef", "dest_ref": "DestinationRef"}


def log(message):
    print(time.strftime("%Y-%m-%d %H:%M:%SZ", time.gmtime()), message, flush=True)


def parse_siri(data, lines):
    """Buses on the wanted lines, plus every bus's report time (to tell a dead feed from a quiet route).

    Reads the same fields as worker/src/siri.js; a test checks that the two agree."""
    buses, times = {}, []
    for _, el in ET.iterparse(io.BytesIO(data)):
        if el.tag.rpartition("}")[2] != "VehicleActivity":
            continue
        f = {}
        for x in el.iter():
            if x.text and x.text.strip():
                f.setdefault(x.tag.rpartition("}")[2], x.text.strip())
        el.clear()
        t = parse_time(f.get("RecordedAtTime"))
        if t is None:
            continue
        times.append(t)
        line = next((n.upper() for n in (f.get("PublishedLineName"), f.get("LineRef")) if n and n.upper() in lines), None)
        try:
            lat, lon = float(f["Latitude"]), float(f["Longitude"])
        except (KeyError, ValueError):
            continue
        if not line or not (49 <= lat <= 61 and -9 <= lon <= 2.5) or not f.get("VehicleRef"):
            continue
        try:
            bearing = round(float(f["Bearing"]))
        except (KeyError, ValueError, OverflowError):
            bearing = None
        bus = {k: f.get(tag, "") for k, tag in FIELDS.items()}
        bus |= {"line": line, "dest": f.get("DestinationName", "").replace("_", " "), "journey_ref": f.get("DatedVehicleJourneyRef") or f.get("VehicleJourneyRef", ""),
                "t": int(t), "lat": round(lat, 6), "lon": round(lon, 6), "bearing": bearing}
        key = (bus["operator"], bus["vehicle"], bus["start_aimed"])  # BODS sometimes repeats a bus: keep its newest report
        if key not in buses or bus["t"] > buses[key]["t"]:
            buses[key] = bus
    return list(buses.values()), times


class Recorder:
    def __init__(self, cfg, key, clock=time.time):
        self.cfg, self.key, self.clock = cfg, key, clock
        self.lines = {r["line"] for r in cfg["route"]}
        self.polls = []        # good answers not yet saved: (time, [buses])
        self.counts = Counter()  # (day, what) → how many, not yet saved
        self.newest = {}       # bus → its latest report time
        self.answered = self.saved = clock()
        self.trouble = None    # what's stopping us saving, so it's logged once rather than every time

    def poll(self):
        """Ask BODS once. Raises FetchError if it can't be used."""
        a, b, c, d = self.cfg["box"]
        # The key has to go in the address; FetchError never repeats that. BODS wants longitude first, and answers 406 to application/xml.
        data, server = fetch(self.cfg["bods_url"], {"boundingBox": f"{c},{a},{d},{b}", "api_key": self.key}, {"Accept": "text/xml, */*"})
        now = int(self.clock())
        if server is not None and abs(server - now) > CLOCK_S:
            self.count(now, "clock wrong")
            raise FetchError(f"this computer's clock and the BODS server's differ by {abs(server - now):.0f} s, so nothing was recorded")
        try:
            buses, times = parse_siri(data, self.lines)
        except ET.ParseError:
            self.count(now, "unreadable")
            raise FetchError("the reply was cut short or wasn't bus data") from None
        self.answered = now
        if not any(now - STALE_S <= t <= now + FUTURE_S for t in times):
            self.count(now, "no fresh buses")  # night time, or the feed is stuck: either way it says nothing about missing buses
            return 0
        keep = []
        for bus in buses:
            who = (bus["operator"], bus["vehicle"])
            if bus["t"] < now - STALE_S:
                self.count(now, "stale")
            elif bus["t"] > now + FUTURE_S:
                self.count(now, "future")
            elif bus["t"] <= self.newest.get(who, 0):
                self.count(now, "repeat")
            else:
                self.newest[who] = bus["t"]
                keep.append(bus)
        self.polls.append((now, keep))
        while self.polls and self.polls[0][0] < now - HOLD_S:
            self.polls.pop(0)  # its uptime goes with it, so the hole is known about
        return len(keep)

    def count(self, now, what):
        self.counts[service_day(now), what] += 1

    def save(self):
        """Write everything waiting in one go. On trouble (full or failing disk) it all stays in memory for next time."""
        if not self.polls:
            self.saved = self.clock()
            return True
        try:
            where = Path(self.cfg["db"])
            free = shutil.disk_usage(where.parent).free / 1e6
            if free < self.cfg["min_free_mb"]:
                raise OSError(f"only {free:.0f} MB free on the disk")
            db = open_db(where)
            try:
                with writing(db):
                    self._write(db)
            finally:
                db.close()
        except (OSError, sqlite3.Error) as e:
            if str(e) != self.trouble:
                log(f"can't save ({e}); keeping up to {HOLD_S // 3600} hours in memory and trying again")
            self.trouble = str(e)
            return False
        if self.trouble:
            log("saving again")
        self.trouble, self.saved = None, self.clock()
        self.polls, self.counts = [], Counter()
        return True

    def _write(self, db):
        ids = {}
        cols = ("day", "line", "line_ref", "operator", "direction", "start_aimed", "journey_ref", "vehicle", "block", "origin_ref", "dest_ref", "dest")
        for got, buses in self.polls:
            for bus in buses:
                bus = {**bus, "day": service_day(bus["t"])}
                key = tuple(bus[k] for k in ("day", "line", "operator", "vehicle", "direction", "start_aimed", "journey_ref"))
                if key not in ids:
                    db.execute(f"INSERT OR IGNORE INTO run ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})", [bus[k] for k in cols])
                    ids[key] = db.execute("SELECT id FROM run WHERE day=? AND line=? AND operator=? AND vehicle=? AND direction=? AND start_aimed=? AND journey_ref=?", key).fetchone()[0]
                # After a restart the same report can come again: the first copy stays.
                db.execute("INSERT OR IGNORE INTO ping VALUES (?,?,?,?,?,?)", (ids[key], bus["t"], got, bus["lat"], bus["lon"], bus["bearing"]))
        a, b = db.execute("SELECT a, b FROM span ORDER BY a DESC LIMIT 1").fetchone() or (None, None)
        for got, _ in self.polls:
            if b is not None and b <= got <= b + GAP_S:
                b = got
            elif b is None or got > b:
                if a is not None:
                    db.execute("INSERT OR REPLACE INTO span VALUES (?,?)", (a, b))
                a = b = got
        db.execute("INSERT OR REPLACE INTO span VALUES (?,?)", (a, b))
        for (day, name), n in self.counts.items():
            db.execute("INSERT INTO counter VALUES (?,?,?) ON CONFLICT (day, name) DO UPDATE SET n = n + excluded.n", (day, name, n))

    def write_status(self):
        try:
            STATUS.write_text(json.dumps({"answered": self.answered, "saved": self.saved, "waiting": len(self.polls), "trouble": self.trouble}))
        except OSError:
            pass


def wait_after(error, failures, poll_seconds):
    """How long to leave BODS alone after a failure."""
    if error.status in (401, 403):
        return 600  # the key is wrong: asking faster won't help
    return max(min(300, poll_seconds * 2 ** min(failures - 1, 4)), min(error.retry_after or 0, 900))


class Nightly(threading.Thread):
    """The night's work, beside the recording so that carries on. Tries again an hour after a failure, and catches up after a restart."""
    def __init__(self, cfg, stop):
        super().__init__(daemon=True)
        self.cfg, self.stop, self.done = cfg, stop, None

    def run(self):
        while not self.stop.wait(60):
            pause = 0
            try:
                pause = 0 if self.once(time.time()) else 3600
            except Exception as e:  # a bug here must not end the recording
                log(f"the night's work stopped: {type(e).__name__}: {e}")
                pause = 3600
            if pause and self.stop.wait(pause):
                return

    def once(self, now):
        day = service_day(now)
        # 20 minutes leaves time for the last of yesterday to be saved. Once done, the disk is left alone until tomorrow.
        if self.done == day or now < day_start(day) + 20 * 60 or not Path(self.cfg["db"]).exists():
            return True
        db = open_db(self.cfg["db"])
        try:
            if get_meta(db, "night") == day or learner.night(self.cfg, db, now, log, self.stop):
                self.done = day
        finally:
            db.close()
        return self.done == day


def run(cfg):
    key = os.environ.get("BODS_API_KEY", "").strip()
    if not key:
        raise ConfigError("BODS_API_KEY is not set: put it in the .env file")
    stop = threading.Event()
    for s in (signal.SIGTERM, signal.SIGINT):
        signal.signal(s, lambda *_: stop.set())
    rec = Recorder(cfg, key)
    nightly = Nightly(cfg, stop)
    nightly.start()
    log(f"recording {len(rec.lines)} route(s) every {cfg['poll_seconds']} s, saving every {cfg['write_every_minutes']} min")
    failures, next_save, last_error = 0, time.monotonic() + 60, None  # an early first save shows up a bad disk or folder at once
    while not stop.is_set():
        began, pause = time.monotonic(), cfg["poll_seconds"]
        try:
            rec.poll()
            if failures:
                log(f"BODS is answering again after {failures} failure(s)")
            failures, last_error = 0, None
        except FetchError as e:
            failures += 1
            rec.count(time.time(), "failed")
            pause = wait_after(e, failures, cfg["poll_seconds"])
            if str(e) != last_error:
                log(f"BODS: {e}" + (" (is the key right?)" if e.status in (401, 403) else ""))
            last_error = str(e)
        if time.monotonic() >= next_save:
            rec.save()
            next_save = time.monotonic() + cfg["write_every_minutes"] * 60
        rec.write_status()
        stop.wait(max(1, pause - (time.monotonic() - began)))
    rec.save()
    nightly.join(5)
    log("stopped" + (f"; {len(rec.polls)} readings could not be saved" if rec.polls else ""))


def health():
    try:
        s = json.loads(STATUS.read_text())
    except (OSError, ValueError):
        print("not started")
        return 1
    now = time.time()
    if s["trouble"] or now - s["answered"] > 900:
        print(s["trouble"] or "BODS hasn't answered for 15 minutes")
        return 1
    print("ok")
    return 0


def status(cfg):
    if not Path(cfg["db"]).exists():
        print("nothing recorded yet")
        return
    db = open_db(cfg["db"])
    one = lambda q: db.execute(q).fetchone()[0]
    print(f"{one('SELECT COUNT(*) FROM ping')} positions from {one('SELECT COUNT(*) FROM run')} bus runs")
    print("day         route  planned  seen  not seen  can't say  no shape")
    for r in db.execute("SELECT day, line, planned, seen, not_seen, unsure, no_shape FROM scored ORDER BY day DESC, line LIMIT 30"):
        print("{:<11} {:<6} {:>7} {:>5} {:>9} {:>10} {:>9}".format(*r))
    for day, up in db.execute("SELECT date(a, 'unixepoch'), SUM(b - a) / 3600.0 FROM span GROUP BY 1 ORDER BY 1 DESC LIMIT 7"):
        print(f"{day}: hearing buses for {up:.1f} h; " + ", ".join(f"{n} {name}" for name, n in db.execute("SELECT name, n FROM counter WHERE day=? ORDER BY name", (day,))))
    db.close()


def main(argv):
    what = argv[1] if len(argv) == 2 else ""
    if what == "health":
        return health()
    if what not in ("run", "learn", "status"):
        print(__doc__)
        return 2
    try:
        cfg = load_config(os.environ.get("CONFIG", "config.toml"))
        if what == "run":
            run(cfg)
        elif what == "status":
            status(cfg)
        else:
            db = open_db(cfg["db"])
            try:
                return 0 if learner.night(cfg, db, time.time(), log, threading.Event()) else 1
            finally:
                db.close()
    except ConfigError as e:
        log(f"settings: {e}")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
