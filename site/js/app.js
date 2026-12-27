// Views (hash routes), actions and startup. All live times shown come from
// stored snapshots (js/snapshot.js, js/loader.js); the network only replaces them.
import { age, alertText, clockTime, countdown, distanceText, escapeHtml, minutesAway, routeBullet } from './format.js';
import { createLoader } from './loader.js';
import { busPlace, byDistance, distanceTo, dockPlace, favoriteFor, isInbound, isRailStop, isUsable, keyOf, metresBetween, nearbyPlaces, railPlace, routesOf, subwayPlace, tripEnds, walkSeconds } from './places.js';

const { readFavorites, writeFavorites, readSnapshot, readNearby, writeNearby, readPlan, loadPlan, refresh, load, stopsOf } = self.Mezzanine;

const FETCH_TIMEOUT_MS = 6000;   // subway Wi-Fi: give up fast, keep the snapshot
const PLAN_TIMEOUT_MS = 10000;   // the server reads every line's feed for this one
const LIVE_FOR_S = 90;           // a snapshot younger than this is shown as live
const DEPARTED_GRACE_S = 30;
const POSITION_FOR_S = 30 * 60;  // an older position is no longer "where I am"
const OPEN_TRIP_KEY = 'mezzanine-open-trip';
const ORDER_KEY = 'mezzanine-order';       // 'near' once "Nearest first" is on
const POSITION_KEY = 'mezzanine-position'; // stays on this phone; exists once location was allowed

const TRIP_KEY = 'mezzanine-trip';         // { from, to, recent }: place keys, from can be 'here'
const OPEN_ROUTE_KEY = 'mezzanine-open-route';

const app = document.getElementById('app');
const mapView = document.getElementById('map-view');
const mapCard = document.getElementById('map-card');

const state = {
  places: [], placeByKey: new Map(), platformByStop: new Map(),
  favorites: [],
  position: null, positionError: null, locating: false,
  nearestFirst: localStorage.getItem(ORDER_KEY) === 'near',
  nearbyKind: 'all',
  searchQuery: '',
  trip: { from: 'here', to: null, recent: [] },
  picking: null, // 'from' or 'to' while choosing an end of the trip
  listHash: '#board', // where "Back" goes from a train
  map: null, mapLoading: false, mapError: null,
};

const nowSec = () => Date.now() / 1000;
const route = () => (location.hash.slice(1) || 'board').split('/');
const isBusStop = (stopId) => /^\d{6}$/.test(stopId);
// The bus stop or commuter station with this id; null for a subway platform.
const wholePlace = (stopId) => state.placeByKey.get(isRailStop(stopId) ? `r${stopId}` : isBusStop(stopId) ? `b${stopId}` : '') ?? null;
const stopName = (stopId) => wholePlace(stopId)?.name ?? state.platformByStop.get(stopId.slice(0, 3))?.name ?? stopId;
const favoriteOf = (place) => state.favorites.find((favorite) => keyOf(favorite) === place.key);
const stopsOfPlaces = (places) => stopsOf(places.map(favoriteFor));
const currentPosition = () => (state.position && nowSec() - state.position.at < POSITION_FOR_S ? state.position : null);

// ---------- live data: saved places, the Nearby list, the place open on the map ----------

const saved = createLoader({
  wanted: () => stopsOf(state.favorites),
  fetchSnapshot: () => refresh(state.favorites, FETCH_TIMEOUT_MS),
  onChange: () => render(),
});

function nearbyLists() {
  const position = currentPosition();
  if (!position) return null;
  const lists = nearbyPlaces(state.places, position);
  return state.nearbyKind === 'all' ? lists : { [state.nearbyKind]: lists[state.nearbyKind] };
}
const nearby = createLoader({
  wanted: () => {
    const lists = route()[0] === 'nearby' && nearbyLists();
    return lists ? stopsOfPlaces(Object.values(lists).flat().map(({ place }) => place)) : null;
  },
  fetchSnapshot: async (stops) => {
    const snapshot = await load(stops, FETCH_TIMEOUT_MS);
    await writeNearby(snapshot);
    return snapshot;
  },
  onChange: () => render(),
});

const mapPlace = () => { const [view, key] = route(); return view === 'map' ? state.placeByKey.get(key) ?? null : null; };
const onMap = createLoader({
  wanted: () => { const place = mapPlace(); return place && stopsOfPlaces([place]); },
  fetchSnapshot: (stops) => load(stops, FETCH_TIMEOUT_MS),
  onChange: () => render(),
});

// The trip being planned. Its snapshot holds the server's plan as `board`.
const tripName = () => `${state.trip.from}>${state.trip.to}`;
const tripPlace = (key) => (key === 'here' ? currentPosition() : state.placeByKey.get(key)) ?? null;
function tripRequest() {
  const [from, to] = [tripPlace(state.trip.from), tripPlace(state.trip.to)];
  if (!from || !to) return null;
  const request = { trip: tripName(), from: tripEnds(state.places, from), to: tripEnds(state.places, to) };
  return request.from.length && request.to.length ? request : null;
}
const planner = createLoader({
  wanted: () => (route()[0] === 'go' && !state.picking ? tripRequest() : null),
  fetchSnapshot: (request) => loadPlan(request, PLAN_TIMEOUT_MS),
  onChange: () => render(),
});

const loaders = [saved, nearby, onMap];
const viewLoader = () => ({ nearby, map: onMap, go: planner })[route()[0]] ?? saved;

// The newest snapshot that answers for this place, whichever view loaded it.
function loaderFor(place) {
  const stops = stopsOfPlaces([place]);
  return loaders.filter((loader) => loader.covers(stops)).sort((left, right) => left.age() - right.age())[0] ?? null;
}

