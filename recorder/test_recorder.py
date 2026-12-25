"""Run with: python3 -m unittest discover -s recorder   (npm test runs it too)

A pretend BODS and planner serve made-up buses on a made-up straight road. Each bus loses or gains time at a rate
we choose, so its true arrival, and how wrong each prediction must be, are known without GPS, live.js or the recorder.
"""
import datetime as dt
import json
import math
import os
import random
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import common  # noqa: E402
import learner  # noqa: E402
import recorder  # noqa: E402

KEY = "made-up-bods-key"
SPREAD = "made-up-spread-key-0123456789"
STOPS, STEP_M, STEP_S = 20, 500, 90  # 20 stops, 500 m and 90 s apart by the timetable
RUN_S = (STOPS - 1) * STEP_S
LAT, LON = 51.45, -2.70
M_PER_LON = 111320 * math.cos(math.radians(LAT))
CONTACT = "tester@example.org"


def iso(t):
    return dt.datetime.fromtimestamp(t, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def polyline(points):
    out, last = [], (0, 0)
    for p in points:
        now = tuple(round(x * 1e6) for x in p)
        for a, b in zip(now, last):
            v = (a - b) << 1
            v = ~v if a < b else v
            while v >= 32:
                out.append(chr((32 | v & 31) + 63))
                v >>= 5
            out.append(chr(v + 63))
        last = now
    return "".join(out)


class Bus:
    """rate: how much slower than the timetable it runs (0.1 loses 6 minutes an hour). offset: the real start minus the planner's."""
    def __init__(self, line, way, planned, rate, offset=0, runs=True):
        self.line, self.way, self.planned, self.rate, self.offset, self.runs = line, way, planned, rate, offset, runs
        self.start = planned + offset
        self.id = f"{line}-{way}-{dt.datetime.fromtimestamp(self.start, common.UK):%H%M}"
        self.lag = 5 + sum(map(ord, self.id)) % 20

    def progress(self, t):
        """Seconds of timetable covered at time t."""
        return min(RUN_S, max(0, (t - self.start) / (1 + self.rate)))

    def there(self, t):
        return self.runs and self.start - 300 <= t <= self.start + RUN_S * (1 + self.rate) + 120

    def place(self, t, rng):
        along = self.progress(t) / STEP_S * STEP_M
        along = along if self.way == "outbound" else (STOPS - 1) * STEP_M - along
        return LAT + rng.gauss(0, 6) / 110540, LON + (along + rng.gauss(0, 6)) / M_PER_LON


class World:
    def __init__(self, buses):
        self.now, self.buses, self.down, self.noise, self.extra = 0, buses, [], random.Random(1), ""
        self.asked, self.agents, self.uploads, self.status, self.clock_off, self.planner_down = [], set(), [], None, 0, False
        world = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def date_time_string(self, timestamp=None):
                return super().date_time_string(world.now + world.clock_off)

            def answer(self, code, body=b"", **headers):
                self.send_response(code)
                for k, v in headers.items():
                    self.send_header(k.replace("_", "-"), v)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                u = urlsplit(self.path)
                q = {k: v[0] for k, v in parse_qs(u.query).items()}
                if u.path == "/bods":
                    if q.get("api_key") != KEY:
                        return self.answer(401)
                    if world.status or any(a <= world.now < b for a, b in world.down):
                        return self.answer(world.status or 503)
                    return self.answer(200, world.siri().encode())
                world.asked.append(u.path)
                world.agents.add(self.headers["User-Agent"])
                if world.planner_down:
                    return self.answer(503)
                body = world.stoptimes(q) if u.path == "/planner/stoptimes" else world.trip(q["tripId"])
                self.answer(200, json.dumps(body).encode())

            def do_PUT(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                world.uploads.append((self.headers["Authorization"], json.loads(body)))
                self.answer(200, b"{}")

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def activity(self, b, t, at=None):
        lat, lon = b.place(at or t, self.noise)
        # Like First: no OriginAimedDepartureTime, just the start time as HHMM.
        return f"""<VehicleActivity><RecordedAtTime>{iso(t)}</RecordedAtTime><MonitoredVehicleJourney><LineRef>{b.line}</LineRef>
<DirectionRef>{b.way}</DirectionRef><FramedVehicleJourneyRef><DataFrameRef>x</DataFrameRef><DatedVehicleJourneyRef>{b.id[-4:]}</DatedVehicleJourneyRef></FramedVehicleJourneyRef>
<PublishedLineName>{b.line}</PublishedLineName><OperatorRef>TEST</OperatorRef><DestinationName>{b.way.title()}_End</DestinationName><VehicleLocation><Longitude>{lon:.6f}</Longitude>
<Latitude>{lat:.6f}</Latitude></VehicleLocation><VehicleRef>{b.id}</VehicleRef></MonitoredVehicleJourney></VehicleActivity>"""

    def siri(self):
        out = []
        for b in self.buses:
            t = self.now - b.lag
            if b.there(t):
                out.append(self.activity(b, t))
                if b.lag % 3 == 0:
                    out.append(self.activity(b, t - 30))  # the same bus twice, the second one older
        body = "\n".join(out) + self.extra
        return f'<?xml version="1.0"?><Siri xmlns="http://www.siri.org.uk/siri"><ServiceDelivery><VehicleMonitoringDelivery>{body}</VehicleMonitoringDelivery></ServiceDelivery></Siri>'

    # The planner
    def stop(self, b, i):
        along = (i if b.way == "outbound" else STOPS - 1 - i) * STEP_M
        t = iso(b.planned + i * STEP_S)
        return {"name": f"{b.way} {i}", "stopId": f"test_{b.way}{i}", "lat": LAT, "lon": LON + along / M_PER_LON, "scheduledDeparture": t, "scheduledArrival": t}

    def trip_id(self, b):
        local = dt.datetime.fromtimestamp(b.planned, common.UK)
        return f"{local:%Y%m%d}_{local:%H:%M}_test_{b.line}{b.way}{local:%H%M}"

    def stoptimes(self, q):
        after = common.parse_time(q["time"]) if "pageCursor" not in q else float(q["pageCursor"])
        mine = sorted((b for b in self.buses if q["stopId"] == f"test_{b.way}0" and b.planned >= after), key=lambda b: (b.planned, b.line))
        page = mine[:30]  # small pages, so reading on is tested
        return {"nextPageCursor": str(page[-1].planned + 1) if page else "", "stopTimes": [
            {"place": self.stop(b, 0), "tripId": self.trip_id(b), "routeShortName": b.line, "directionId": "0" if b.way == "outbound" else "1",
             "headsign": f"{b.way.title()} End", "tripFrom": self.stop(b, 0), "tripTo": self.stop(b, STOPS - 1)} for b in page]}

    def trip(self, trip_id):
        b = next(b for b in self.buses if self.trip_id(b) == trip_id)
        stops = [self.stop(b, i) for i in range(STOPS)]
        return {"legs": [{"mode": "BUS", "from": stops[0], "to": stops[-1], "intermediateStops": stops[1:-1],
                          "legGeometry": {"points": polyline([(s["lat"], s["lon"]) for s in stops]), "precision": 6}}]}


def settings(world, folder, **more):
    return common.check_config({"box": [51.4, 51.5, -2.75, -2.5], "db": str(Path(folder) / "r.db"), "contact": CONTACT, "min_free_mb": 1,
                                "bods_url": f"{world.url}/bods", "planner_url": f"{world.url}/planner", "planner_gap_seconds": 0,
                                "route": [{"line": n, "stops": ["test_outbound0", "test_inbound0"]} for n in ("T1", "T2")], **more})


def at(day, hour, minute=0):
    y, m, d = map(int, day.split("-"))
    return int(dt.datetime(y, m, d, hour, minute, tzinfo=common.UK).timestamp())


def true_errors(b, polls):
    """What the app must have got wrong about this bus, from its true movement alone."""
    cells = {}
    for now in range(b.planned - 3600, b.planned + RUN_S + 5400, 60):
        last = max((p for p in range(now - now % 30, now - 90, -30) if p in polls and b.there(p - b.lag)), default=None)
        if now not in polls:
            continue
        for i in range(1, STOPS):
            sched = b.planned + i * STEP_S
            actual = b.start + i * STEP_S * (1 + b.rate)
            if last is None:
                if now < b.start and 0 <= sched - now <= 3600 and not b.offset:
                    kind, eta = "timetable", sched
                else:
                    continue
            else:
                done = b.progress(last - b.lag)
                if done >= i * STEP_S - 40 / STEP_M * STEP_S:
                    continue  # it's at the stop or past it
                kind = "near" if b.offset else "exact"
                late = b.offset + b.rate * done
                if b.offset and last - b.lag < b.start:
                    late = last - b.lag - b.planned if last - b.lag >= b.planned else 0
                eta = max(now, sched + late)
            ahead = (eta - now) / 60
            cells.setdefault(f"{kind}|{'0-5' if ahead < 5 else '5-10' if ahead < 10 else '10-20' if ahead < 20 else '20+'}", []).append((actual - eta) / 60)
    return cells


def plain_percentiles(groups):
    """The same idea as learner.percentiles, written the dull way: repeat every bus up to the same number of readings."""
    pool = sorted(e for g in groups for e in (sorted(g)[int((i + 0.5) * len(g) / 200)] for i in range(200)))
    return [pool[int(k / 20 * len(pool))] for k in range(1, 20)]


class WholeThing(unittest.TestCase):
    """Eight days across the end of summer time, polled every 30 s over HTTP, then learnt."""
    @classmethod
    def setUpClass(cls):
        rng = random.Random(7)
        cls.days = [common.day_after("2026-10-21", i) for i in range(8)]
        buses = []
        for day in cls.days:
            for way in ("outbound", "inbound"):  # both ends set off at the same minute
                buses += [Bus("T1", way, at(day, 10, m), rng.uniform(-0.12, 0.35)) for m in range(0, 60, 10)]
                buses += [Bus("T1", way, at(day, 11, m), rng.uniform(-0.12, 0.35)) for m in range(0, 60, 10)]
                buses += [Bus("T2", way, at(day, h, m), rng.uniform(0.1, 0.5), offset=240) for h in (10, 11) for m in range(0, 60, 15)]
        cls.day = cls.days[3]
        first = [b for b in buses if b.line == "T1" and b.way == "outbound" and b.planned >= at(cls.day, 10)]
        cls.gone, cls.hidden = first[1], first[8]
        cls.gone.runs = cls.hidden.runs = False  # both cancelled: one while we listen, one during an outage
        cls.world = w = World(buses)
        w.down = [(cls.hidden.planned - 60, cls.hidden.planned + 25 * 60)]
        cls.folder = tempfile.TemporaryDirectory()
        cls.cfg = settings(w, cls.folder.name, upload_url=f"{w.url}/spread")
        cls.logs, cls.polls = [], set()
        log = lambda m: cls.logs.append(m)
        with mock.patch.dict(os.environ, {"SPREAD_KEY": SPREAD}), mock.patch.object(recorder, "log", log):
            for i, day in enumerate([*cls.days, common.day_after(cls.days[-1])]):
                w.now = at(day, 4, 25)
                db = common.open_db(cls.cfg["db"])
                if i == 5:
                    cls.trips_by_then = w.asked.count("/planner/trip")
                assert learner.night(cls.cfg, db, w.now, log, threading.Event()), cls.logs
                db.close()
                if day not in cls.days:
                    break
                rec = recorder.Recorder(cls.cfg, KEY, clock=lambda: w.now)
                old = Bus("T1", "outbound", at(day, 9), 0)
                for n, now in enumerate(range(at(day, 9, 30), at(day, 13, 15), 30)):
                    w.now = now
                    # Also in the feed: a report half an hour old, one from the future, and a route we didn't ask for.
                    w.extra = w.activity(old, now - 1800) + w.activity(old, now + 900) + w.activity(Bus("X9", "outbound", now, 0), now)
                    try:
                        rec.poll()
                        cls.polls.add(now)
                    except common.FetchError:
                        pass
                    if n % 20 == 19:
                        assert rec.save()
                    if n == 200:
                        rec = recorder.Recorder(cls.cfg, KEY, clock=lambda: w.now)  # restarted, having just saved at 199 or lost one reading
                assert rec.save()
        cls.db = common.open_db(cls.cfg["db"])
        cls.table = json.loads((Path(cls.folder.name) / "spread.json").read_text())
        if os.environ.get("KEEP_SPREAD"):
            Path(os.environ["KEEP_SPREAD"]).write_text(json.dumps(cls.table))

    @classmethod
    def tearDownClass(cls):
        cls.db.close()
        cls.world.close()
        cls.folder.cleanup()

    def check(self, cell, ours, truth):
        self.assertGreaterEqual(len(truth), 60, cell)
        self.assertAlmostEqual(ours["n"], len(truth), delta=len(truth) * 0.03, msg=cell)
        gaps = [abs(a - b) for a, b in zip(ours["q"], plain_percentiles(truth))]
        self.assertLess(max(gaps), 0.15, (cell, ours["q"], plain_percentiles(truth)))
        self.assertLess(sum(gaps) / 19, 0.08, cell)

    def test_recovers_the_true_errors(self):
        truth = {}
        for b in self.world.buses:
            if b.runs:
                for cell, e in true_errors(b, self.polls).items():
                    truth.setdefault(b.line, {}).setdefault(cell, []).append(e)
        for cell in [f"{k}|{a}" for k in ("exact", "timetable") for a in ("0-5", "5-10", "10-20", "20+")]:
            if cell == "timetable|0-5":
                continue  # buses here always show up 5 minutes before they start, so the app never needs it
            self.check(cell, self.table["routes"]["T1"][cell], truth["T1"][cell])
        for a in ("0-5", "5-10", "10-20", "20+"):
            self.check(f"near|{a}", self.table["routes"]["T2"][f"near|{a}"], truth["T2"][f"near|{a}"])
        self.assertNotIn("exact|5-10", self.table["routes"]["T2"])  # its timetable is 4 minutes out, so never an exact match

    def test_sign_and_size_are_right(self):
        q = self.table["routes"]["T1"]["exact|10-20"]["q"]
        self.assertLess(q[0], -0.5)     # buses gaining time come early: negative
        self.assertGreater(q[18], 3)    # and those losing it come late
        self.assertAlmostEqual(q[9], 0.115 * 15, delta=0.6)  # the middle bus loses 11.5% of about 15 minutes

    def test_an_outage_is_not_a_missing_bus(self):
        row = self.db.execute("SELECT planned, not_seen, unsure FROM scored WHERE day=? AND line='T1'", (self.day,)).fetchone()
        self.assertEqual(row[:2], (24, 1))
        self.assertGreaterEqual(row[2], 1)
        others = self.db.execute("SELECT SUM(not_seen), SUM(unsure) FROM scored WHERE NOT (day=? AND line='T1')", (self.day,)).fetchone()
        self.assertEqual(others, (0, 0))

    def test_only_good_reports_are_kept(self):
        self.assertEqual({r[0] for r in self.db.execute("SELECT DISTINCT line FROM run")}, {"T1", "T2"})
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM ping WHERE got - t > 600 OR t - got > 120").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM run WHERE vehicle='T1-outbound-0900'").fetchone()[0], 0)
        counts = dict(self.db.execute("SELECT name, SUM(n) FROM counter GROUP BY name"))
        self.assertGreater(counts["future"] + counts.get("stale", 0), 1000)

    def test_planner_is_asked_little_and_politely(self):
        trips = self.world.asked.count("/planner/trip")
        self.assertEqual(trips, 24 + 16)  # one day's worth: the other days reuse them, even after the clocks change
        self.assertEqual(self.trips_by_then, trips)
        self.assertEqual(self.world.agents, {f"HomeTimeRecorder/1 ({CONTACT})"})

    def test_upload(self):
        auth, table = self.world.uploads[-1]
        self.assertEqual(auth, f"Bearer {SPREAD}")
        self.assertEqual(table, self.table)
        self.assertEqual((table["v"], table["made"], table["days"]), (1, common.day_after(self.days[-1]), 8))
        self.assertLessEqual(len(self.world.uploads), 8)  # at most one a night

    def test_nothing_private_in_the_log(self):
        text = "\n".join(self.logs)
        for private in (KEY, SPREAD, "T1", "T2", "test_", CONTACT, "127.0.0.1"):
            self.assertNotIn(private, text)

    def test_changed_maths_scores_old_days_again(self):
        with mock.patch.object(learner, "maths", lambda: "other"), mock.patch.object(learner, "score") as score:
            learner.score_days(self.cfg, self.db, self.world.now, common.service_day(self.world.now), print, threading.Event())
        self.assertEqual(score.call_count, 16)


