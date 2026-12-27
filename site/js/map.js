// The map. Everything is drawn here from the city's open data (scripts/geo.mjs)
// and served by our own server, so no map company learns where you look.
// Leaflet (vendored) handles panning, zooming and markers.
import { escapeHtml, routeBullet } from './format.js';
import { isUsable, routesOf } from './places.js';

const TILE_ZOOM = 14, TILE_UNITS = 4096; // same as scripts/geo.mjs
const TILE_PX = 256;
const STREETS_FROM = 14, BULLETS_FROM = 14, NAMES_FROM = 15;
const PINS_FROM = { rail: 10, subway: 12, bus: 16, bike: 16 };
const isStation = (place) => place.kind === 'subway' || place.kind === 'rail';
const TIMES_SQ = [40.7553, -73.9875];
const BOUNDS = [[40.4, -74.6], [41.95, -71.8]]; // Montauk to Wassaic

function loadLeaflet() {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'vendor/leaflet/leaflet.js';
    script.onload = () => resolve(self.L);
    script.onerror = () => { script.remove(); reject(new Error('map library not loaded')); };
    document.head.append(script);
  });
}

// Flat difference-coded array -> { points: [x, y, x, y…], box }.
function unpack(packed) {
  const points = new Float64Array(packed.length);
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  let lastX = 0, lastY = 0;
  for (let index = 0; index < packed.length; index += 2) {
    lastX += packed[index];
    lastY += packed[index + 1];
    points[index] = lastX;
    points[index + 1] = lastY;
    box[0] = Math.min(box[0], lastX); box[1] = Math.min(box[1], lastY);
    box[2] = Math.max(box[2], lastX); box[3] = Math.max(box[3], lastY);
  }
  return { points, box };
}

function trace(context, points, scale, left, top) {
  for (let index = 0; index < points.length; index += 2) {
    const px = points[index] * scale - left, py = points[index + 1] * scale - top;
    if (index) context.lineTo(px, py); else context.moveTo(px, py);
  }
}

function readPalette(routes) {
  const style = getComputedStyle(document.documentElement);
  const palette = Object.fromEntries(['water', 'region', 'land', 'park', 'street', 'street-edge', 'highway', 'path', 'street-name']
    .map((name) => [name, style.getPropertyValue(`--${name}`).trim()]));
  // Line colors come from the bullets' own CSS, so they can't drift apart.
  const probe = document.createElement('div');
  document.body.append(probe);
  palette.routes = Object.fromEntries(routes.map((route) => {
    probe.innerHTML = routeBullet(route);
    return [route, getComputedStyle(probe.firstElementChild).backgroundColor];
  }));
  probe.remove();
  return palette;
}

// Street names along the street, once per street and tile, where they fit.
function drawNames(context, streets, scale, left, top) {
  const taken = [], named = new Set();
  context.font = '600 11px system-ui, sans-serif';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.lineWidth = 3;
  for (const { kind, name, points } of streets) {
    if (!name || kind === 0 || named.has(name)) continue;
    const width = context.measureText(name).width;
    for (let index = 2; index < points.length; index += 2) {
      const ax = points[index - 2] * scale - left, ay = points[index - 1] * scale - top;
      const bx = points[index] * scale - left, by = points[index + 1] * scale - top;
      const px = (ax + bx) / 2, py = (ay + by) / 2, reach = width / 2;
      if (Math.hypot(bx - ax, by - ay) < width + 8) continue;
      // Whole name inside this tile, or it would be cut at the edge.
      if (px < reach || py < reach || px > TILE_PX - reach || py > TILE_PX - reach) continue;
      if (taken.some((other) => Math.hypot(other.px - px, other.py - py) < 34)) continue;
      let angle = Math.atan2(by - ay, bx - ax);
      if (angle > Math.PI / 2) angle -= Math.PI; else if (angle <= -Math.PI / 2) angle += Math.PI;
      context.save();
      context.translate(px, py);
      context.rotate(angle);
      context.strokeText(name, 0, 0);
      context.fillText(name, 0, 0);
      context.restore();
      taken.push({ px, py });
      named.add(name);
      break;
    }
  }
}

