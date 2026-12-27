// Views (hash routes) + the refresh loop. All data shown comes from the stored
// snapshot (js/snapshot.js); the network only replaces it.
import { age, alertText, clockTime, countdown, escapeHtml, minutesAway, routeBullet } from './format.js';

const { readFavorites, writeFavorites, readSnapshot, refresh, stationsOf } = self.Mezzanine;

const FETCH_TIMEOUT_MS = 6000;   // subway Wi-Fi: give up fast, keep the snapshot
const REFRESH_EVERY_S = 30;
const MAX_BACKOFF_S = 60;        // short: the bad Wi-Fi may drop at any moment
const OPEN_TRIP_KEY = 'mezzanine-open-trip';
const LIVE_FOR_S = 90;           // a snapshot younger than this is shown as live
const ROWS_PER_DIRECTION = 4;
const DEPARTED_GRACE_S = 30;

const app = document.getElementById('app');
const state = {
  complexes: [], complexById: new Map(), platformByStop: new Map(),
  favorites: [], snapshot: null,
  loading: false, refreshAgain: false, lastError: null, failures: 0, timer: null,
  searchQuery: '', nearby: null,
};

const nowSec = () => Date.now() / 1000;
const stopName = (stopId) => state.platformByStop.get(stopId.slice(0, 3))?.name ?? stopId;
const favoriteStops = () => new Set(stationsOf(state.favorites));

// ---------- refresh loop ----------

async function refreshNow() {
  if (!state.favorites.length) return;
  // Asked while a request is in flight (station added, network back): that
  // request may be hanging or outdated, so go again as soon as it ends.
  if (state.loading) { state.refreshAgain = true; return; }
  state.loading = true;
  render();
  try {
    state.snapshot = await refresh(state.favorites, FETCH_TIMEOUT_MS);
    state.lastError = null;
    state.failures = 0;
  } catch (error) {
    state.lastError = error.message;
    state.failures += 1;
  } finally {
    state.loading = false;
    render();
    if (state.refreshAgain) {
      state.refreshAgain = false;
      state.failures = 0;
      refreshNow();
    } else schedule();
  }
}

// Every 30 s while on screen, 60 s after a failure. Hidden pages don't poll.
function schedule() {
  clearTimeout(state.timer);
  if (document.visibilityState !== 'visible') return;
  const delay = Math.min(REFRESH_EVERY_S * 2 ** state.failures, MAX_BACKOFF_S);
  state.timer = setTimeout(refreshNow, delay * 1000);
}

function snapshotAge() {
  return state.snapshot ? nowSec() - state.snapshot.fetchedAt / 1000 : Infinity;
}

// The service worker may have saved a newer snapshot than the one on screen.
async function adoptStoredSnapshot() {
  const stored = await readSnapshot();
  if (stored && stored.fetchedAt > (state.snapshot?.fetchedAt ?? 0)) {
    state.snapshot = stored;
    render();
  }
}

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    render(); // countdowns first: they are as old as the last time on screen
    await adoptStoredSnapshot();
    if (snapshotAge() > 15) refreshNow(); else schedule();
  } else {
    clearTimeout(state.timer);
    // Leaving the app: let the service worker take one more snapshot, so the
    // phone goes into your pocket with the freshest data the network allows.
    if (snapshotAge() > 60) navigator.serviceWorker?.controller?.postMessage('refresh');
  }
});
window.addEventListener('online', () => { state.failures = 0; refreshNow(); });

// ---------- views ----------

