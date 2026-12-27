import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeFeed } from '../server/gtfsrt.mjs';
import { buildAlerts, buildArrivals, buildBoard, HORIZON, PER_PLATFORM } from '../server/board.mjs';
import { createFeedCache, decodeDocks, prefixRail, TRAIN_FEEDS } from '../server/feeds.mjs';
import { createApp } from '../server/main.mjs';
import { currentBlock, render, siteFiles } from '../scripts/precache.mjs';

// ---------- a tiny protobuf writer, to build feeds byte by byte ----------
const varint = (num) => {
  const bytes = [];
  for (; num >= 128; num = Math.floor(num / 128)) bytes.push((num % 128) + 128);
  return [...bytes, num];
};
const number = (field, value) => [...varint(field * 8), ...varint(value)];
const bytes = (field, value) => {
  const body = typeof value === 'string' ? [...new TextEncoder().encode(value)] : value;
  return [...varint(field * 8 + 2), ...varint(body.length), ...body];
};
const NOW = 1_797_000_000;

function feedBytes({ tripId = 'trip-1', route = '1', stops = [['127N', NOW + 60]] } = {}) {
  const updates = stops.flatMap(([stop, time]) => bytes(2, [...bytes(4, stop), ...bytes(2, number(2, time))]));
  const trip = [...bytes(1, [...bytes(1, tripId), ...bytes(5, route)]), ...updates];
  return new Uint8Array([...bytes(1, number(3, NOW)), ...bytes(2, [...bytes(1, 'entity'), ...bytes(3, trip)])]);
}

test('decodes trips, stop times and the feed timestamp', () => {
  const feed = decodeFeed(feedBytes());
  assert.equal(feed.timestamp, NOW);
  assert.equal(feed.trips[0].tripId, 'trip-1');
  assert.equal(feed.trips[0].routeId, '1');
  assert.deepEqual(feed.trips[0].stops.map(({ stop, time }) => [stop, time]), [['127N', NOW + 60]]);
});

test('decodes alerts, preferring plain English text', () => {
  const translation = (text, language) => bytes(1, [...bytes(1, text), ...bytes(2, language)]);
  const alert = [
    ...bytes(1, [...number(1, 10), ...number(2, 20)]), ...bytes(5, bytes(2, 'A')),
    ...bytes(10, [...translation('<p>Delays</p>', 'en-html'), ...translation('Delays', 'en')]), ...bytes(1001, bytes(3, 'Delays')),
  ];
  const [decoded] = decodeFeed(new Uint8Array(bytes(2, [...bytes(1, 'a1'), ...bytes(5, alert)]))).alerts;
  assert.equal(decoded.header, 'Delays');
  assert.equal(decoded.type, 'Delays');
  assert.deepEqual([...decoded.routes], ['A']);
  assert.deepEqual(decoded.periods, [{ start: 10, end: 20 }]);
});

test('cancelled trains and skipped stops are left out, tracks are kept', () => {
  const stop = (id, extra = []) => bytes(2, [...bytes(4, id), ...bytes(3, number(2, NOW)), ...extra]);
  const trip = (id, relationship, stops) => bytes(2, [...bytes(1, id), ...bytes(3, [...bytes(1, [...bytes(1, id), ...number(4, relationship)]), ...stops])]);
  const { trips } = decodeFeed(new Uint8Array([
    ...trip('cancelled', 3, stop('1')),
    ...trip('added', 1, [...stop('1', bytes(1005, bytes(1, '18'))), ...stop('2', number(5, 1)), ...stop('3')]),
  ]));
  assert.deepEqual(trips.map(({ tripId }) => tripId), ['added']);
  assert.deepEqual(trips[0].stops.map(({ stop: id, track }) => [id, track]), [['1', '18'], ['3', '']]);
});

test('a truncated feed throws instead of returning partial data', () => {
  assert.throws(() => decodeFeed(feedBytes().subarray(0, 20)), /truncated/);
});

const makeTrip = (tripId, stops) => ({ tripId, routeId: '1', stops: stops.map(([stop, time]) => ({ stop, time })) });

test('arrivals keep the trip id and every later stop', () => {
  const trips = [makeTrip('mine', [['120S', NOW - 300], ['127S', NOW + 60], ['128S', NOW + 150]]), makeTrip('gone', [['127S', NOW - 300]])];
  const { platforms, trips: kept } = buildArrivals({ trips, stations: ['127'], now: NOW });
  assert.deepEqual(platforms, { '127S': [[0, NOW + 60]] });
  assert.deepEqual(kept, [{ id: 'mine', route: '1', stops: [['127S', NOW + 60], ['128S', NOW + 150]] }]);
});

