// Fetches MTA GTFS-realtime feeds on demand, never more often than FRESH_MS
// per feed however many phones ask, and only the feeds the asked-for stations
// need. Which feed carries which route is learned from the feeds themselves
// (no hardcoded table): the first request scans all of them, later ones only
// fetch the feeds that have served those stations or their routes.
import { decodeFeed } from './gtfsrt.mjs';

const BASE = 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/';
// gtfs-7 exists but is an empty stub: the 7 is in nyct/gtfs.
export const TRAIN_FEEDS = ['gtfs', 'gtfs-ace', 'gtfs-bdfm', 'gtfs-g', 'gtfs-jz', 'gtfs-l', 'gtfs-nqrw', 'gtfs-si'].map((name) => `nyct/${name}`);
export const ALERTS_FEED = 'camsys/subway-alerts';
// Buses come from another MTA server, one feed for the whole city.
export const BUS_FEED = 'https://gtfsrt.prod.obanyc.com/tripUpdates';
export const BUS_ALERTS_FEED = 'https://gtfsrt.prod.obanyc.com/alerts';
// Commuter railroads: one feed each. The key prefixes their stop and route ids.
export const RAILROADS = {
  lirr: { feed: 'lirr/gtfs-lirr', alerts: 'camsys/lirr-alerts' },
  mnr: { feed: 'mnr/gtfs-mnr', alerts: 'camsys/mnr-alerts' },
};
// Citi Bike publishes JSON (GBFS), one file for all docks.
export const DOCKS_FEED = 'https://gbfs.citibikenyc.com/gbfs/en/station_status.json';
const urlOf = (name) => (name.startsWith('https:') ? name : BASE + encodeURIComponent(name));

const FRESH_MS = 20_000;
const BUS_FRESH_MS = 30_000; // about 2 MB each time, so a little less often
const ALERTS_FRESH_MS = 60_000;
const DOCKS_FRESH_MS = 60_000; // Citi Bike updates it once a minute
const RESCAN_MS = 10 * 60_000;
// Below the phone's 6 s timeout, so one hanging feed still leaves time to answer
// with the rest. After a failure the feed is left alone for RETRY_MS.
const UPSTREAM_TIMEOUT_MS = 4_000;
const RETRY_MS = 10_000;

// Both railroads number their stops and routes from 1, and so does the subway:
// "237" becomes "lirr237". Boarding time is the departure, not the arrival.
export function prefixRail(feed, railroad) {
  const prefixed = (ids) => new Set([...ids].map((id) => railroad + id));
  return {
    timestamp: feed.timestamp,
    trips: feed.trips.map((trip) => ({
      ...trip,
      tripId: `${railroad}-${trip.tripId}`,
      routeId: railroad + trip.routeId,
      stops: trip.stops.map((stop) => ({ ...stop, stop: railroad + stop.stop, time: stop.departure ?? stop.arrival })),
    })),
    alerts: feed.alerts.map((alert) => ({ ...alert, routes: prefixed(alert.routes), stops: prefixed(alert.stops) })),
  };
}

// -> { timestamp, trips: [], docks: Map(id -> [bikes, e-bikes, free docks, open]) }
export function decodeDocks(bytes) {
  const { last_updated: timestamp, data } = JSON.parse(new TextDecoder().decode(bytes));
  return {
    timestamp,
    trips: [],
    docks: new Map(data.stations.map((dock) => [dock.station_id, [
      dock.num_bikes_available - (dock.num_ebikes_available ?? 0), // the total includes e-bikes
      dock.num_ebikes_available ?? 0,
      dock.num_docks_available,
      dock.is_installed && dock.is_renting && dock.is_returning ? 1 : 0,
    ]])),
  };
}

const DECODERS = new Map([
  [DOCKS_FEED, decodeDocks],
  ...Object.entries(RAILROADS).flatMap(([railroad, { feed, alerts }]) => [feed, alerts].map((name) => [name, (bytes) => prefixRail(decodeFeed(bytes), railroad)])),
]);

export function createFeedCache({ fetchImpl = fetch, clock = Date.now } = {}) {
  const feeds = new Map(); // name -> { data, fetchedAt, inflight, routes, stations }
  let lastScan = 0;

  async function load(name) {
    const response = await fetchImpl(urlOf(name), { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
    return (DECODERS.get(name) ?? decodeFeed)(new Uint8Array(await response.arrayBuffer()));
  }

  // Resolves to the freshest decoded copy available; a failed fetch keeps the
  // previous copy (its feed timestamp tells the phone how old it is).
  function get(name, freshMs) {
    const entry = feeds.get(name) ?? { data: null, fetchedAt: 0, failedAt: -Infinity, inflight: null, routes: new Set(), stations: new Set() };
    feeds.set(name, entry);
    if (entry.data && clock() - entry.fetchedAt < freshMs) return Promise.resolve(entry.data);
    if (clock() - entry.failedAt < RETRY_MS) return Promise.resolve(entry.data);
    entry.inflight ??= load(name)
      .then((data) => {
        entry.data = data;
        entry.fetchedAt = clock();
        entry.routes = new Set(data.trips.map((trip) => trip.routeId));
        entry.stations = new Set(data.trips.flatMap((trip) => trip.stops.map((stop) => stop.stop.slice(0, 3))));
        return data;
      })
      .catch((error) => {
        entry.failedAt = clock();
        console.warn(`feed ${name}: ${error.message}`);
        return entry.data;
      })
      .finally(() => { entry.inflight = null; });
    return entry.inflight;
  }

  function feedsFor(stations, routes) {
    return TRAIN_FEEDS.filter((name) => {
      const entry = feeds.get(name);
      // Never loaded: we can't know what it carries, so keep trying it.
      if (!entry?.data) return true;
      return (stations.some((station) => entry.stations.has(station)) || routes.some((route) => entry.routes.has(route)));
    });
  }

  async function trainFeeds(stations, routes) {
    let names = feedsFor(stations, routes);
    const covered = (list) => stations.every((station) => list.some((name) => feeds.get(name).stations.has(station)));
    if (!lastScan || (!covered(names) && clock() - lastScan > RESCAN_MS)) {
      lastScan = clock();
      await Promise.all(TRAIN_FEEDS.map((name) => get(name, FRESH_MS)));
      names = feedsFor(stations, routes);
    }
    return (await Promise.all(names.map((name) => get(name, FRESH_MS)))).filter(Boolean);
  }

  return {
    trainFeeds,
    alerts: () => get(ALERTS_FEED, ALERTS_FRESH_MS),
    buses: () => get(BUS_FEED, BUS_FRESH_MS),
    busAlerts: () => get(BUS_ALERTS_FEED, ALERTS_FRESH_MS),
    rail: (railroad) => get(RAILROADS[railroad].feed, FRESH_MS),
    railAlerts: (railroad) => get(RAILROADS[railroad].alerts, ALERTS_FRESH_MS),
    docks: () => get(DOCKS_FEED, DOCKS_FRESH_MS),
  };
}
