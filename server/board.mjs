// Builds the one response the phone downloads: every train due at the chosen
// stations, plus each of those trains' remaining stops (so the phone can show
// "this train reaches Union Sq at 8:41" underground, with no network), plus the
// alerts that touch those lines or stations. Pure: no I/O, `now` is passed in.

export const HORIZON = 90 * 60;        // trains further out than this are left out
export const PER_PLATFORM = 8;         // next N trains per platform direction
export const ALERT_LOOKAHEAD = 36 * 3600; // planned work starting within this window
const DEPARTED_GRACE = 30;             // keep a train ~30 s after its predicted time
const DESCRIPTION_MAX = 1500;

// Realtime stop ids are station id + N/S ("127N"); station ids are 3 characters.
const stationOf = (stopId) => stopId.slice(0, 3);

export function buildArrivals({ trips, stations, now }) {
  const wanted = new Set(stations);
  const platforms = {};
  const kept = [];
  const tripIndex = new Map();
  for (const trip of trips) {
    const first = trip.stops.findIndex((stop) => wanted.has(stationOf(stop.stop)) && stop.time >= now - DEPARTED_GRACE);
    if (first < 0) continue;
    const remaining = trip.stops.slice(first);
    for (const stop of remaining) {
      if (!wanted.has(stationOf(stop.stop)) || stop.time < now - DEPARTED_GRACE || stop.time > now + HORIZON) continue;
      if (!tripIndex.has(trip)) {
        tripIndex.set(trip, kept.length);
        kept.push({ id: trip.tripId, route: trip.routeId, stops: remaining.map((later) => [later.stop, later.time]) });
      }
      (platforms[stop.stop] ??= []).push([tripIndex.get(trip), stop.time]);
    }
  }
  for (const list of Object.values(platforms)) {
    list.sort((left, right) => left[1] - right[1]);
    list.length = Math.min(list.length, PER_PLATFORM);
  }
  // Drop trips that only appeared past the per-platform cut.
  const used = new Set(Object.values(platforms).flatMap((list) => list.map(([index]) => index)));
  const renumber = new Map([...used].sort((left, right) => left - right).map((oldIndex, newIndex) => [oldIndex, newIndex]));
  return {
    platforms: Object.fromEntries(Object.entries(platforms).map(([stop, list]) => [stop, list.map(([index, time]) => [renumber.get(index), time])])),
    trips: [...renumber.keys()].map((index) => kept[index]),
  };
}

function relevantPeriod(periods, now) {
  if (!periods.length) return { start: 0, end: 0 };
  return periods.find((period) => (period.end === 0 || period.end >= now) && period.start <= now + ALERT_LOOKAHEAD) ?? null;
}

export function buildAlerts({ alerts, routes, stations, now }) {
  const wanted = new Set(stations);
  const result = [];
  for (const alert of alerts) {
    const touchesRoute = [...alert.routes].some((route) => routes.has(route));
    const touchesStation = [...alert.stops].some((stop) => wanted.has(stationOf(stop)));
    if (!touchesRoute && !touchesStation) continue;
    const period = relevantPeriod(alert.periods, now);
    if (!period) continue;
    result.push({
      id: alert.id,
      type: alert.type,
      routes: [...alert.routes].filter((route) => routes.has(route)),
      start: period.start,
      end: period.end,
      header: alert.header,
      description: alert.description.length > DESCRIPTION_MAX ? `${alert.description.slice(0, DESCRIPTION_MAX)}…` : alert.description,
    });
  }
  // Happening now first, then by start time.
  const activeNow = (alert) => alert.start <= now;
  return result.sort((left, right) => Number(activeNow(right)) - Number(activeNow(left)) || left.start - right.start);
}

export function buildBoard({ feeds, alertsFeed, stations, stationRoutes, now }) {
  const trips = feeds.flatMap((feed) => feed.trips);
  const { platforms, trips: keptTrips } = buildArrivals({ trips, stations, now });
  const routes = new Set(stations.flatMap((station) => stationRoutes.get(station) ?? []));
  for (const trip of keptTrips) routes.add(trip.route);
  const feedTimes = feeds.map((feed) => feed.timestamp).filter(Boolean);
  return {
    v: 1,
    now,
    feedTime: feedTimes.length ? Math.min(...feedTimes) : 0,
    platforms,
    trips: keptTrips,
    alerts: alertsFeed ? buildAlerts({ alerts: alertsFeed.alerts, routes, stations, now }) : null,
  };
}
