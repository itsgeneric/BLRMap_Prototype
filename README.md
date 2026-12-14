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