// Loads what the current view needs unless it already has it fresh.
function refreshView({ olderThan = 15 } = {}) {
  for (const loader of [...loaders, planner]) loader.stop();
  const loader = viewLoader();
  const place = mapPlace();
  const complete = loader === planner ? planner.snapshot?.trip === tripName()
    : loader === saved ? loader.covers(stopsOf(state.favorites))
    : loader === onMap ? Boolean(place) && loader.covers(stopsOfPlaces([place]))
    : Boolean(nearbyLists()) && loader.covers(stopsOfPlaces(Object.values(nearbyLists()).flat().map(({ place }) => place)));
  if (complete && loader.age() <= olderThan && !loader.lastError) loader.schedule();
  else loader.run();
}

// The service worker may have saved a newer snapshot than the one on screen.
async function adoptStoredSnapshot() {
  const stored = await readSnapshot();
  if (stored && stored.fetchedAt > (saved.snapshot?.fetchedAt ?? 0)) {
    saved.snapshot = stored;
    render();
  }
}

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    render(); // countdowns first: they are as old as the last time on screen
    await adoptStoredSnapshot();
    if (wantsPosition()) locate();
    refreshView();
  } else {
    [...loaders, planner].forEach((loader) => loader.stop());
    // Leaving the app: let the service worker take one more snapshot, so the
    // phone goes into your pocket with the freshest data the network allows.
    if (saved.age() > 60) navigator.serviceWorker?.controller?.postMessage('refresh');
  }
});
window.addEventListener('online', () => viewLoader().retryNow());

// ---------- location ----------

// Only after the person allowed it once, and only where it's used.
function wantsPosition() {
  const view = route()[0];
  return localStorage.getItem(POSITION_KEY) !== null && (view === 'nearby' || view === 'map' || (view === 'board' && state.nearestFirst) || (view === 'go' && state.trip.from === 'here'));
}

// `exact`: the person asked for it, so don't settle for a recent position.
function locate({ recenter = false, exact = false } = {}) {
  if (state.locating) return;
  if (!navigator.geolocation) { state.positionError = 'This browser has no location.'; render(); return; }
  state.locating = true;
  render();
  navigator.geolocation.getCurrentPosition(({ coords }) => {
    state.locating = false;
    state.positionError = null;
    state.position = { lat: coords.latitude, lon: coords.longitude, at: nowSec() };
    localStorage.setItem(POSITION_KEY, JSON.stringify(state.position));
    state.map?.setPosition(state.position, recenter);
    render();
    if (['nearby', 'go'].includes(route()[0])) refreshView();
  }, (error) => {
    state.locating = false;
    state.positionError = error.code === error.PERMISSION_DENIED
      ? 'Location is turned off for this app. You can allow it in your phone or browser settings.'
      : 'Your phone could not find your location.';
    render();
  }, { enableHighAccuracy: true, timeout: 10000, maximumAge: exact ? 0 : 20000 });
}

// ---------- pieces ----------

function statusBar(loader) {
  const { snapshot, loading, lastError } = loader;
  let text, tone;
  if (!snapshot) {
    text = loading ? 'Loading…' : `No data yet${lastError ? ` · ${escapeHtml(lastError)}` : ''}`;
    tone = loading ? 'live' : 'stale';
  } else {
    const seconds = loader.age();
    const fresh = seconds < LIVE_FOR_S && !lastError;
    tone = fresh ? 'live' : 'stale';
    text = fresh ? `Live · updated ${age(seconds)} ago` : `Snapshot from ${clockTime(snapshot.fetchedAt / 1000)} (${age(seconds)} ago)`;
    if (loading) text += ' · updating…';
    else if (lastError) text += ` · ${escapeHtml(lastError)}`;
    const feedLag = snapshot.board.now - snapshot.board.feedTime;
    if (snapshot.board.feedTime && feedLag > 180) text += ` · MTA feed ${age(feedLag)} behind`;
  }
  return `<div class="status ${tone}"><span>${text}</span><button data-action="refresh" ${loading ? 'disabled' : ''}>Refresh</button></div>`;
}

const trackText = (track) => (track ? ` <span class="muted small track">Track ${escapeHtml(track)}</span>` : '');

function arrivalRows(board, key, limit, accept = () => true) {
  const now = nowSec();
  return (board.platforms[key] ?? []).filter(([tripIndex, time]) => time >= now - DEPARTED_GRACE_S && accept(board.trips[tripIndex])).slice(0, limit).map(([tripIndex, time]) => {
    const trip = board.trips[tripIndex];
    const soon = minutesAway(time, now) <= 1 ? ' soon' : '';
    return `<a class="train${soon}" href="#trip/${encodeURIComponent(trip.id)}/${key}">${routeBullet(trip.route)}<span class="dest">${escapeHtml(stopName(trip.stops.at(-1)[0]))}${trackText(trip.stops.find(([stop]) => stop === key)?.[2])}</span><span class="eta">${countdown(time, now)}</span><span class="clock">${clockTime(time)}</span></a>`;
  }).join('');
}

const RAIL_DIRECTIONS = [{ key: 'in', label: 'Inbound', routes: [] }, { key: 'out', label: 'Outbound', routes: [] }];
const directionsOf = (place) => (place.kind === 'rail' ? RAIL_DIRECTIONS : place.complex.platforms.flatMap((platform) => [
  { key: `${platform.stop}N`, label: platform.north, routes: platform.routes },
  { key: `${platform.stop}S`, label: platform.south, routes: platform.routes },
]));
const heading = (label, routes) => `<h3>${escapeHtml(label)} <span class="muted">${routes.map(routeBullet).join('')}</span></h3>`;

