"""
Compare the three Dynamic cost models on real Bengaluru trips (same graph, same road snapping, same turn-aware search):

  time       NEW default. cost = length / fitted free-flow speed (core/config.py FREE_FLOW_SPEED_KMH).
  hierarchy  the paper's impedance table (primary x2.2 ... residential x1.0), restored on 2026-11-23.
  flat       the table the app used from 2026-11-15 (primary 1.0, residential 1.10), node search, +45 m alley penalty.

For each route it prints the distance and an ESTIMATED TRAVEL TIME computed the same way for every model
(length / fitted speed per road class + 5 s per sharp turn), so the models are judged on the thing you care about --
time -- and not on the numbers they optimise internally. Planning time (ms) is shown too: the time model has a weaker
A* heuristic (motorways are fast), so tell me if it is too slow.

Offline by default. --with-google adds Google's no-traffic time and distance for context (one Routes request per trip).

Run from the repository root (needs Data Assets/bengaluru_graph.pkl; builds the road index, about a minute):
    python -m tests.compare_cost_models
    python -m tests.compare_cost_models --with-google
"""
import argparse
import asyncio
import time
from unittest import mock

import httpx

from core.config import (
    FREE_FLOW_SPEED_KMH,
    ROUTES_KEY,
    TWO_WHEELER_ROAD_PENALTIES_HIERARCHY,
    TWO_WHEELER_ROAD_PENALTIES_TIME,
)
from routing.algorithms import build_two_wheeler_penalties, turn_angle_deg
from routing.graph_manager import graph_manager
from routing.graph_qa import RoadIndex, edge_class_group
from routing.landmarks import Landmarks
from routing.snapping import find_snaps, plan_route
from services.external_api import fetch_reference_route
from tests.bench_astar import PAIRS

# core/config.py as committed in c8e5584 ("Fix with Navigation UI", 2026-11-15)
FLAT_WEIGHTS = {
    'motorway': 3.5, 'motorway_link': 2.5, 'trunk': 1.8, 'trunk_link': 1.5,
    'primary': 1.0, 'primary_link': 1.0, 'secondary': 1.02, 'secondary_link': 1.02,
    'tertiary': 1.05, 'tertiary_link': 1.05,
    'residential': 1.10, 'living_street': 1.15, 'unclassified': 1.10, 'service': 1.30, 'road': 1.10,
}

TRIPS = list(PAIRS) + [
    ("Reported A -> B", (12.98376, 77.59697), (12.97039, 77.59527)),
    ("Reported B -> A", (12.97039, 77.59527), (12.98376, 77.59697)),
    ("MG Road metro -> Vidhana Soudha", (12.9756, 77.6066), (12.9796, 77.5909)),
    ("Vidhana Soudha -> MG Road metro", (12.9796, 77.5909), (12.9756, 77.6066)),
]

SHARP_TURN_SECONDS = 5.0


def edge_of(G, u, v):
    return min(G[u][v].values(), key=lambda d: float(d.get('length', 1.0)))


def estimate_minutes(G, plan):
    """Same yardstick for every model: free-flow time by road class plus a delay per sharp turn."""
    nodes = plan['nodes']
    seconds, sharp = 0.0, 0
    for u, v in zip(nodes, nodes[1:]):
        e = edge_of(G, u, v)
        speed = FREE_FLOW_SPEED_KMH.get(edge_class_group(e.get('highway')), 16.3) / 3.6
        seconds += float(e.get('length', 0.0)) / speed
    for a, b, c in zip(nodes, nodes[1:], nodes[2:]):
        if turn_angle_deg(G, a, b, c) >= 60.0:
            sharp += 1
    return (seconds + sharp * SHARP_TURN_SECONDS) / 60.0, sharp


LANDMARKS = None


def run_model(G, name, origins, destinations):
    t0 = time.perf_counter()
    if name == 'time':
        plan = plan_route(G, graph_manager, 'dynamic', origins, destinations,
                          penalties=build_two_wheeler_penalties() | TWO_WHEELER_ROAD_PENALTIES_TIME, landmarks=LANDMARKS)
    elif name == 'hierarchy':
        plan = plan_route(G, graph_manager, 'dynamic', origins, destinations,
                          penalties=build_two_wheeler_penalties() | TWO_WHEELER_ROAD_PENALTIES_HIERARCHY)
    else:
        with mock.patch('routing.algorithms.MAJOR_TO_MINOR_TRANSITION_PENALTY_M', 45.0):
            plan = plan_route(G, graph_manager, 'dynamic', origins, destinations,
                              penalties=build_two_wheeler_penalties() | FLAT_WEIGHTS, turn_aware=False)
    return plan, (time.perf_counter() - t0) * 1000.0


