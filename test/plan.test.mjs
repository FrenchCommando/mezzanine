import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFootpaths, buildPlan, estimateLater, ferryTrips } from '../server/plan.mjs';
import { createApp } from '../server/main.mjs';

const NOW = 1_797_000_000;
const MINUTE = 60;
const train = (tripId, routeId, stops) => ({ tripId, routeId, stops: stops.map(([stop, minutes]) => ({ stop, time: NOW + minutes * MINUTE, track: '' })) });
const place = (id, lat, lon = -74) => ({ id, lat, lon });
// A01 - B01 - C01 on one line, C02 a short walk from C01, D01 further on.
const footpaths = buildFootpaths([place('A01', 40.70), place('B01', 40.72), place('C01', 40.74), place('C02', 40.741), place('D01', 40.80)], [['B01', 'B01', 180]]);
const plan = (subwayTrips, { from = [['A01', 0]], to = [['D01', 0]], railTrips = [] } = {}) => buildPlan({ subwayTrips, railTrips, footpaths, from, to, now: NOW });
const ids = (option) => option.legs.map((leg) => leg.id);

test('plan: changes trains with time to walk, and skips the connection that is too tight', () => {
  const [option] = plan([
    train('one', 'X', [['A01N', 5], ['B01N', 10], ['C01N', 15]]),
    train('too-tight', 'Y', [['C02N', 16], ['D01N', 20]]),
    train('makes-it', 'Y', [['C02N', 25], ['D01N', 30]]),
  ]);
  assert.deepEqual(ids(option), ['one', 'makes-it']);
  assert.equal(option.leave, NOW + 5 * MINUTE);
  assert.equal(option.arrive, NOW + 30 * MINUTE);
  assert.ok(option.legs[1].walk > 180, 'walking from C01 to C02');
  assert.deepEqual(option.legs[0].stops.map(([stop]) => stop), ['A01N', 'B01N', 'C01N']);
});

test('plan: walking to the station counts, and the shorter walk wins on the same train', () => {
  const trips = [train('gone', 'X', [['A01N', 3], ['D01N', 9]]), train('next', 'X', [['A01N', 12], ['B01N', 15], ['D01N', 20]])];
  const [option] = plan(trips, { from: [['A01', 10 * MINUTE], ['B01', 2 * MINUTE]], to: [['D01', 4 * MINUTE]] });
  assert.deepEqual(ids(option), ['next']);
  assert.equal(option.legs[0].stops[0][0], 'B01N');
  assert.equal(option.leave, NOW + 13 * MINUTE);
  assert.equal(option.arrive, NOW + 24 * MINUTE);
});

test('plan: later trains are offered, worse ones are not', () => {
  const options = plan([
    train('first', 'X', [['A01N', 5], ['D01N', 20]]),
    train('overtaken', 'X', [['A01N', 6], ['D01N', 40]]),
    train('second', 'X', [['A01N', 15], ['D01N', 30]]),
  ]);
  assert.deepEqual(options.slice(0, 2).map(ids), [['first'], ['second']]);
  assert.ok(!options.some((option) => ids(option).includes('overtaken')));
});

test('plan: a faster commuter train is added, the subway option stays', () => {
  const options = plan([train('subway', 'X', [['A01N', 5], ['D01N', 40]])], {
    to: [['D01', 0], ['lirr9', 0]], railTrips: [train('lirr-1', 'lirr1', [['A01N', 5], ['lirr9', 15]])],
  });
  assert.deepEqual(options.map(ids), [['lirr-1'], ['subway']]);
});

test('plan: later trains are estimated at the current pace and marked', () => {
  const trips = [train('a', 'X', [['A01N', 0], ['D01N', 20]]), train('b', 'X', [['A01N', 10], ['D01N', 30]])];
  const later = estimateLater(trips, NOW);
  assert.deepEqual(later.slice(0, 2).map((trip) => trip.stops[0].time), [NOW + 20 * MINUTE, NOW + 30 * MINUTE]);
  assert.ok(later.every((trip) => trip.estimated));
  assert.equal(new Set(later.map((trip) => trip.tripId)).size, later.length);
  assert.equal(estimateLater([trips[0]], NOW).length, 0, 'one train says nothing about the pace');
  const options = plan(trips, { from: [['A01', 11 * MINUTE]] });
  assert.equal(options[0].legs[0].estimated, true);
});

test('plan: the ferry leaves both ends on the half hour', () => {
  const ferries = ferryTrips(NOW + 1);
  assert.deepEqual(ferries.slice(0, 2).map((trip) => trip.stops[0].stop), ['S31F', '142F']);
  assert.ok(ferries.every((trip) => trip.stops[0].time % 1800 === 0));
});

test('server: a trip is planned, wrong requests are refused, an outage is a 503', async () => {
  const subway = { timestamp: NOW, trips: [train('l', 'L', [['L03N', 5], ['L08N', 15]])], alerts: [] };
  const alert = { id: 'a', type: 'Delays', header: 'Slow L', description: '', stops: new Set(), routes: new Set(['L']), periods: [] };
  const cache = { trainFeeds: async () => [subway], alerts: async () => ({ alerts: [alert] }), rail: async () => null, railAlerts: async () => null };
  const request = async (feedCache, query) => {
    let status, body = '';
    const res = { writeHead: (code) => { status = code; }, end: (chunk) => { body = String(chunk ?? ''); } };
    await createApp({ feedCache, clock: () => NOW })({ url: `/api/plan?${query}`, method: 'GET', headers: {} }, res);
    return { status, answer: JSON.parse(body) };
  };
  const { status, answer } = await request(cache, 'from=L03:60&to=L08:0');
  assert.equal(status, 200);
  assert.deepEqual(ids(answer.options[0]), ['l']);
  assert.equal(answer.alerts[0].header, 'Slow L');
  for (const query of ['', 'from=L03:60', 'from=L03&to=L08:0', 'from=../x:1&to=L08:0']) assert.equal((await request(cache, query)).status, 400);
  assert.equal((await request({ ...cache, trainFeeds: async () => [] }, 'from=L03:60&to=L08:0')).status, 503);
});