function statusBar() {
  const snapshot = state.snapshot;
  if (!state.favorites.length) return '';
  let text, tone;
  if (!snapshot) {
    text = state.loading ? 'Loading…' : `No data yet${state.lastError ? ` · ${escapeHtml(state.lastError)}` : ''}`;
    tone = state.loading ? 'live' : 'stale';
  } else {
    const snapshotSeconds = snapshotAge();
    const fresh = snapshotSeconds < LIVE_FOR_S && !state.lastError;
    tone = fresh ? 'live' : 'stale';
    text = fresh
      ? `Live · updated ${age(snapshotSeconds)} ago`
      : `Snapshot from ${clockTime(snapshot.fetchedAt / 1000)} (${age(snapshotSeconds)} ago)`;
    if (state.loading) text += ' · updating…';
    else if (state.lastError) text += ` · ${escapeHtml(state.lastError)}`;
    const feedLag = snapshot.board.now - snapshot.board.feedTime;
    if (snapshot.board.feedTime && feedLag > 180) text += ` · MTA feed ${age(feedLag)} behind`;
  }
  return `<div class="status ${tone}"><span>${text}</span><button data-action="refresh" ${state.loading ? 'disabled' : ''}>Refresh</button></div>`;
}

function arrivalsFor(key) {
  const board = state.snapshot?.board;
  const now = nowSec();
  return (board?.platforms[key] ?? []).filter(([, time]) => time >= now - DEPARTED_GRACE_S);
}

function directionBlock(platform, direction) {
  const key = `${platform.stop}${direction}`;
  const label = direction === 'N' ? platform.north : platform.south;
  const arrivals = arrivalsFor(key);
  if (!arrivals.length && /last stop/i.test(label)) return '';
  const now = nowSec();
  const rows = arrivals.slice(0, ROWS_PER_DIRECTION).map(([tripIndex, time]) => {
    const trip = state.snapshot.board.trips[tripIndex];
    const destination = stopName(trip.stops.at(-1)[0]);
    const soon = minutesAway(time, now) <= 1 ? ' soon' : '';
    return `<a class="train${soon}" href="#trip/${encodeURIComponent(trip.id)}/${key}">${routeBullet(trip.route)}<span class="dest">${escapeHtml(destination)}</span><span class="eta">${countdown(time, now)}</span><span class="clock">${clockTime(time)}</span></a>`;
  }).join('');
  return `<div class="direction"><h3>${escapeHtml(label)} <span class="muted">${platform.routes.map(routeBullet).join('')}</span></h3>${rows || '<p class="muted small">No trains in the next 90 min</p>'}</div>`;
}

function boardView() {
  if (!state.favorites.length) {
    return `<section class="empty"><p>Pick the stations you use: home, work, transfers.</p><p>Every refresh downloads all of them at once, with each train's later stops, so they are already on your phone when you get underground.</p><a class="button" href="#stations">Add stations</a></section>`;
  }
  const loaded = new Set(state.snapshot?.stations ?? []);
  const alerts = (state.snapshot?.board.alerts ?? []);
  const activeAlerts = alerts.filter((alert) => alert.start <= nowSec()).length;
  const alertLink = alerts.length
    ? `<a class="alerts-link" href="#alerts">⚠ ${activeAlerts} alert${activeAlerts === 1 ? '' : 's'} now${alerts.length > activeAlerts ? `, ${alerts.length - activeAlerts} planned` : ''} on your lines</a>`
    : '';
  const cards = state.favorites.map((favorite) => {
    const complex = state.complexById.get(favorite.complex);
    if (!complex) return '';
    const missing = favorite.stations.some((stop) => !loaded.has(stop));
    const blocks = complex.platforms.flatMap((platform) => ['N', 'S']
      .filter((direction) => !favorite.hidden.includes(`${platform.stop}${direction}`))
      .map((direction) => directionBlock(platform, direction))).join('');
    return `<section class="card"><h2>${escapeHtml(complex.name)}</h2>${missing ? '<p class="muted small">Not in the snapshot yet: loads on the next refresh.</p>' : blocks}</section>`;
  }).join('');
  return statusBar() + alertLink + cards;
}

