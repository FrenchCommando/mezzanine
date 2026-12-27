// Stations, bus stops and bike docks as one kind of thing, a "place":
//   { key, kind: 'subway' | 'rail' | 'bus' | 'bike', name, lat, lon, ... }
// Keys: 's611', 'rlirr237', 'b400001', 'd' + dock id.
// Pure: no DOM, no network.

const NEARBY = {
  subway: { within: 1600, atLeast: 3, atMost: 8 },
  rail: { within: 3000, atLeast: 1, atMost: 3 },
  bus: { within: 500, atLeast: 3, atMost: 16 },
  bike: { within: 600, atLeast: 0, atMost: 6 },
};
const MAX_STOPS = 40;            // the server's limit per request
const OUT_OF_TOWN = 5000;        // metres: nothing further than this is "nearby"
const MIDTOWN = { lat: 40.7527, lon: -73.9772 };

export function subwayPlace(complex) {
  const mean = (field) => complex.platforms.reduce((sum, platform) => sum + platform[field], 0) / complex.platforms.length;
  return { key: `s${complex.id}`, kind: 'subway', name: complex.name, lat: mean('lat'), lon: mean('lon'), complex };
}

const HEADINGS = { N: 'Northbound', S: 'Southbound', E: 'Eastbound', W: 'Westbound' };
export function busPlace([id, name, lat, lon, direction, routes]) {
  return { key: `b${id}`, kind: 'bus', name, lat, lon, stop: id, routes, heading: HEADINGS[direction] ?? '' };
}

const RAILROAD = /^(lirr|mnr)/;
export const isRailStop = (stopId) => RAILROAD.test(stopId);
export function railPlace([id, name, lat, lon, routes]) {
  return { key: `r${id}`, kind: 'rail', name, lat, lon, stop: id, routes, railroad: id.match(RAILROAD)[1] };
}

export function dockPlace([id, name, lat, lon]) {
  return { key: `d${id}`, kind: 'bike', name, lat, lon, dock: id };
}

export const routesOf = (place) => (place.kind === 'subway' ? [...new Set(place.complex.platforms.flatMap((platform) => platform.routes))] : place.routes ?? []);
// Bus stops with no routes are drop-off only: nothing to catch there.
export const isUsable = (place) => place.kind !== 'bus' || place.routes.length > 0;

export function favoriteFor(place) {
  switch (place.kind) {
    case 'bus': return { bus: place.stop, hidden: [] };
    case 'rail': return { rail: place.stop, hidden: [] };
    case 'bike': return { dock: place.dock, hidden: [] };
    default: return { complex: place.complex.id, stations: place.complex.platforms.map((platform) => platform.stop), hidden: [] };
  }
}
export function keyOf(favorite) {
  if (favorite.bus) return `b${favorite.bus}`;
  if (favorite.rail) return `r${favorite.rail}`;
  if (favorite.dock) return `d${favorite.dock}`;
  return `s${favorite.complex}`;
}

export function metresBetween(from, to) {
  const degree = 111_195;
  const north = (to.lat - from.lat) * degree;
  const east = (to.lon - from.lon) * degree * Math.cos(from.lat * Math.PI / 180);
  return Math.hypot(north, east);
}

// Metro-North's feed doesn't say which way a train goes, so for both railroads:
// inbound means it ends closer to Midtown than here.
export const isInbound = (place, destination) => metresBetween(destination, MIDTOWN) < metresBetween(place, MIDTOWN);

// A complex can span blocks: measure to its closest platform.
export function distanceTo(place, position) {
  const points = place.kind === 'subway' ? place.complex.platforms : [place];
  return Math.min(...points.map((point) => metresBetween(position, point)));
}

// Stations to start or end a trip at, as [[station id, seconds on foot]]. From a
// station: itself, or a short walk to a neighbour. From anywhere else: around it.
// Whole minutes, so the server isn't told more about where you are than it needs.
const WALK_SPEED = 1; // metres per second in a straight line, as in server/plan.mjs
export const walkSeconds = (metres) => Math.max(1, Math.round(metres / WALK_SPEED / 60)) * 60;
export function tripEnds(places, target) {
  const isStation = target.kind === 'subway' || target.kind === 'rail';
  const own = target.kind === 'subway' ? target.complex.platforms.map((platform) => platform.stop) : target.kind === 'rail' ? [target.stop] : [];
  const reach = isStation ? 600 : 1600;
  const around = ['subway', 'rail'].flatMap((kind) => byDistance(places.filter((place) => place.kind === kind && place.key !== target.key), target)
    .filter(({ metres }, index) => metres <= reach || (!isStation && index < (kind === 'subway' ? 3 : 1) && metres <= OUT_OF_TOWN)).slice(0, 8))
    .flatMap(({ place }) => (place.kind === 'rail' ? [[place.stop, distanceTo(place, target)]]
      : place.complex.platforms.map((platform) => [platform.stop, metresBetween(target, platform)])));
  return [...own.map((stop) => [stop, 0]), ...around.map(([stop, metres]) => [stop, walkSeconds(metres)])].slice(0, MAX_STOPS);
}

export function byDistance(places, position) {
  return places.map((place) => ({ place, metres: distanceTo(place, position) })).sort((left, right) => left.metres - right.metres);
}

// What the Nearby view lists: { subway, rail, bus, bike }, each [{ place, metres }].
export function nearbyPlaces(places, position) {
  const pick = (kind) => {
    const { within, atLeast, atMost } = NEARBY[kind];
    const sorted = byDistance(places.filter((place) => place.kind === kind && isUsable(place)), position);
    return sorted.filter(({ metres }, index) => index < atMost && metres <= OUT_OF_TOWN && (metres <= within || index < atLeast));
  };
  let platforms = 0;
  return {
    subway: pick('subway').filter(({ place }) => (platforms += place.complex.platforms.length) <= MAX_STOPS),
    rail: pick('rail'),
    bus: pick('bus'),
    bike: pick('bike'),
  };
}
