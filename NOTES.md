# Notes

- **Node 22 is deliberate** (Dockerfile and CI). The Pi's userland is 32-bit ARM. Checked on Docker Hub in December 2026: `node:22-slim` has an arm/v7 image, `node:lts-slim` and `node:lts-alpine` don't. Revisit when the Pi moves to a 64-bit OS, or before Node 22 stops getting security fixes (scheduled for April 2027).
- **`site/js/snapshot.js` is a classic script, not a module**, because the service worker loads it with `importScripts`.
- **Trains are linked by trip id, never by position**: positions change on every refresh. The open train is also saved separately, because it leaves the snapshot once it has left your station.
- **The 7 is in the `gtfs` feed.** `gtfs-7` exists but is an empty stub.
- **Stop ids** are a 3-character station id plus N or S. The server relies on that; a test checks the station list.
