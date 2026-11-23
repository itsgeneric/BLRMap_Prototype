"""
Timing / quality comparison: legacy A* heuristic vs the new admissible one, on the real Bengaluru graph.

Both searches use the SAME cost function (the current two_wheeler_edge_cost), so any difference comes from
the heuristic only:
  legacy: h = haversine / 0.85     (overestimates -> faster, but can return a costlier route)
  new:    h = m * haversine        (m derived from the real tables -> always optimal)

Run from the repository root (needs Data Assets/bengaluru_graph.pkl, takes a while to load):

    python -m tests.bench_astar
    python -m tests.bench_astar --repeats 5

No traffic or incident data is used, so results are deterministic. The real edge_blacklist.json (if any) applies.
Columns:
  old/new cost   total routing cost of the returned route (lower is better)
  ratio          old cost / new cost  (> 1.000 means the legacy heuristic returned a worse route)
  h-calls        heuristic evaluations, a machine-independent measure of search effort
"""
import argparse
import time

import networkx as nx
import osmnx as ox

from routing.algorithms import (
    build_heuristic,
    build_two_wheeler_penalties,
    calc_route_distance,
    haversine_m,
    min_cost_multiplier,
    two_wheeler_astar,
    two_wheeler_cost_fn,
)
from routing.graph_manager import graph_manager

LEGACY_FLOOR = 0.85   # the old MIN_PENALTY_FLOOR

PAIRS = [
    ("BNMIT -> MG Road",              (12.9237, 77.5714), (12.9756, 77.6066)),
    ("Koramangala -> Whitefield",     (12.9352, 77.6245), (12.9863, 77.7346)),
    ("Electronic City -> Indiranagar", (12.8452, 77.6602), (12.9784, 77.6408)),
    ("Indiranagar -> Koramangala",    (12.9784, 77.6408), (12.9352, 77.6245)),
    ("Whitefield -> Electronic City", (12.9863, 77.7346), (12.8452, 77.6602)),
]


def legacy_astar(G, start, goal, cost, counter):
    goal_node = G.nodes[goal]

    def heuristic(a, b=None):
        counter[0] += 1
        n = G.nodes[a]
        return haversine_m(n['y'], n['x'], goal_node['y'], goal_node['x']) / LEGACY_FLOOR

    return nx.astar_path(G, start, goal, heuristic=heuristic, weight=cost)


def new_astar_counted(G, start, goal, cost, multiplier, counter):
    base = build_heuristic(G, goal, multiplier)

    def heuristic(a, b=None):
        counter[0] += 1
        return base(a)

    return nx.astar_path(G, start, goal, heuristic=heuristic, weight=cost)


def best_time_ms(fn, repeats):
    best = float('inf')
    for _ in range(repeats):
        t0 = time.perf_counter()
        fn()
        best = min(best, (time.perf_counter() - t0) * 1000.0)
    return best


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--repeats', type=int, default=3, help='timing repeats per search (best is reported)')
    args = parser.parse_args()

    t0 = time.perf_counter()
    graph_manager.load_graph()
    G = graph_manager.G
    print(f"\nGraph loaded in {time.perf_counter() - t0:.1f}s: {len(G.nodes):,} nodes, {len(G.edges):,} edges")

    penalties = build_two_wheeler_penalties()
    m = min_cost_multiplier(penalties, graph_manager)
    cost = two_wheeler_cost_fn(graph_manager, penalties)
    print(f"Admissible cost floor m = {m:.4f}   (legacy heuristic effectively used {1 / LEGACY_FLOOR:.4f})\n")

    header = f"{'route':<32}{'km':>6}{'old cost':>12}{'new cost':>12}{'ratio':>8}{'old ms':>9}{'new ms':>9}{'old h-calls':>13}{'new h-calls':>13}"
    print(header)
    print('-' * len(header))

    worse = 0
    for name, (flat, flng), (tlat, tlng) in PAIRS:
        start = ox.nearest_nodes(G, flng, flat)
        goal = ox.nearest_nodes(G, tlng, tlat)

        old_calls, new_calls = [0], [0]
        old_route = legacy_astar(G, start, goal, cost, old_calls)
        new_route = new_astar_counted(G, start, goal, cost, m, new_calls)

        old_cost = sum(cost(a, b, G[a][b]) for a, b in zip(old_route, old_route[1:]))
        new_cost = sum(cost(a, b, G[a][b]) for a, b in zip(new_route, new_route[1:]))
        km = calc_route_distance(G, new_route) / 1000.0

        old_ms = best_time_ms(lambda: legacy_astar(G, start, goal, cost, [0]), args.repeats)
        new_ms = best_time_ms(lambda: two_wheeler_astar(G, start, goal, graph_manager, penalties=penalties), args.repeats)

        flag = ''
        if new_cost > old_cost * (1 + 1e-9):
            flag = '  <-- NEW IS COSTLIER (bug!)'
            worse += 1
        print(f"{name:<32}{km:>6.1f}{old_cost:>12.1f}{new_cost:>12.1f}{old_cost / new_cost:>8.3f}"
              f"{old_ms:>9.0f}{new_ms:>9.0f}{old_calls[0]:>13,}{new_calls[0]:>13,}{flag}")

    print()
    print("ratio > 1.000 : legacy heuristic returned a costlier route than the optimum.")
    print("new ms > old ms: expected -- an admissible heuristic explores more of the graph.")
    if worse:
        print(f"\nFAILED: {worse} route(s) where the new search was costlier than the legacy one.")
        raise SystemExit(1)


if __name__ == '__main__':
    main()