// Both directions share one list; the train's last stop tells them apart.
function railTimes(place, board, { limit, hidden }) {
  if (!board.railTimes?.[place.railroad]) return '<p class="muted small">The MTA feed for this railroad is not answering</p>';
  const blocks = RAIL_DIRECTIONS.filter(({ key }) => !hidden.includes(key)).map(({ key, label }) => {
    const rows = arrivalRows(board, place.stop, limit, (trip) => {
      const destination = wholePlace(trip.stops.at(-1)[0]);
      return (destination !== null && isInbound(place, destination)) === (key === 'in');
    });
    return rows && `<div class="direction">${heading(label, [])}${rows}</div>`;
  }).join('');
  return blocks || '<p class="muted small">No trains in the next 3 hours</p>';
}

function dockCounts(place, board) {
  const dock = board.docks?.[place.dock];
  if (!dock) return `<p class="muted small">${board.bikeTime ? 'This dock is not reporting' : 'Citi Bike is not answering'}</p>`;
  const [bikes, electric, free, open] = dock;
  if (!open) return '<p class="muted small">Closed right now</p>';
  const count = (number, label) => `<span class="${number ? '' : 'none'}"><strong>${number}</strong> ${label}</span>`;
  return `<div class="dock">${count(bikes, bikes === 1 ? 'bike' : 'bikes')}${count(electric, electric === 1 ? 'e-bike' : 'e-bikes')}${count(free, free === 1 ? 'free dock' : 'free docks')}</div>`;
}

// The live times of one place. `brief` leaves out directions with nothing due.
function placeTimes(place, { limit, hidden = [], brief = false }) {
  const board = loaderFor(place)?.snapshot.board;
  if (!board) return `<p class="muted small">${viewLoader().loading ? 'Loading…' : 'Not loaded yet: comes with the next refresh.'}</p>`;
  if (place.kind === 'rail') return railTimes(place, board, { limit, hidden });
  if (place.kind === 'bike') return dockCounts(place, board);
  if (place.kind === 'bus') {
    const nothing = board.busTime ? 'No bus on its way right now' : 'The MTA bus feed is not answering';
    return `<div class="direction">${heading(place.heading, place.routes)}${arrivalRows(board, place.stop, limit) || `<p class="muted small">${nothing}</p>`}</div>`;
  }
  const blocks = directionsOf(place).filter(({ key }) => !hidden.includes(key)).map(({ key, label, routes }) => {
    const rows = arrivalRows(board, key, limit);
    if (!rows && (brief || /last stop/i.test(label))) return '';
    return `<div class="direction">${heading(label, routes)}${rows || '<p class="muted small">No trains in the next 90 min</p>'}</div>`;
  }).join('');
  return blocks || '<p class="muted small">No trains in the next 90 min</p>';
}

function placeCard(place, { metres = null, showMapLink = true, ...options }) {
  const isSaved = Boolean(favoriteOf(place));
  const distance = metres === null ? '' : `<span class="muted">${distanceText(metres)}</span>`;
  const mapLink = showMapLink ? `<a href="#map/${place.key}">Map</a>` : '<button data-action="close-card" aria-label="Close">✕</button>';
  const owner = place.kind === 'rail' ? ` ${routeBullet(place.railroad)}` : place.kind === 'bike' ? ' <span class="muted small">Citi Bike</span>' : '';
  return `<section class="card" data-place="${place.key}"><div class="place-head"><h2>${escapeHtml(place.name)}${owner}</h2>
    <span class="place-actions">${distance}<a href="#go/to/${place.key}">Go</a>${mapLink}<button class="star" data-action="toggle" data-place="${place.key}" aria-pressed="${isSaved}" aria-label="${isSaved ? 'Remove from saved' : 'Save'}">${isSaved ? '★' : '☆'}</button></span></div>
    ${placeTimes(place, options)}</section>`;
}

const locationNote = () => (state.positionError ? `<p class="muted small">${escapeHtml(state.positionError)}</p>` : state.locating && !currentPosition() ? '<p class="muted small">Finding where you are…</p>' : '');

// ---------- views ----------

function boardView() {
  if (!state.favorites.length) {
    return `<section class="empty"><p>Save the stations, bus stops and bike docks you use: home, work, transfers.</p><p>Every refresh downloads all of them at once, with each train's later stops, so they are already on your phone when you get underground.</p><p><a class="button" href="#nearby">See what's near me</a> <a class="button" href="#stations">Search</a></p></section>`;
  }
  const alerts = saved.snapshot?.board.alerts ?? [];
  const active = alerts.filter((alert) => alert.start <= nowSec()).length;
  const alertLink = alerts.length
    ? `<a class="alerts-link" href="#alerts">⚠ ${active} alert${active === 1 ? '' : 's'} now${alerts.length > active ? `, ${alerts.length - active} planned` : ''} on your lines</a>`
    : '';
  const position = state.nearestFirst ? currentPosition() : null;
  const places = state.favorites.map((favorite) => state.placeByKey.get(keyOf(favorite))).filter(Boolean);
  const ordered = position ? byDistance(places, position) : places.map((place) => ({ place, metres: null }));
  const toolbar = `<div class="toolbar"><button data-action="nearest-first" aria-pressed="${state.nearestFirst}">Nearest first</button></div>${state.nearestFirst ? locationNote() : ''}`;
  return statusBar(saved) + alertLink + toolbar
    + ordered.map(({ place, metres }) => placeCard(place, { metres, limit: 4, hidden: favoriteOf(place).hidden })).join('');
}

const KIND_TITLES = { subway: 'Subway', rail: 'Rail', bus: 'Bus', bike: 'Citi Bike' };

