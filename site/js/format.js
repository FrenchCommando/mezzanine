// Pure helpers shared by every view. Times are POSIX seconds from the feed,
// compared with the phone's clock, so countdowns keep moving offline.

// One rule for "how many minutes away", used everywhere a countdown shows, so
// two places on screen never disagree. Floor, like the station countdown clocks.
export function minutesAway(time, nowSec) {
  return Math.floor((time - nowSec) / 60);
}

export function countdown(time, nowSec) {
  const minutes = minutesAway(time, nowSec);
  return minutes <= 0 ? 'now' : `${minutes} min`;
}

export const clockTime = (time) => new Date(time * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function age(seconds) {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => ESCAPES[char]);

// Feed route ids -> what the bullet shows. X routes are the diamond expresses.
const LABELS = { FERRY: 'Ferry', GS: 'S', FS: 'S', H: 'S', SI: 'SIR', SIR: 'SIR', '6X': '6', '7X': '7', FX: 'F' };
// Bus routes are letters then digits (M15, BX12+); no subway route is.
const isBus = (route) => /^[A-Z]+\d/.test(route);
const busLabel = (route) => route.replace(/^([A-Z]+)0+(?=\d)/, '$1').replace(/^BX/, 'Bx').replace(/\+$/, '-SBS');

// Commuter lines, prefixed by the server because their numbers repeat the
// subway's. Colors are in style.css.
const RAIL_LINES = {
  lirr: 'LIRR', lirr1: 'Babylon', lirr2: 'Hempstead', lirr3: 'Oyster Bay', lirr4: 'Ronkonkoma', lirr5: 'Montauk', lirr6: 'Long Beach',
  lirr7: 'Far Rock.', lirr8: 'W Hempstead', lirr9: 'Port Wash.', lirr10: 'Port Jeff.', lirr11: 'Belmont', lirr12: 'City', lirr13: 'Greenport',
  mnr: 'Metro-North', mnr1: 'Hudson', mnr2: 'Harlem', mnr3: 'New Haven', mnr4: 'New Canaan', mnr5: 'Danbury', mnr6: 'Waterbury',
};

export function routeBullet(route) {
  if (/^(lirr|mnr)/.test(route)) return `<span class="bullet rail" data-route="${escapeHtml(route)}">${escapeHtml(RAIL_LINES[route] ?? route)}</span>`;
  if (isBus(route)) return `<span class="bullet bus">${escapeHtml(busLabel(route))}</span>`;
  const label = LABELS[route] ?? route;
  const diamond = /X$/.test(route) ? ' diamond' : '';
  return `<span class="bullet${diamond}" data-route="${escapeHtml(label)}">${escapeHtml(label)}</span>`;
}

// MTA alert text writes route bullets as [A], [SIR], [M15-SBS], [accessibility icon]…
export function alertText(text) {
  return escapeHtml(text).replace(/\[([A-Z0-9]{1,3}|[A-Z][A-Za-z]{0,2}\d{1,3}[A-Z]?(?:\+|-SBS)?)\]/g,
    (_, route) => routeBullet(route.toUpperCase().replace(/-SBS$/, '+')));
}

const METRES_PER_MILE = 1609.34;
export function distanceText(metres) {
  const miles = metres / METRES_PER_MILE;
  return miles < 0.1 ? `${Math.max(50, Math.round(metres * 3.28084 / 50) * 50)} ft` : `${miles.toFixed(1)} mi`;
}
