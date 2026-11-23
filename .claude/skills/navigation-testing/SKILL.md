---
name: navigation-testing
description: Use when testing BLRNav routing, GPS navigation, rerouting, voice navigation, map behavior, APIs, or frontend navigation flows.
---

# BLRNav Testing

Always reproduce a bug before changing code when possible.

## Backend

Test:

- /route
- /dynamic-route
- rerouting
- incidents
- route validity
- route distance
- route cost
- destination reachability

For routing changes compare old and new behavior.

## GPS

Test:

- stationary GPS
- normal movement
- noisy GPS
- GPS jumps
- slow movement
- genuine off-route movement
- rerouting

Check:

raw position
→ filtered position
→ matched position
→ displayed marker

## Voice

Test:

- upcoming turn
- turn now
- repeated announcements
- arrival
- rerouting
- speech unavailable

Ensure the same maneuver is not announced repeatedly.

## UI

Test:

- navigation start
- map interaction
- camera follow
- manual map drag
- recenter
- compass
- route selection
- mobile viewport

Check browser console for errors.

## Regression rule

After every major change:

1. Build frontend.
2. Start backend.
3. Run relevant API tests.
4. Test the affected feature.
5. Check for regressions.

Do not declare a bug fixed without reproducing the original problem or providing a concrete automated test.