test('arrivals are sorted, capped and renumbered', () => {
  const trips = Array.from({ length: PER_PLATFORM + 4 }, (_, index) => makeTrip(`trip-${index}`, [['127N', NOW + 60 * (20 - index)]]));
  trips.push(makeTrip('too-late', [['127N', NOW + HORIZON + 60]]));
  const { platforms, trips: kept } = buildArrivals({ trips, stations: ['127'], now: NOW });
  const times = platforms['127N'].map(([, time]) => time);
  assert.equal(kept.length, PER_PLATFORM);
  assert.deepEqual(times, [...times].sort((left, right) => left - right));
  for (const [index, time] of platforms['127N']) assert.equal(kept[index].stops[0][1], time);
});

test('alerts: only my lines, not expired, current before planned', () => {
  const alert = (id, route, start, end) => ({ id, type: '', header: '', description: '', stops: new Set(), routes: new Set([route]), periods: [{ start, end }] });
  const alerts = [alert('planned', '1', NOW + 3600, 0), alert('current', '1', NOW - 60, 0), alert('expired', '1', 1, NOW - 1), alert('other', 'L', 1, 0)];
  const result = buildAlerts({ alerts, routes: new Set(['1']), stations: ['127'], now: NOW });
  assert.deepEqual(result.map(({ id }) => id), ['current', 'planned']);
});

test('feed cache: one scan, no refetch while fresh, last good copy on failure', async () => {
  let calls = 0, time = 1_000_000, broken = false;
  const fetchImpl = async () => {
    calls += 1;
    if (broken) throw new Error('down');
    return new Response(feedBytes());
  };
  const cache = createFeedCache({ fetchImpl, clock: () => time });
  await cache.trainFeeds(['127'], ['1']);
  assert.equal(calls, TRAIN_FEEDS.length);
  await cache.trainFeeds(['127'], ['1']);
  assert.equal(calls, TRAIN_FEEDS.length);
  time += 30_000;
  broken = true;
  const feeds = await cache.trainFeeds(['127'], ['1']);
  assert.equal(calls, 2 * TRAIN_FEEDS.length);
  assert.equal(feeds[0].trips[0].tripId, 'trip-1');
});

test('feed cache: a feed that failed at startup is retried, after a pause', async () => {
  let calls = 0, time = 1_000_000, broken = true;
  const fetchImpl = async (url) => {
    calls += 1;
    if (broken && url.endsWith('gtfs-l')) throw new Error('down');
    return new Response(url.endsWith('gtfs-l') ? feedBytes({ tripId: 'late', route: 'L', stops: [['L03N', NOW]] }) : feedBytes());
  };
  const cache = createFeedCache({ fetchImpl, clock: () => time });
  await cache.trainFeeds(['L03'], ['L']);
  assert.equal(calls, TRAIN_FEEDS.length, 'the failed feed is not hit again at once');
  broken = false;
  time += 11_000;
  const feeds = await cache.trainFeeds(['L03'], ['L']);
  assert.ok(feeds.some((feed) => feed.trips[0].tripId === 'late'));
});

test('server: malformed and unknown requests get an error, not a crash', async () => {
  const handler = createApp({ feedCache: { trainFeeds: async () => [], alerts: async () => null } });
  const status = async (url) => {
    let code;
    const res = { writeHead: (value) => { code = value; }, end: () => {} };
    await handler({ url, method: 'GET', headers: {} }, res);
    return code;
  };
  assert.equal(await status('//'), 400);
  assert.equal(await status('/api/board?stations=../etc'), 400);
  assert.equal(await status('/../package.json'), 404);
  assert.equal(await status('/api/board?stations=127'), 503);
  assert.equal(await status('/'), 200);
});

test('station ids are unique and 3 characters, as the server assumes', () => {
  const stations = JSON.parse(readFileSync(new URL('../site/data/stations.json', import.meta.url), 'utf8'));
  const stops = stations.flatMap((complex) => complex.platforms.map((platform) => platform.stop));
  assert.ok(stops.length > 400);
  assert.equal(new Set(stops).size, stops.length);
  for (const stop of stops) assert.match(stop, /^[A-Z0-9]{3}$/);
});

test('sw.js lists the current site (run `npm run precache` if this fails)', () => {
  assert.equal(currentBlock().block.replace(/\r\n/g, '\n'), render(siteFiles()));
});

test('buses: same shape, own stops, numbered after the trains, alerts merged', () => {
  const busTrip = { tripId: 'bus-1', routeId: 'M15+', stops: [{ stop: '401000', time: NOW + 30 }, { stop: '402000', time: NOW + 300 }] };
  const alert = { id: 'bus-alert', type: '', header: 'Southbound &#x200c;M15', description: '', stops: new Set(), routes: new Set(['M15+']), periods: [] };
  const board = buildBoard({
    feeds: [{ timestamp: NOW, trips: [makeTrip('train-1', [['127N', NOW + 60]])] }], alertsFeed: { alerts: [] },
    stations: ['127'], stationRoutes: new Map([['127', ['1']]]), now: NOW,
    buses: ['401000'], busFeed: { timestamp: NOW - 5, trips: [busTrip] }, busAlertsFeed: { alerts: [alert] }, busRoutes: new Map(),
  });
  assert.deepEqual(board.platforms, { '127N': [[0, NOW + 60]], 401000: [[1, NOW + 30]] });
  assert.equal(board.trips[1].id, 'bus-1');
  assert.equal(board.busTime, NOW - 5);
  assert.deepEqual(board.alerts.map(({ header }) => header), ['Southbound M15']);
});

