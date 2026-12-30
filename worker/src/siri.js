/** BODS (Bus Open Data Service) live bus positions: fetching and SIRI-VM parsing. */

const BODS = 'https://data.bus-data.dft.gov.uk/api/v1/datafeed/';
// Ignore reports older than this. BODS keeps some for hours; a live sample on 10 Dec 2026 found 13% of
// Bristol reports were over 5 min old (up to 27 min), from buses that had stopped reporting.
export const MAX_AGE_MIN = 10;
const TIMEOUT_MS = 8000;

/**
 * Buses on one route, or several (an array), inside a box. box = [minLat, maxLat, minLon, maxLon].
 * Throws on network/HTTP errors.
 */
export async function fetchVehicles(apiKey, lines, box, { cacheTtl, now = Date.now(), onCall } = {}) {
  const [minLat, maxLat, minLon, maxLon] = box;
  // BODS wants minLon,minLat,maxLon,maxLat (longitude first).
  const url = `${BODS}?boundingBox=${minLon},${minLat},${maxLon},${maxLat}&api_key=${encodeURIComponent(apiKey)}`;
  const get = () => {
    onCall?.(); // counted before asking, as a failed call counts too
    return fetch(url, {
      headers: { Accept: 'text/xml, */*' }, // BODS answers 406 to application/xml
      signal: AbortSignal.timeout(TIMEOUT_MS), // BODS sometimes hangs; don't hold the request open
      ...(cacheTtl ? { cf: { cacheTtl } } : {}),
    });
  };
  let res;
  try {
    res = await get();
    if (res.status >= 500 || res.status === 429) throw Object.assign(new Error(`BODS replied ${res.status}`), { status: res.status });
  } catch {
    // One quick retry: most BODS hiccups (timeouts, 502/503) clear within a second or two.
    await new Promise((r) => setTimeout(r, 400));
    res = await get();
  }
  if (!res.ok) { const e = new Error(`BODS replied ${res.status}`); e.status = res.status; throw e; }
  const want = [lines].flat().map((l) => String(l).toLowerCase());
  const oldest = now - MAX_AGE_MIN * 60e3;
  return parseSiriVm(await res.text(), want).filter((v) => !(Date.parse(v.recordedAt) < oldest));
}

/**
 * Extracts the useful bits of every <VehicleActivity> in a SIRI-VM document. With `want` (lower-case route
 * numbers), other routes are skipped after reading only their route number: most of an area's buses are on
 * other routes, and the Worker's free plan allows 10 ms of processor time. That's also why this steps through
 * the text with indexOf: matching each block with a pattern took several times longer.
 */
export function parseSiriVm(xml, want) {
  const out = [];
  const wanted = want && new Set([want].flat());
  const p = /<(\w+:)?VehicleActivity[\s>]/.exec(xml)?.[1] || ''; // namespace prefix, if the feed uses one
  const open = `<${p}VehicleActivity`, close = `</${p}VehicleActivity>`;
  for (let at = 0, end; (at = xml.indexOf(open, at)) >= 0; at = end) {
    end = xml.indexOf(close, at);
    if (end < 0) break; // cut short
    const tag = (name) => field(xml, p + name, at, end);
    const lineRef = tag('LineRef');
    const line = tag('PublishedLineName') || lineRef || '';
    if (wanted && !wanted.has(line.toLowerCase()) && !wanted.has((lineRef || '').toLowerCase())) continue;
    const lat = num(tag('Latitude'));
    const lon = num(tag('Longitude'));
    if (lat == null || lon == null || (lat === 0 && lon === 0)) continue;
    out.push({
      line,
      lineRef,
      direction: tag('DirectionRef'),
      operator: tag('OperatorRef'),
      origin: clean(tag('OriginName')),
      originRef: tag('OriginRef'),
      destinationRef: tag('DestinationRef'),
      destination: clean(tag('DestinationName')),
      originAimedDeparture: tag('OriginAimedDepartureTime'),
      lat,
      lon,
      bearing: num(tag('Bearing')),
      recordedAt: tag('RecordedAtTime'),
      vehicleRef: tag('VehicleRef'),
      journeyRef: tag('DatedVehicleJourneyRef') || tag('VehicleJourneyRef'),
    });
  }
  // BODS sometimes repeats a vehicle; keep its newest report.
  const latest = new Map();
  for (const v of out) {
    const k = `${v.operator}|${v.vehicleRef}|${v.originAimedDeparture}`;
    const prev = latest.get(k);
    if (!prev || (v.recordedAt || '') > (prev.recordedAt || '')) latest.set(k, v);
  }
  return [...latest.values()];
}

/** Text of the first <name> between two places in the document, or null. */
function field(xml, name, from, to) {
  for (let i = from; (i = xml.indexOf(`<${name}`, i)) >= 0 && i < to;) {
    i += name.length + 1;
    const c = xml.charCodeAt(i);
    if (c !== 62 && c > 32) continue; // a longer name that starts the same
    const start = xml.indexOf('>', i) + 1, end = xml.indexOf('<', start);
    if (start === 0 || end < 0 || end > to) return null;
    if (xml.startsWith(`</${name}>`, end)) return decode(xml.slice(start, end).trim());
  }
  return null;
}
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const clean = (v) => (v ? v.replace(/_/g, ' ') : v);
const decode = (v) => (!v.includes('&') ? v : v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&'));