function createBaseLayer(L, mapData) {
  const shapes = {
    region: mapData.region.map(unpack), // coarse land around the city
    land: mapData.land.map(unpack),
    parks: mapData.parks.map(unpack),
    lines: mapData.lines.map(([route, packed]) => ({ route, ...unpack(packed) })),
  };
  const routes = [...new Set(shapes.lines.map(({ route }) => route))];
  let palette = readPalette(routes);
  const streetTiles = new Map();

  function streetsFor(tileX, tileY) {
    const key = `${tileX}-${tileY}`;
    if (!streetTiles.has(key)) {
      streetTiles.set(key, fetch(`map/streets/${key}.json?v=${mapData.streetsVersion}`)
        .then((response) => { if (!response.ok) throw new Error(`HTTP ${response.status}`); return response.json(); })
        .then((streets) => streets.map(([kind, name, packed]) => ({ kind, name, points: unpack(packed).points })))
        .catch(() => { streetTiles.delete(key); return null; })); // tried again on the next look
    }
    return streetTiles.get(key);
  }

  function draw(canvas, coords, streets) {
    const ratio = canvas.width / TILE_PX;
    const context = canvas.getContext('2d');
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.lineJoin = context.lineCap = 'round';
    const scale = (2 ** (coords.z - TILE_ZOOM) * TILE_PX) / TILE_UNITS;
    const left = coords.x * TILE_PX, top = coords.y * TILE_PX;
    const near = ({ box }) => box[2] * scale >= left - 8 && box[0] * scale <= left + TILE_PX + 8
      && box[3] * scale >= top - 8 && box[1] * scale <= top + TILE_PX + 8;

    context.fillStyle = palette.water;
    context.fillRect(0, 0, TILE_PX, TILE_PX);
    for (const [name, color] of [['region', palette.region], ['land', palette.land], ['parks', palette.park]]) {
      context.beginPath();
      for (const shape of shapes[name]) if (near(shape)) { trace(context, shape.points, scale, left, top); context.closePath(); }
      context.fillStyle = color;
      context.fill('evenodd');
    }

    if (streets) {
      const zoomIn = coords.z - STREETS_FROM;
      const widths = [0.8 + zoomIn * 0.4, [1.4, 3, 6, 10, 16][zoomIn] ?? 16, [2.4, 4.5, 8, 13, 20][zoomIn] ?? 20];
      const { left: dataLeft, top: dataTop } = streets;
      const stroke = (kind, color, extra) => {
        context.beginPath();
        for (const street of streets.list) if (street.kind === kind) trace(context, street.points, scale, left - dataLeft * scale, top - dataTop * scale);
        context.strokeStyle = color;
        context.lineWidth = widths[kind] + extra;
        context.stroke();
      };
      stroke(0, palette.path, 0);
      stroke(1, palette['street-edge'], 1.2);
      stroke(1, palette.street, 0);
      stroke(2, palette.highway, 0);
    }

    context.globalAlpha = coords.z >= STREETS_FROM ? 0.65 : 1;
    context.lineWidth = coords.z >= STREETS_FROM ? 5 : Math.max(1.6, (coords.z - 8) * 0.6);
    for (const line of shapes.lines) {
      if (!near(line)) continue;
      context.beginPath();
      trace(context, line.points, scale, left, top);
      context.strokeStyle = palette.routes[line.route];
      context.stroke();
    }
    context.globalAlpha = 1;

    if (streets && coords.z >= NAMES_FROM) {
      context.fillStyle = palette['street-name'];
      context.strokeStyle = palette.land;
      drawNames(context, streets.list, scale, left - streets.left * scale, top - streets.top * scale);
    }
  }

  const BaseLayer = L.GridLayer.extend({
    createTile(coords) {
      const canvas = document.createElement('canvas');
      const ratio = Math.min(self.devicePixelRatio || 1, 3);
      canvas.width = canvas.height = TILE_PX * ratio;
      draw(canvas, coords, null); // land and lines at once; streets when they arrive
      if (coords.z >= STREETS_FROM) {
        const shrink = 2 ** (coords.z - TILE_ZOOM);
        const tileX = Math.floor(coords.x / shrink), tileY = Math.floor(coords.y / shrink);
        streetsFor(tileX, tileY).then((list) => {
          if (list) draw(canvas, coords, { list, left: tileX * TILE_UNITS, top: tileY * TILE_UNITS });
        });
      }
      return canvas;
    },
  });
  const layer = new BaseLayer({ bounds: BOUNDS, attribution: 'NYC Open Data, MTA, US Census' });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { palette = readPalette(routes); layer.redraw(); });
  return layer;
}

