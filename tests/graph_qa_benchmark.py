"""
Graph quality benchmark (R1): is our road graph complete, correctly directed, and free of ghost roads?

It does NOT compare route distances. For N origin/destination pairs it asks Google for its two-wheeler route
(no traffic, held in memory only, nothing is saved) and then measures three things about OUR graph:

  A. COVERAGE   can the graph follow Google's route, in the right direction?
                -> 'missing' stretches   = roads Google's route uses that the graph lacks
                -> 'wrong_direction'     = roads the graph only allows the other way (one-way mistakes)
  B. SPEEDS     fits one free-flow speed per road class so that (length on each class) / (speed) reproduces
                Google's no-traffic duration. These fitted constants are what Phase 6's time-based cost model
                needs, so they are measured instead of guessed.
  C. TIME CHECK with those speeds, how long does OUR fastest route take versus Google's no-traffic time?
                Much faster than Google = suspicious (ghost roads / roads Google cannot use); much slower =
                roads missing. A moderately faster time can be legitimate.

Run from the repository root:
    python -m tests.graph_qa_benchmark --pairs 40
    python -m tests.graph_qa_benchmark --pairs 40 --graph "Data Assets/bengaluru_overture.pkl"   # compare graphs
    python -m tests.graph_qa_benchmark --pairs 10 --yes                                            # cheap trial

It makes ONE Google Routes API request per pair (the number is shown and you are asked to confirm), so check
the Routes API pricing for your account first. Building the road index takes about a minute.
The same coverage check is available visually at http://localhost:3000/qa (see the CLAUDE.md notes).
"""
import argparse
import asyncio
import pickle
import random
import sys
import time

import httpx
import networkx as nx
import numpy as np
import osmnx as ox

from core.config import GRAPH_PKL_PATH, ROUTES_KEY
from routing.algorithms import haversine_m
from routing.graph_qa import RoadIndex, edge_class_group
from services.external_api import fetch_reference_route
from tests.bench_astar import PAIRS

MIN_COVERAGE_FOR_FIT = 90.0     # only routes our graph can mostly follow are used to fit speeds
MIN_ROUTES_FOR_FIT = 12
MIN_CLASS_KM = 3.0              # a road class needs this much observed length to get its own fitted speed
SPEED_CLAMP_KMH = (5.0, 100.0)  # fitted speeds outside this are clamped for the time check only
GHOST_RATIO = 0.8               # ours / Google below this is flagged "suspiciously fast"
SLOW_RATIO = 1.25               # ours / Google above this is flagged "suspiciously slow"


def maps_point(lat, lng):
    return f"https://www.google.com/maps?q={lat:.6f},{lng:.6f}"


def maps_trip(a, b):
    return f"https://www.google.com/maps/dir/?api=1&origin={a[0]:.6f},{a[1]:.6f}&destination={b[0]:.6f},{b[1]:.6f}&travelmode=two-wheeler"


def load_graph(path):
    with open(path, 'rb') as f:
        data = pickle.load(f)
    G = data['G'] if isinstance(data, dict) else data
    G.graph.setdefault('crs', 'epsg:4326')
    return G


def sample_pairs(G, n_total, seed, min_km, max_km):
    """The five benchmark hub trips first, then random junction-to-junction trips of min_km..max_km."""
    pairs = list(PAIRS)[:n_total]
    rng = random.Random(seed)
    junctions = [n for n in G.nodes if G.degree(n) >= 6] or list(G.nodes)
    coords = {n: (G.nodes[n]['y'], G.nodes[n]['x']) for n in junctions}
    tries = 0
    while len(pairs) < n_total and tries < n_total * 500:
        tries += 1
        a, b = rng.sample(junctions, 2)
        km = haversine_m(*coords[a], *coords[b]) / 1000.0
        if min_km <= km <= max_km:
            pairs.append((f"random {len(pairs) - len(PAIRS) + 1}", coords[a], coords[b]))
    return pairs


async def fetch_all(pairs):
    results = []
    async with httpx.AsyncClient() as client:
        for i, (name, a, b) in enumerate(pairs, 1):
            results.append(await fetch_reference_route(client, a[0], a[1], b[0], b[1]))
            print(f"\r  fetched {i}/{len(pairs)} Google routes", end="", flush=True)
            await asyncio.sleep(0.1)
    print()
    return results