function nearbyView() {
  const lists = nearbyLists();
  if (!lists) {
    return `<section class="empty"><p>See the subway and commuter stations, bus stops and Citi Bike docks around you, closest first, live.</p>${locationNote()}
      <button data-action="locate" ${state.locating ? 'disabled' : ''}>Use my location</button>
      <p class="muted small">Your exact location stays on your phone. The app only asks its server for the stops nearby, and the server keeps no record of it.</p></section>`;
  }
  const kinds = [['all', 'All'], ...Object.entries(KIND_TITLES)]
    .map(([kind, label]) => `<button data-action="nearby-kind" data-kind="${kind}" aria-pressed="${state.nearbyKind === kind}">${label}</button>`).join('');
  const toolbar = `<div class="toolbar">${kinds}<button data-action="locate" ${state.locating ? 'disabled' : ''}>${state.locating ? 'Locating…' : 'Update location'}</button></div>${locationNote()}`;
  const limit = state.nearbyKind === 'all' ? 1 : 2; // every kind together: keep it short
  const section = (title, list) => (list.length ? `<h2>${title}</h2>${list.map(({ place, metres }) => placeCard(place, { metres, limit, brief: true })).join('')}` : '');
  const cards = Object.entries(lists).map(([kind, list]) => section(KIND_TITLES[kind], list)).join('');
  return (cards ? statusBar(nearby) : '') + toolbar + (cards || (state.nearbyKind === 'all' ? '<p>There are no stations or stops near you.</p>' : `<p>No ${KIND_TITLES[state.nearbyKind]} close to you.</p>`));
}

// The train being looked at is saved on its own: once it has left your station,
// newer snapshots no longer contain it, and that is when you are riding it.
function openTrip(tripId) {
  const snapshot = loaders.map((loader) => loader.snapshot).filter((candidate) => candidate?.board.trips.some((trip) => trip.id === tripId))
    .sort((left, right) => right.fetchedAt - left.fetchedAt)[0];
  let opened = null;
  try { opened = JSON.parse(localStorage.getItem(OPEN_TRIP_KEY)); } catch { /* unreadable: treat as none */ }
  if (opened?.trip.id !== tripId) opened = null;
  if (!snapshot || opened?.fetchedAt >= snapshot.fetchedAt) return opened;
  const current = snapshot.board.trips.find((trip) => trip.id === tripId);
  // Keep stops already passed, so the list doesn't lose its start mid-ride.
  const firstStop = current.stops[0][0];
  const passedCount = opened ? opened.trip.stops.findIndex(([stop]) => stop === firstStop) : 0;
  const passed = passedCount > 0 ? opened.trip.stops.slice(0, passedCount) : [];
  opened = { trip: { ...current, stops: [...passed, ...current.stops] }, fetchedAt: snapshot.fetchedAt };
  try { localStorage.setItem(OPEN_TRIP_KEY, JSON.stringify(opened)); } catch { /* storage full: still shown */ }
  return opened;
}

function tripView(encodedId, fromKey) {
  const opened = openTrip(decodeURIComponent(encodedId ?? ''));
  const back = `<a class="button" href="${escapeHtml(state.listHash)}">Back</a>`;
  if (!opened) return `<p>That one is no longer in the data on this phone.</p>${back}`;
  const { trip } = opened;
  const now = nowSec();
  const start = Math.max(0, trip.stops.findIndex(([stop]) => stop === fromKey));
  const mine = new Set(Object.values(stopsOf(state.favorites)).flat());
  const rows = trip.stops.slice(start).map(([stop, time, track]) => {
    const past = time < now - DEPARTED_GRACE_S ? ' past' : '';
    const star = mine.has(wholePlace(stop) ? stop : stop.slice(0, 3)) ? ' mine' : '';
    return `<li class="${past}${star}"><span class="stop">${escapeHtml(stopName(stop))}${trackText(track)}</span><span class="eta">${past ? '' : countdown(time, now)}</span><span class="clock">${clockTime(time)}</span></li>`;
  }).join('');
  return `${saved.snapshot || saved.loading ? statusBar(saved) : ''}<section class="card"><h2>${routeBullet(trip.route)} to ${escapeHtml(stopName(trip.stops.at(-1)[0]))}</h2>
    <p class="muted small">Predicted times as of ${clockTime(opened.fetchedAt / 1000)}. Your saved stops are starred.</p>
    <ol class="stops">${rows}</ol></section>${back}`;
}

// ---------- planning a trip ----------

const inMinutes = (seconds) => `${Math.max(1, Math.round(seconds / 60))} min`;
const routeId = (option) => option.legs.map((leg) => leg.id).join(' ');
const tripEndName = (key) => (key === 'here' ? 'My location' : state.placeByKey.get(key)?.name ?? 'Choose a place');

function saveTrip(changes) {
  Object.assign(state.trip, changes);
  const { from, to, recent } = state.trip;
  state.trip.recent = [...new Set([to, from, ...recent])].filter((key) => key && key !== 'here').slice(0, 8);
  localStorage.setItem(TRIP_KEY, JSON.stringify(state.trip));
}

function pickResults() {
  const matches = searchPlaces(state.searchQuery);
  const saved = state.favorites.map(keyOf);
  const list = matches ?? [...new Set([...state.trip.recent, ...saved])].map((key) => state.placeByKey.get(key)).filter(Boolean);
  const here = state.picking === 'from' && !matches ? '<li><button class="pick" data-action="pick" data-place="here">My location</button></li>' : '';
  return `<ul class="results">${here}${list.map((place) => `<li><button class="pick" data-action="pick" data-place="${place.key}">${placeSummary(place)}</button></li>`).join('') || (matches ? '<li class="muted">No match</li>' : '')}</ul>`;
}

// The trains of an option in one line: walk 4 min > N > 7
function routeLine(option) {
  const walk = (seconds) => (seconds >= 60 ? [`<span class="muted small">walk ${inMinutes(seconds)}</span>`] : []);
  const parts = option.legs.flatMap((leg, index) => [...(index ? [] : walk(leg.walk)), routeBullet(leg.route)]);
  return [...parts, ...walk(option.walk)].join(' <span class="muted">›</span> ');
}

