// One small Node process: serves the app (site/, held gzipped in memory) and
// GET /api/board?stations=127,A27&buses=400001&rail=lirr237,mnr1&bikes=<dock ids>
// (see board.mjs), GET /api/plan?from=127:300,A27:420&to=R01:0 (station:seconds on
// foot, see plan.mjs), and the map's street tiles (scripts/geo.mjs). No dependencies.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { siteFiles } from '../scripts/precache.mjs';
import { buildAlerts, buildBoard } from './board.mjs';
import { createFeedCache, RAILROADS } from './feeds.mjs';
import { buildFootpaths, buildPlan, stationOf } from './plan.mjs';

const siteDir = fileURLToPath(new URL('../site/', import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);
const MAX_STOPS = 40; // of each kind
const ID_PATTERNS = { stations: /^[A-Z0-9]{3}$/, buses: /^\d{6}$/, rail: /^(lirr|mnr)\d{1,3}$/, bikes: /^[0-9a-f-]{10,36}$/ };

const PLAN_END = /^([A-Z0-9]{3}|(?:lirr|mnr)\d{1,3}):(\d{1,4})$/;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json',
};
const SECURITY = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function loadSite() {
  const files = new Map();
  for (const name of [...siteFiles(), 'sw.js']) {
    const body = readFileSync(`${siteDir}${name}`);
    const compressible = !/\.png$/.test(name);
    files.set(`/${name}`, {
      body,
      gzip: compressible ? gzipSync(body) : null,
      type: TYPES[extname(name)] ?? 'application/octet-stream',
      etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`,
    });
  }
  files.set('/', files.get('/index.html'));
  return files;
}

function loadStreets() {
  const tiles = JSON.parse(readFileSync(new URL('./map/streets.json', import.meta.url), 'utf8'));
  return new Map(Object.entries(tiles).map(([key, streets]) => {
    const body = Buffer.from(JSON.stringify(streets));
    return [key, { body, gzip: gzipSync(body) }];
  }));
}
const NO_STREETS = { body: Buffer.from('[]') }; // water, or outside the city

function send(req, res, { status = 200, type, body, gzip = null, headers = {} }) {
  const useGzip = gzip && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
  res.writeHead(status, {
    ...SECURITY,
    'Content-Type': type,
    ...(useGzip ? { 'Content-Encoding': 'gzip' } : {}),
    Vary: 'Accept-Encoding',
    ...headers,
  });
  res.end(req.method === 'HEAD' ? undefined : useGzip ? gzip : body);
}

const sendJson = (req, res, status, value) => {
  const body = Buffer.from(JSON.stringify(value));
  send(req, res, { status, type: TYPES['.json'], body, gzip: gzipSync(body), headers: { 'Cache-Control': 'no-store' } });
};

export function createApp({ feedCache = createFeedCache(), clock = () => Math.floor(Date.now() / 1000) } = {}) {
  const site = loadSite();
  const streets = loadStreets();
  const data = (name) => JSON.parse(readFileSync(`${siteDir}data/${name}`, 'utf8'));
  const busRoutes = new Map(data('bus-stops.json').map((stop) => [stop[0], stop[5]]));
  const railStops = data('rail.json');
  const railRoutes = new Map(railStops.map((stop) => [stop[0], stop[4]]));
  const stationList = data('stations.json');
  const stationRoutes = new Map(stationList.flatMap((complex) => complex.platforms.map((platform) => [platform.stop, platform.routes])));

  const allStations = [...stationRoutes.keys()], allRoutes = [...new Set([...stationRoutes.values()].flat())];
  const footpaths = buildFootpaths([
    ...stationList.flatMap((complex) => complex.platforms.map(({ stop, lat, lon }) => ({ id: stop, lat, lon }))),
    ...railStops.map(([id, , lat, lon]) => ({ id, lat, lon })),
  ], JSON.parse(readFileSync(new URL('./map/transfers.json', import.meta.url), 'utf8')));

  async function plan(req, res, url) {
    const ends = ['from', 'to'].map((name) => (url.searchParams.get(name) ?? '').split(',').map((text) => text.match(PLAN_END)));
    if (!ends.every((list) => list.length <= MAX_STOPS && list.every(Boolean))) {
      return sendJson(req, res, 400, { error: `from and to: up to ${MAX_STOPS} station:seconds each, comma-separated` });
    }
    const [from, to] = ends.map((list) => list.map(([, station, seconds]) => [station, Number(seconds)]));
    const railroads = Object.keys(RAILROADS);
    const [feeds, rail, ...alertFeeds] = await Promise.all([
      feedCache.trainFeeds(allStations, allRoutes),
      Promise.all(railroads.map((railroad) => feedCache.rail(railroad))),
      feedCache.alerts(),
      ...railroads.map((railroad) => feedCache.railAlerts(railroad)),
    ]);
    if (!feeds.length) return sendJson(req, res, 503, { error: 'live feeds unavailable' });
    const now = clock();
    const options = buildPlan({
      subwayTrips: feeds.flatMap((feed) => feed.trips), railTrips: rail.flatMap((feed) => feed?.trips ?? []), footpaths, from, to, now,
    });
    const legs = options.flatMap((option) => option.legs);
    const alerts = buildAlerts({
      alerts: alertFeeds.flatMap((feed) => feed?.alerts ?? []), now, placeOf: stationOf,
      routes: new Set(legs.map((leg) => leg.route)), stations: [],
    }).filter((alert) => alert.start <= now).map(({ id, type, routes, header }) => ({ id, type, routes, header }));
    sendJson(req, res, 200, { v: 1, now, feedTime: Math.min(...feeds.map((feed) => feed.timestamp).filter(Boolean)), options, alerts });
  }

  async function board(req, res, url) {
    const kinds = Object.keys(ID_PATTERNS);
    const asked = Object.fromEntries(kinds.map((kind) => [kind, [...new Set((url.searchParams.get(kind) ?? '').split(',').filter(Boolean))]]));
    const valid = (kind) => asked[kind].length <= MAX_STOPS && asked[kind].every((id) => ID_PATTERNS[kind].test(id));
    if (!kinds.some((kind) => asked[kind].length) || !kinds.every(valid)) {
      return sendJson(req, res, 400, { error: `${kinds.join(', ')}: up to ${MAX_STOPS} ids each, comma-separated` });
    }
    const { stations, buses, bikes } = asked;
    const railroads = Object.keys(RAILROADS).map((railroad) => ({ railroad, stops: asked.rail.filter((id) => id.startsWith(railroad)) })).filter(({ stops }) => stops.length);
    const routes = [...new Set(stations.flatMap((station) => stationRoutes.get(station) ?? []))];
    const [feeds, alertsFeed, busFeed, busAlertsFeed, docksFeed, rail] = await Promise.all([
      stations.length ? feedCache.trainFeeds(stations, routes) : [],
      stations.length ? feedCache.alerts() : null,
      buses.length ? feedCache.buses() : null,
      buses.length ? feedCache.busAlerts() : null,
      bikes.length ? feedCache.docks() : null,
      Promise.all(railroads.map(async ({ railroad, stops }) => {
        const [feed, railAlertsFeed] = await Promise.all([feedCache.rail(railroad), feedCache.railAlerts(railroad)]);
        return { railroad, stops, feed, alertsFeed: railAlertsFeed };
      })),
    ]);
    // Subway missing is a failure (the phone keeps what it has); anything else
    // missing is not, as long as something came back.
    const answered = stations.length ? feeds.length : busFeed || docksFeed || rail.some(({ feed }) => feed);
    if (!answered) return sendJson(req, res, 503, { error: 'live feeds unavailable' });
    sendJson(req, res, 200, buildBoard({
      feeds, alertsFeed, stations, stationRoutes, now: clock(),
      buses, busFeed, busAlertsFeed, busRoutes, rail, railRoutes, bikes, docksFeed,
    }));
  }

  return async (req, res) => {
    try {
      if (!URL.canParse(req.url, 'http://localhost')) return send(req, res, { status: 400, type: 'text/plain', body: 'bad request\n' });
      const url = new URL(req.url, 'http://localhost');
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, { status: 405, type: 'text/plain', body: 'method not allowed\n' });
      if (url.pathname === '/healthz') return send(req, res, { type: 'text/plain', body: 'ok\n' });
      if (url.pathname === '/api/board') return await board(req, res, url);
      if (url.pathname === '/api/plan') return await plan(req, res, url);
      const tile = url.pathname.match(/^\/map\/streets\/(\d{1,5}-\d{1,5})\.json$/);
      // The app asks with ?v=<hash of the streets>, so a copy never goes stale.
      if (tile) return send(req, res, { type: TYPES['.json'], ...(streets.get(tile[1]) ?? NO_STREETS), headers: { 'Cache-Control': 'public, max-age=31536000, immutable' } });
      const file = site.get(url.pathname);
      if (!file) return send(req, res, { status: 404, type: 'text/plain', body: 'not found\n' });
      // App files aren't fingerprinted: always revalidate (cheap 304s). The
      // service worker is what makes the app open without the network.
      if (req.headers['if-none-match'] === file.etag) {
        res.writeHead(304, { ETag: file.etag, 'Cache-Control': 'no-cache' });
        return res.end();
      }
      send(req, res, { ...file, headers: { ETag: file.etag, 'Cache-Control': 'no-cache' } });
    } catch (error) {
      console.error(error);
      if (!res.headersSent) sendJson(req, res, 500, { error: 'internal error' });
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  createServer(createApp()).listen(PORT, () => console.log(`mezzanine on :${PORT}`));
}