def fit_speeds(rows):
    """Non-negative least squares: static_duration ~= sum(metres_on_class / speed_of_class)."""
    usable = [r for r in rows if r['covered_pct'] >= MIN_COVERAGE_FOR_FIT and r['static_s']]
    if len(usable) < MIN_ROUTES_FOR_FIT:
        return None, f"only {len(usable)} routes with >= {MIN_COVERAGE_FOR_FIT:.0f}% coverage (need {MIN_ROUTES_FOR_FIT})"
    try:
        from scipy.optimize import nnls
    except Exception as exc:  # pragma: no cover
        return None, f"scipy.optimize.nnls unavailable ({exc})"

    totals = {}
    for r in usable:
        for c, m in r['class_m'].items():
            if c != 'unmatched':
                totals[c] = totals.get(c, 0.0) + m
    keep = sorted(c for c, m in totals.items() if m >= MIN_CLASS_KM * 1000)
    columns = keep + ['other']

    A = np.array([[r['class_m'].get(c, 0.0) for c in keep] +
                  [sum(m for c, m in r['class_m'].items() if c not in keep)] for r in usable])
    b = np.array([r['static_s'] for r in usable], dtype=float)
    w, _ = nnls(A / b[:, None], np.ones(len(b)))          # seconds per metre, minimising RELATIVE error
    rel_err = np.abs(A @ w - b) / b

    fit = {
        'columns': columns,
        'speeds_kmh': {c: (3.6 / wi if wi > 1e-9 else None) for c, wi in zip(columns, w)},
        'observed_km': {c: (totals.get(c, 0.0) / 1000.0 if c != 'other' else
                            sum(m for k, m in totals.items() if k not in keep) / 1000.0) for c in columns},
        'median_err': float(np.median(rel_err)),
        'p90_err': float(np.percentile(rel_err, 90)),
        'n_routes': len(usable),
    }
    return fit, None


def make_time_weight(fit):
    lo, hi = SPEED_CLAMP_KMH
    speeds = {c: min(hi, max(lo, v)) / 3.6 for c, v in fit['speeds_kmh'].items() if v}
    default = speeds.get('other') or float(np.median(list(speeds.values())))

    def weight(u, v, d):
        best = float('inf')
        for attrs in d.values():
            t = float(attrs.get('length', 1.0)) / speeds.get(edge_class_group(attrs.get('highway')), default)
            best = min(best, t)
        return best

    return weight, max(speeds.values())


