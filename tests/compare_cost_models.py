"""
Compare the RESTORED routing model with the FLAT model the app used from 2026-11-15, on real Bengaluru trips.

  restored : weights from core/config.py (motorway 4.0 ... primary 2.2 ... residential 1.0 ... service 0.9), turn-aware
             search (turn penalties), flyover exception, alley penalty off.
  flat     : the weights of commit c8e5584 (primary 1.0, residential 1.10, service 1.30 ...), node-based search with no
             turn penalties, +45 m alley penalty. (Both models still share the flyover exception and the blacklist.)

Both use the same road-snapping and the same graph, so differences come from the cost model alone.
Offline by default. Add --with-google to also print Google's no-traffic two-wheeler distance and time for context
(one Routes API request per trip; you are asked to confirm).

Run from the repository root (needs Data Assets/bengaluru_graph.pkl; builds the road index, about a minute):
    python -m tests.compare_cost_models
    python -m tests.compare_cost_models --with-google
"""
import argparse
import asyncio
import time
from unittest import mock

import httpx

from core.config import MAIN_ROAD_TYPES, ROUTES_KEY
from routing.algorithms import build_two_wheeler_penalties, turn_angle_deg
from routing.graph_manager import graph_manager
from routing.graph_qa import RoadIndex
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
]


def stats(G, plan):
    nodes = plan['nodes']
    sharp = sum(1 for a, b, c in zip(nodes, nodes[1:], nodes[2:]) if turn_angle_deg(G, a, b, c) >= 60.0)
    main_m = total_m = 0.0
    for u, v in zip(nodes, nodes[1:]):
        edge = min(G[u][v].values(), key=lambda d: float(d.get('length', 1.0)))
        hw = edge.get('highway')
        hw = hw[0] if isinstance(hw, list) else hw
        length = float(edge.get('length', 0.0))
        total_m += length
        if hw in MAIN_ROAD_TYPES:
            main_m += length
    return {'km': plan['distance_m'] / 1000.0, 'sharp': sharp, 'main_pct': 100.0 * main_m / total_m if total_m else 0.0}


def run_model(G, name, origins, destinations):
    t0 = time.perf_counter()
    if name == 'restored':
        plan = plan_route(G, graph_manager, 'dynamic', origins, destinations, penalties=build_two_wheeler_penalties())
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

    header = (f"{'trip':<32}{'restored km':>12}{'flat km':>9}{'change':>8}{'sharp turns r/f':>17}"
              f"{'main-road % r/f':>17}{'ms r/f':>12}{'google km':>11}")
    print("\n" + header)
    print("-" * len(header))
    shorter = longer = same = 0
    for (name, a, b), ref in zip(TRIPS, google):
        origins = find_snaps(G, index, a[0], a[1], 500.0)
        destinations = find_snaps(G, index, b[0], b[1], 500.0)
        if not origins or not destinations:
            print(f"{name:<32}  (no road within 500 m of an end point)")
            continue
        try:
            new, new_ms = run_model(G, 'restored', origins, destinations)
            old, old_ms = run_model(G, 'flat', origins, destinations)
        except Exception as exc:                                    # e.g. NetworkXNoPath
            print(f"{name:<32}  failed: {type(exc).__name__}: {exc}")
            continue
        s_new, s_old = stats(G, new), stats(G, old)
        change = 100.0 * (s_new['km'] - s_old['km']) / s_old['km'] if s_old['km'] else 0.0
        if new['nodes'] == old['nodes']:
            same += 1
        elif change < -0.5:
            shorter += 1
        elif change > 0.5:
            longer += 1
        g_km = f"{ref['distance_m'] / 1000:.2f}" if ref else '-'
        print(f"{name:<32}{s_new['km']:>12.2f}{s_old['km']:>9.2f}{change:>+7.1f}%"
              f"{s_new['sharp']:>10}/{s_old['sharp']:<6}{s_new['main_pct']:>10.0f}/{s_old['main_pct']:<6.0f}"
              f"{new_ms:>7.0f}/{old_ms:<5.0f}{g_km:>11}")

    print(f"\nrestored vs flat: {shorter} trips shorter, {longer} longer, {same} identical route.")
    print("""
HOW TO READ THIS
  change          restored route length versus the flat model (negative = the restored route is shorter).
  sharp turns     direction changes of 60 degrees or more along the route (fewer = less zig-zag), restored / flat.
  main-road %     share of the route on motorway/trunk/primary/secondary roads, restored / flat.
  ms              planning time. The turn-aware search explores more states, so it is slower; tell me if it is too slow.
  google km       Google's no-traffic two-wheeler distance, for context only (our goal is not to copy it).""")


if __name__ == '__main__':
    main()
