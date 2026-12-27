# Mezzanine

NYC subway and bus arrivals that stay on your phone when the network doesn't. An installable web app plus a small Node server; no npm dependencies, no build step, no API key.

You save your stations and bus stops. Each refresh downloads one small file with the next trains and buses at all of them, every later stop of each, and the alerts on their lines. After that the app works without a network: countdowns run from the phone's clock, and tapping a train shows when it should reach your transfer.

- **Saved:** your stops, in your order or nearest first.
- **Nearby:** every subway station and bus stop around you, closest first.
- **Map:** streets, subway lines, stations and bus stops, drawn from public data. Tap one for live times.

## When it refreshes

- When you open the app or come back to it, every 30 s while it is on screen (60 s after a failure), and as you leave it if the data is over a minute old.
- Never reliably while closed: iPhone doesn't allow it, and Chrome on Android does it too rarely to matter. Open it for a moment before you reach the station.

## Privacy

Location never leaves the phone. The app does ask the server for the stops it shows, which hints at where you are, so the host nginx keeps no log for this site. The map uses no outside map service.

## Station Wi-Fi

The phone may join station Wi-Fi by itself, and its sign-in page then blocks the internet. The app opens from its own copy, gives up on a request after 6 s, refuses redirects, and only replaces its data with a response it recognises. It cannot make the phone use cell service: turn off auto-join for that network.

## Layout

```
server/pb.mjs, gtfsrt.mjs   protobuf reader and GTFS-realtime decoder
server/feeds.mjs            fetches MTA feeds on demand, at most every 20 s each
server/board.mjs            builds the file the phone downloads (pure)
server/main.mjs             serves site/, map tiles and GET /api/board?stations=127,A27&buses=400001
server/map/streets.json     street tiles, generated
site/js/snapshot.js         fetch, check and store; shared by page and service worker
site/js/loader.js           refresh loop
site/js/places.js           stations and bus stops, distances, what counts as nearby
site/js/map.js              the map, drawn on canvas under Leaflet
site/js/app.js              screens and actions
site/sw.js                  offline copy of the app, background refresh
site/data/                  station, bus stop and map data, generated
site/vendor/leaflet/        Leaflet, unmodified
```

## Develop

```
npm start            http://localhost:8080 (PORT to change it)
npm test
npm run precache     after any change under site/ (npm test fails if forgotten)
npm run stations     refresh the station list
npm run geo          refresh bus stops, streets and subway lines (bus routes change about 4 times a year)
npm run icons        after editing icon.svg
```

## Deploy on the Raspberry Pi

1. Push this repo to GitHub and add the `PI_DEPLOY_TOKEN` secret.
2. Point `mezzanine.http.nyc` at the Pi and clone the repo to `/home/frenchcommando/mezzanine`.
3. Add a `mezzanine` case to pi-deploy's `deploy.yml` (branch `main`, `http://127.0.0.1:3070`, no env file).
4. Install `deploy/edge-mezzanine.conf`; the commands are at the top of the file.

After that, every push to `main` deploys once the tests pass. By hand: `docker compose up -d --build`.
