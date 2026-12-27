// One small Node process: serves the app (site/, held gzipped in memory) and
// GET /api/board?stations=127,A27&buses=400001 (see board.mjs), and the map's
// street tiles (scripts/geo.mjs). No dependencies.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { siteFiles } from '../scripts/precache.mjs';
import { buildBoard } from './board.mjs';
import { createFeedCache } from './feeds.mjs';

const siteDir = fileURLToPath(new URL('../site/', import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);
const MAX_STOPS = 40; // of each kind
const STATION_ID = /^[A-Z0-9]{3}$/;
const BUS_STOP_ID = /^\d{6}$/;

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
  const busRoutes = new Map(JSON.parse(readFileSync(`${siteDir}data/bus-stops.json`, 'utf8')).map((stop) => [stop[0], stop[5]]));
  const stationList = JSON.parse(readFileSync(`${siteDir}data/stations.json`, 'utf8'));
  const stationRoutes = new Map(stationList.flatMap((complex) => complex.platforms.map((platform) => [platform.stop, platform.routes])));

  async function board(req, res, url) {
    const list = (name) => [...new Set((url.searchParams.get(name) ?? '').split(',').filter(Boolean))];
    const stations = list('stations'), buses = list('buses');
    const valid = (ids, pattern) => ids.length <= MAX_STOPS && ids.every((id) => pattern.test(id));
    if (!(stations.length + buses.length) || !valid(stations, STATION_ID) || !valid(buses, BUS_STOP_ID)) {
      return sendJson(req, res, 400, { error: `stations and buses: up to ${MAX_STOPS} GTFS stop ids each, comma-separated` });
    }
    const routes = [...new Set(stations.flatMap((station) => stationRoutes.get(station) ?? []))];
    const [feeds, alertsFeed, busFeed, busAlertsFeed] = await Promise.all([
      stations.length ? feedCache.trainFeeds(stations, routes) : [],
      stations.length ? feedCache.alerts() : null,
      buses.length ? feedCache.buses() : null,
      buses.length ? feedCache.busAlerts() : null,
    ]);
    // Trains missing is a failure (the phone keeps what it has); buses missing
    // next to good trains is not.
    if (stations.length ? !feeds.length : !busFeed) return sendJson(req, res, 503, { error: 'MTA feeds unavailable' });
    sendJson(req, res, 200, buildBoard({ feeds, alertsFeed, stations, stationRoutes, now: clock(), buses, busFeed, busAlertsFeed, busRoutes }));
  }

  return async (req, res) => {
    try {
      if (!URL.canParse(req.url, 'http://localhost')) return send(req, res, { status: 400, type: 'text/plain', body: 'bad request\n' });
      const url = new URL(req.url, 'http://localhost');
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, { status: 405, type: 'text/plain', body: 'method not allowed\n' });
      if (url.pathname === '/healthz') return send(req, res, { type: 'text/plain', body: 'ok\n' });
      if (url.pathname === '/api/board') return await board(req, res, url);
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
