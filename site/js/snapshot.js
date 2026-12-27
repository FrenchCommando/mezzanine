// Shared by the page (<script>) and the service worker (importScripts), so it
// is a classic script that defines one global rather than an ES module.
//
// Everything the app shows comes from the last good snapshot, stored in Cache
// Storage (readable by the page and the service worker alike). The network only
// ever *replaces* that snapshot, and only with a response that proves it is
// ours: subway Wi-Fi tends to be "connected" but either hanging or answering
// with a captive portal page, so every fetch has a hard timeout, refuses
// redirects and is checked before it is stored.
self.Mezzanine = (() => {
  const DATA_CACHE = 'mezzanine-data';
  const FAVORITES_KEY = '/__mezzanine/favorites';
  const SNAPSHOT_KEY = '/__mezzanine/snapshot';
  const NEARBY_KEY = '/__mezzanine/nearby';

  async function readJson(key) {
    const cache = await caches.open(DATA_CACHE);
    const hit = await cache.match(key);
    if (!hit) return null;
    try { return await hit.json(); } catch { return null; }
  }

  async function writeJson(key, value) {
    const cache = await caches.open(DATA_CACHE);
    await cache.put(key, new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } }));
  }

  const isBoard = (value) => value && value.v === 1 && typeof value.now === 'number'
    && value.platforms && typeof value.platforms === 'object' && Array.isArray(value.trips);

  // What one request can ask for: the server's parameter names, also used as the
  // fields of a stops object and of a stored snapshot.
  const KINDS = ['stations', 'buses', 'rail', 'bikes'];

  async function fetchBoard(stops, timeoutMs) {
    const query = KINDS.filter((kind) => stops[kind].length).map((kind) => `${kind}=${stops[kind].join(',')}`).join('&');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${self.registration?.scope ?? ''}api/board?${query}`, {
        cache: 'no-store', redirect: 'error', credentials: 'omit', signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (!/json/.test(response.headers.get('Content-Type') ?? '')) throw new Error('not our server (captive portal?)');
      const board = await response.json();
      if (!isBoard(board)) throw new Error('unexpected response');
      return board;
    } catch (error) {
      throw controller.signal.aborted ? new Error(`no answer in ${timeoutMs / 1000} s`) : error;
    } finally {
      clearTimeout(timer);
    }
  }

  // Stop ids for a favorites list, by kind. A favorite is { complex, stations,
  // hidden } (every platform of a subway complex), { bus, hidden },
  // { rail, hidden } or { dock, hidden }.
  const FIELDS = { stations: 'stations', buses: 'bus', rail: 'rail', bikes: 'dock' };
  const stopsOf = (favorites) => Object.fromEntries(KINDS.map((kind) => (
    [kind, [...new Set(favorites.flatMap((favorite) => favorite[FIELDS[kind]] ?? []))].sort()])));

  // Fetches a snapshot for what stopsOf returns; the caller decides if it's kept.
  async function load(stops, timeoutMs) {
    if (!KINDS.some((kind) => stops[kind].length)) return null;
    const board = await fetchBoard(stops, timeoutMs);
    return { fetchedAt: Date.now(), ...stops, board };
  }

  async function refresh(favorites, timeoutMs) {
    const snapshot = await load(stopsOf(favorites), timeoutMs);
    if (snapshot) await writeJson(SNAPSHOT_KEY, snapshot);
    return snapshot;
  }

  return {
    DATA_CACHE,
    KINDS,
    readFavorites: async () => (await readJson(FAVORITES_KEY)) ?? [],
    writeFavorites: (favorites) => writeJson(FAVORITES_KEY, favorites),
    readSnapshot: () => readJson(SNAPSHOT_KEY),
    readNearby: () => readJson(NEARBY_KEY),
    writeNearby: (snapshot) => writeJson(NEARBY_KEY, snapshot),
    stopsOf,
    load,
    refresh,
  };
})();