function optionCard(option) {
  const now = nowSec(), wait = minutesAway(option.leave, now);
  const guess = option.legs.some((leg) => leg.estimated) ? '~' : '';
  return `<a class="card option" href="#route/${encodeURIComponent(routeId(option))}"><span class="route-line">${routeLine(option)}</span>
    <span class="route-times"><strong>${wait <= 0 ? 'Leave now' : `Leave in ${wait} min`}</strong><span>arrive ${guess}${clockTime(option.arrive)} <span class="muted">(${guess}${inMinutes(option.arrive - Math.max(option.leave, now))})</span></span></span></a>`;
}

function goView() {
  const { from, to } = state.trip;
  if (state.picking) {
    return `<h2>${state.picking === 'to' ? 'Where to?' : 'Starting from?'}</h2>
      <div class="search"><input id="search" type="search" placeholder="Station, bus stop or dock" value="${escapeHtml(state.searchQuery)}" autocomplete="off"><button data-action="pick-cancel">Cancel</button></div>
      <div id="results">${pickResults()}</div>`;
  }
  const end = (name, label, key) => `<button class="trip-end" data-action="pick-start" data-end="${name}"><span class="muted small">${label}</span> ${escapeHtml(tripEndName(key))}</button>`;
  const form = `<section class="card trip-form"><div>${end('from', 'From', from)}${end('to', 'To', to)}</div><button data-action="swap" aria-label="Swap" ${to && from !== 'here' ? '' : 'disabled'}>⇅</button></section>`;
  if (!to) return `${form}<p class="muted">Pick a destination to see which trains to take and where to change.</p>`;
  const start = tripPlace(from), destination = tripPlace(to);
  if (!start) return `${form}${locationNote()}<button data-action="locate" ${state.locating ? 'disabled' : ''}>Use my location</button>`;
  const metres = metresBetween(start, destination);
  const onFoot = metres <= 2400 ? `<p class="muted small">On foot: about ${inMinutes(walkSeconds(metres))}.</p>` : '';
  if (!tripRequest()) return `${form}<p>There is no station near one end of this trip.</p>${onFoot}`;
  const snapshot = planner.snapshot?.trip === tripName() ? planner.snapshot : null;
  if (!snapshot) return `${form}${planner.loading || !planner.lastError ? '<p class="muted">Finding trains…</p>' : `<p>Could not plan this trip: ${escapeHtml(planner.lastError)}</p><button data-action="refresh">Try again</button>`}${onFoot}`;
  // Once its first train has left, an option is no use from here.
  const options = snapshot.board.options.filter((option) => option.legs[0].stops[0][1] >= nowSec());
  const alerts = snapshot.board.alerts.map((alert) => `<section class="card alert"><p class="small"><strong>${escapeHtml(alert.type || 'Alert')}</strong> ${alert.routes.map(routeBullet).join('')}</p><p class="small">${alertText(alert.header)}</p></section>`).join('');
  return `${form}${statusBar(planner)}${options.map(optionCard).join('') || '<p>No trains found for this trip right now.</p>'}${onFoot}
    ${options.some((option) => option.legs.some((leg) => leg.estimated)) ? '<p class="muted small">~ includes a later train that is not announced yet, estimated from how often the line is running.</p>' : ''}
    ${alerts && `<h2>Alerts on these lines</h2>${alerts}`}`;
}

// Like an open train, the itinerary being followed is kept on its own: new plans
// start from where you are now and no longer contain it.
function openRoute(id) {
  let opened = null;
  try { opened = JSON.parse(localStorage.getItem(OPEN_ROUTE_KEY)); } catch { /* unreadable: treat as none */ }
  if (opened && routeId(opened.option) !== id) opened = null;
  const { snapshot } = planner;
  const option = snapshot?.board.options.find((candidate) => routeId(candidate) === id);
  if (!option || opened?.fetchedAt >= snapshot.fetchedAt) return opened;
  opened = { option, to: snapshot.trip.split('>')[1], fetchedAt: snapshot.fetchedAt };
  try { localStorage.setItem(OPEN_ROUTE_KEY, JSON.stringify(opened)); } catch { /* storage full: still shown */ }
  return opened;
}

function routeView(encodedId) {
  const id = decodeURIComponent(encodedId ?? '');
  const opened = openRoute(id);
  const back = '<a class="button" href="#go">Plan again</a>';
  if (!opened) return `<p>That itinerary is no longer on this phone.</p>${back}`;
  const { option } = opened;
  const now = nowSec();
  const steps = option.legs.map((leg, index) => {
    const [first, last] = [leg.stops[0], leg.stops.at(-1)];
    const guess = leg.estimated ? '~' : '';
    const walk = index === 0 ? (leg.walk ? `Walk ${inMinutes(leg.walk)} to ${escapeHtml(stopName(first[0]))}` : '')
      : `Change${stopName(option.legs[index - 1].stops.at(-1)[0]) === stopName(first[0]) ? '' : ` to ${escapeHtml(stopName(first[0]))}`} · ${inMinutes(first[1] - option.legs[index - 1].stops.at(-1)[1])} until the next train`;
    const count = leg.stops.length - 1;
    const between = leg.stops.slice(1, -1).map(([stop, time]) => `<li class="${time < now ? 'past' : ''}"><span class="stop">${escapeHtml(stopName(stop))}</span><span></span><span class="clock">${clockTime(time)}</span></li>`).join('');
    const row = ([stop, time, track], verb) => `<p class="step ${time < now ? 'past' : ''}"><span>${verb} <strong>${escapeHtml(stopName(stop))}</strong>${trackText(track)}</span><span class="eta">${time < now ? '' : guess + countdown(time, now)}</span><span class="clock">${guess}${clockTime(time)}</span></p>`;
    return `${walk && `<p class="muted small">${walk}</p>`}<section class="card"><h2>${routeBullet(leg.route)} to ${escapeHtml(stopName(leg.toward))}</h2>
      ${row(first, 'Board at')}
      ${between ? `<details data-id="leg${index}"><summary class="small">Ride ${count} stops</summary><ol class="stops">${between}</ol></details>` : '<p class="small muted">Ride 1 stop</p>'}
      ${row(last, 'Get off at')}</section>`;
  }).join('');
  const guess = option.legs.some((leg) => leg.estimated) ? '~' : '';
  return `<h2>To ${escapeHtml(tripEndName(opened.to))}, arriving ${guess}${clockTime(option.arrive)}</h2>
    <p class="muted small">Predicted as of ${clockTime(opened.fetchedAt / 1000)}, saved on this phone.${guess ? ' ~ marks trains that were not announced yet: check the board when you change.' : ''}</p>
    ${steps}${option.walk ? `<p class="muted small">Walk ${inMinutes(option.walk)} to ${escapeHtml(tripEndName(opened.to))}</p>` : ''}${back}`;
}