def time_check(G, rows, fit):
    weight, vmax = make_time_weight(fit)
    out = []
    for r in rows:
        if not r['static_s']:
            continue
        (flat, flng), (tlat, tlng) = r['from'], r['to']
        s, t = ox.nearest_nodes(G, flng, flat), ox.nearest_nodes(G, tlng, tlat)
        goal = G.nodes[t]

        def heuristic(a, b=None, goal=goal):
            n = G.nodes[a]
            return haversine_m(n['y'], n['x'], goal['y'], goal['x']) / vmax

        try:
            path = nx.astar_path(G, s, t, heuristic=heuristic, weight=weight)
        except nx.NetworkXNoPath:
            out.append({**r, 'ours_s': None, 'ratio': None})
            continue
        ours = sum(weight(a, b, G[a][b]) for a, b in zip(path, path[1:]))
        out.append({**r, 'ours_s': ours, 'ratio': ours / r['static_s']})
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--graph', default=GRAPH_PKL_PATH, help='graph pickle to test (default: the live graph)')
    parser.add_argument('--pairs', type=int, default=40, help='number of trips = number of Google Routes requests')
    parser.add_argument('--seed', type=int, default=7)
    parser.add_argument('--min-km', type=float, default=2.0)
    parser.add_argument('--max-km', type=float, default=15.0)
    parser.add_argument('--yes', action='store_true', help='do not ask for confirmation before API calls')
    args = parser.parse_args()

    if not ROUTES_KEY:
        sys.exit("No Routes API key found (GOOGLE_MAPS_API_KEY / GOOGLE_PLACES_API_KEY in .env).")
    print(f"This will make {args.pairs} Google Routes API requests (two-wheeler, no traffic) against: {args.graph}")
    if not args.yes and input("Proceed? [y/N] ").strip().lower() != 'y':
        sys.exit("Aborted, no API calls made.")

    t0 = time.time()
    G = load_graph(args.graph)
    print(f"Graph loaded: {len(G.nodes):,} nodes, {len(G.edges):,} edges")
    print("Building road index (about a minute)...")
    index = RoadIndex.from_graph(G, progress=lambda n: print(f"  indexed {n:,} edges..."))
    print(f"Road index ready: {index.size:,} sample points in {time.time() - t0:.0f}s\n")

    pairs = sample_pairs(G, args.pairs, args.seed, args.min_km, args.max_km)
    refs = asyncio.run(fetch_all(pairs))

    rows, failed = [], 0
    print(f"\n{'#':>3}  {'trip':<32}{'google km':>10}{'covered':>9}{'missing':>9}{'wrong-dir':>11}   worst gap")
    for i, ((name, a, b), ref) in enumerate(zip(pairs, refs), 1):
        if not ref:
            failed += 1
            print(f"{i:>3}  {name:<32}  (no Google route)")
            continue
        rep = index.match_polyline(ref['path'])
        worst = rep['gaps'][0] if rep['gaps'] else None
        rows.append({
            'name': name, 'from': a, 'to': b,
            'google_km': ref['distance_m'] / 1000.0, 'static_s': ref['static_duration_s'] or ref['duration_s'],
            'covered_pct': rep['covered_pct'], 'missing_m': rep['missing_m'], 'wrong_m': rep['wrong_direction_m'],
            'class_m': rep['class_metres'], 'gaps': [{**g, 'trip': name} for g in rep['gaps']],
        })
        gap_txt = f"{worst['kind']} {worst['length_m']:.0f} m  {maps_point(worst['lat'], worst['lng'])}" if worst else "-"
        print(f"{i:>3}  {name:<32}{ref['distance_m'] / 1000:>10.1f}{rep['covered_pct']:>8.1f}%{rep['missing_m']:>8.0f}m"
              f"{rep['wrong_direction_m']:>10.0f}m   {gap_txt}")

    if not rows:
        sys.exit("No routes to analyse.")

    # ---------------------------------------------------------------- A. coverage summary
    cov = np.array([r['covered_pct'] for r in rows])
    print("\n" + "=" * 100)
    print("A. COVERAGE  (can the graph follow Google's route, in the right direction?)")
    print("=" * 100)
    print(f"routes analysed: {len(rows)} (+{failed} without a Google route)")
    print(f"covered %: mean {cov.mean():.1f}, median {np.median(cov):.1f}, worst {cov.min():.1f}; "
          f"routes below 95%: {int((cov < 95).sum())}, below 80%: {int((cov < 80).sum())}")
    print(f"total missing {sum(r['missing_m'] for r in rows) / 1000:.2f} km, "
          f"total wrong-direction {sum(r['wrong_m'] for r in rows) / 1000:.2f} km "
          f"of {sum(r['google_km'] for r in rows):.0f} km")
    all_gaps = sorted((g for r in rows for g in r['gaps']), key=lambda g: -g['length_m'])
    print("\nLongest gaps (open the link, switch to satellite, and check who is right):")
    for g in all_gaps[:10]:
        print(f"  {g['kind']:<16}{g['length_m']:>7.0f} m  {g['trip']:<28}{maps_point(g['lat'], g['lng'])}")

    # ---------------------------------------------------------------- B. fitted speeds
    fit, why = fit_speeds(rows)
    print("\n" + "=" * 100)
    print("B. FITTED FREE-FLOW SPEEDS PER ROAD CLASS  (effective, signals and junction delays included)")
    print("=" * 100)
    if not fit:
        print(f"skipped: {why}. Re-run with more --pairs.")
        return
    print(f"fitted on {fit['n_routes']} routes; relative error of the fit: median {fit['median_err'] * 100:.1f}%, "
          f"p90 {fit['p90_err'] * 100:.1f}%")
    print(f"{'class':<16}{'observed km':>13}{'speed km/h':>12}")
    for c in fit['columns']:
        v = fit['speeds_kmh'][c]
        note = '' if v and SPEED_CLAMP_KMH[0] <= v <= SPEED_CLAMP_KMH[1] else '   (unreliable -> clamped/ignored)'
        print(f"{c:<16}{fit['observed_km'][c]:>13.1f}{(f'{v:.1f}' if v else 'n/a'):>12}{note}")
    print("'other' = every class with less than "
          f"{MIN_CLASS_KM:.0f} km of data. Classes that always occur together cannot be separated, so treat "
          "individual speeds as indicative, and trust the fit error above more than any single value.")

    # ---------------------------------------------------------------- C. time check
    checked = [c for c in time_check(G, rows, fit) if c['ratio'] is not None]
    print("\n" + "=" * 100)
    print("C. TIME CHECK  (our fastest route with the fitted speeds / Google's no-traffic time)")
    print("=" * 100)
    if not checked:
        print("no routes could be checked")
        return
    ratios = np.array([c['ratio'] for c in checked])
    print(f"routes: {len(checked)} | ratio median {np.median(ratios):.2f}, p10 {np.percentile(ratios, 10):.2f}, "
          f"p90 {np.percentile(ratios, 90):.2f}")
    print(f"suspiciously fast (< {GHOST_RATIO}): {int((ratios < GHOST_RATIO).sum())} | "
          f"suspiciously slow (> {SLOW_RATIO}): {int((ratios > SLOW_RATIO).sum())}")
    for label, subset in (("fastest vs Google (possible ghost roads)", sorted(checked, key=lambda c: c['ratio'])[:5]),
                          ("slowest vs Google (possible missing roads)", sorted(checked, key=lambda c: -c['ratio'])[:5])):
        print(f"\n{label}:")
        for c in subset:
            print(f"  ratio {c['ratio']:.2f}  ours {c['ours_s'] / 60:.1f} min vs Google {c['static_s'] / 60:.1f} min  "
                  f"{c['name']:<26}{maps_trip(c['from'], c['to'])}")

    print("""
HOW TO READ THIS
  A  covered % near 100 means the graph can follow Google's two-wheeler routes. Gaps are either a road that is
     missing from our graph or one that is only allowed one way. Open the links to see which is right.
  B  the fitted speeds become the documented road-class speeds of the time-based cost model (Phase 6).
  C  the time check is only a smoke test for ghost roads: a faster-than-Google route can be genuinely better.
     Many routes below 0.8 mean the graph probably contains roads that do not exist or cannot be driven.
  Nothing from Google is saved. Re-run with --graph <other.pkl> to compare candidate graphs on the same trips.""")


if __name__ == '__main__':
    main()
