/** BODS (Bus Open Data Service) live bus positions: fetching and SIRI-VM parsing. */

const BODS = 'https://data.bus-data.dft.gov.uk/api/v1/datafeed/';
// Ignore reports older than this. BODS keeps some for hours; a live sample on 10 Dec 2026 found 13% of
// Bristol reports were over 5 min old (up to 27 min), from buses that had stopped reporting.
export const MAX_AGE_MIN = 10;
const TIMEOUT_MS = 8000;

/**
 * Buses on one route inside a box. box = [minLat, maxLat, minLon, maxLon].
 * Throws on network/HTTP errors.
 */
export async function fetchVehicles(apiKey, line, box, { cacheTtl, now = Date.now() } = {}) {
  const [minLat, maxLat, minLon, maxLon] = box;
  // BODS wants minLon,minLat,maxLon,maxLat (longitude first).
  const url = `${BODS}?boundingBox=${minLon},${minLat},${maxLon},${maxLat}&api_key=${encodeURIComponent(apiKey)}`;
  const get = () => fetch(url, {
    headers: { Accept: 'text/xml, */*' }, // BODS answers 406 to application/xml
    signal: AbortSignal.timeout(TIMEOUT_MS), // BODS sometimes hangs; don't hold the request open
    ...(cacheTtl ? { cf: { cacheTtl } } : {}),
  });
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
  const want = String(line).toLowerCase();
  const oldest = now - MAX_AGE_MIN * 60e3;
  return parseSiriVm(await res.text(), want).filter((v) => !(Date.parse(v.recordedAt) < oldest));
}

/**
 * Extracts the useful bits of every <VehicleActivity> in a SIRI-VM document. With `want` (a lower-case
 * route number), other routes are skipped before reading the rest of their fields: most of an area's
 * buses are on other routes, and the Worker's free plan allows very little processor time.
 */
export function parseSiriVm(xml, want) {
  const out = [];
  const blocks = xml.match(/<(?:\w+:)?VehicleActivity\b[^>]*>[\s\S]*?<\/(?:\w+:)?VehicleActivity>/g) || [];
  for (const b of blocks) {
    const lineRef = tag(b, 'LineRef');
    const line = tag(b, 'PublishedLineName') || lineRef || '';
    if (want && line.toLowerCase() !== want && String(lineRef || '').toLowerCase() !== want) continue;
    const lat = num(tag(b, 'Latitude'));
    const lon = num(tag(b, 'Longitude'));
    if (lat == null || lon == null || (lat === 0 && lon === 0)) continue;
    out.push({
      line,
      lineRef,
      direction: tag(b, 'DirectionRef'),
      operator: tag(b, 'OperatorRef'),
      origin: clean(tag(b, 'OriginName')),
      originRef: tag(b, 'OriginRef'),
      destinationRef: tag(b, 'DestinationRef'),
      destination: clean(tag(b, 'DestinationName')),
      originAimedDeparture: tag(b, 'OriginAimedDepartureTime'),
      lat,
      lon,
      bearing: num(tag(b, 'Bearing')),
      recordedAt: tag(b, 'RecordedAtTime'),
      vehicleRef: tag(b, 'VehicleRef'),
      journeyRef: tag(b, 'DatedVehicleJourneyRef') || tag(b, 'VehicleJourneyRef'),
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

const tagRe = new Map(); // field name → its pattern, made once
function tag(s, name) {
  let re = tagRe.get(name);
  if (!re) tagRe.set(name, (re = new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>([^<]*)</(?:\\w+:)?${name}>`)));
  const m = re.exec(s);
  return m ? decode(m[1].trim()) : null;
}
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const clean = (v) => (v ? v.replace(/_/g, ' ') : v);
const decode = (v) => v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
