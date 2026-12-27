// Finds ways from A to B on the trains that are actually running: round-based
// search (RAPTOR) over the live feeds, where round N reaches every station that
// takes N trains. Pure: no I/O, `now` is passed in. Buses are not included.
export const MAX_TRAINS = 4;
const SEARCHES = 10;           // each one leaves a little later than the last
const PER_KIND = 4;            // options kept, for subway only and for with-rail
const CHANGE_COSTS = 120;      // an extra change has to save this many seconds
const SAME_STATION = 120;      // to change trains where nothing says otherwise

// Realtime subway stops are station + N/S; railroad ids are whole.
export const stationOf = (stopId) => (/^(lirr|mnr)/.test(stopId) ? stopId : stopId.slice(0, 3));

// The subway feeds only list trains that start within about 40 minutes, too few
// for a second or third train. So each line's newest train is repeated at the
// line's current pace; those copies are marked `estimated`.
const ESTIMATE_AHEAD = 150 * 60;
const PACE = { shortest: 3 * 60, longest: 30 * 60 };

export function estimateLater(trips, now) {
  const lines = new Map();
  for (const trip of trips) {
    const key = `${trip.routeId}|${trip.stops.at(-1).stop}`;
    (lines.get(key) ?? lines.set(key, []).get(key)).push(trip);
  }
  const later = [];
  for (const line of lines.values()) {
    if (line.length < 2) continue;
    line.sort((left, right) => left.stops.at(-1).time - right.stops.at(-1).time);
    const newest = line.at(-1);
    // Copy a train that still has its whole run ahead, not a half-finished one.
    const full = line.reduce((best, trip) => (trip.stops.length >= best.stops.length ? trip : best));
    const gaps = line.slice(1).map((trip, index) => trip.stops.at(-1).time - line[index].stops.at(-1).time).sort((left, right) => left - right);
    const pace = Math.min(PACE.longest, Math.max(PACE.shortest, gaps[Math.floor(gaps.length / 2)]));
    const catchUp = newest.stops.at(-1).time - full.stops.at(-1).time;
    for (let shift = catchUp + pace; full.stops[0].time + shift < now + ESTIMATE_AHEAD; shift += pace) {
      later.push({ ...full, tripId: `${full.tripId}~${shift}`, estimated: true, stops: full.stops.map(({ stop, time }) => ({ stop, time: time + shift })) });
    }
  }
  return later;
}

// The Staten Island Ferry is in no live feed. It leaves both ends every half
// hour, day and night, and more often at rush hour (left out here). Its stops
// are the subway stations at each terminal.
const FERRY = { every: 30 * 60, crossing: 25 * 60, ends: ['S31', '142'] };
export function ferryTrips(now) {
  const trips = [];
  for (let leaves = Math.ceil(now / FERRY.every) * FERRY.every; leaves < now + ESTIMATE_AHEAD; leaves += FERRY.every) {
    for (const [from, to] of [FERRY.ends, [...FERRY.ends].reverse()]) {
      trips.push({ tripId: `ferry-${from}-${leaves}`, routeId: 'FERRY', estimated: true, stops: [{ stop: `${from}F`, time: leaves }, { stop: `${to}F`, time: leaves + FERRY.crossing }] });
    }
  }
  return trips;
}

// One search: the fastest way for each number of trains, leaving after `start`.
function search({ trips, footpaths, from, to, start }) {
  const goal = new Map(to);
  // Per station: when you can board there (`ready`), the best over all rounds.
  let ready = new Map(from.map(([station, walk]) => [station, { station, time: start + walk, walk, previous: null }]));
  const bestReady = new Map([...ready].map(([station, label]) => [station, label.time]));
  const bestArrival = new Map();
  const found = [];
  let bestFinish = Infinity;

  for (let round = 1; round <= MAX_TRAINS && ready.size; round += 1) {
    const reached = new Map();
    for (const trip of trips) {
      let boarded = null, boardedAt = -1;
      for (let index = 0; index < trip.stops.length; index += 1) {
        const { station, time } = trip.stops[index];
        if (boarded && time < (bestArrival.get(station) ?? Infinity) && time < bestFinish) {
          bestArrival.set(station, time);
          reached.set(station, { station, time, trip, board: boardedAt, alight: index, previous: boarded });
        }
        const label = ready.get(station);
        // Reachable at several stops of the same train: board after the least walking.
        if (label && label.time <= time && (!boarded || label.walk < boarded.walk)) { boarded = label; boardedAt = index; }
      }
    }
    let finish = null;
    for (const [station, label] of reached) {
      if (goal.has(station) && label.time + goal.get(station) < bestFinish) {
        bestFinish = label.time + goal.get(station);
        finish = { label, arrive: bestFinish, walk: goal.get(station) };
      }
    }
    if (finish) found.push(finish);
    ready = new Map();
    for (const label of reached.values()) {
      for (const [station, walk] of footpaths.get(label.station) ?? [[label.station, SAME_STATION]]) {
        const time = label.time + walk;
        if (time >= (bestReady.get(station) ?? Infinity) || time >= bestFinish) continue;
        bestReady.set(station, time);
        ready.set(station, { station, time, walk, previous: label });
      }
    }
  }
  return found;
}

