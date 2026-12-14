# BLRMap — Two-Wheeler Navigation Framework

[![Next.js](https://img.shields.io/badge/Frontend-Next.js%2015-black?style=flat-square&logo=next.js)](https://nextjs.org/)
[![FastAPI](https://img.shields.io/badge/Backend-FastAPI-009688?style=flat-square&logo=fastapi)](https://fastapi.tiangolo.com/)
[![Capacitor](https://img.shields.io/badge/Mobile-Capacitor%208%20Android-119EFF?style=flat-square&logo=capacitor)](https://capacitorjs.com/)
[![Python](https://img.shields.io/badge/Engine-Python%203.11+-3776AB?style=flat-square&logo=python)](https://python.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](LICENSE)

A two-wheeler-aware urban routing engine and Android navigation app built for Bengaluru's road network.

> **Status (December 2026):** BLRMap is being proposed to the Greater Bengaluru Authority (GBA) and the traffic police authorities.

---

## Features

- **Two-Wheeler Routing Modes:**
  - **Shortest** — Turn-aware shortest path across drivable streets.
  - **Dynamic** — Prefers inner/residential corridors while avoiding live traffic jams and reported road hazards.
  - **Fastest** — Side-by-side comparison of Shortest vs. Dynamic routes using live two-wheeler travel times.
- **Turn-by-Turn Navigation:** Live map-matched rider marker, turn banner with upcoming maneuver preview, ETA/speedometer HUD, automatic rerouting, and Android text-to-speech voice guidance.
- **Background Navigation & Picture-in-Picture (PiP):** Native Android foreground location service keeps tracking with a persistent notification, and touching Home during a trip shrinks the map into a compact floating PiP window.
- **Crowd-Reported Incidents:** Report and verify crashes, slowdowns, construction, lane closures, hazards, and flooded roads on the route.

---

## Project Structure

```text
app/  components/  hooks/  lib/     # Next.js 15 web & mobile UI
android/                            # Capacitor 8 Android project (native GPS service & PiP)
api_server.py                       # FastAPI server
core/                               # Configuration & road-class weights
routing/                            # Graph loader, turn-aware A*, snapping, blacklisting
services/                           # Google Places, Routes & Roads integration
database/                           # MongoDB persistence (journeys & incidents)
tests/                              # Backend (Python), app (Node), and UI E2E tests
```

---

## Requirements

| Tool | Version | Needed for |
| :--- | :--- | :--- |
| Python | 3.11+ (tested on 3.13) | Backend (`requirements.txt`) |
| Node.js | 22+ (Capacitor 8 CLI requires it) | Web app and Android sync |
| JDK | 21 (e.g. [Eclipse Temurin 21](https://adoptium.net/)) | Android build |
| Android SDK | Platform 36, Build-Tools 36, Platform-Tools | Android build (`compileSdk`/`targetSdk` 36, `minSdk` 24) |
| Gradle | 8.14.3, downloaded by the wrapper (`gradlew`) | Android build |

Android Studio installs the JDK and SDK for you. Without it, install a JDK 21 and the
[Android command-line tools](https://developer.android.com/studio#command-line-tools-only), then:

```bash
sdkmanager --licenses
sdkmanager "platform-tools" "platforms;android-36" "build-tools;36.0.0"
```

### Map Data

The road graph is too large for Git and is not in the repository. Put `bengaluru_roads_extended.graphml` in the
folder named by `DATA_DIR` (default `Data Assets/`; set `DATA_DIR=.` to use the project root). On first start
the backend compiles it into `bengaluru_graph.smart.pkl` next to it (a few minutes, once); later starts load the
compiled file. Both files are git-ignored.

---

## Setup & Running

### 1. Environment Variables (`.env`)

| Variable | Purpose |
| :--- | :--- |
| `DATA_DIR` | Folder with the map data, relative to the project root (default `Data Assets`) |
| `GOOGLE_PLACES_API_KEY` | Place search |
| `GOOGLE_MAPS_API_KEY` | Google Routes API (live traffic & approaches) |
| `GOOGLE_ROADS_API_KEY` | Google Roads API (optional; falls back to Maps key) |
| `MONGODB_URI` | Optional MongoDB connection for journeys & incidents |
| `NEXT_PUBLIC_GOOGLE_MAPS_KEY` | Google Maps JS SDK key for the client |
| `NEXT_PUBLIC_API_BASE` | Backend URL used by the app (e.g. `http://<host>:8000`); baked in at build time. If unset, the hosted Azure backend is used |

### 2. Backend

```bash
python -m venv venv
source venv/bin/activate            # Windows: venv\Scripts\activate
pip install -r requirements.txt
python api_server.py --no-reload    # Starts FastAPI on port 8000 (/docs)
```

### 3. Web App

```bash
npm install
npm run dev                         # http://localhost:3000
```

### 4. Android APK

Point Gradle at your SDK and JDK first: set `ANDROID_HOME` (or create `android/local.properties` with
`sdk.dir=<path to Android SDK>`) and set `JAVA_HOME` to the JDK 21 folder.

```bash
npm run build                       # static export to out/ (NEXT_PUBLIC_API_BASE is inlined here)
npx cap sync android
cd android
./gradlew assembleDebug             # Windows: .\gradlew.bat assembleDebug
# Output: android/app/build/outputs/apk/debug/app-debug.apk
```

If the wrapper times out downloading Gradle, download
`https://services.gradle.org/distributions/gradle-8.14.3-all.zip` yourself and place it in the folder it created under
`~/.gradle/wrapper/dists/gradle-8.14.3-all/<hash>/`, then run the build again.

### 5. Tests

```bash
python -m unittest discover -s tests -t .
node --test "tests/frontend/*.test.ts"
```

---

## Citation

```bibtex
@misc{two_wheeler_routing_bengaluru2026,
  title={Design and Empirical Evaluation of a Two-Wheeler-Aware Routing Framework for Urban Road Networks},
  author={Anirudh, R and Swetha, M D and Vikhyath, K B and Akshath, G and Kumar, A Nikhil and Chiranandan, T M},
  note={Submitted to an IEEE conference},
  institution={Department of Computer Science and Engineering, BNM Institute of Technology},
  address={Bengaluru, India},
  year={2026}
}
```

## License

Licensed under the [MIT License](LICENSE).