class Small(unittest.TestCase):
    def setUp(self):
        self.t0 = at("2026-11-04", 10)
        self.bus = Bus("T1", "outbound", self.t0, 0)
        self.world = World([self.bus])
        self.world.now = self.t0 + 300
        self.folder = tempfile.TemporaryDirectory()
        self.cfg = settings(self.world, self.folder.name)
        self.logs = []
        patch = mock.patch.object(recorder, "log", self.logs.append)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(self.folder.cleanup)
        self.addCleanup(self.world.close)
        self.rec = recorder.Recorder(self.cfg, KEY, clock=lambda: self.world.now)

    def poll(self, times=1):
        for _ in range(times):
            self.rec.poll()
            self.world.now += 30

    def rows(self, q):
        db = common.open_db(self.cfg["db"])
        try:
            return db.execute(q).fetchall()
        finally:
            db.close()

    def test_nothing_touches_the_disk_until_a_save(self):
        self.poll(10)
        self.assertEqual(os.listdir(self.folder.name), [])
        self.assertTrue(self.rec.save())
        self.assertEqual(self.rows("SELECT COUNT(*) FROM ping"), [(10,)])
        self.assertEqual(self.rows("SELECT b - a FROM span"), [(270,)])

    def test_a_full_disk_loses_nothing_and_is_mentioned_once(self):
        self.poll(3)
        self.assertTrue(self.rec.save())
        with mock.patch.object(recorder, "open_db", side_effect=sqlite3.OperationalError("database or disk is full")):
            for _ in range(3):
                self.poll(3)
                self.assertFalse(self.rec.save())
        self.assertEqual(len([m for m in self.logs if "can't save" in m]), 1)
        self.assertTrue(self.rec.save())
        self.assertEqual(self.rows("SELECT COUNT(*) FROM ping"), [(12,)])
        self.assertEqual(len(self.rows("SELECT * FROM span")), 1)

    def test_a_really_full_database_is_rolled_back_whole(self):
        self.poll(2)
        self.assertTrue(self.rec.save())
        real = common.open_db

        def tiny(path):
            db = real(path)
            db.execute("PRAGMA max_page_count = 1")  # SQLite won't go below its present size, so the next new page fails: SQLITE_FULL
            return db
        self.world.buses = [Bus("T1", "outbound", self.t0 + 60 * i, 0) for i in range(5)]
        self.poll(60)
        with mock.patch.object(recorder, "open_db", tiny):
            self.assertFalse(self.rec.save())
        self.assertIn("full", self.rec.trouble)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM ping"), [(2,)])
        self.assertTrue(self.rec.save())
        self.assertGreater(self.rows("SELECT COUNT(*) FROM ping")[0][0], 100)

    def test_stops_writing_before_the_disk_is_full(self):
        self.cfg["min_free_mb"] = 10**12
        self.poll()
        self.assertFalse(self.rec.save())
        self.assertIn("MB free", self.rec.trouble)

    def test_memory_is_capped_and_the_hole_shows_in_the_uptime(self):
        with mock.patch.object(recorder, "HOLD_S", 120):
            self.poll(20)
        self.assertLessEqual(len(self.rec.polls), 5)
        self.rec.save()
        self.assertLessEqual(self.rows("SELECT MAX(b - a) FROM span")[0][0], 120)

    def test_gaps_split_the_uptime_and_one_missed_poll_does_not(self):
        self.poll(3)
        self.world.now += 30
        self.poll(3)
        self.world.now += 300
        self.poll(3)
        self.rec.save()
        self.assertEqual(self.rows("SELECT b - a FROM span ORDER BY a"), [(180,), (60,)])

    def test_a_stuck_feed_does_not_count_as_listening(self):
        self.poll(2)
        with mock.patch.object(self.world, "siri", return_value=self.world.siri()):
            self.world.now += 1200
            self.poll(5)
        self.assertEqual(len(self.rec.polls), 2)

    def test_the_same_report_again_is_one_report_even_after_a_restart(self):
        self.poll()
        self.rec.save()
        self.world.now -= 30
        again = recorder.Recorder(self.cfg, KEY, clock=lambda: self.world.now)
        again.poll()
        again.poll()
        again.save()
        self.assertEqual(self.rows("SELECT COUNT(*) FROM ping"), [(1,)])
        self.assertEqual(again.counts, {})

    def test_a_wrong_clock_records_nothing(self):
        self.world.clock_off = 5000
        with self.assertRaisesRegex(common.FetchError, "clock"):
            self.rec.poll()
        self.assertEqual(self.rec.polls, [])

    def test_failures_never_show_the_key_and_back_off(self):
        self.world.status = 500
        errors = []
        for bad in (self.cfg["bods_url"], "http://127.0.0.1:1/x", "https://no such host/", "http://example.org/"):
            self.cfg["bods_url"] = bad
            with self.assertRaises(common.FetchError) as e:
                self.rec.poll()
            errors.append(repr(e.exception) + str(e.exception.__cause__))
        self.assertNotIn(KEY, " ".join(errors))
        E = common.FetchError
        self.assertEqual([recorder.wait_after(E("x", 500), n, 30) for n in (1, 2, 3, 4, 9)], [30, 60, 120, 240, 300])
        self.assertEqual(recorder.wait_after(E("x", 429, 500), 1, 30), 500)
        self.assertEqual(recorder.wait_after(E("x", 401), 1, 30), 600)

    def test_a_cut_off_reply_is_a_failure(self):
        with mock.patch.object(self.world, "siri", return_value=self.world.siri()[:-300]):
            with self.assertRaisesRegex(common.FetchError, "cut short"):
                self.rec.poll()

    def test_days_follow_uk_time(self):
        self.assertEqual(common.day_start("2026-10-25") - common.day_start("2026-10-24"), 25 * 3600)
        self.assertEqual(common.day_start("2026-03-29") - common.day_start("2026-03-28"), 23 * 3600)
        self.assertEqual(common.service_day(at("2026-11-05", 1, 30)), "2026-11-04")
        self.assertEqual(common.service_day(at("2026-11-05", 4)), "2026-11-05")

    def test_old_recordings_go_after_90_days(self):
        self.poll(5)
        self.rec.save()
        db = common.open_db(self.cfg["db"])
        self.addCleanup(db.close)
        for days, left in ((90, 5), (91, 0)):
            learner.tidy(self.cfg, db, 0, common.day_after("2026-11-04", days), print, None)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM ping").fetchone()[0], left)
        self.assertEqual(db.execute("SELECT (SELECT COUNT(*) FROM run) + (SELECT COUNT(*) FROM span)").fetchone()[0], 0)

    def test_planner_limits(self):
        self.world.buses = [Bus("T1", "outbound", self.t0 + 600 * i, 0) for i in range(20)]
        self.cfg["planner_requests_a_night"] = 12
        db = common.open_db(self.cfg["db"])
        self.addCleanup(db.close)
        go = lambda cfg=self.cfg: learner.get_timetable(cfg, db, 0, "2026-11-04", self.logs.append, threading.Event())
        go({**self.cfg, "contact": ""})
        self.assertEqual(self.world.asked, [])  # nameless requests are never sent
        self.world.planner_down = True
        with self.assertRaises(common.FetchError):
            go()
        self.world.planner_down = False
        go()
        go()
        self.assertEqual(len(self.world.asked), 12)  # failures and later tries the same night count too

    def test_settings_are_checked(self):
        with self.assertRaises(common.ConfigError):
            common.check_config({"box": [1, 2, 3, 4], "route": [{"line": "T1", "stops": []}]})
        with self.assertRaisesRegex(common.ConfigError, "unknown"):
            common.check_config({"api_key": "x"})
        common.load_config(HERE / "config.example.toml")

    def test_the_real_program_saves_when_told_to_stop(self):
        self.world.now = int(time.time())
        self.world.buses = [Bus("T1", "outbound", self.world.now - 300, 0)]
        cfg = Path(self.folder.name) / "c.toml"
        cfg.write_text(f'box=[51.4,51.5,-2.75,-2.5]\ndb="{self.cfg["db"]}"\nmin_free_mb=1\nbods_url="{self.world.url}/bods"\n[[route]]\nline="T1"\nstops=[]\n')
        status = Path(self.folder.name) / "s.json"
        env = {**os.environ, "CONFIG": str(cfg), "BODS_API_KEY": KEY, "STATUS_FILE": str(status)}
        p = subprocess.Popen([sys.executable, str(HERE / "recorder.py"), "run"], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        for _ in range(100):
            if status.exists():
                break
            time.sleep(0.1)
        self.assertEqual(subprocess.run([sys.executable, str(HERE / "recorder.py"), "health"], env=env, capture_output=True).returncode, 0)
        p.send_signal(signal.SIGTERM)
        out, _ = p.communicate(timeout=20)
        self.assertEqual(p.returncode, 0, out)
        self.assertNotIn(KEY, out)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM ping"), [(1,)])


if __name__ == "__main__":
    unittest.main()