function alertWhen(alert) {
  const when = (time) => new Date(time * 1000).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  if (alert.start <= nowSec()) return alert.end ? `Now, until ${when(alert.end)}` : 'Now';
  return `From ${when(alert.start)}`;
}

function alertsView() {
  if (!state.favorites.length) return '<p>Save a station or bus stop to see the alerts on its lines.</p>';
  const alerts = saved.snapshot?.board.alerts;
  if (!alerts) return `${statusBar(saved)}<p>No alerts loaded yet.</p>`;
  if (!alerts.length) return `${statusBar(saved)}<p>No alerts on your lines.</p>`;
  return statusBar(saved) + alerts.map((alert) => `<section class="card alert">
    <p class="small"><strong>${escapeHtml(alert.type || 'Alert')}</strong> · ${alertWhen(alert)} ${alert.routes.map(routeBullet).join('')}</p>
    <p>${alertText(alert.header)}</p>
    ${alert.description ? `<details data-id="${escapeHtml(alert.id)}"><summary>Details</summary><p class="small">${alertText(alert.description).replace(/\n/g, '<br>')}</p></details>` : ''}
  </section>`).join('');
}

const normalize = (text) => text.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, ' ').trim();
const searchIndex = new Map(); // place key -> words, filled on first search

// Places matching the words, or null when there are none to search for.
function searchPlaces(query) {
  const words = normalize(query).split(' ').filter(Boolean);
  if (!words.length) return null;
  const matches = [];
  for (const place of state.places) { // stations come first in the list, docks last
    if (!isUsable(place)) continue;
    if (!searchIndex.has(place.key)) {
      const extra = {
        subway: () => `${place.complex.platforms.map((platform) => platform.name).join(' ')} ${routesOf(place).join(' ')}`,
        bus: () => routesOf(place).join(' '),
        rail: () => (place.railroad === 'lirr' ? 'lirr long island rail road' : 'mnr metro north railroad'),
        bike: () => 'citi bike citibike dock',
      }[place.kind]();
      searchIndex.set(place.key, normalize(`${place.name} ${extra}`).split(' '));
    }
    const tokens = searchIndex.get(place.key);
    if (words.every((word) => tokens.some((token) => token.startsWith(word)))) matches.push(place);
    if (matches.length === 40) break;
  }
  return matches;
}

function placeSummary(place) {
  const detail = { subway: () => place.complex.borough, bus: () => `Bus · ${place.heading}`, rail: () => '', bike: () => 'Citi Bike' }[place.kind]();
  const bullets = place.kind === 'rail' ? [place.railroad, ...place.routes] : routesOf(place);
  return `<span>${escapeHtml(place.name)} <span class="muted small">${escapeHtml(detail)}</span><br>${bullets.map(routeBullet).join('')}</span>`;
}

function searchResults() {
  const matches = searchPlaces(state.searchQuery);
  if (!matches) return '';
  return `<ul class="results">${matches.map((place) => {
    const action = favoriteOf(place) ? '<span class="muted small">saved</span>' : `<button data-action="add" data-place="${place.key}">Add</button>`;
    return `<li>${placeSummary(place)}${action}</li>`;
  }).join('') || '<li class="muted">No match</li>'}</ul>`;
}

function stationsView() {
  const list = state.favorites.map((favorite, index) => {
    const place = state.placeByKey.get(keyOf(favorite));
    if (!place) return '';
    const toggles = place.kind === 'bike' ? '<p class="muted small">Citi Bike</p>' : place.kind === 'bus' ? `<p class="small">${place.routes.map(routeBullet).join('')} ${escapeHtml(place.heading)}</p>`
      : `<div class="toggles">${directionsOf(place).map(({ key, label, routes }) => `<label class="toggle"><input type="checkbox" data-action="direction" data-index="${index}" data-key="${key}" ${favorite.hidden.includes(key) ? '' : 'checked'}>${routes.map(routeBullet).join('')} ${escapeHtml(label)}</label>`).join('')}</div>`;
    return `<li class="card"><div class="row"><h2>${escapeHtml(place.name)}${place.kind === 'rail' ? ` ${routeBullet(place.railroad)}` : ''}</h2><span>
      <button data-action="up" data-index="${index}" ${index === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
      <button data-action="down" data-index="${index}" ${index === state.favorites.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>
      <button data-action="remove" data-index="${index}" aria-label="Remove">✕</button></span></div>${toggles}</li>`;
  }).join('');
  return `<h2>Add a station, bus stop or bike dock</h2>
    <div class="search"><input id="search" type="search" placeholder="Name or line, e.g. union sq, L, M15 14 st, lirr jamaica, citi bike 8 ave" value="${escapeHtml(state.searchQuery)}" autocomplete="off"></div>
    <div id="results">${searchResults()}</div>
    <h2>Saved</h2>${list ? `<ul class="favorites">${list}</ul>` : '<p class="muted">None yet.</p>'}
    ${state.nearestFirst && list ? '<p class="muted small">"Nearest first" is on, so this order is only used when your location is unknown.</p>' : ''}
    <p><a href="#about">How this app works</a></p>`;
}