// The train being looked at is saved on its own: once it has left your station,
// newer snapshots no longer contain it, and that is when you are riding it.
function openTrip(tripId) {
  const current = state.snapshot?.board.trips.find((trip) => trip.id === tripId);
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(OPEN_TRIP_KEY)); } catch { /* unreadable: treat as none */ }
  if (saved?.trip.id !== tripId) saved = null;
  if (!current) return saved;
  // Keep stops already passed, so the list doesn't lose its start mid-ride.
  const firstStop = current.stops[0][0];
  const passedCount = saved ? saved.trip.stops.findIndex(([stop]) => stop === firstStop) : 0;
  const passed = passedCount > 0 ? saved.trip.stops.slice(0, passedCount) : [];
  const opened = { trip: { ...current, stops: [...passed, ...current.stops] }, fetchedAt: state.snapshot.fetchedAt };
  try { localStorage.setItem(OPEN_TRIP_KEY, JSON.stringify(opened)); } catch { /* storage full: still shown */ }
  return opened;
}

function tripView(encodedId, fromKey) {
  const opened = openTrip(decodeURIComponent(encodedId ?? ''));
  const trip = opened?.trip;
  if (!trip) return `${statusBar()}<p>That train is no longer in the snapshot. <a href="#board">Back</a></p>`;
  const now = nowSec();
  const start = Math.max(0, trip.stops.findIndex(([stop]) => stop === fromKey));
  const mine = favoriteStops();
  const rows = trip.stops.slice(start).map(([stop, time]) => {
    const past = time < now - DEPARTED_GRACE_S ? ' past' : '';
    const star = mine.has(stop.slice(0, 3)) ? ' mine' : '';
    return `<li class="${past}${star}"><span class="stop">${escapeHtml(stopName(stop))}</span><span class="eta">${past ? '' : countdown(time, now)}</span><span class="clock">${clockTime(time)}</span></li>`;
  }).join('');
  return `${statusBar()}<section class="card"><h2>${routeBullet(trip.route)} to ${escapeHtml(stopName(trip.stops.at(-1)[0]))}</h2>
    <p class="muted small">Predicted times from the snapshot of ${clockTime(opened.fetchedAt / 1000)}. Your stations are starred.</p>
    <ol class="stops">${rows}</ol></section><a class="button" href="#board">Back</a>`;
}

function alertWhen(alert) {
  const now = nowSec();
  if (alert.start <= now) return alert.end ? `Now, until ${new Date(alert.end * 1000).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : 'Now';
  return `From ${new Date(alert.start * 1000).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;
}

function alertsView() {
  const alerts = state.snapshot?.board.alerts;
  if (!alerts) return `${statusBar()}<p>No alerts loaded yet.</p>`;
  if (!alerts.length) return `${statusBar()}<p>No alerts on your lines. <a href="#board">Back</a></p>`;
  return statusBar() + alerts.map((alert) => `<section class="card alert">
    <p class="small"><strong>${escapeHtml(alert.type || 'Alert')}</strong> · ${alertWhen(alert)} ${alert.routes.map(routeBullet).join('')}</p>
    <p>${alertText(alert.header)}</p>
    ${alert.description ? `<details data-id="${escapeHtml(alert.id)}"><summary>Details</summary><p class="small">${alertText(alert.description).replace(/\n/g, '<br>')}</p></details>` : ''}
  </section>`).join('');
}

const normalize = (text) => text.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, ' ').trim();

function searchResults() {
  const chosen = new Set(state.favorites.map((favorite) => favorite.complex));
  let list;
  if (state.nearby) list = state.nearby;
  else {
    const words = normalize(state.searchQuery).split(' ').filter(Boolean);
    if (!words.length) return '';
    list = state.complexes.filter((complex) => {
      const haystack = normalize(`${complex.name} ${complex.platforms.map((platform) => `${platform.name} ${platform.routes.join(' ')}`).join(' ')}`);
      return words.every((word) => haystack.split(' ').some((token) => token.startsWith(word)));
    }).slice(0, 30);
  }
  return `<ul class="results">${list.map((complex) => {
    const routes = [...new Set(complex.platforms.flatMap((platform) => platform.routes))];
    const action = chosen.has(complex.id) ? '<span class="muted small">added</span>' : `<button data-action="add" data-complex="${escapeHtml(complex.id)}">Add</button>`;
    return `<li><span>${escapeHtml(complex.name)} <span class="muted small">${escapeHtml(complex.borough)}</span><br>${routes.map(routeBullet).join('')}</span>${action}</li>`;
  }).join('') || '<li class="muted">No match</li>'}</ul>`;
}

