// Builds the stop lists and the map from public data (npm run geo):
//   site/data/bus-stops.json   every MTA bus stop in service
//   site/data/rail.json        LIRR and Metro-North stations
//   site/data/docks.json       Citi Bike docks
//   site/data/map.json         land, parks, train lines (ships with the app)
//   server/map/streets.json    streets, cut into tiles the server hands out
//   server/map/transfers.json  how long changing trains takes, per station
// Rerun when bus routes change (the MTA revises them about 4 times a year) and
// to pick up new Citi Bike docks.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const STATE = 'https://data.ny.gov/resource/';
const CITY = 'https://data.cityofnewyork.us/resource/';
const GTFS = 'https://rrgtfsfeeds.s3.amazonaws.com/';
const DOCKS = 'https://gbfs.citibikenyc.com/gbfs/en/station_information.json';
// Land outside the city, for the suburban stations and New Jersey's docks.
const COUNTIES = 'https://tigerweb.geo.census.gov/arcgis/rest/services/Generalized_ACS2023/State_County/MapServer/11/query';
const AROUND = [-74.7, 40.3, -71.7, 42];
const CITY_COUNTIES = ['36005', '36047', '36061', '36081', '36085'];

// Map coordinates: Web Mercator at zoom 14, 4096 units per tile (about 0.45 m
// here), so a tile's streets are small integers. map.js uses the same constants.
export const TILE_ZOOM = 14;
export const TILE_UNITS = 4096;
const WORLD = 2 ** TILE_ZOOM * TILE_UNITS;
const STROKE_MARGIN = 80; // streets just outside a tile still paint into it

