---
name: routing-engine
description: Use when working on BLRNav routing, A*, OSMnx, NetworkX, route costs, road penalties, route alternatives, rerouting, map matching, or route optimization.
---

# BLRNav Routing Engine

When modifying the routing system:

## Before changing code

Inspect:
- routing/
- api_server.py
- core/config.py
- services/external_api.py
- database/
- graph_manager
- edge blacklist logic

Trace:

origin/destination
→ nearest graph nodes
→ edge cost
→ A*
→ route verification
→ Roads API snapping
→ frontend route

## Routing correctness

Always verify:

1. Graph directionality.
2. Edge weights.
3. A* heuristic admissibility.
4. Road-class multipliers.
5. Traffic penalties.
6. Incident penalties.
7. Surface penalties.
8. Blacklist penalties.
9. Turn penalties.
10. Detour ratio.

Never introduce an inadmissible A* heuristic.

The heuristic must never overestimate the actual minimum remaining routing cost.

## Smart routing

Do not optimize distance alone.

Consider:

- travel time
- road reliability
- traffic
- incidents
- road class
- motorcycle suitability
- number of turns
- excessive detours
- blocked/private roads

Avoid arbitrary penalty values.

## Route alternatives

When generating alternatives:

- ensure routes are genuinely different
- calculate route overlap
- enforce a reasonable detour limit
- reject suspicious graph artifacts
- compare distance and practical cost

## Testing

Whenever routing changes:

- test at least 3 Bengaluru origin/destination pairs
- compare distance
- compare cost
- inspect road classes
- inspect turns
- inspect detour ratio
- verify destination is reached
- verify route geometry

Do not rewrite the entire routing system unless explicitly requested.

Make small, testable changes.