function stationsView() {
  const list = state.favorites.map((favorite, index) => {
    const complex = state.complexById.get(favorite.complex);
    if (!complex) return '';
    const toggles = complex.platforms.flatMap((platform) => ['N', 'S'].map((direction) => {
      const key = `${platform.stop}${direction}`;
      const label = direction === 'N' ? platform.north : platform.south;
      const checked = favorite.hidden.includes(key) ? '' : 'checked';
      return `<label class="toggle"><input type="checkbox" data-action="direction" data-index="${index}" data-key="${key}" ${checked}>${platform.routes.map(routeBullet).join('')} ${escapeHtml(label)}</label>`;
    })).join('');
    return `<li class="card"><div class="row"><h2>${escapeHtml(complex.name)}</h2><span>
      <button data-action="up" data-index="${index}" ${index === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
      <button data-action="down" data-index="${index}" ${index === state.favorites.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>
      <button data-action="remove" data-index="${index}" aria-label="Remove">✕</button></span></div>
      <div class="toggles">${toggles}</div></li>`;
  }).join('');
  return `<h2>Your stations</h2>${list ? `<ul class="favorites">${list}</ul>` : '<p class="muted">None yet.</p>'}
    <h2>Add a station</h2>
    <div class="search"><input id="search" type="search" placeholder="Station name or line, e.g. union sq, 42, L" value="${escapeHtml(state.searchQuery)}" autocomplete="off"><button data-action="nearby">Near me</button></div>
    <div id="results">${searchResults()}</div>`;
}

function aboutView() {
  const backgroundSync = 'periodicSync' in (self.ServiceWorkerRegistration?.prototype ?? {});
  return `<section class="card prose">
    <h2>How it stays ahead of you</h2>
    <p>The app always opens instantly from what is already on the phone. Each refresh downloads one small file covering all your stations: the next trains in each direction, every later stop of each of those trains, and alerts on your lines. Underground, countdowns keep running from the phone's clock, and tapping a train shows when it should reach your transfer.</p>
    <p>It refreshes when you open the app or come back to it, every 30 s while it is on screen, and once more as you leave it. ${backgroundSync
      ? 'On this browser, the installed app also refreshes in the background now and then; the browser decides how often (Chrome usually allows about once an hour at best).'
      : 'This browser does not let web apps refresh in the background (iPhone never does), so open it for a second before heading down.'}</p>
    <h2>Station Wi-Fi</h2>
    <p>When the phone joins station Wi-Fi on its own, the Wi-Fi's sign-in page blocks the internet, even though cell service would work. So the app plans for the network to be gone once you reach the station: what you need is loaded on the way, while you are still on cell service, and stays usable for the whole ride.</p>
    <p>While the sign-in page is in the way, a refresh gives up after ${FETCH_TIMEOUT_MS / 1000} s, refuses the sign-in page's redirect, and only replaces your snapshot with a response it can verify as ours, so the sign-in page can never wipe good data. It then tries again every minute, and right away when the phone reports it is back online.</p>
    <p>A web app can't tell the phone to ignore that Wi-Fi. If it keeps cutting you off, turn off <em>Auto-Join</em> (iPhone) or <em>Auto-reconnect</em> (Android) for <em>TransitWirelessWiFi</em> in Wi-Fi settings; the phone then stays on cell service.</p>
    <h2>Install</h2>
    <p>iPhone: Share → Add to Home Screen. Android: menu → Install app.</p>
    <p class="muted small">Data: MTA GTFS-realtime feeds. Your stations are stored on this phone only.</p>
  </section>`;
}