function pinHtml(place, zoom) {
  if (!isStation(place) || zoom < BULLETS_FROM) return '<span class="dot"></span>';
  const name = zoom >= NAMES_FROM ? `<span class="name">${escapeHtml(place.name)}</span>` : '';
  return `<span class="label"><span class="bullets">${(place.kind === 'rail' ? [place.railroad] : routesOf(place)).map(routeBullet).join('')}</span>${name}</span>`;
}

// Builds the map once. Returns the few controls app.js needs.
export async function createMap({ element, places, center, onSelect }) {
  const [L, mapData] = await Promise.all([
    self.L ?? loadLeaflet(),
    fetch('data/map.json').then((response) => response.json()),
  ]);
  const map = L.map(element, { minZoom: 9, maxZoom: 18, maxBounds: BOUNDS, maxBoundsViscosity: 0.8, zoomControl: false });
  map.attributionControl.setPrefix(false).setPosition('topleft');
  L.control.zoom({ position: 'topleft' }).addTo(map);
  map.setView(center ? [center.lat, center.lon] : TIMES_SQ, 16);
  createBaseLayer(L, mapData).addTo(map);

  const byKey = new Map(places.map((place) => [place.key, place]));
  const pins = new Map(); // key -> { marker, html }
  let selected = null, me = null;

  function updatePins() {
    const zoom = map.getZoom(), view = map.getBounds().pad(0.2);
    const visible = places.filter((place) => place.key === selected
      || (zoom >= PINS_FROM[place.kind] && isUsable(place) && view.contains([place.lat, place.lon])));
    const keep = new Set(visible.map((place) => place.key));
    for (const [key, { marker }] of pins) if (!keep.has(key)) { marker.remove(); pins.delete(key); }
    for (const place of visible) {
      const html = pinHtml(place, zoom);
      const className = `pin ${isStation(place) ? 'station' : 'stop'} ${place.kind}${place.key === selected ? ' selected' : ''}`;
      const signature = className + html;
      const existing = pins.get(place.key);
      if (existing?.signature === signature) continue;
      existing?.marker.remove();
      const size = isStation(place) && zoom >= BULLETS_FROM ? [110, 44] : [28, 28];
      const marker = L.marker([place.lat, place.lon], {
        icon: L.divIcon({ className, html, iconSize: size }),
        title: place.name, alt: place.name, zIndexOffset: isStation(place) ? 500 : 0,
      }).on('click', () => onSelect(place.key)).addTo(map);
      pins.set(place.key, { marker, signature });
    }
  }
  map.on('moveend', updatePins);
  updatePins();

  return {
    shown: () => map.invalidateSize(),
    select(key) {
      if (key === selected) return;
      selected = key;
      const place = byKey.get(key);
      if (place) {
        // Keep it in the upper half: the card covers the lower one.
        const point = map.latLngToContainerPoint([place.lat, place.lon]), size = map.getSize();
        if (map.getZoom() < 15 || point.x < 40 || point.y < 60 || point.x > size.x - 40 || point.y > size.y / 2) {
          const zoom = Math.max(map.getZoom(), 16);
          const target = map.project([place.lat, place.lon], zoom).add([0, size.y / 5]);
          map.setView(map.unproject(target, zoom), zoom);
        }
      }
      updatePins();
    },
    setPosition(position, recenter) {
      const point = [position.lat, position.lon];
      if (me) me.setLatLng(point);
      else me = L.marker(point, { icon: L.divIcon({ className: 'me', iconSize: [16, 16] }), interactive: false, keyboard: false, zIndexOffset: 1000 }).addTo(map);
      if (recenter) map.setView(point, Math.max(map.getZoom(), 16));
    },
  };
}
