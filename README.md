# BLRMap (BLRNav) — Smart Two-Wheeler Navigation for Bengaluru

**BLRMap** is an Android navigation app built specifically for two-wheeler riders in Bengaluru. Instead of sending bikes and scooters onto the same gridlocked main roads as cars and buses, BLRMap finds practical inner-road routes, tracks live traffic, and guides you turn by turn.

> **Status (December 2026):** BLRMap is being proposed to the Greater Bengaluru Authority (GBA) and the traffic police authorities.

---

## Download & Install (Android)

1. Open the **[Latest Release](https://github.com/itsgeneric/BLRMap_Prototype/releases/latest)** page and download the `.apk` file on your Android phone.
2. Open the downloaded file and allow **Install unknown apps** if prompted.
3. When you first launch **BLRMap**, allow **Location** access (and **Notifications** when starting a ride so turn alerts work in the background).

---

## How to Use

### 1. Pick Your Start & Destination
- **Search:** Type any landmark, street, or area in the search bars, or tap the **GPS** button to use **My Location**.
- **Press & Hold on the Map:** Touch and hold anywhere on the map to drop a pin, then choose **Directions** or **Start here**. (A regular tap or swipe will never accidentally select a place.)

### 2. Choose a Route Mode
- **Shortest:** Takes the most direct route to your destination.
- **Dynamic:** Tailored for two-wheelers — avoids heavy main-road congestion where possible, prefers smoother inner streets, and steers around live traffic jams and reported road hazards.
- **Fastest:** Compares **Shortest** and **Dynamic** side by side with live travel times so you can pick the quickest ride.

### 3. Ride with Turn-by-Turn Guidance
- Tap **Start** to begin live navigation:
  - **Next-Turn Banner & Voice:** Shows the upcoming turn, distance remaining, and next maneuver, with spoken voice instructions (tap the speaker icon anytime to mute or unmute).
  - **Live Speed & ETA:** Displays your current speed, estimated arrival time, and remaining distance.
  - **Automatic Rerouting:** If you take a different turn, BLRMap automatically recalculates from your current position.
  - **Light & Dark Map:** Switch map themes anytime with the Sun/Moon button, or tap the Compass / **Re-center** button to snap back to your position.

### 4. Picture-in-Picture (Floating Mini-Map) & Background Mode
- **Floating Window (PiP):** While navigating, press the **Home** button (or swipe Home) to shrink BLRMap into a compact floating window showing your live map, next turn, ETA, and speed while you check another app. Tap the floating window to expand back to full screen.
- **Lock Screen & Notifications:** Even if you switch away or lock your screen, GPS tracking and next-turn notifications continue running — with a quick **End trip** button right inside the notification.

### 5. Report Road Hazards
- Tap the warning icon while navigating to alert other riders about **Crashes**, **Slowdowns**, **Construction**, **Lane Closures**, **Objects on Road**, or **Flooded Roads**.
- When passing a reported hazard, you can also confirm whether it is still there.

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

Copy `.env.example` to `.env` and fill it in. Never commit API keys: use one Google key for the server (restricted to its IP address) and a separate one for the app (restricted to the app's origin), each limited to the APIs it needs.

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

## Research Citation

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
