# CLAUDE.md

Guidance for Claude Code when working in this repo. BLRNav / BLR Router is a two-wheeler navigation app for Bengaluru. A **Python FastAPI backend** runs our own A* routing over an OpenStreetMap road graph. A **Next.js 15 static-export frontend**, wrapped as an **Android app with Capacitor 8**, draws the routes on Google Maps and runs turn-by-turn navigation on the device.

> **Trust the code over README.md.** The README describes the research paper (turn-aware state-expanded A*, a 0.80 heuristic floor, K=3 offset alternatives, overlap filter ≤ 0.70). Several of those features are **not** in the code, or have different numbers. See [Known discrepancies & bugs](#known-discrepancies--bugs). The README's "Project Repository Structure" also lists files that don't exist (`astar.py`, `cost_model.py`, `alternative_generator.py`, `SearchBar.tsx`, `capacitor.config.json`).

---

## Commands

```bash
# Backend (port 8000, auto-reload unless --no-reload). Docs at /docs
python api_server.py
python api_server.py --no-reload
python router.py            # offline smoke test: loads graph, routes BNMIT -> MG Road, prints km

# Backend tests (standard-library unittest, run from the repo root)
python -m unittest discover -s tests -t . -v
python -m tests.bench_astar                  # old-vs-new A* timing on the real graph (loads the pkl)

# Frontend unit + integration tests (Node's built-in runner; pure modules in lib/, plus lib/routeClient.ts against a real local HTTP server)
node --test "tests/frontend/*.test.ts"

# Backend integration tests: the real FastAPI app over HTTP on a tiny synthetic map (paid Google calls and MongoDB are stubbed)
python -m unittest tests.test_api_integration -v

# End-to-end against a RUNNING server on the real city map. Blank the paid keys so nothing external is called:
#   $env:GOOGLE_PLACES_API_KEY=""; $env:GOOGLE_MAPS_API_KEY=""; $env:GOOGLE_ROADS_API_KEY=""; $env:MONGODB_URI=""
#   python -m uvicorn api_server:app --port 8765      (wait for "[Index] Road index ready" and "[Landmarks] Ready")
#   $env:BLR_E2E_URL="http://127.0.0.1:8765"; python -m unittest tests.test_e2e_real_server -v
# Optional real-graph check (proof assumes every edge length >= its straight-line chord):
#   $env:BLR_REAL_GRAPH = "1"; python -m unittest tests.test_astar_admissibility.RealGraphLengthTests -v

# Frontend
npm install
npm run dev                 # http://localhost:3000
npm run build               # static export -> out/  (next.config.mjs: output: 'export')

# Android
npm run build && npx cap sync android
cd android && .\gradlew.bat assembleDebug    # -> android/app/build/outputs/apk/debug/app-debug.apk
```

- There's no `requirements.txt`. Backend deps: `fastapi uvicorn osmnx networkx scikit-learn numpy httpx motor pymongo python-dotenv pydantic`. The README's pip line leaves out `motor` (async Mongo) and `scikit-learn`, which `ox.nearest_nodes` needs on unprojected graphs.
- Local env: Python 3.12, osmnx 2.1, networkx 3.6.
- Tests: stdlib `unittest` for Python and `node --test` for the pure TypeScript modules in `lib/` (see Commands). `tests/` is excluded from `tsconfig.json`. There is no Python linter config and no browser/React test runner; touch behaviour (press-and-hold, camera) can only be checked on a device. Don't add pytest/vitest/jest without asking.
- The live graph (`Data Assets/bengaluru_graph.pkl`) has **230,427 nodes and 570,404 edges**, not the 308,643 / 740,822 the README states. It has no speed, travel-time or surface attributes.

## Pointing the frontend at a backend

The backend address lives in **one place**: `lib/apiBase.ts` (`API_BASE`). `lib/api.ts` and `lib/tripTracker.ts` both import it. It reads `NEXT_PUBLIC_API_BASE` from `.env`, and falls back to the Azure VM (`http://4.193.145.212:8000`).

- Next.js **inlines it at build time**. After changing it, run `npm run build`, then `npx cap sync android`, then rebuild the APK.
- **Phone testing against your PC:** `NEXT_PUBLIC_API_BASE=http://192.168.x.x:8000` (the PC's Wi-Fi address, phone on the same Wi-Fi). `python api_server.py` already listens on `0.0.0.0`, and Windows Firewall must allow port 8000.
- **Desktop browser:** `NEXT_PUBLIC_API_BASE=http://127.0.0.1:8000`. On a phone `127.0.0.1` means the phone itself, so it can't reach your PC.
- **Azure VM:** the VM must run the current backend code, or the phone won't get the routing fixes.

Plain HTTP works only because `capacitor.config.ts` sets `androidScheme: 'http'` and `cleartext: true`, and the manifest sets `usesCleartextTraffic="true"`. `index.html` is a separate legacy prototype with its own hardcoded `http://127.0.0.1:8000`.

---

## How the maps work, end to end

```
TopSearchBar ──searchPlaces()──► Google Places (JS, in browser) ──fallback──► GET /search ──► Places API (New) → legacy Places → Nominatim
     │
     ▼ origin/destination: from search, or press-and-hold on the map (a plain tap does nothing)
app/page.tsx loadRoute()
     │  mode 'shortest' → GET /route
     │  mode 'dynamic'  → GET /dynamic-route
     │  mode 'fastest'  → both in parallel (fetchBothRoutes), picks one client-side
     ▼
api_server.py
  ox.nearest_nodes(origin/dest) → A* on graph → Roads API verify loop (≤3x, blacklists ghost edges, re-runs A*)
  → collapse_micro_loops → node path → coords using OSM edge geometry → Roads API snapToRoads (interpolate)
  → insert "planned" journey in Mongo → { path: [[lat,lng]...], distance_km, journey_id, ... }
     │
     ▼
GoogleMapContainer.tsx draws polylines; useNavigationEngine + useGPS drive live navigation
```

### Backend routing (`api_server.py`, `routing/`)

**Graph load (`routing/graph_manager.py`)**, run once in the FastAPI `lifespan`:
- **Fast path:** if `Data Assets/bengaluru_graph.pkl` is a dict holding `G`, `G_inner`, `major_nodes`, `bounds` and `center`, it loads as-is with no cleanup.
- **Slow path:** otherwise it loads `bengaluru_roads_extended.graphml` (or a raw pkl) and strips non-public edges (`service`, `track`, `footway`…, `access=private`, driveways/parking aisles, `motor_vehicle=no`, `motorcycle=no`). It keeps only the **largest strongly connected component**, builds `G_inner` and `major_nodes` (nodes on motorway → secondary roads), then **re-writes the pkl** so the next boot takes the fast path.
- `route_nodes_to_coords()` uses each edge's shapely `geometry`, reversed when needed. Without it, routes draw straight lines through buildings.
- `graph_manager` and `edge_blacklist` are module-level singletons.

**`/route` (the "Shortest" mode)** is `astar_on_graph`, a plain **length-weighted** `nx.astar_path` × the edge blacklist penalty. The heuristic is haversine. It has no road-class impedance.

**`/dynamic-route` (the "Dynamic" mode)** works like this:
1. It calls `fetch_traffic_data` → **Google Routes API** `computeRoutes` with `travelMode: TWO_WHEELER`, `TRAFFIC_AWARE` and `extraComputations: TRAFFIC_ON_POLYLINE`. It decodes Google's polyline and collects the points in `TRAFFIC_JAM` intervals. Note that the code checks for a `"SEVERE"` value, which the Routes API doesn't return.
2. It snaps those jam points to graph nodes, which become `congested_nodes`.
3. It pulls active incident penalties from Mongo (`{node_id: multiplier}`).
4. It runs `two_wheeler_astar` with the cost from `two_wheeler_edge_cost()`:
   `length × road_type_multiplier × (25 if congested) × incident_mult × roundabout(0.95) × surface × blacklist`. On top of that it adds **+45 m** (additive, after every multiplier) when the route goes from a major-road node onto a minor road (anti-rat-running).
   - A* heuristic: `h = m × haversine(node, goal)`, where `m = min_cost_multiplier(...)` is the product of the lowest possible value of each multiplier, read from the penalty table, roundabout factor, surface table and blacklist (0.95 with the default tables). It is proven admissible and consistent against Dijkstra in `tests/`. Don't reintroduce a hand-picked floor.
   - `length_cost_fn` and `two_wheeler_cost_fn` in `routing/algorithms.py` are the single definition of each mode's edge weight. A* and `collapse_micro_loops` both use them, so keep them in sync if the cost model changes.
   - Road multipliers come from `core/config.py` → `TWO_WHEELER_ROAD_PENALTIES` (motorway 3.5, trunk 1.8, primary 1.0, secondary 1.02, tertiary 1.05, residential/unclassified 1.10, living_street 1.15, service 1.30).
   - Incident multipliers come from `database/operations.py` → `INCIDENT_PENALTIES` (flooded 50, crash 15, slowdown 4, lane_closure 2.5, construction and hazard 2, visibility 1.2).
5. `google_base_duration_mins` is **Google's ETA for Google's own route**, not for ours.

**Ghost-road verification (`services/external_api.py::snap_and_verify_route`):** for each edge on the route below tertiary class, it sends the edge midpoint to the **Roads API** `snapToRoads` (no interpolation, at most 300 points in chunks of 100). If the point doesn't snap, or snaps more than 65 m away (`SNAP_DEVIATION_THRESHOLD_M`), the edge goes into `edge_blacklist.json` with a ×10000 penalty, both directions. The blacklist **persists across runs and grows over time**. It hot-reloads on file mtime changes (checked every 2 s), and you can inspect or reset it with `/blacklist`, `/blacklist/clear`, `/blacklist/add` and `/blacklist/reload`.

**Final polyline:** `snap_route_to_roads` samples up to 100 points and calls `snapToRoads?interpolate=true`, so the returned `path` hugs Google's road centerlines. **The returned path is therefore Google-snapped, not raw graph geometry.** If the Roads call fails, it falls back to the graph coords.

### Frontend map layer (`components/Map/GoogleMapContainer.tsx`)

- `@vis.gl/react-google-maps`: `APIProvider` with libraries `places`, `geometry`, `routes` and `marker`, plus `<Map mapId="DEMO_MAP_ID">`. It's loaded with `next/dynamic`, `ssr: false`.
- **Polylines are imperative** `google.maps.Polyline` objects held in refs, not React components:
  - the remaining route: casing plus a foreground line in blue `#1A73E8`
  - the traveled part: grey, shown only while navigating
  - the alternate route: grey `#80868B`, clickable to switch, shown only in `fastest` mode until the user confirms a route
  - Stroke widths follow zoom through `getStrokeWeights()`.
- `fullConnectedPath` prepends the origin and appends the destination so the line meets the pins. `pathPrefixOffset` corrects `traveledIndex` for that prepended origin point.
- **Camera:**
  - In **heading-up** mode while navigating and following, it calls `setHeading(riderHeading)` and `setTilt(45)`, and pans to each GPS fix.
  - Any drag or touch **unlinks** follow mode: it dispatches a `camera-unlinked` window event and the floating "Re-center" pill appears.
  - The compass button toggles `north_up` and `heading_up`.
  - Re-centering zooms to 18 while navigating and 16 otherwise.
- **Cross-component events go through `window` CustomEvents:** `recenter-map`, `fit-route-bounds`, `camera-unlinked`. Keep that pattern when wiring new camera actions.
- Incident markers are `AdvancedMarker`s. `page.tsx` polls `GET /incidents` every 30 s.
- `components/Map/googleMapStyles.ts` (dark/light JSON) is applied through `map.setOptions({styles})`. **Because a `mapId` is set, Google ignores JSON `styles`,** and `page.tsx` hardcodes `theme='light'` anyway. Real styling would need cloud-based map styling on a real Map ID.

### Navigation runtime (`hooks/`, `lib/`)

Position pipeline (kept separate on purpose): **raw GPS -> `GpsFilter` -> filtered position -> `RouteMatcher` -> matched point on the route.**
- `lib/mapMatching.ts` (pure, no imports): `GpsFilter` is an accuracy-weighted Kalman-style filter that rejects impossible jumps. `RouteMatcher` projects onto the **active route only** (windowed search, heading penalty when moving, snap threshold `max(15 m, 1.5 x accuracy)` with hysteresis).
- **Off-route is judged on the UNSNAPPED filtered position** (`distanceM`), threshold `max(30 m, 2 x accuracy)`, 2 s persistence, 6 s cooldown. Snapping only decides where the marker is DRAWN. Never replace this with the snapped position.
- `hooks/useNavigationEngine.ts`: one pass per GPS fix -> `NavProgress` (display position, matched route point, along-route distance, next maneuver, distance to it, road name). Also arrival, reroute trigger, distance travelled and voice.
- `lib/navProgress.ts` (pure): places each backend maneuver along the route once (`mapManeuvers`), then `upcoming()` gives the next turn and the distance to it ALONG the road. `depart` is skipped.
- `lib/voicePlan.ts` (pure): announcement stages `prepare` (about 300 m) / `near` (about 100 m) / `now`, scaled by speed, each stage once, band-skipping safe, reset on reroute. `lib/speech.ts` only speaks and reports via `onProblem()` when the device cannot. **In the Android app it uses the native plugin `@capacitor-community/text-to-speech`** (Android's WebView has no Web Speech engine, so the browser API is silent there); in a desktop browser it uses Web Speech. After installing or updating the plugin run `npx cap sync android`. Urgent cues interrupt, others queue. If the phone has no TTS voice data, a one-time toast says so. Voice defaults ON; `voiceGuidance.unlock()` is called from the Start tap because phones only allow speech after a gesture.
- `components/Navigation/TurnByTurnBanner.tsx`: "Turn left onto X" + "200 m" + a "Then ..." line; separate off-route / rerouting states. Text helpers `maneuverTitle` and `formatManeuverDistance` are in `lib/geo.ts`.
- **Timing (one model, `lib/eta.ts`):** the server returns `duration_s` for every route (`routing/snapping.py::estimate_duration_s`: road length / fitted free-flow speed per class from `FREE_FLOW_SPEED_KMH`, plus 5 s per sharp turn). `routeMinutes()` is used before the trip (route panel, "Fastest" comparison) and `EtaEstimator` while navigating: it starts from the planned pace and blends in the rider's REAL pace (distance travelled / elapsed time, which includes signals) with a weight that grows with distance, keeps the distance already covered across reroutes, smooths the result (25% per update) and counts down every second. `hooks/useTripEta.ts` also refreshes it every 5 s, so a rider stopped at a signal sees the arrival time slip. Do not add other ETA formulas.
- **Speedometer:** `SpeedSmoother` (fast up, slower down, under 1.5 km/h reads 0). `hooks/useGPS.ts` derives the speed from movement when the phone reports none (Android WebView often gives `coords.speed = null`), which the speedometer, map matching and voice all rely on.
- **Footer (`NavigationFooter`):** speedometer circle, time left, arrival clock time, distance left, end button.
- **Journey telemetry (`lib/tripTracker.ts`):** fire-and-forget POSTs carrying an anonymous `localStorage` session UUID.

### Map camera and rider marker (`components/Map/GoogleMapContainer.tsx`)

- The map is a **vector** map (`renderingType=VECTOR`) so tilt and heading rotate smoothly.
- **One animation loop** (requestAnimationFrame, outside React state) moves the rider marker (`AdvancedMarker`, `anchorPoint=CENTER`, position written imperatively), rotates the arrow by `riderHeading - mapHeading`, and while following calls `map.moveCamera({center, heading, tilt})` once per frame. A GPS fix only sets a new target; positions glide between fixes. The loop pauses while the app is hidden.
- Event handlers and the loop read `liveRef` (latest props/state), never stale closures.
- Dragging the map unlinks following (`dragstart` only; taps and pinch-zoom do not), shows the "Re-center" pill, and dispatches `camera-unlinked`. **Re-center** (`recenter-map` event): navigating -> back on the rider, zoom 18, heading-up (or north-up if the compass is in north-up mode). The map uses the styled Map ID `ee3c7f039aa26cded2f28d04` (override: `NEXT_PUBLIC_GOOGLE_MAP_ID`), a vector map without 3D buildings, so heading-up navigation tilts to 45 degrees (`NEXT_PUBLIC_NAV_TILT` overrides; north-up is flat). With the demo Map ID tilt defaults to 0 because tilting extrudes 3D buildings over the roads; browsing -> centre on the rider, flat, north-up, zoom 16. The compass toggles heading-up / north-up while navigating, and resets to north when browsing; it is hidden while the map is north-up and not navigating.
- **Map taps are ignored while navigating.** The route line is split per fix by moving only the split vertex (`path.setAt`), not by rebuilding the arrays.
- After a trip, `resetToStart()` in `app/page.tsx` clears the route and pins and recentres (`ArrivalModal` -> **Done**).

### Choosing a destination, and route requests (`app/page.tsx`, `lib/`)

- **Press-and-hold on the map** (about 0.55 s, within 12 px) drops an orange pin and opens `PlaceSheet` (**Directions** / **Start here**), like Google Maps. `lib/longPress.ts` decides what counts as a hold; touch is handled at DOM level and converted with the map's `OverlayView` projection (exact when the map is rotated), the mouse uses map events, and right-click works too. A tap, a drag, a pinch or a zoom never fires it, and `clickableIcons={false}` stops Google's own place pop-ups. **Never while navigating.** `lib/pinActions.ts::applyPinAction` decides what the buttons do: **Directions** sets the destination and, with no start chosen, uses the rider's GPS location; the same happens when a destination is picked in search (`handleSelectDestination`).
- **Route requests: latest wins.** `loadRoute` is debounced (250 ms) and every request takes a token from `lib/latest.ts`; a superseded answer is dropped silently. `lib/routeClient.ts::requestRoute` does the HTTP: a request cancelled by a newer one returns `aborted: true` (no error, no wiped route, no spinner change); a network failure is retried twice; "server error", "too slow" and "unreachable" have different messages. Identical toasts are not shown twice. Never turn an `AbortError` into an error message again: that was the always-on "failed to fetch directions" toast when tapping quickly.
- **Traffic jam points are snapped to the map in ONE batched `ox.nearest_nodes` call** (`dynamic_route`). One call per point cost 0.7 s each on the real map, so a route with 60 jam points took 40+ s and the app's 25 s time-out fired. Never call `ox.nearest_nodes` in a loop on the full graph.
- The server makes its console output safe (`reconfigure(errors="replace")` at the top of `api_server.py`): printing an emoji to a redirected Windows stream used to stop it starting.

---

## Google Maps Platform APIs: which enabled APIs the code actually uses

The key has 29 APIs enabled. The code uses **6**: the **Maps JavaScript, Places (New), Geocoding, Routes** and **Roads** APIs, plus **legacy Places**, which isn't enabled.

| API (service name) | Used? | Where / how |
|---|---|---|
| **Maps JavaScript API** (`maps-backend`) | ✅ | `GoogleMapContainer.tsx`: map, `Polyline`, `AdvancedMarker`, `LatLngBounds`. Also powers in-browser Places/Geocoder. |
| **Places API (New)** (`places`) | ✅ | Frontend: `lib/api.ts` uses `AutocompleteSuggestion.fetchAutocompleteSuggestions` and `place.fetchFields`. Backend: `services/external_api.py` calls `places:autocomplete` and `GET places/{id}` (field mask `id,displayName,formattedAddress,location`). Both are biased to Bengaluru (12.9716, 77.5946) within 50 km, region `in`. |
| **Geocoding API** (`geocoding-backend`) | ✅ (fallback) | `lib/api.ts`: `Geocoder.geocode({placeId})` after the legacy `AutocompleteService`. |
| **Routes API** (`routes`) | ✅ | `fetch_traffic_data`: `directions/v2:computeRoutes`, TWO_WHEELER, traffic on polyline. Dynamic mode only. |
| **Roads API** (`roads`) | ✅ (heavily) | `snap_and_verify_route` checks for ghost edges (≤ 3 calls × 3 verify iterations per route). `snap_route_to_roads` smooths the final polyline. Runs on **every** `/route` and `/dynamic-route` call, including reroutes. |
| Places API (legacy) | ⚠️ called but **not in the enabled list** | Backend fallback calls `maps/api/place/autocomplete/json` and `details/json`. Frontend fallback uses `AutocompleteService`. With legacy Places off, these fail and search falls through to **Nominatim** (OSM, no key). |
| Maps SDK for Android / iOS, Maps 3D SDKs | ❌ | Not used. The Android app is a Capacitor WebView running the JS API. |
| Map Tiles, Static Maps, Embed, Street View Static/Publish, Aerial View | ❌ | — |
| Address Validation, Geolocation, Elevation, Time Zone | ❌ | Device location comes from the browser `navigator.geolocation`, not the Geolocation API. |
| Route Optimization, Places Aggregate, Places UI Kit, Map Management, Maps Datasets, Maps agent tools | ❌ | — |
| Weather, Air Quality, Pollen, Solar | ❌ | Could feed incident or flood logic in future, but nothing calls them today. |

**Other map services:** Nominatim (search fallback, `User-Agent: BLR-Router/2.0`). The unused Leaflet `MapContainer.tsx` uses Stadia tiles, and the legacy `index.html` uses CARTO tiles.

**Key hygiene:**
- `GoogleMapContainer.tsx` has a **hardcoded fallback Google key**, used when `NEXT_PUBLIC_GOOGLE_MAPS_KEY` is unset.
- `MapContainer.tsx` has a hardcoded Stadia key.
- Both are committed. A static export ships the key in the client bundle anyway, so it must be restricted, by HTTP referrer and Android app, and to the APIs listed above.
- Don't add new hardcoded keys. Read them from env.

---

## Configuration (`core/config.py`, `.env` at repo root, gitignored)

| Var | Purpose |
|---|---|
| `GOOGLE_PLACES_API_KEY` | Backend Places search (`GOOGLE_KEY`) |
| `GOOGLE_MAPS_API_KEY` | Routes API. Falls back to the Places key. |
| `GOOGLE_ROADS_API_KEY` | Roads API. Falls back to the Maps key, then the Places key. |
| `NEXT_PUBLIC_GOOGLE_MAPS_KEY` | Frontend Maps JS key, inlined at build time |
| `MONGODB_URI` | Atlas URI, database `blrnav`. If unset, Mongo is disabled and the routes still work but return no `journey_id`. |
| `DATA_DIR`, `GRAPH_PKL_PATH`, `GRAPH_FILE_PATH` | Graph locations. The default is `Data Assets/`. |
| `EDGE_BLACKLIST_FILE`, `SNAP_DEVIATION_THRESHOLD_M`, `BLACKLIST_PENALTY_MULTIPLIER`, `MAJOR_TO_MINOR_TRANSITION_PENALTY_M` | Tuning |

Changing graph cleanup in `graph_manager.load_graph()` has **no effect** while a fast-path pkl exists. Delete or rename `Data Assets/bengaluru_graph.pkl` to force a rebuild from the GraphML file. The rebuild is slow and loads roughly 200 MB.

**Data assets** (gitignored, about 600 MB): `bengaluru_graph.pkl` (live), `bengaluru_roads_extended.graphml` (OSM source), and `bengaluru_overture.{graphml,pkl}` (an experimental Overture graph from `Standalone/Debug Scripts/build_overture_network.py`, not wired in).

## MongoDB (`database/`)

- **`journeys`:** a document is inserted on **every** route computation, including reroutes and both legs of "fastest" mode, with `status: planned`. `/journeys/{id}/start`, `/complete` and `/reroute` update it later. The schema is documented at the top of `database/operations.py`. The Pydantic models are in `database/models.py`.
- **`incidents`:** has a 2dsphere index and a TTL index on `expires_at`.
  - Each type has its own TTL (`INCIDENT_TTLS_MINUTES`).
  - A "Still here?" **yes** vote extends the TTL by 50%. A **no** vote resolves the incident once downvotes outnumber upvotes.
  - On report, the incident maps to its nearest graph node and that node's neighbors (`affected_nodes`).
- **`route_decisions`:** has an index but is only written by the unused `data/learning_layer.py`.

---

## Known discrepancies & bugs

Verify before relying on any of these. Fix them only when asked.

1. ~~The heuristic isn't admissible~~ **Fixed (Phase 5).** The old `haversine / 0.85` was 1.18 × distance against a true floor of 0.95, so A* could return routes up to about 24% costlier than optimal. On five real Bengaluru routes it happened to find the optimum, so the benchmark showed no visible quality change. The admissible heuristic costs roughly 2 to 4 times the search time (about 270 ms on a 24 km route); `tests/bench_astar.py` measures this.
2. ~~The anti-rat-running branch returns early~~ **Fixed (Phase 5).** The +45 m is now added after the roundabout, surface and blacklist multipliers. `collapse_micro_loops` also takes the same cost function as A*, so it can no longer re-insert blacklisted edges.
3. **No turn penalties exist in code.** A* is node-based `nx.astar_path`, not the state-expanded, turn-aware search the README describes.
4. **Road multipliers contradict the README.** In code, primary roads (1.0) are *cheaper* than residential (1.10). The README says arterials are 2.0 to 2.2 and residential 1.0.
5. **No alternatives endpoint.** `build_split_route_candidates` (the perpendicular-offset generator) exists in `routing/algorithms.py` but no endpoint calls it. It only applies the detour filter (≤ 1.20), with no overlap filter. "Fastest" mode compares Shortest against Dynamic instead.
6. ~~No turn-by-turn data~~ **Fixed.** The backend returns `maneuvers` again; the banner and voice use them (see Navigation runtime).
7. **Search fallbacks need legacy Places,** which isn't enabled, so they fail. Only Places (New) and Nominatim actually work.
8. **JSON map styles are ignored** because `mapId` is set, as described above.
9. **Rerouted journeys stay orphaned.** Rerouting creates a new journey doc each time, but `activeJourneyIdRef` keeps the original ID, so the new docs stay `planned` forever.

## Dead or unused code

- `components/Map/MapContainer.tsx`: the old Leaflet map
- `components/Navigation/RouteOptionsPanel.tsx`
- `components/UI/ThemeToggle.tsx`
- `components/Navigation/SimulatedGpsControl.tsx` and `hooks/useRouteSimulation.ts`: stubs
- `index.html`: standalone Leaflet prototype that calls older endpoints
- `data/learning_layer.py`
- `G_inner`
- `apply_filtering_discount` and `count_filterable_junctions`
- `EXCLUDE_POLYS_FILE`
- `SURFACE_QUALITY_FILE` (`bad_surface_segments.json` is absent, so every surface penalty is 1.0)
- `blocked_spots.json`: nothing reads it
- The `leaflet` and `react-leaflet` dependencies serve only the dead Leaflet code.

## Conventions

- Coordinates are **`[lat, lng]` arrays** everywhere in our API and frontend (`LatLng` in `lib/types.ts`). Google GeoJSON in Mongo uses `[lng, lat]`, and `ox.nearest_nodes(G, X=lng, Y=lat)` takes **lng first**.
- API responses use `{"status": "success" | "error" | "ok", ...}`. The frontend checks `status === 'success'` for routes.
- Client components start with `'use client'`. Anything that touches `window` or `google` must stay out of SSR, because the app is a static export.
- Tailwind for styling. The `@/` alias maps to the repo root.