test('rail: own ids, departures only, 3 hours ahead, track kept', () => {
  const stop = (id, departure, track = '') => ({ stop: id, arrival: departure - 60, departure, time: departure - 60, track });
  const feed = prefixRail({
    timestamp: NOW, alerts: [{ id: 'a', type: '', header: 'x', description: '', routes: new Set(['1']), stops: new Set(), periods: [] }],
    trips: [
      { tripId: 'out', routeId: '1', stops: [stop('237', NOW + 9000, '18'), stop('102', NOW + 9900)] },
      { tripId: 'ends-here', routeId: '1', stops: [stop('102', NOW + 60), stop('237', NOW + 1200)] },
    ],
  }, 'lirr');
  const board = buildBoard({
    feeds: [], alertsFeed: null, stations: [], stationRoutes: new Map(), now: NOW,
    rail: [{ railroad: 'lirr', stops: ['lirr237'], feed, alertsFeed: feed }, { railroad: 'mnr', stops: ['mnr1'], feed: null, alertsFeed: null }],
  });
  assert.deepEqual(board.platforms, { lirr237: [[0, NOW + 9000]] });
  assert.deepEqual(board.trips, [{ id: 'lirr-out', route: 'lirr1', stops: [['lirr237', NOW + 9000, '18'], ['lirr102', NOW + 9900]] }]);
  assert.deepEqual(board.railTimes, { lirr: NOW, mnr: 0 });
  assert.equal(board.alerts.length, 1);
});

test('docks: e-bikes counted apart, closed docks marked, unknown ones left out', () => {
  const dock = { station_id: 'dock-1', num_bikes_available: 7, num_ebikes_available: 3, num_docks_available: 5, is_installed: 1, is_renting: 1, is_returning: 1 };
  const stations = [dock, { ...dock, station_id: 'dock-2', is_renting: 0 }];
  const docksFeed = decodeDocks(new TextEncoder().encode(JSON.stringify({ last_updated: NOW, data: { stations } })));
  const board = buildBoard({ feeds: [], alertsFeed: null, stations: [], stationRoutes: new Map(), now: NOW, bikes: ['dock-1', 'dock-2', 'gone'], docksFeed });
  assert.deepEqual(board.docks, { 'dock-1': [4, 3, 5, 1], 'dock-2': [4, 3, 5, 0] });
  assert.equal(board.bikeTime, NOW);
});

test('server: buses alone work, trains survive a bus outage, tiles are served', async () => {
  const train = { timestamp: NOW, trips: [makeTrip('train-1', [['127N', NOW + 60]])] };
  const request = async (feedCache, url) => {
    let status, body = '';
    const res = { writeHead: (code) => { status = code; }, end: (chunk) => { body = String(chunk ?? ''); } };
    await createApp({ feedCache, clock: () => NOW })({ url, method: 'GET', headers: {} }, res);
    return { status, body };
  };
  const down = { trainFeeds: async () => [train], alerts: async () => null, buses: async () => null, busAlerts: async () => null };
  const mixed = await request(down, '/api/board?stations=127&buses=401000');
  assert.equal(mixed.status, 200);
  assert.equal(JSON.parse(mixed.body).busTime, 0);
  assert.equal((await request(down, '/api/board?buses=401000')).status, 503);
  assert.equal((await request(down, '/api/board?buses=127')).status, 400);
  const busOnly = { ...down, buses: async () => ({ timestamp: NOW, trips: [] }) };
  assert.equal((await request(busOnly, '/api/board?buses=401000')).status, 200);
  const oneRailroad = { ...down, docks: async () => null, rail: async (railroad) => (railroad === 'mnr' ? { timestamp: NOW, trips: [] } : null), railAlerts: async () => null };
  assert.equal((await request(oneRailroad, '/api/board?rail=lirr237')).status, 503);
  assert.equal((await request(oneRailroad, '/api/board?rail=lirr237,mnr1&bikes=1927314940904608224')).status, 200);
  assert.equal((await request(oneRailroad, '/api/board?rail=237')).status, 400);
  assert.ok(JSON.parse((await request(down, '/map/streets/4823-6160.json?v=x')).body).length > 10);
  assert.equal((await request(down, '/map/streets/1-1.json')).body, '[]');
});
