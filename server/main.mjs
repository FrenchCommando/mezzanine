// One small Node process: serves the app (site/, held gzipped in memory) and
// GET /api/board?stations=127,A27 (see board.mjs). No dependencies.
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
const MAX_STATIONS = 24;
const STATION_ID = /^[A-Z0-9]{3}$/;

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
  const stationList = JSON.parse(readFileSync(`${siteDir}data/stations.json`, 'utf8'));
  const stationRoutes = new Map(stationList.flatMap((complex) => complex.platforms.map((platform) => [platform.stop, platform.routes])));

  async function board(req, res, url) {
    const stations = [...new Set((url.searchParams.get('stations') ?? '').split(',').filter(Boolean))];
    if (!stations.length || stations.length > MAX_STATIONS || !stations.every((station) => STATION_ID.test(station))) {
      return sendJson(req, res, 400, { error: `stations: 1 to ${MAX_STATIONS} GTFS station ids, comma-separated` });
    }
    const routes = [...new Set(stations.flatMap((station) => stationRoutes.get(station) ?? []))];
    const [feeds, alertsFeed] = await Promise.all([feedCache.trainFeeds(stations, routes), feedCache.alerts()]);
    if (!feeds.length) return sendJson(req, res, 503, { error: 'MTA feeds unavailable' });
    sendJson(req, res, 200, buildBoard({ feeds, alertsFeed, stations, stationRoutes, now: clock() }));
  }

  return async (req, res) => {
    try {
      if (!URL.canParse(req.url, 'http://localhost')) return send(req, res, { status: 400, type: 'text/plain', body: 'bad request\n' });
      const url = new URL(req.url, 'http://localhost');
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, { status: 405, type: 'text/plain', body: 'method not allowed\n' });
      if (url.pathname === '/healthz') return send(req, res, { type: 'text/plain', body: 'ok\n' });
      if (url.pathname === '/api/board') return await board(req, res, url);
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