async def fetch_google(trips):
    out = []
    async with httpx.AsyncClient() as client:
        for _, a, b in trips:
            out.append(await fetch_reference_route(client, a[0], a[1], b[0], b[1]))
            await asyncio.sleep(0.1)
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--with-google', action='store_true', help="also fetch Google's no-traffic route (API cost)")
    parser.add_argument('--yes', action='store_true')
    args = parser.parse_args()

    google = [None] * len(TRIPS)
    if args.with_google:
        if not ROUTES_KEY:
            raise SystemExit("No Routes API key found in .env")
        print(f"This will make {len(TRIPS)} Google Routes API requests.")
        if not args.yes and input("Proceed? [y/N] ").strip().lower() != 'y':
            raise SystemExit("Aborted, no API calls made.")
        google = asyncio.run(fetch_google(TRIPS))

    graph_manager.load_graph()
    G = graph_manager.G
    print("Building road index (about a minute)...")
    index = RoadIndex.from_graph(G)
    global LANDMARKS
    print("Building search landmarks (about 20-60 s)...")
    LANDMARKS = Landmarks.build(G, build_two_wheeler_penalties() | TWO_WHEELER_ROAD_PENALTIES_TIME)
    print(f"Landmarks ready in {LANDMARKS.build_seconds:.0f}s")

    models = ('time', 'hierarchy', 'flat')
    cell = lambda m: f"{'km':>6}{'min':>6}{'sharp':>6}{'ms':>6}"
    header = f"{'trip':<32}" + "".join(f"| {m.upper():^22}" for m in models) + f"| {'google km / min':>16}"
    print("\n" + header)
    print(f"{'':<32}" + "".join(f"| {'km':>6}{'min':>6}{'sharp':>5}{'ms':>5} " for _ in models) + "|")
    print("-" * len(header))

    wins = {m: 0 for m in models}
    totals = {m: 0.0 for m in models}
    counted = 0
    for (name, a, b), ref in zip(TRIPS, google):
        origins = find_snaps(G, index, a[0], a[1], 500.0)
        destinations = find_snaps(G, index, b[0], b[1], 500.0)
        if not origins or not destinations:
            print(f"{name:<32}  (no road within 500 m of an end point)")
            continue
        row, mins = f"{name:<32}", {}
        try:
            for m in models:
                plan, ms = run_model(G, m, origins, destinations)
                minutes, sharp = estimate_minutes(G, plan)
                mins[m] = minutes
                totals[m] += minutes
                row += f"| {plan['distance_m'] / 1000:>6.2f}{minutes:>6.1f}{sharp:>5}{ms:>5.0f} "
        except Exception as exc:                                    # e.g. NetworkXNoPath
            print(f"{name:<32}  failed: {type(exc).__name__}: {exc}")
            continue
        counted += 1
        best = min(mins.values())
        for m in models:
            if mins[m] <= best + 0.05:
                wins[m] += 1
        g = f"{ref['distance_m'] / 1000:.1f} / {(ref['static_duration_s'] or ref['duration_s']) / 60:.1f}" if ref else '-'
        print(row + f"| {g:>16}")

    print(f"\nOver {counted} trips: total estimated minutes  " + "  ".join(f"{m} {totals[m]:.1f}" for m in models))
    print("Trips where each model is (within 3 s of) the quickest: " + "  ".join(f"{m} {wins[m]}" for m in models))
    print("""
HOW TO READ THIS
  min     ESTIMATED free-flow minutes with the same fitted speeds for every model (no live traffic). Lower is better.
  sharp   direction changes of 60 degrees or more.
  ms      planning time. The time model's heuristic is weaker (motorways are fast), so it explores more.
  google  Google's no-traffic distance / minutes, for context only.
  The time model optimises this very estimate, so it will usually win the 'min' column. That is expected, not proof:
  what matters is whether the routes look right on the map and whether planning stays fast enough. Live traffic and
  learning come next and will move routes away from roads that are slow right now.""")


if __name__ == '__main__':
    main()
