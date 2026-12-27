// Subway stations and bus stops as one kind of thing, a "place":
//   { key: 's611' | 'b400001', kind: 'subway' | 'bus', name, lat, lon, ... }
// Pure: no DOM, no network.

const NEARBY = {
  subway: { within: 1600, atLeast: 3, atMost: 8 },
  bus: { within: 500, atLeast: 3, atMost: 16 },
};
const MAX_STOPS = 40;            // the server's limit per request
const OUT_OF_TOWN = 5000;        // metres to the closest station

export function subwayPlace(complex) {
  const mean = (field) => complex.platforms.reduce((sum, platform) => sum + platform[field], 0) / complex.platforms.length;
  return { key: `s${complex.id}`, kind: 'subway', name: complex.name, lat: mean('lat'), lon: mean('lon'), complex };
}

const HEADINGS = { N: 'Northbound', S: 'Southbound', E: 'Eastbound', W: 'Westbound' };
export function busPlace([id, name, lat, lon, direction, routes]) {
  return { key: `b${id}`, kind: 'bus', name, lat, lon, stop: id, routes, heading: HEADINGS[direction] ?? '' };
}

export const routesOf = (place) => (place.kind === 'bus' ? place.routes : [...new Set(place.complex.platforms.flatMap((platform) => platform.routes))]);

export const favoriteFor = (place) => (place.kind === 'bus'
  ? { bus: place.stop, hidden: [] }
  : { complex: place.complex.id, stations: place.complex.platforms.map((platform) => platform.stop), hidden: [] });
export const keyOf = (favorite) => (favorite.bus ? `b${favorite.bus}` : `s${favorite.complex}`);

export function metresBetween(from, to) {
  const degree = 111_195;
  const north = (to.lat - from.lat) * degree;
  const east = (to.lon - from.lon) * degree * Math.cos(from.lat * Math.PI / 180);
  return Math.hypot(north, east);
}

// A complex can span blocks: measure to its closest platform.
export function distanceTo(place, position) {
  const points = place.kind === 'bus' ? [place] : place.complex.platforms;
  return Math.min(...points.map((point) => metresBetween(position, point)));
}

export function byDistance(places, position) {
  return places.map((place) => ({ place, metres: distanceTo(place, position) })).sort((left, right) => left.metres - right.metres);
}

// What the Nearby view lists: { subway, bus }, each [{ place, metres }].
export function nearbyPlaces(places, position) {
  const pick = (kind) => {
    const { within, atLeast, atMost } = NEARBY[kind];
    // Bus stops with no routes are drop-off only: nothing to catch there.
    const sorted = byDistance(places.filter((place) => place.kind === kind && routesOf(place).length), position);
    return sorted.filter(({ metres }, index) => index < atMost && (metres <= within || index < atLeast));
  };
  const subway = pick('subway');
  if (!subway.length || subway[0].metres > OUT_OF_TOWN) return { subway: [], bus: [] };
  let platforms = 0;
  return {
    subway: subway.filter(({ place }) => (platforms += place.complex.platforms.length) <= MAX_STOPS),
    bus: pick('bus'),
  };
}
