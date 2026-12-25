"""Shared by the recorder and the learner: settings, UK days, the database and web requests."""
import datetime as dt
import email.utils
import json
import os
import re
import sqlite3
import tomllib
import urllib.error
import urllib.parse
import urllib.request
import zlib
from pathlib import Path
from zoneinfo import ZoneInfo

VERSION = "1"
UK = ZoneInfo("Europe/London")
DAY_STARTS = 4  # a "day" runs from 04:00 to 04:00 UK time, so the last buses belong to the evening before

DEFAULTS = {
    "db": "/data/recorder.db", "poll_seconds": 30, "write_every_minutes": 10, "keep_days": 90, "learn_days": 60,
    "min_free_mb": 500, "contact": "", "bods_url": "https://data.bus-data.dft.gov.uk/api/v1/datafeed/",
    "planner_url": "https://api.transitous.org/api/v1", "planner_requests_a_night": 120, "planner_gap_seconds": 3,
    "upload_url": "",
}


class ConfigError(Exception):
    pass


def load_config(path):
    try:
        with open(path, "rb") as f:
            raw = tomllib.load(f)
    except FileNotFoundError:
        raise ConfigError(f"{path} is missing: copy config.example.toml to config.toml first") from None
    except tomllib.TOMLDecodeError as e:
        raise ConfigError(f"{path}: {e}") from None
    return check_config(raw)


def check_config(raw):
    unknown = set(raw) - set(DEFAULTS) - {"box", "route"}
    if unknown:
        raise ConfigError(f"unknown settings: {', '.join(sorted(unknown))}")
    c = {**DEFAULTS, **raw}
    for k, default in DEFAULTS.items():
        if isinstance(c[k], bool) or not isinstance(c[k], (int, float) if isinstance(default, int) else str):
            raise ConfigError(f"{k} has the wrong type")
    if not 10 <= c["poll_seconds"] <= 45:
        raise ConfigError("poll_seconds must be 10 to 45 (gaps over 90 s can't be used)")
    if not 1 <= c["write_every_minutes"] <= 60:
        raise ConfigError("write_every_minutes must be 1 to 60")
    if not 1 <= c["learn_days"] <= c["keep_days"]:
        raise ConfigError("learn_days must be from 1 to keep_days")
    if c["planner_gap_seconds"] < 0 or c["planner_requests_a_night"] < 0:
        raise ConfigError("planner settings can't be negative")
    box = c.get("box")
    if not (isinstance(box, list) and len(box) == 4 and all(isinstance(x, (int, float)) for x in box)
            and 49 <= box[0] < box[1] <= 61 and -9 <= box[2] < box[3] <= 2.5):
        raise ConfigError("box must be [min lat, max lat, min lon, max lon] in Great Britain")
    routes = c.get("route")
    if not isinstance(routes, list) or not routes:
        raise ConfigError("add at least one [[route]]")
    for r in routes:
        if not isinstance(r, dict) or not re.fullmatch(r"[A-Za-z0-9]{1,8}", str(r.get("line", ""))):
            raise ConfigError("each route needs a line like \"Y1\"")
        if not isinstance(r.get("stops"), list) or not all(isinstance(s, str) and s for s in r["stops"]):
            raise ConfigError(f"route {r['line']} needs stops = [\"...\"]")
        r["line"] = r["line"].upper()
    if len({r["line"] for r in routes}) != len(routes):
        raise ConfigError("a route is listed twice")
    return c


# ---------------- UK days ----------------

def service_day(t):
    d = dt.datetime.fromtimestamp(t, UK)
    return (d.date() if d.hour >= DAY_STARTS else d.date() - dt.timedelta(days=1)).isoformat()


def day_start(day):
    """04:00 UK time, so the day the clocks change is 23 or 25 hours long, as it should be."""
    d = dt.date.fromisoformat(day)
    return int(dt.datetime(d.year, d.month, d.day, DAY_STARTS, tzinfo=UK).timestamp())


def day_after(day, n=1):
    return (dt.date.fromisoformat(day) + dt.timedelta(days=n)).isoformat()


def parse_time(s):
    """Seconds since 1970, or None. A time with no zone is taken as UTC."""
    try:
        d = dt.datetime.fromisoformat(s.strip())
    except (ValueError, AttributeError):
        return None
    return (d if d.tzinfo else d.replace(tzinfo=dt.timezone.utc)).timestamp()


# ---------------- database ----------------

