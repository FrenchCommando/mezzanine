import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { busPlace, byDistance, favoriteFor, keyOf, nearbyPlaces, subwayPlace } from '../site/js/places.js';
import { alertText, distanceText, routeBullet } from '../site/js/format.js';
import { buildBusStops, chain, cutIntoTiles, pack, project, simplify, TILE_UNITS, titleCase } from '../scripts/geo.mjs';

const data = (name) => JSON.parse(readFileSync(new URL(`../site/data/${name}`, import.meta.url), 'utf8'));
const places = [...data('stations.json').map(subwayPlace), ...data('bus-stops.json').map(busPlace)];
const UNION_SQ = { lat: 40.7352, lon: -73.9905 };

test('nearby: closest first, within the limits the server accepts', () => {
  const { subway, bus } = nearbyPlaces(places, UNION_SQ);
  assert.equal(subway[0].place.name, '14 St-Union Sq');
  for (const list of [subway, bus]) {
    assert.ok(list.length >= 3);
    assert.deepEqual(list, [...list].sort((left, right) => left.metres - right.metres));
  }
  assert.ok(subway.flatMap(({ place }) => place.complex.platforms).length <= 40);
  assert.ok(bus.every(({ place, metres }) => place.routes.length && metres <= 500));
});

test('nearby: nothing outside New York, something in a far corner of it', () => {
  assert.deepEqual(nearbyPlaces(places, { lat: 48.8566, lon: 2.3522 }), { subway: [], bus: [] });
  assert.ok(nearbyPlaces(places, { lat: 40.5795, lon: -73.8366 }).subway.length >= 3); // Rockaway
});

test('saved places order by distance, and map back to their keys', () => {
  const pick = ['Times Sq-42 St', '14 St-Union Sq'].map((name) => places.find((place) => place.name === name));
  assert.deepEqual(byDistance(pick, UNION_SQ).map(({ place }) => place.name), ['14 St-Union Sq', 'Times Sq-42 St']);
  const bus = places.find((place) => place.kind === 'bus');
  for (const place of [...pick, bus]) assert.equal(keyOf(favoriteFor(place)), place.key);
});

test('place keys are unique; bus stop ids are 6 digits, as the server assumes', () => {
  assert.equal(new Set(places.map((place) => place.key)).size, places.length);
  for (const [id] of data('bus-stops.json')) assert.match(id, /^\d{6}$/);
});

test('bullets tell bus routes from subway lines', () => {
  assert.match(routeBullet('M'), /data-route="M"/);
  assert.match(routeBullet('6X'), /diamond/);
  assert.match(routeBullet('BX12+'), /bus">Bx12-SBS</);
  assert.match(routeBullet('Q06'), /bus">Q6</);
  assert.match(alertText('[M15-SBS] <b> [A]'), /M15-SBS<\/span> &lt;b&gt; .*data-route="A"/);
  assert.equal(distanceText(30), '100 ft');
  assert.equal(distanceText(800), '0.5 mi');
});

test('map data: street pieces join, simplify, and split into tiles', () => {
  assert.deepEqual(chain([[[0, 0], [5, 0]], [[9, 0], [5, 0]]]).map((line) => line.length), [3]);
  assert.deepEqual(simplify([[0, 0], [5, 1], [10, 0]], 2), [[0, 0], [10, 0]]);
  assert.deepEqual(pack([[10, 10], [12, 9]], [10, 0]), [0, 10, 2, -1]);
  const tiles = new Set();
  cutIntoTiles([[1000, 1000], [TILE_UNITS + 1000, 1000]], (key) => tiles.add(key));
  assert.deepEqual([...tiles].sort(), ['0-0', '1-0']);
  assert.equal(Math.floor(project([-73.9875, 40.7553])[0] / TILE_UNITS), 4824);
  assert.equal(titleCase("ST MARK'S PL/E 8 ST"), "St Mark's Pl/E 8 St");
  assert.deepEqual(buildBusStops([{ stop_id: '1', stop_name: 'A', latitude: '1', longitude: '2', direction: 'N', route_id: 'YOAS', boarding: '1' }]), []);
});
