// Made-up bus runs, trains and journeys for tests: a straight road north from central Bristol, one stop a minute.
// Public places only: "home" is Bristol Parkway station.
export const MIN = 60e3, T = Date.parse('2026-12-02T17:00:00Z');
export const HOME = { lat: 51.5138, lon: -2.5427 };
export const iso = (t) => new Date(t).toISOString();
export const at = (i) => [51.45 + i * 0.004, -2.58]; // where stop i is

function encode(pts) { // polyline, precision 6
  let out = '', p = [0, 0];
  for (const q of pts) q.forEach((x, i) => {
    const v = Math.round(x * 1e6);
    let d = v - p[i]; p[i] = v; d = d < 0 ? ~(d << 1) : d << 1;
    while (d >= 32) { out += String.fromCharCode((32 | (d & 31)) + 63); d >>= 5; }
    out += String.fromCharCode(d + 63);
  });
  return out;
}

/** One bus run, leaving stop 0 at t0. `delay` (minutes) and `hidden` (no live signal) can change as a test goes on. */
export class Run {
  constructor(id, t0, { line = 'Y1', delay = 0, n = 31, hidden = false } = {}) { Object.assign(this, { id, t0, line, delay, n, hidden }); }
  stop(i) { const t = iso(this.t0 + i * MIN); return { name: `Stop ${i}`, stopId: `gb-dft-bods_S${i}`, lat: at(i)[0], lon: at(i)[1], scheduledDeparture: t, scheduledArrival: t, departure: t, arrival: t }; }
  leg(a, b, more = {}) {
    return { mode: 'BUS', tripId: this.id, routeShortName: this.line, headsign: 'North', directionId: '0', duration: (b - a) * 60, startTime: iso(this.t0 + a * MIN), endTime: iso(this.t0 + b * MIN),
      from: this.stop(a), to: this.stop(b), intermediateStops: Array.from({ length: b - a - 1 }, (_, k) => this.stop(a + 1 + k)), ...more };
  }
  trip() { return { legs: [{ ...this.leg(0, this.n - 1), legGeometry: { points: encode(Array.from({ length: this.n }, (_, i) => at(i))), precision: 6 } }] }; }
  pos(now) { return Math.max(0, Math.min(this.n - 1, (now - this.t0) / MIN - this.delay)); }
  vehicle(now) { const [lat, lon] = at(this.pos(now)); return { line: this.line, lat, lon, recordedAt: iso(now), originAimedDeparture: iso(this.t0), direction: 'outbound', destination: 'North', vehicleRef: this.id }; }
}
export const walk = (a, b, to = {}) => ({ mode: 'WALK', duration: (b - a) / 1000, startTime: iso(a), endTime: iso(b), from: {}, to });
export const train = (id, dep, arr, more = {}) => ({ mode: 'REGIONAL_RAIL', tripId: id, agencyName: 'GWR', duration: (arr - dep) / 1000, startTime: iso(dep), endTime: iso(arr), headsign: 'Parkway',
  from: { name: 'Bristol Temple Meads', stopId: 'gb-national-rail_9100BRSTLTM4', lat: at(20)[0], lon: at(20)[1], scheduledDeparture: iso(dep) },
  to: { name: 'Bristol Parkway', stopId: 'gb-national-rail_9100BRSTPWY', lat: HOME.lat, lon: HOME.lon, scheduledArrival: iso(arr) }, ...more });
export const journey = (...legs) => ({ startTime: legs[0].startTime, endTime: legs.at(-1).endTime, transfers: Math.max(0, legs.filter((l) => l.mode !== 'WALK').length - 1), legs });
