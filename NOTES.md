# Notes

- **Node 22 is deliberate** (Dockerfile and CI). The Pi's userland is 32-bit ARM. Checked on Docker Hub in December 2026: `node:22-slim` has an arm/v7 image, `node:lts-slim` and `node:lts-alpine` don't. Revisit when the Pi moves to a 64-bit OS, or before Node 22 stops getting security fixes (scheduled for April 2027).
- **`site/js/snapshot.js` is a classic script, not a module**, because the service worker loads it with `importScripts`.
- **Trains are linked by trip id, never by position**: positions change on every refresh. The open train is also saved separately, because it leaves the snapshot once it has left your station.
- **The MTA bus feeds need no key** at `gtfsrt.prod.obanyc.com`. The older BusTime API (`bustime.mta.info`) does need one.
- **The streets are drawn, not map tiles from a provider**: a provider would learn where you look, and tiles couldn't be kept offline. New Jersey isn't in the city's data, so it shows as water.
- **Map units** (zoom 14, 4096 per tile) are written in both `scripts/geo.mjs` and `site/js/map.js`. Change them together.
- **`access_log off` in the edge config is deliberate**: request URLs name the stops near a person. certbot edits the live copy on the Pi, so change that one too.
- **The 7 is in the `gtfs` feed.** `gtfs-7` exists but is an empty stub.
- **Stop ids** are a 3-character station id plus N or S. The server relies on that; a test checks the station list.
