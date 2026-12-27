// Builds the one response the phone downloads: every train and bus due at the
// chosen stops, plus each of those trains' remaining stops (so the phone can show
// "this train reaches Union Sq at 8:41" underground, with no network), plus the
// alerts that touch those lines or stops. Pure: no I/O, `now` is passed in.

export const HORIZON = 90 * 60;        // trains further out than this are left out
export const PER_PLATFORM = 8;         // next N trains per platform direction
export const PER_BUS_STOP = 5;
// Commuter trains are hours apart at some stations. Both directions share a list.
export const RAIL_HORIZON = 3 * 3600;
export const PER_RAIL_STOP = 20;
export const ALERT_LOOKAHEAD = 36 * 3600; // planned work starting within this window
const DEPARTED_GRACE = 30;             // keep a train ~30 s after its predicted time
const DESCRIPTION_MAX = 1500;

// Realtime stop ids are station id + N/S ("127N"); station ids are 3 characters.
const stationOf = (stopId) => stopId.slice(0, 3);
// Bus stop ids already name one side of the street, and railroads give no side.
const wholeId = (stopId) => stopId;

// `departures`: leave out trains that end at the stop, nobody can board them.
export function buildArrivals({ trips, stations, now, placeOf = stationOf, perPlatform = PER_PLATFORM, horizon = HORIZON, departures = false }) {
  const wanted = new Set(stations);
  const platforms = {};
  const kept = [];
  const tripIndex = new Map();
  for (const trip of trips) {
    const first = trip.stops.findIndex((stop) => wanted.has(placeOf(stop.stop)) && stop.time >= now - DEPARTED_GRACE);
    if (first < 0) continue;
    const remaining = trip.stops.slice(first);
    for (const stop of remaining) {
      if (!wanted.has(placeOf(stop.stop)) || stop.time < now - DEPARTED_GRACE || stop.time > now + horizon) continue;
      if (departures && stop === remaining.at(-1)) continue;
      if (!tripIndex.has(trip)) {
        tripIndex.set(trip, kept.length);
        kept.push({ id: trip.tripId, route: trip.routeId, stops: remaining.map((later) => (later.track ? [later.stop, later.time, later.track] : [later.stop, later.time])) });
      }
      (platforms[stop.stop] ??= []).push([tripIndex.get(trip), stop.time]);
    }
  }
  for (const list of Object.values(platforms)) {
    list.sort((left, right) => left[1] - right[1]);
    list.length = Math.min(list.length, perPlatform);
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

// Bus alert text carries HTML entities for invisible joiners.
const cleanText = (text) => text.replace(/&#x200[b-d];|[\u200b-\u200d]/gi, '');

export function buildAlerts({ alerts, routes, stations, now, placeOf = stationOf }) {
  const wanted = new Set(stations);
  const result = [];
  for (const alert of alerts) {
    const touchesRoute = [...alert.routes].some((route) => routes.has(route));
    const touchesStation = [...alert.stops].some((stop) => wanted.has(placeOf(stop)));
    if (!touchesRoute && !touchesStation) continue;
    const period = relevantPeriod(alert.periods, now);
    if (!period) continue;
    const description = cleanText(alert.description);
    result.push({
      id: alert.id,
      type: alert.type,
      routes: [...alert.routes].filter((route) => routes.has(route)),
      start: period.start,
      end: period.end,
      header: cleanText(alert.header),
      description: description.length > DESCRIPTION_MAX ? `${description.slice(0, DESCRIPTION_MAX)}…` : description,
    });
  }
  return sortAlerts(result, now);
}

// Happening now first, then by start time.
function sortAlerts(alerts, now) {
  const activeNow = (alert) => alert.start <= now;
  return alerts.sort((left, right) => Number(activeNow(right)) - Number(activeNow(left)) || left.start - right.start);
}

// Buses or commuter trains, in the same shape; their trips are numbered after
// the ones already on the board.
function addTrips(board, { feed, alertsFeed, stops, stopRoutes, now, ...limits }) {
  const { platforms, trips } = buildArrivals({ trips: feed.trips, stations: stops, now, placeOf: wholeId, ...limits });
  const offset = board.trips.length;
  for (const [stop, list] of Object.entries(platforms)) board.platforms[stop] = list.map(([index, time]) => [index + offset, time]);
  board.trips.push(...trips);
  if (!alertsFeed) return;
  const routes = new Set([...stops.flatMap((stop) => stopRoutes.get(stop) ?? []), ...trips.map((trip) => trip.route)]);
  const alerts = buildAlerts({ alerts: alertsFeed.alerts, routes, stations: stops, now, placeOf: wholeId });
  board.alerts = sortAlerts([...(board.alerts ?? []), ...alerts], now);
}

// `rail`: [{ railroad, stops, feed, alertsFeed }], one per railroad asked for.
export function buildBoard({
  feeds, alertsFeed, stations, stationRoutes, now,
  buses = [], busFeed = null, busAlertsFeed = null, busRoutes = new Map(),
  rail = [], railRoutes = new Map(), bikes = [], docksFeed = null,
}) {
  const trips = feeds.flatMap((feed) => feed.trips);
  const { platforms, trips: keptTrips } = buildArrivals({ trips, stations, now });
  const routes = new Set(stations.flatMap((station) => stationRoutes.get(station) ?? []));
  for (const trip of keptTrips) routes.add(trip.route);
  const feedTimes = feeds.map((feed) => feed.timestamp).filter(Boolean);
  const board = {
    v: 1,
    now,
    feedTime: feedTimes.length ? Math.min(...feedTimes) : 0,
    // These stay 0 when they were asked for but their feed is down.
    busTime: busFeed?.timestamp ?? 0,
    railTimes: Object.fromEntries(rail.map(({ railroad, feed }) => [railroad, feed?.timestamp ?? 0])),
    bikeTime: docksFeed?.timestamp ?? 0,
    platforms,
    trips: keptTrips,
    alerts: alertsFeed ? buildAlerts({ alerts: alertsFeed.alerts, routes, stations, now }) : null,
  };
  if (buses.length && busFeed) addTrips(board, { feed: busFeed, alertsFeed: busAlertsFeed, stops: buses, stopRoutes: busRoutes, now, perPlatform: PER_BUS_STOP });
  for (const { stops, feed, alertsFeed: railAlertsFeed } of rail) {
    if (feed) addTrips(board, { feed, alertsFeed: railAlertsFeed, stops, stopRoutes: railRoutes, now, perPlatform: PER_RAIL_STOP, horizon: RAIL_HORIZON, departures: true });
  }
  board.docks = Object.fromEntries(bikes.flatMap((id) => (docksFeed?.docks.has(id) ? [[id, docksFeed.docks.get(id)]] : [])));
  return board;
}