export function project([lon, lat]) {
  const sin = Math.sin(lat * Math.PI / 180);
  return [Math.round((lon / 360 + 0.5) * WORLD), Math.round((0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * WORLD)];
}

// Douglas-Peucker, iterative so long shorelines don't overflow the stack.
export function simplify(points, tolerance) {
  if (points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    const [ax, ay] = points[first], dx = points[last][0] - ax, dy = points[last][1] - ay;
    const lengthSquared = dx * dx + dy * dy;
    let farthest = 0, split = -1;
    for (let index = first + 1; index < last; index += 1) {
      const px = points[index][0] - ax, py = points[index][1] - ay;
      const along = lengthSquared ? Math.max(0, Math.min(1, (px * dx + py * dy) / lengthSquared)) : 0;
      const distance = Math.hypot(px - along * dx, py - along * dy);
      if (distance > farthest) { farthest = distance; split = index; }
    }
    if (farthest > tolerance) { keep[split] = 1; stack.push([first, split], [split, last]); }
  }
  return points.filter((_, index) => keep[index]);
}

// [x, y] pairs -> flat array: first point, then differences.
export function pack(points, [originX, originY] = [0, 0]) {
  let lastX = originX, lastY = originY;
  return points.flatMap(([x, y]) => {
    const delta = [x - lastX, y - lastY];
    [lastX, lastY] = [x, y];
    return delta;
  });
}

// Joins pieces of the same street that share an end point.
export function chain(pieces) {
  const byEnd = new Map();
  const endKey = (point) => point.join(',');
  const add = (point, piece) => { const key = endKey(point); (byEnd.get(key) ?? byEnd.set(key, []).get(key)).push(piece); };
  for (const piece of pieces) { add(piece[0], piece); add(piece.at(-1), piece); }
  const used = new Set();
  const extend = (line) => {
    for (;;) {
      const next = byEnd.get(endKey(line.at(-1))).find((piece) => !used.has(piece));
      if (!next) return line;
      used.add(next);
      const forward = endKey(next[0]) === endKey(line.at(-1));
      line.push(...(forward ? next : [...next].reverse()).slice(1));
    }
  };
  const lines = [];
  for (const piece of pieces) {
    if (used.has(piece)) continue;
    used.add(piece);
    lines.push(extend(extend([...piece]).reverse()));
  }
  return lines;
}

// Splits a line into the parts that touch each tile.
export function cutIntoTiles(line, visit) {
  const open = new Map();
  for (let index = 1; index < line.length; index += 1) {
    const [ax, ay] = line[index - 1], [bx, by] = line[index];
    const touched = new Set();
    const tile = (value) => Math.floor(value / TILE_UNITS);
    for (let x = tile(Math.min(ax, bx) - STROKE_MARGIN); x <= tile(Math.max(ax, bx) + STROKE_MARGIN); x += 1) {
      for (let y = tile(Math.min(ay, by) - STROKE_MARGIN); y <= tile(Math.max(ay, by) + STROKE_MARGIN); y += 1) touched.add(`${x}-${y}`);
    }
    for (const key of touched) {
      if (!open.has(key)) open.set(key, [line[index - 1]]);
      open.get(key).push(line[index]);
    }
    for (const [key, part] of open) if (!touched.has(key)) { visit(key, part); open.delete(key); }
  }
  for (const [key, part] of open) visit(key, part);
}

export const titleCase = (text) => text.toLowerCase().replace(/(^|[^a-z0-9'])([a-z])/g, (_, before, letter) => before + letter.toUpperCase()).trim();

// "Q06" and "Q6" are the same route.
export const busRoute = (route) => route.replace(/^([A-Z]+)0+(?=\d)/, '$1');

export function buildBusStops(rows) {
  const stops = new Map();
  for (const row of rows) {
    if (!/\d/.test(row.route_id)) continue; // depot and training runs
    if (!stops.has(row.stop_id)) {
      stops.set(row.stop_id, { name: titleCase(row.stop_name), lat: Number(row.latitude), lon: Number(row.longitude), direction: row.direction, routes: new Set() });
    }
    // Drop-off-only stops keep their name (a bus's last stop) but list no routes.
    if (row.boarding === '1') stops.get(row.stop_id).routes.add(busRoute(row.route_id));
  }
  const byNumber = (left, right) => left.localeCompare(right, 'en', { numeric: true });
  return [...stops].sort(([left], [right]) => left.localeCompare(right))
    .map(([id, stop]) => [id, stop.name, Number(stop.lat.toFixed(5)), Number(stop.lon.toFixed(5)), stop.direction ?? '', [...stop.routes].sort(byNumber)]);
}

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}
const query = async (base, dataset, soql) => {
  const limit = Number(soql.match(/limit (\d+)$/)[1]);
  const rows = await (await download(`${base}${dataset}.json?$query=${encodeURIComponent(soql)}`)).json();
  if (!rows.length || rows.length === limit) throw new Error(`${dataset}: ${rows.length} rows, expected between 1 and ${limit}`);
  return rows;
};

// Reads the named files out of a zip, using its central directory.
function unzip(zip, names) {
  const files = {};
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left -= 1) {
    const size = zip.readUInt32LE(at + 20), nameLength = zip.readUInt16LE(at + 28), local = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    if (names.includes(name)) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + size);
      files[name] = (zip.readUInt16LE(at + 10) ? inflateRawSync(data) : data).toString('utf8');
    }
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return files;
}

// GTFS tables. Columns come in a different order from each agency, some quoted.
export function parseCsv(text) {
  const cells = (line) => (line.includes('"')
    ? [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map(([, quoted, plain]) => quoted?.replaceAll('""', '"') ?? plain)
    : line.split(','));
  const [header, ...lines] = text.replace(/^\ufeff/, '').trim().split(/\r?\n/);
  const names = cells(header);
  return lines.map((line) => { const row = cells(line); return Object.fromEntries(names.map((name, index) => [name, row[index] ?? ''])); });
}

// Stations of one commuter railroad: [id, name, lat, lon, routes], ids prefixed
// as in server/feeds.mjs.
export function buildRailStops(railroad, { stops, trips, stopTimes }) {
  const routeOf = new Map(trips.map((trip) => [trip.trip_id, railroad + trip.route_id]));
  const routes = new Map();
  for (const { trip_id: trip, stop_id: stop } of stopTimes) (routes.get(stop) ?? routes.set(stop, new Set()).get(stop)).add(routeOf.get(trip));
  const byNumber = (left, right) => left.localeCompare(right, 'en', { numeric: true });
  return stops.filter((stop) => stop.location_type !== '1').map((stop) => [
    railroad + stop.stop_id, stop.stop_name, Number(Number(stop.stop_lat).toFixed(5)), Number(Number(stop.stop_lon).toFixed(5)),
    [...routes.get(stop.stop_id) ?? []].filter(Boolean).sort(byNumber),
  ]).sort(([, left], [, right]) => left.localeCompare(right));
}

function trainLines({ trips, shapes }, prefix = '') {
  const points = new Map();
  for (const { shape_id: id, shape_pt_sequence: sequence, shape_pt_lat: lat, shape_pt_lon: lon } of shapes) {
    (points.get(id) ?? points.set(id, []).get(id))[Number(sequence)] = [Number(lon), Number(lat)];
  }
  const uses = new Map();
  for (const { route_id: route, shape_id: shape } of trips) {
    if (points.has(shape)) uses.set(`${prefix}${route}|${shape}`, (uses.get(`${prefix}${route}|${shape}`) ?? 0) + 1);
  }
  // Per route: the most used path, then any other that adds new track (branches).
  const covered = new Map(), lines = [];
  for (const [key] of [...uses].sort((left, right) => right[1] - left[1])) {
    const [route, shape] = key.split('|');
    const seen = covered.get(route) ?? covered.set(route, new Set()).get(route);
    const path = points.get(shape).filter(Boolean).map(project);
    const cells = path.map(([x, y]) => `${Math.round(x / 400)},${Math.round(y / 400)}`);
    if (cells.filter((cell) => !seen.has(cell)).length < 12) continue;
    cells.forEach((cell) => seen.add(cell));
    lines.push([route, pack(simplify(path, 12))]);
  }
  return lines.sort(([left], [right]) => left.localeCompare(right));
}

const area = (ring) => Math.abs(ring.reduce((sum, [x, y], index) => {
  const [nextX, nextY] = ring[(index + 1) % ring.length];
  return sum + x * nextY - nextX * y;
}, 0)) / 2;
const SQUARE_METRE = 1 / 0.45 ** 2;
// Outer rings and holes alike: the map fills them with the even-odd rule.
const rings = (geometry, tolerance, smallest) => geometry.coordinates.flat()
  .map((ring) => simplify(ring.map(project), tolerance))
  .filter((ring) => ring.length > 3 && area(ring) > smallest * SQUARE_METRE)
  .map((ring) => pack(ring));

// 0 path, 1 street, 2 highway, bridge or ramp
const streetClass = (type) => ({ 6: 0, 1: 1 })[type] ?? 2;

function streetTiles(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = `${streetClass(row.rw_type)}|${titleCase((row.full_street_name ?? '').replace(/\s+/g, ' '))}`;
    const group = groups.get(key) ?? groups.set(key, []).get(key);
    for (const part of row.the_geom.coordinates) if (part.length > 1) group.push(part.map(project));
  }
  const tiles = {};
  for (const [key, pieces] of groups) {
    const [kind, name] = [Number(key[0]), key.slice(2)];
    for (const line of chain(pieces)) {
      cutIntoTiles(simplify(line, 4), (tile, part) => {
        const origin = tile.split('-').map((value) => Number(value) * TILE_UNITS);
        (tiles[tile] ??= []).push([kind, name, pack(part, origin)]);
      });
    }
  }
  return tiles;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const gtfs = async (name, tables) => {
    const files = unzip(Buffer.from(await (await download(`${GTFS}${name}.zip`)).arrayBuffer()), tables.map((table) => `${table}.txt`));
    return tables.map((table) => parseCsv(files[`${table}.txt`]));
  };
  const railroad = async (name) => {
    const [stops, trips, stopTimes, shapes] = await gtfs(`gtfs${name}`, ['stops', 'trips', 'stop_times', 'shapes']);
    return { stops: buildRailStops(name, { stops, trips, stopTimes }), lines: trainLines({ trips, shapes }, name) };
  };
  const counties = new URLSearchParams({
    f: 'geojson', where: `GEOID NOT IN ('${CITY_COUNTIES.join("','")}')`, outFields: 'GEOID', outSR: '4326',
    geometry: AROUND.join(','), geometryType: 'esriGeometryEnvelope', inSR: '4326', spatialRel: 'esriSpatialRelIntersects',
  });
  const [busRows, streets, boroughs, parks, [subwayTrips, subwayShapes, transfers], lirr, mnr, docks, region] = await Promise.all([
    query(STATE, '2ucp-7wg5', "select stop_id,stop_name,direction,route_id,latitude,longitude,boarding where in_effect='true' order by stop_id,route_id limit 100000"),
    query(CITY, 'inkn-q76z', "select the_geom,full_street_name,rw_type where status='2' and rw_type in ('1','2','3','6','9') order by physicalid limit 300000"),
    query(CITY, 'gthc-hcne', 'select the_geom limit 100'),
    query(CITY, 'enfh-gkve', 'select multipolygon limit 50000'),
    gtfs('gtfs_subway', ['trips', 'shapes', 'transfers']),
    railroad('lirr'),
    railroad('mnr'),
    download(DOCKS).then((response) => response.json()),
    download(`${COUNTIES}?${counties}`).then((response) => response.json()),
  ]);
  if (!region.features?.length || !docks.data?.stations.length) throw new Error('counties or docks: empty answer');
  const save = (name, value) => {
    const text = `${JSON.stringify(value)}\n`;
    writeFileSync(`${root}${name}`, text);
    console.log(`${name}: ${Math.round(text.length / 1024)} KB`);
    return createHash('sha256').update(text).digest('hex').slice(0, 10);
  };
  mkdirSync(`${root}server/map`, { recursive: true });
  save('site/data/bus-stops.json', buildBusStops(busRows));
  save('site/data/rail.json', [...lirr.stops, ...mnr.stops]);
  save('site/data/docks.json', docks.data.stations.map((dock) => [dock.station_id, dock.name, Number(dock.lat.toFixed(5)), Number(dock.lon.toFixed(5))])
    .sort(([, left], [, right]) => left.localeCompare(right)));
  save('server/map/transfers.json', transfers.map((row) => [row.from_stop_id, row.to_stop_id, Number(row.min_transfer_time)]));
  const streetsVersion = save('server/map/streets.json', streetTiles(streets));
  save('site/data/map.json', {
    streetsVersion,
    region: region.features.flatMap(({ geometry }) => rings(geometry.type === 'Polygon' ? { coordinates: [geometry.coordinates] } : geometry, 150, 200000)),
    land: boroughs.flatMap((row) => rings(row.the_geom, 30, 5000)),
    parks: parks.flatMap((row) => (row.multipolygon ? rings(row.multipolygon, 25, 20000) : [])),
    lines: [...trainLines({ trips: subwayTrips, shapes: subwayShapes }), ...lirr.lines, ...mnr.lines],
  });
}
