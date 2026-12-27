# Notes

- **Node 22 is deliberate** (Dockerfile and CI). The Pi's userland is 32-bit ARM. Checked on Docker Hub in December 2026: `node:22-slim` has an arm/v7 image, `node:lts-slim` and `node:lts-alpine` don't. Revisit when the Pi moves to a 64-bit OS, or before Node 22 stops getting security fixes (scheduled for April 2027).
- **`site/js/snapshot.js` is a classic script, not a module**, because the service worker loads it with `importScripts`.
- **Trains are linked by trip id, never by position**: positions change on every refresh. The open train is also saved separately, because it leaves the snapshot once it has left your station.
- **The MTA bus feeds need no key** at `gtfsrt.prod.obanyc.com`. The older BusTime API (`bustime.mta.info`) does need one.
- **The streets are drawn, not map tiles from a provider**: a provider would learn where you look, and tiles couldn't be kept offline. The city's data stops at the city line; land beyond it is a coarse Census county outline with no streets.
- **Map units** (zoom 14, 4096 per tile) are written in both `scripts/geo.mjs` and `site/js/map.js`. Change them together.
- **`access_log off` in the edge config is deliberate**: request URLs name the stops near a person. certbot edits the live copy on the Pi, so change that one too.
- **The 7 is in the `gtfs` feed.** `gtfs-7` exists but is an empty stub.
- **LIRR and Metro-North ids get a `lirr` or `mnr` prefix** as soon as they are read. Both number stops and routes from 1, and so does the subway.
- **Inbound and outbound are worked out from the last stop** (closer to Midtown than here means inbound), because Metro-North's feed gives no direction.
- **Cancelled trains are in the LIRR feed**, marked `schedule_relationship` 3 and still carrying times, so the decoder drops them. The replacement train is a separate entry.
- **Go plans on live trains, not the timetable**, so it follows today's reroutes. The subway feeds only list trains starting within about 40 to 60 minutes, so `estimateLater` repeats each line's newest train at its current pace; without it, 1 trip in 6 between random stations had no answer (December 2026). Those legs are marked `estimated` and shown with a ~.
- **The Staten Island Ferry is made up from its timetable** (every 30 minutes, 25 minute crossing): it has no feed here. Its stop ids are the terminal stations plus F.
- **Subway-only options are searched apart from the ones with LIRR or Metro-North**, which cost more, so a faster commuter train never hides the subway.
- **Citi Bike's bike count includes e-bikes**; the server subtracts them. Dock names ship with the app, so a new dock is missing until `npm run geo` runs again.
- **Subway stop ids** are a 3-character station id plus N or S. The server relies on that; a test checks the station list.
