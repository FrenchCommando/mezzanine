import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { busPlace, byDistance, dockPlace, favoriteFor, isInbound, keyOf, nearbyPlaces, railPlace, subwayPlace, tripEnds } from '../site/js/places.js';
import { alertText, distanceText, routeBullet } from '../site/js/format.js';
import { buildBusStops, buildRailStops, chain, cutIntoTiles, pack, parseCsv, project, simplify, TILE_UNITS, titleCase } from '../scripts/geo.mjs';

const data = (name) => JSON.parse(readFileSync(new URL(`../site/data/${name}`, import.meta.url), 'utf8'));
const places = [...data('stations.json').map(subwayPlace), ...data('rail.json').map(railPlace), ...data('bus-stops.json').map(busPlace), ...data('docks.json').map(dockPlace)];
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
  assert.deepEqual(nearbyPlaces(places, { lat: 48.8566, lon: 2.3522 }), { subway: [], rail: [], bus: [], bike: [] });
  assert.ok(nearbyPlaces(places, { lat: 40.5795, lon: -73.8366 }).subway.length >= 3); // Rockaway
  const ronkonkoma = nearbyPlaces(places, { lat: 40.808, lon: -73.106 });
  assert.equal(ronkonkoma.rail[0].place.name, 'Ronkonkoma');
  assert.deepEqual([ronkonkoma.subway, ronkonkoma.bike], [[], []]);
});

test('saved places order by distance, and map back to their keys', () => {
  const pick = ['Times Sq-42 St', '14 St-Union Sq'].map((name) => places.find((place) => place.name === name));
  assert.deepEqual(byDistance(pick, UNION_SQ).map(({ place }) => place.name), ['14 St-Union Sq', 'Times Sq-42 St']);
  const others = ['rail', 'bus', 'bike'].map((kind) => places.find((place) => place.kind === kind));
  for (const place of [...pick, ...others]) assert.equal(keyOf(favoriteFor(place)), place.key);
});

test('place keys are unique; bus stop ids are 6 digits, as the server assumes', () => {
  assert.equal(new Set(places.map((place) => place.key)).size, places.length);
  for (const [id] of data('bus-stops.json')) assert.match(id, /^\d{6}$/);
  for (const [id] of data('rail.json')) assert.match(id, /^(lirr|mnr)\d{1,3}$/);
  for (const [id] of data('docks.json')) assert.match(id, /^[0-9a-f-]{10,36}$/);
});

test('rail: inbound is toward Midtown, bullets are not subway lines', () => {
  const rail = (id) => places.find((place) => place.key === `r${id}`);
  const [jamaica, penn, babylon] = [rail('lirr102'), rail('lirr237'), rail('lirr27')];
  assert.ok(isInbound(jamaica, penn));
  assert.ok(!isInbound(jamaica, babylon));
  assert.ok(!isInbound(penn, jamaica));
  assert.match(routeBullet('lirr1'), /data-route="lirr1">Babylon</);
});

test('trip ends: a station itself at once, neighbours and positions on foot', () => {
  const penn = places.find((place) => place.key === 'rlirr237');
  const ends = new Map(tripEnds(places, penn));
  assert.equal(ends.get('lirr237'), 0);
  assert.ok(ends.get('128') >= 60, 'the 1 2 3 at Penn Station is a walk away');
  const here = tripEnds(places, UNION_SQ);
  assert.ok(here.length > 3 && here.length <= 40);
  for (const [, seconds] of here) assert.equal(seconds % 60, 0, 'whole minutes only');
  assert.deepEqual(tripEnds(places, { lat: 48.8566, lon: 2.3522 }), []);
});

test('rail data: quoted and plain tables, prefixed ids', () => {
  assert.deepEqual(parseCsv('"a","b"\n"1, x","say ""hi"""\n'), [{ a: '1, x', b: 'say "hi"' }]);
  assert.deepEqual(parseCsv('a,b,c\r\n1,,3\r\n'), [{ a: '1', b: '', c: '3' }]);
  const stops = [{ stop_id: '7', stop_name: 'Town', stop_lat: '41', stop_lon: '-73' }];
  const stopTimes = [{ trip_id: 't', stop_id: '7' }];
  assert.deepEqual(buildRailStops('mnr', { stops, trips: [{ trip_id: 't', route_id: '2' }], stopTimes }), [['mnr7', 'Town', 41, -73, ['mnr2']]]);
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
