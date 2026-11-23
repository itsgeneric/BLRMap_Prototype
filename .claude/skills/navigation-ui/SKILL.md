---
name: navigation-ui
description: Use when working on BLRNav map UI, navigation UI, mobile UX, Google Maps-like navigation experience, route display, navigation controls, camera behavior, or responsive design.
---

# BLRNav Navigation UI

The application is a mobile-first two-wheeler navigation app.

Before changing UI:

1. Inspect existing components.
2. Reuse existing components where possible.
3. Do not create duplicate navigation systems.
4. Test on mobile viewport.
5. Check touch interactions.

Prioritize:

- clear current maneuver
- ETA
- remaining distance
- current location
- recenter button
- compass
- route alternatives
- incidents
- clean bottom panel
- readable typography
- large touch targets
- minimal clutter
- smooth transitions

Navigation should feel familiar like modern map applications without copying proprietary Google Maps assets.

## Map behavior

Preserve:

- heading-up mode
- north-up mode
- camera follow
- recenter
- camera-unlinked behavior
- route visibility
- traveled route
- alternate routes

Do not aggressively move the camera after the user manually interacts with the map.

## GPS marker

Separate:

- raw GPS position
- filtered GPS position
- map-matched position
- actual off-route distance

Do not hide genuine off-route movement by blindly snapping the marker to the route.

## Styling

Use the existing Tailwind setup.

Avoid adding large UI libraries unless necessary.

Keep components modular.

After UI changes:

- run the frontend
- test desktop
- test mobile viewport
- inspect browser console
- verify navigation interactions