function aboutView() {
  return `<section class="card prose">
    <h2>How it works</h2>
    <p>The app opens from what is already on the phone. Each refresh downloads one small file covering everything you saved: the next trains and buses, every later stop of each of them, bikes and free docks, and alerts on your lines. Underground, countdowns keep running from the phone's clock, and tapping a train shows when it should reach your transfer.</p>
    <p><strong>It can't load anything while it's closed.</strong> It refreshes when you open it or come back to it, every 30 s while it is on screen, and sometimes once more as you leave it. So open it for a moment before you go into the station. (Android may also refresh it in the background, but too rarely to count on.)</p>
    <h2>Station Wi-Fi</h2>
    <p>When the phone joins station Wi-Fi on its own, the Wi-Fi's sign-in page blocks the internet. A refresh then gives up after ${FETCH_TIMEOUT_MS / 1000} s and keeps what you had; it can never be replaced by the sign-in page. It tries again every minute, and right away when the phone reports it is back online.</p>
    <p>If that Wi-Fi keeps cutting you off, turn off <em>Auto-Join</em> (iPhone) or <em>Auto-reconnect</em> (Android) for <em>TransitWirelessWiFi</em> in Wi-Fi settings; the phone then stays on cell service.</p>
    <h2>Your location</h2>
    <p>Used only for "Nearest first", Nearby, Go and the map, and only after you allow it. Your exact position never leaves the phone. The app does ask its own server for the stops it shows, and Go sends the stations around you with the minutes to walk to each, which tells roughly where you are. The server doesn't log or keep any of it. The map also comes from that server, not from a map company.</p>
    <h2>Buses</h2>
    <p>Bus times are predictions for buses already on their way or about to leave, so a quiet stop can show nothing. The stop list is updated with the app.</p>
    <h2>Go</h2>
    <p>Plans a trip on the subway, LIRR, Metro-North and the Staten Island Ferry from the trains running right now. Buses are not included. Open an itinerary before you go underground: it stays on the phone. A ~ marks a train that is not announced yet, estimated from how often the line is running; the ferry is shown every half hour, though it runs more often at rush hour. Walking times are rough.</p>
    <h2>LIRR and Metro-North</h2>
    <p>Inbound trains are the ones that end closer to Midtown than your station; the rest are outbound. Tracks show once the railroad has announced them. Cancelled trains are left out.</p>
    <h2>Citi Bike</h2>
    <p>Bikes and free docks are as of the last refresh and can change in a minute. New docks appear when the app is updated.</p>
    <h2>Install</h2>
    <p>iPhone: Share → Add to Home Screen. Android: menu → Install app.</p>
    <p class="muted small">Data: MTA, Citi Bike, NYC Open Data, US Census. Map controls: Leaflet. Your saved stops are kept on this phone only.</p>
  </section>`;
}

// ---------- map ----------

async function showMap() {
  if (state.map) { state.map.shown(); return; }
  if (state.mapLoading) return;
  state.mapLoading = true;
  state.mapError = null;
  try {
    const { createMap } = await import('./map.js');
    const firstSaved = state.favorites.length ? state.placeByKey.get(keyOf(state.favorites[0])) : null;
    state.map = await createMap({
      element: document.getElementById('map'),
      places: state.places,
      center: currentPosition() ?? firstSaved,
      onSelect: (key) => location.replace(`#map/${key}`),
    });
    if (currentPosition()) state.map.setPosition(currentPosition(), false);
  } catch (error) {
    console.error(error);
    state.mapError = 'The map could not load. Check your connection and open it again.';
  } finally {
    state.mapLoading = false;
    render();
  }
}

function renderMap() {
  const place = mapPlace();
  state.map?.select(place?.key ?? null);
  const note = state.mapError ? `<p class="card">${state.mapError}</p>` : state.positionError ? `<p class="card">${escapeHtml(state.positionError)}</p>` : '';
  const position = currentPosition();
  const scroll = mapCard.scrollTop;
  mapCard.innerHTML = place
    ? placeCard(place, { metres: position && distanceTo(place, position), limit: 3, showMapLink: false })
    : note;
  mapCard.scrollTop = scroll;
}

// ---------- rendering ----------

function render() {
  const [view, ...args] = route();
  // Don't rebuild the edit page under the keyboard on timer ticks.
  if ((view === 'stations' || (view === 'go' && state.picking)) && document.getElementById('search') && render.lastView === view) return;
  render.lastView = view;
  document.querySelectorAll('nav a').forEach((link) => link.classList.toggle('active', link.getAttribute('href') === `#${view === 'route' ? 'go' : view}`));
  mapView.hidden = view !== 'map';
  app.hidden = view === 'map';
  if (view === 'map') { renderMap(); return; }
  const expanded = new Set([...app.querySelectorAll('details[open]')].map((details) => details.dataset.id));
  app.innerHTML = view === 'trip' ? tripView(...args)
    : view === 'nearby' ? nearbyView()
    : view === 'go' ? goView()
    : view === 'route' ? routeView(...args)
    : view === 'alerts' ? alertsView()
    : view === 'stations' ? stationsView()
    : view === 'about' ? aboutView()
    : boardView();
  app.querySelectorAll('details').forEach((details) => { details.open = expanded.has(details.dataset.id); });
}

