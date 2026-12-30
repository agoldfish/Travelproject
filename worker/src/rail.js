/** Live train departures: National Rail's Live Departure Board, from the Rail Data Marketplace. */
import { crsFor } from './stations.js';

// The Marketplace has two products with the same data. A key only works with the one it was made for, so try both.
const PRODUCTS = [
  'https://api1.raildata.org.uk/1010-live-departure-board-dep1_2/LDBWS/api/20220120/GetDepBoardWithDetails',
  'https://api1.raildata.org.uk/1010-live-arrival-and-departure-boards-arr-and-dep1_1/LDBWS/api/20220120/GetArrDepBoardWithDetails',
];
const TIMEOUT_MS = 8000;
let working = 0; // index of the product that answered last

/**
 * Trains from one station that call at another, in the next two hours. from/to are planner station codes.
 * Returns [{ std, etd, platform, cancelled, reason, operator, destination, sta, eta }] where sta/eta are for the
 * station you're going to. Throws { status } on trouble; status 400 means an unknown station.
 */
export async function fetchTrains(env, from, to, onCall) {
  const a = crsFor(from), b = crsFor(to);
  if (!a || !b) throw Object.assign(new Error('unknown station'), { status: 400 });
  const query = `/${a}?numRows=10&timeWindow=120&filterCrs=${b}&filterType=to`;
  let failed;
  for (const i of [working, 1 - working]) {
    onCall?.();
    const res = await fetch(PRODUCTS[i] + query, {
      headers: { 'x-apikey': String(env.RAIL_API_KEY).trim(), Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; home-time)' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) { working = i; return parseBoard(await res.json(), b); }
    failed ||= res.status;
    if (res.status === 429) break; // too many requests: asking again would only make it worse
  }
  throw Object.assign(new Error(`National Rail replied ${failed}`), { status: failed });
}

const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The useful bits of a departure board, for trains calling at `toCrs`. */
export function parseBoard(board, toCrs) {
  return (board?.trainServices || []).filter((s) => s && text(s.std)).map((s) => {
    // A train that divides has one list of stops for each part.
    const stop = (s.subsequentCallingPoints || []).flatMap((p) => p.callingPoint || []).find((c) => c.crs === toCrs);
    return {
      std: s.std,
      etd: text(s.etd),
      platform: text(s.platform),
      // Cancelled for you if the train still runs but skips your station.
      cancelled: s.isCancelled === true || /^cancelled$/i.test(s.etd || '') || stop?.isCancelled === true || /^cancelled$/i.test(stop?.et || ''),
      reason: text(s.cancelReason) || text(s.delayReason),
      operator: text(s.operator),
      destination: text(s.destination?.[0]?.locationName),
      sta: text(stop?.st),
      eta: text(stop?.et),
    };
  });
}

let checked = null; // { at, result }: /health is public, so don't let it use up the key's requests
/** Does the key work? 'ok', 'not set up' or what National Rail said. */
export async function checkRail(env, now = Date.now(), onCall) {
  if (!env.RAIL_API_KEY) return 'not set up';
  if (checked && now - checked.at < 5 * 60e3) return checked.result;
  let result = 'ok';
  try { await fetchTrains(env, 'BRSTLTM', 'BRSTPWY', onCall); } catch (e) {
    result = e.status === 401 || e.status === 403 ? 'National Rail refused RAIL_API_KEY: check the key and that you are subscribed to Live Departure Board' : e.status ? e.message : 'could not reach National Rail';
  }
  checked = { at: now, result };
  return result;
}