SCHEMA = """
CREATE TABLE IF NOT EXISTS run (              -- one bus on one journey
  id INTEGER PRIMARY KEY, day TEXT, line TEXT, line_ref TEXT, operator TEXT, direction TEXT, start_aimed TEXT,
  journey_ref TEXT, vehicle TEXT, block TEXT, origin_ref TEXT, dest_ref TEXT, dest TEXT,
  UNIQUE (day, line, operator, vehicle, direction, start_aimed, journey_ref));
CREATE TABLE IF NOT EXISTS ping (             -- t: when the bus reported; got: when we heard (UTC seconds)
  run INTEGER, t INTEGER, got INTEGER, lat REAL, lon REAL, bearing INTEGER, PRIMARY KEY (run, t)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS span (a INTEGER PRIMARY KEY, b INTEGER);  -- times the recorder was hearing buses
CREATE TABLE IF NOT EXISTS counter (day TEXT, name TEXT, n INTEGER, PRIMARY KEY (day, name)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS plan (             -- timetabled runs
  day TEXT, line TEXT, trip_id TEXT, start TEXT, trip TEXT, leg TEXT, PRIMARY KEY (day, line, trip_id, start)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS trip (key TEXT PRIMARY KEY, day TEXT, body BLOB);  -- cached route shapes and times
CREATE TABLE IF NOT EXISTS score (day TEXT, line TEXT, bus INTEGER, cell TEXT, e TEXT,
  PRIMARY KEY (day, line, bus, cell)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS scored (day TEXT, line TEXT, maths TEXT, planned INTEGER, no_shape INTEGER, seen INTEGER,
  not_seen INTEGER, unsure INTEGER, PRIMARY KEY (day, line)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
"""


def open_db(path):
    db = sqlite3.connect(path, timeout=60, isolation_level=None)
    try:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=NORMAL")
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='meta'").fetchone():
            db.executescript(SCHEMA)
    except BaseException:
        db.close()
        raise
    return db


class writing:
    """One transaction: all of it is saved or none of it is."""
    def __init__(self, db):
        self.db = db

    def __enter__(self):
        self.db.execute("BEGIN IMMEDIATE")
        return self.db

    def __exit__(self, kind, *_):
        if kind is None:
            self.db.execute("COMMIT")
        elif self.db.in_transaction:
            self.db.execute("ROLLBACK")


def get_meta(db, key):
    row = db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else None


def set_meta(db, key, value):
    db.execute("INSERT INTO meta VALUES (?,?) ON CONFLICT (key) DO UPDATE SET value=excluded.value", (key, str(value)))


def write_file(path, text):
    """Swap the new file in whole, so a power cut can't leave half of one."""
    tmp = Path(f"{path}.part")
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


# ---------------- web requests ----------------

class FetchError(Exception):
    """Says what went wrong but never the address: BODS takes its key in there."""
    def __init__(self, what, status=None, retry_after=None):
        super().__init__(what)
        self.status, self.retry_after = status, retry_after


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None  # following one could hand a key to another address


_opener = urllib.request.build_opener(_NoRedirect)


def fetch(url, params=None, headers=None, method="GET", body=None, timeout=20, limit=40_000_000):
    """Returns (bytes, the server's clock or None)."""
    if params:
        url += "?" + urllib.parse.urlencode(params, safe=",")
    host = urllib.parse.urlsplit(url)
    if host.scheme != "https" and host.hostname not in ("127.0.0.1", "localhost"):
        raise FetchError("the address must start with https://")
    try:
        req = urllib.request.Request(url, data=body, method=method, headers={"Accept-Encoding": "gzip", **(headers or {})})
        with _opener.open(req, timeout=timeout) as r:
            data = r.read(limit + 1)
            if r.headers.get("Content-Encoding") == "gzip":
                data = zlib.decompressobj(31).decompress(data, limit + 1)
            date = r.headers.get("Date")
    except urllib.error.HTTPError as e:
        wait = e.headers.get("Retry-After", "") if e.headers else ""
        e.close()
        raise FetchError(f"HTTP {e.code}", e.code, int(wait) if wait.isdigit() else None) from None
    except urllib.error.URLError as e:
        raise FetchError(type(e.reason).__name__ if isinstance(e.reason, Exception) else "no connection") from None
    except Exception as e:  # timeouts, cut-off replies, a bad address: only the kind is safe to repeat
        raise FetchError(type(e).__name__) from None
    if len(data) > limit:
        raise FetchError("the reply was too big")
    try:
        clock = email.utils.parsedate_to_datetime(date).timestamp() if date else None
    except ValueError:
        clock = None
    return data, clock


def fetch_json(*args, **kw):
    data, _ = fetch(*args, **kw)
    try:
        return json.loads(data)
    except ValueError:
        raise FetchError("the reply wasn't JSON") from None