function enterView() {
  render.lastView = null;
  const [view, end, key] = route();
  if (view === 'go' && end === 'to') { // "Go" on a place
    if (state.placeByKey.has(key)) saveTrip({ to: key });
    state.picking = null;
    location.replace('#go'); // comes back here through hashchange
    return;
  }
  if (state.picking) { state.picking = null; state.searchQuery = ''; }
  if (['board', 'nearby', 'map'].includes(view)) state.listHash = location.hash || '#board';
  render();
  if (view === 'map') {
    mapView.style.setProperty('--header-height', `${document.querySelector('header').offsetHeight}px`);
    showMap();
  } else window.scrollTo(0, 0);
  if (wantsPosition()) locate();
  refreshView();
}

// ---------- actions ----------

async function saveFavorites(favorites) {
  state.favorites = favorites;
  await writeFavorites(favorites);
  registerBackgroundSync();
}

document.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-action]');
  if (!target || target.type === 'checkbox') return;
  const index = Number(target.dataset.index);
  const favorites = [...state.favorites];
  const place = state.placeByKey.get(target.dataset.place);
  const { action } = target.dataset;
  switch (action) {
    case 'refresh': viewLoader().retryNow(); return;
    case 'locate': locate({ recenter: route()[0] === 'map', exact: true }); return;
    case 'pick-start': state.picking = target.dataset.end; state.searchQuery = ''; render(); document.getElementById('search').focus(); return;
    case 'pick-cancel': state.picking = null; render(); refreshView(); return;
    case 'pick':
      saveTrip({ [state.picking]: target.dataset.place });
      state.picking = null;
      state.searchQuery = '';
      render();
      if (state.trip.from === 'here' && wantsPosition()) locate();
      refreshView();
      return;
    case 'swap': saveTrip({ from: state.trip.to, to: state.trip.from }); render(); refreshView(); return;
    case 'close-card': location.replace('#map'); return;
    case 'nearby-kind': state.nearbyKind = target.dataset.kind; render(); refreshView(); return;
    case 'nearest-first':
      state.nearestFirst = !state.nearestFirst;
      localStorage.setItem(ORDER_KEY, state.nearestFirst ? 'near' : 'mine');
      render();
      if (state.nearestFirst) locate({ exact: true });
      return;
    case 'add': favorites.push(favoriteFor(place)); break;
    case 'toggle': {
      const at = favorites.findIndex((favorite) => keyOf(favorite) === place.key);
      if (at < 0) favorites.push(favoriteFor(place)); else favorites.splice(at, 1);
      break;
    }
    case 'remove': favorites.splice(index, 1); break;
    case 'up': [favorites[index - 1], favorites[index]] = [favorites[index], favorites[index - 1]]; break;
    case 'down': [favorites[index + 1], favorites[index]] = [favorites[index], favorites[index + 1]]; break;
    default: return;
  }
  const added = favorites.length > state.favorites.length;
  await saveFavorites(favorites);
  render.lastView = null;
  render();
  if (added) saved.run(); // so it is on the phone even if you leave right now
});

document.addEventListener('change', async (event) => {
  const target = event.target;
  if (target.dataset.action !== 'direction') return;
  const index = Number(target.dataset.index);
  const favorite = state.favorites[index];
  const hidden = target.checked ? favorite.hidden.filter((key) => key !== target.dataset.key) : [...favorite.hidden, target.dataset.key];
  await saveFavorites(state.favorites.map((item, position) => (position === index ? { ...item, hidden } : item)));
});

document.addEventListener('input', (event) => {
  if (event.target.id !== 'search') return;
  state.searchQuery = event.target.value;
  document.getElementById('results').innerHTML = state.picking ? pickResults() : searchResults();
});

window.addEventListener('hashchange', enterView);

// ---------- startup ----------

async function registerBackgroundSync() {
  try {
    const registration = await navigator.serviceWorker?.ready;
    if (!registration?.periodicSync || !state.favorites.length) return;
    const permission = await navigator.permissions.query({ name: 'periodic-background-sync' });
    if (permission.state === 'granted') await registration.periodicSync.register('refresh', { minInterval: 15 * 60 * 1000 });
  } catch {
    // Unsupported or refused: foreground refreshes still work.
  }
}

async function start() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
  navigator.storage?.persist?.();
  const json = (name) => fetch(name).then((response) => response.json());
  const [complexes, railStops, busStops, docks, favorites, savedSnapshot, nearbySnapshot, planSnapshot] = await Promise.all([
    json('data/stations.json'), json('data/rail.json'), json('data/bus-stops.json'), json('data/docks.json'), readFavorites(), readSnapshot(), readNearby(), readPlan(),
  ]);
  state.places = [...complexes.map(subwayPlace), ...railStops.map(railPlace), ...busStops.map(busPlace), ...docks.map(dockPlace)];
  state.placeByKey = new Map(state.places.map((place) => [place.key, place]));
  state.platformByStop = new Map(complexes.flatMap((complex) => complex.platforms.map((platform) => [platform.stop, platform])));
  state.favorites = favorites;
  saved.snapshot = savedSnapshot;
  nearby.snapshot = nearbySnapshot;
  planner.snapshot = planSnapshot;
  try { Object.assign(state.trip, JSON.parse(localStorage.getItem(TRIP_KEY))); } catch { /* unreadable: start empty */ }
  try { state.position = JSON.parse(localStorage.getItem(POSITION_KEY)); } catch { /* unreadable: ask again */ }
  enterView();
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    render();
    if (wantsPosition() && nowSec() - (state.position?.at ?? 0) > 60) locate();
  }, 15000);
  registerBackgroundSync();
}

start();