function render() {
  const [view, ...args] = (location.hash.slice(1) || 'board').split('/');
  // Don't rebuild the stations page under the keyboard on timer ticks.
  if (view === 'stations' && document.getElementById('search') && render.lastView === 'stations') return;
  render.lastView = view;
  document.querySelectorAll('nav a').forEach((link) => link.classList.toggle('active', link.getAttribute('href') === `#${view}`));
  const expanded = new Set([...app.querySelectorAll('details[open]')].map((details) => details.dataset.id));
  app.innerHTML = view === 'trip' ? tripView(...args)
    : view === 'alerts' ? alertsView()
    : view === 'stations' ? stationsView()
    : view === 'about' ? aboutView()
    : boardView();
  app.querySelectorAll('details').forEach((details) => { details.open = expanded.has(details.dataset.id); });
}

// ---------- actions ----------

async function saveFavorites(favorites) {
  state.favorites = favorites;
  await writeFavorites(favorites);
  registerBackgroundSync();
}

function nearestComplexes() {
  if (!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition(({ coords }) => {
    const distance = (complex) => Math.min(...complex.platforms.map((platform) => {
      const dy = platform.lat - coords.latitude, dx = (platform.lon - coords.longitude) * Math.cos(coords.latitude * Math.PI / 180);
      return dx * dx + dy * dy;
    }));
    state.nearby = [...state.complexes].sort((left, right) => distance(left) - distance(right)).slice(0, 10);
    document.getElementById('results').innerHTML = searchResults();
  }, () => { document.getElementById('results').innerHTML = '<p class="muted">Location unavailable.</p>'; }, { timeout: 10000, maximumAge: 300000 });
}

app.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-action]');
  if (!target || target.type === 'checkbox') return;
  const index = Number(target.dataset.index);
  const favorites = [...state.favorites];
  switch (target.dataset.action) {
    case 'refresh': state.failures = 0; refreshNow(); return;
    case 'nearby': nearestComplexes(); return;
    case 'add': {
      const complex = state.complexById.get(target.dataset.complex);
      favorites.push({ complex: complex.id, stations: complex.platforms.map((platform) => platform.stop), hidden: [] });
      break;
    }
    case 'remove': favorites.splice(index, 1); break;
    case 'up': [favorites[index - 1], favorites[index]] = [favorites[index], favorites[index - 1]]; break;
    case 'down': [favorites[index + 1], favorites[index]] = [favorites[index], favorites[index + 1]]; break;
    default: return;
  }
  await saveFavorites(favorites);
  render.lastView = null;
  render();
  if (target.dataset.action === 'add') refreshNow();
});

app.addEventListener('change', async (event) => {
  const target = event.target;
  if (target.dataset.action !== 'direction') return;
  const index = Number(target.dataset.index);
  const favorite = state.favorites[index];
  const hidden = target.checked ? favorite.hidden.filter((key) => key !== target.dataset.key) : [...favorite.hidden, target.dataset.key];
  await saveFavorites(state.favorites.map((item, position) => (position === index ? { ...item, hidden } : item)));
});

app.addEventListener('input', (event) => {
  if (event.target.id !== 'search') return;
  state.searchQuery = event.target.value;
  state.nearby = null;
  document.getElementById('results').innerHTML = searchResults();
});

window.addEventListener('hashchange', () => { render.lastView = null; render(); window.scrollTo(0, 0); });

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
  const [complexes, favorites, snapshot] = await Promise.all([
    fetch('data/stations.json').then((response) => response.json()),
    readFavorites(),
    readSnapshot(),
  ]);
  state.complexes = complexes;
  state.complexById = new Map(complexes.map((complex) => [complex.id, complex]));
  state.platformByStop = new Map(complexes.flatMap((complex) => complex.platforms.map((platform) => [platform.stop, platform])));
  state.favorites = favorites;
  state.snapshot = snapshot;
  render();
  setInterval(() => { if (document.visibilityState === 'visible') render(); }, 15000);
  registerBackgroundSync();
  refreshNow();
}

start();
