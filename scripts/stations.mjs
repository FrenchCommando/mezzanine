// Builds site/data/stations.json from the MTA Subway Stations dataset on
// data.ny.gov (resource 39hk-dx4f). The file ships with the app and is saved
// for offline use, so station search and stop names never need the network.
// Rerun when stations or direction labels change (rare): npm run stations
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SOURCE = 'https://data.ny.gov/resource/39hk-dx4f.json?$limit=5000';
const outPath = fileURLToPath(new URL('../site/data/stations.json', import.meta.url));

// One entry per complex (a group of platforms you can walk between), each
// with its platforms keyed by GTFS stop id. Realtime stop ids add N/S.
export function buildStations(rows) {
  const complexes = new Map();
  for (const row of rows) {
    const complexId = row.complex_id;
    if (!complexes.has(complexId)) {
      complexes.set(complexId, { id: complexId, name: row.stop_name, borough: row.borough, platforms: [] });
    }
    complexes.get(complexId).platforms.push({
      stop: row.gtfs_stop_id,
      name: row.stop_name,
      line: row.line,
      routes: row.daytime_routes.split(' ').filter(Boolean),
      north: row.north_direction_label,
      south: row.south_direction_label,
      lat: Number(Number(row.gtfs_latitude).toFixed(5)),
      lon: Number(Number(row.gtfs_longitude).toFixed(5)),
    });
  }
  return [...complexes.values()]
    .map((complex) => ({ ...complex, platforms: complex.platforms.sort((left, right) => left.stop.localeCompare(right.stop)) }))
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const response = await fetch(SOURCE);
  if (!response.ok) throw new Error(`${SOURCE}: HTTP ${response.status}`);
  const stations = buildStations(await response.json());
  writeFileSync(outPath, `${JSON.stringify(stations)}\n`);
  console.log(`stations.json: ${stations.length} complexes`);
}