function describe({ label, arrive, walk }) {
  const legs = [];
  for (let current = label; current; current = current.previous.previous) {
    const { trip, board, alight, previous } = current;
    legs.unshift({
      id: trip.tripId,
      route: trip.routeId,
      toward: trip.stops.at(-1).stop,
      walk: previous.walk, // seconds on foot before this train
      ...(trip.estimated ? { estimated: true } : {}),
      stops: trip.stops.slice(board, alight + 1).map(({ stop, time, track }) => (track ? [stop, time, track] : [stop, time])),
    });
  }
  return { leave: legs[0].stops[0][1] - legs[0].walk, arrive, walk, legs };
}

const cost = (option) => option.arrive + CHANGE_COSTS * (option.legs.length - 1);

function severalOptions(request) {
  const options = [];
  let start = request.now;
  for (let count = 0; count < SEARCHES; count += 1) {
    const found = search({ ...request, start }).map(describe);
    if (!found.length) break;
    options.push(...found);
    start = Math.min(...found.map((option) => option.leave)) + 1;
  }
  // Keep an option only if none leaves as late and gets there as well.
  return options
    .filter((option, index) => !options.some((other, otherIndex) => other !== option
      && other.leave >= option.leave && cost(other) <= cost(option)
      && (other.leave > option.leave || cost(other) < cost(option) || otherIndex < index)))
    .sort((left, right) => left.arrive - right.arrive || right.leave - left.leave)
    .slice(0, PER_KIND);
}

// `from` and `to`: [[station id, seconds on foot]]. Commuter trains cost extra,
// so subway-only options are searched separately and never pushed out by them.
export function buildPlan({ subwayTrips, railTrips, footpaths, from, to, now }) {
  const prepare = (trips) => trips.map((trip) => ({ ...trip, stops: trip.stops.filter(({ time }) => time >= now).map((stop) => ({ ...stop, station: stationOf(stop.stop) })) }));
  const running = subwayTrips.filter((trip) => trip.stops.at(-1).time >= now);
  const subway = prepare([...running, ...estimateLater(running, now), ...ferryTrips(now)]), rail = prepare(railTrips);
  const usesRail = (option) => option.legs.some((leg) => /^(lirr|mnr)/.test(leg.route));
  const request = { footpaths, from, to, now };
  const options = severalOptions({ ...request, trips: subway });
  if (rail.length) options.push(...severalOptions({ ...request, trips: [...subway, ...rail] }).filter(usesRail));
  return options.sort((left, right) => left.arrive - right.arrive || right.leave - left.leave);
}

const WALK_SPEED = 1; // metres per second in a straight line: 1.3 m/s along streets
const WALK_LIMIT = 400;

// station id -> [[station id, seconds]]: the MTA's own transfer times, and short
// walks along the street between stations that have none (Penn Station's LIRR).
export function buildFootpaths(stations, transfers) {
  const paths = new Map(stations.map(({ id }) => [id, new Map([[id, SAME_STATION]])]));
  for (const from of stations) {
    for (const to of stations) {
      if (from === to) continue;
      const north = (to.lat - from.lat) * 111_195, east = (to.lon - from.lon) * 111_195 * Math.cos(from.lat * Math.PI / 180);
      const metres = Math.hypot(north, east);
      if (metres <= WALK_LIMIT) paths.get(from.id).set(to.id, Math.round(metres / WALK_SPEED) + 120);
    }
  }
  for (const [from, to, seconds] of transfers) if (paths.has(from) && paths.has(to)) paths.get(from).set(to, seconds);
  return new Map([...paths].map(([id, targets]) => [id, [...targets]]));
}
