"""
Diagnostic: is the Roads API geometry step a risk for the displayed route?   (read-only, changes nothing)

For five Bengaluru routes (both /route and /dynamic-route style) it rebuilds the route exactly as the backend
does (A* -> collapse_micro_loops -> graph_manager.route_nodes_to_coords) and reports:

  OFFLINE (free, no network)
    graph route    size of the route and how many edges have no stored shape (drawn as a straight chord)
    final snap     the points snap_route_to_roads() would send: it picks every Nth point BY INDEX, not by
                   distance. Google recommends consecutive points <= 300 m apart, so we report the gaps.
    verification   the points snap_and_verify_route() would send (midpoints of non-major edges only, max 300)
    @150 m         what distance-based resampling at 150 m would need (points / requests)

  WITH --with-api  (real Roads API calls; the number is printed and you are asked to confirm)
    Sends exactly what snap_route_to_roads() sends today (same points, interpolate=true), then measures how far
    Google's snapped line strays from OUR graph route, and prints Google Maps links to the worst stretches.

Run from the repo root:
    python -m tests.diag_route_geometry                      # offline only
    python -m tests.diag_route_geometry --with-api           # + 1 Roads request per route (10; 5 with --mode dynamic)
    python -m tests.diag_route_geometry --with-api --mode dynamic --yes

The verification loop (ghost-road blacklisting) is NOT run, and nothing is written to edge_blacklist.json.
The point-selection code below mirrors services/external_api.py; keep it in sync if that file changes.
"""
import argparse
import math
import sys

import httpx
import numpy as np
import osmnx as ox

from core.config import ROADS_KEY, ROADS_SNAP_API_URL
from routing.algorithms import (
    astar_on_graph,
    build_two_wheeler_penalties,
    collapse_micro_loops,
    haversine_m,
    length_cost_fn,
    two_wheeler_astar,
    two_wheeler_cost_fn,
)
from routing.edge_blacklist import edge_blacklist
from routing.graph_manager import graph_manager
from tests.bench_astar import PAIRS

# --- mirrors of constants/logic in services/external_api.py -------------------------------------------------
MAX_SNAP_POINTS = 100            # snap_route_to_roads: points per request
VERIFY_CHUNK = 100               # snap_and_verify_route: points per request
VERIFY_MAX = 300                 # snap_and_verify_route: at most this many candidate edges are ever checked
MAJOR_HIGHWAYS = {              # edges of these classes are skipped by snap_and_verify_route
    'motorway', 'motorway_link', 'trunk', 'trunk_link',
    'primary', 'primary_link', 'secondary', 'secondary_link',
    'tertiary', 'tertiary_link',
}

# --- thresholds used in the report -------------------------------------------------------------------------
GAP_WARN_M = 300.0               # Google's recommended maximum spacing between consecutive points
GAP_BAD_M = 600.0                # twice the recommendation
DEVIATION_WARN_M = 25.0          # snapped line this far from our graph route = possibly a different road
TARGET_SPACING_M = 150.0         # candidate spacing for distance-based resampling


# ---------------------------------------------------------------------------------------------------------------
# Rebuild the route like the backend does (without the Roads verification loop)
# ---------------------------------------------------------------------------------------------------------------

def build_route(G, mode, start, goal):
    if mode == 'shortest':
        route = astar_on_graph(G, start, goal)
        cost_fn = length_cost_fn()
    else:
        penalties = build_two_wheeler_penalties()
        route = two_wheeler_astar(G, start, goal, graph_manager, penalties=penalties)
        cost_fn = two_wheeler_cost_fn(graph_manager, penalties)
    return collapse_micro_loops(route, G, cost_fn=cost_fn)


def current_snap_sample(coords):
    """Exactly how snap_route_to_roads() picks its <=100 points: evenly spaced by INDEX."""
    if len(coords) <= MAX_SNAP_POINTS:
        return list(coords)
    step = (len(coords) - 1) / (MAX_SNAP_POINTS - 1)
    return [coords[round(i * step)] for i in range(MAX_SNAP_POINTS - 1)] + [coords[-1]]


def verification_points(G, route):
    """Midpoints snap_and_verify_route() would send: non-major, non-blacklisted edges only."""
    pts = []
    skipped_major = 0
    for u, v in zip(route, route[1:]):
        if edge_blacklist.get_edge_penalty(u, v) > 1.0 or v not in G[u]:
            continue
        best = min(G[u][v].values(), key=lambda d: float(d.get('length', 1.0)))
        hw = best.get('highway', 'unclassified')
        if isinstance(hw, list):
            hw = hw[0] if hw else 'unclassified'
        if str(hw).lower() in MAJOR_HIGHWAYS:
            skipped_major += 1
            continue
        geom = best.get('geometry')
        if geom is not None and hasattr(geom, 'xy'):
            xs, ys = geom.xy
            shape = list(zip(ys, xs))
            mid = shape[len(shape) // 2]
            pts.append([float(mid[0]), float(mid[1])])
        else:
            pts.append([(float(G.nodes[u]['y']) + float(G.nodes[v]['y'])) / 2.0,
                        (float(G.nodes[u]['x']) + float(G.nodes[v]['x'])) / 2.0])
    return pts, skipped_major


def edges_without_geometry(G, route):
    count, longest = 0, 0.0
    for u, v in zip(route, route[1:]):
        if v not in G[u]:
            continue
        best = min(G[u][v].values(), key=lambda d: float(d.get('length', 1.0)))
        if best.get('geometry') is None:
            count += 1
            longest = max(longest, float(best.get('length', 0.0)))
    return count, longest


# ---------------------------------------------------------------------------------------------------------------
# Measurements
# ---------------------------------------------------------------------------------------------------------------

def gaps_m(points):
    return [haversine_m(a[0], a[1], b[0], b[1]) for a, b in zip(points, points[1:])]


def gap_summary(points):
    g = gaps_m(points)
    if not g:
        return {'n': len(points), 'mean': 0.0, 'max': 0.0, 'over300': 0, 'over600': 0, 'pct300': 0.0}
    over300 = sum(1 for x in g if x > GAP_WARN_M)
    return {
        'n': len(points),
        'mean': sum(g) / len(g),
        'max': max(g),
        'over300': over300,
        'over600': sum(1 for x in g if x > GAP_BAD_M),
        'pct300': 100.0 * over300 / len(g),
    }


def describe(label, s):
    return (f"  {label:<13}{s['n']:>5} pts | gap mean {s['mean']:>5.0f} m, max {s['max']:>5.0f} m | "
            f">300 m: {s['over300']:>3} ({s['pct300']:>4.1f}%), >600 m: {s['over600']:>3}")


def polyline_length_m(points):
    return sum(gaps_m(points))


def distances_to_polyline(points, polyline):
    """Shortest distance (m) from each point to the polyline, in a local flat projection."""
    lat0 = float(np.mean([p[0] for p in polyline]))
    lng0 = float(np.mean([p[1] for p in polyline]))
    kx = 111320.0 * math.cos(math.radians(lat0))
    ky = 110574.0

    def xy(arr):
        a = np.asarray(arr, dtype=float)
        return (a[:, 1] - lng0) * kx, (a[:, 0] - lat0) * ky

    px, py = xy(points)
    lx, ly = xy(polyline)
    ax, ay, bx, by = lx[:-1], ly[:-1], lx[1:], ly[1:]
    dx, dy = bx - ax, by - ay
    len2 = np.where(dx * dx + dy * dy == 0.0, 1e-9, dx * dx + dy * dy)

    out = np.empty(len(px))
    for start in range(0, len(px), 200):
        sx = px[start:start + 200, None]
        sy = py[start:start + 200, None]
        t = np.clip(((sx - ax) * dx + (sy - ay) * dy) / len2, 0.0, 1.0)
        out[start:start + 200] = np.hypot(sx - (ax + t * dx), sy - (ay + t * dy)).min(axis=1)
    return out


def deviation_runs(snapped, dev):
    """Contiguous stretches where the snapped line is > DEVIATION_WARN_M from our route."""
    runs, i = [], 0
    while i < len(dev):
        if dev[i] > DEVIATION_WARN_M:
            j = i
            while j + 1 < len(dev) and dev[j + 1] > DEVIATION_WARN_M:
                j += 1
            worst = i + int(np.argmax(dev[i:j + 1]))
            runs.append({
                'length_m': polyline_length_m(snapped[i:j + 1]) if j > i else 0.0,
                'max_dev': float(dev[worst]),
                'lat': snapped[worst][0],
                'lng': snapped[worst][1],
            })
            i = j + 1
        else:
            i += 1
    return sorted(runs, key=lambda r: -r['max_dev'])


def call_snap_to_roads(sampled):
    path = "|".join(f"{lat:.6f},{lng:.6f}" for lat, lng in sampled)
    return httpx.get(
        ROADS_SNAP_API_URL,
        params={"path": path, "interpolate": "true", "key": ROADS_KEY},
        timeout=20.0,
    )


def api_report(coords, sampled):
    res = call_snap_to_roads(sampled)
    if res.status_code != 200:
        print(f"  roads api    HTTP {res.status_code}: {res.text[:200]}")
        return None
    data = res.json()
    points = data.get('snappedPoints', [])
    snapped = [[p['location']['latitude'], p['location']['longitude']] for p in points if 'location' in p]
    if len(snapped) < 2:
        print("  roads api    returned fewer than 2 points")
        return None

    kept = {p['originalIndex'] for p in points if 'originalIndex' in p}
    dropped = len(sampled) - len(kept)
    dev = distances_to_polyline(snapped, coords)
    runs = deviation_runs(snapped, dev)
    graph_km = polyline_length_m(coords) / 1000.0
    snap_km = polyline_length_m(snapped) / 1000.0

    print(f"  roads api    sent {len(sampled)} -> got {len(snapped)} pts, {dropped} of the sent points dropped"
          + (f" | warning: {data['warningMessage']}" if data.get('warningMessage') else ""))
    print(f"               length: graph {graph_km:.2f} km vs snapped {snap_km:.2f} km (ratio {snap_km / graph_km:.3f})")
    print(f"               distance of snapped line from OUR route: mean {dev.mean():.1f} m, "
          f"p95 {np.percentile(dev, 95):.1f} m, max {dev.max():.1f} m, "
          f"points >{DEVIATION_WARN_M:.0f} m: {int((dev > DEVIATION_WARN_M).sum())}")
    for r in runs[:3]:
        print(f"               off-route stretch: max {r['max_dev']:.0f} m off, ~{r['length_m']:.0f} m long"
              f"  https://www.google.com/maps?q={r['lat']:.6f},{r['lng']:.6f}")
    return {'max_dev': float(dev.max()), 'p95': float(np.percentile(dev, 95)), 'runs': len(runs),
            'dropped': dropped, 'ratio': snap_km / graph_km}


# ---------------------------------------------------------------------------------------------------------------

def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--with-api', action='store_true', help='also call the Google Roads API (costs money)')
    parser.add_argument('--mode', choices=['shortest', 'dynamic', 'both'], default='both')
    parser.add_argument('--yes', action='store_true', help='do not ask for confirmation before API calls')
    args = parser.parse_args()
    modes = ['shortest', 'dynamic'] if args.mode == 'both' else [args.mode]
    n_requests = len(PAIRS) * len(modes)

    if args.with_api:
        if not ROADS_KEY:
            sys.exit("No Roads API key found (GOOGLE_ROADS_API_KEY / GOOGLE_MAPS_API_KEY / GOOGLE_PLACES_API_KEY in .env).")
        print(f"This will make {n_requests} Google Roads API snapToRoads requests (1 per route).")
        if not args.yes and input("Proceed? [y/N] ").strip().lower() != 'y':
            sys.exit("Aborted, no API calls made.")

    graph_manager.load_graph()
    G = graph_manager.G

    rows = []
    for mode in modes:
        for name, (flat, flng), (tlat, tlng) in PAIRS:
            start = ox.nearest_nodes(G, flng, flat)
            goal = ox.nearest_nodes(G, tlng, tlat)
            route = build_route(G, mode, start, goal)
            coords = graph_manager.route_nodes_to_coords(route)
            km = polyline_length_m(coords) / 1000.0
            no_geom, longest_straight = edges_without_geometry(G, route)

            sampled = current_snap_sample(coords)
            snap_s = gap_summary(sampled)
            vpts, skipped_major = verification_points(G, route)
            ver_s = gap_summary(vpts[:VERIFY_MAX])
            unchecked = max(0, len(vpts) - VERIFY_MAX)
            need_pts = math.ceil(km * 1000.0 / TARGET_SPACING_M) + 1
            need_req = math.ceil(need_pts / MAX_SNAP_POINTS)

            print(f"\n== {mode.upper()}: {name}  ({km:.1f} km) ==")
            print(f"  graph route  {len(route)} nodes, {len(coords)} shape points; "
                  f"{no_geom} edges stored as straight chords (longest {longest_straight:.0f} m)")
            print(describe('final snap', snap_s))
            print(describe('verification', ver_s)
                  + f" | {skipped_major} major edges skipped, {unchecked} candidates never checked (cap {VERIFY_MAX})")
            print(f"  @{TARGET_SPACING_M:.0f} m spacing  would need {need_pts} points = {need_req} Roads request(s)")

            api = api_report(coords, sampled) if args.with_api else None
            rows.append((mode, name, km, snap_s, ver_s, unchecked, api))

    print("\n" + "=" * 100)
    print("SUMMARY")
    print("=" * 100)
    head = f"{'route':<40}{'km':>6}{'snap max gap':>14}{'snap >300m':>12}{'verify max gap':>16}{'verify >300m':>14}"
    if args.with_api:
        head += f"{'max off-route':>15}{'p95':>8}"
    print(head)
    for mode, name, km, s, v, unchecked, api in rows:
        line = f"{(mode[:4] + ' ' + name):<40}{km:>6.1f}{s['max']:>12.0f} m{s['over300']:>12}{v['max']:>14.0f} m{v['over300']:>14}"
        if args.with_api:
            line += f"{api['max_dev']:>13.0f} m{api['p95']:>7.0f}" if api else f"{'n/a':>15}"
        print(line)

    print("""
HOW TO READ THIS
  final snap  'max gap' / '>300 m'   Google asks for points <= 300 m apart. Many gaps > 300 m (or any > 600 m)
                                    means the sampling by index is too sparse: odd snapping is plausible.
  verification '>300 m'              how scattered the points sent for ghost-road checks are. Large gaps mean
                                    Google cannot infer a continuous path between them.
  'never checked'                    edges beyond the 300-candidate cap on this route are never verified.
  edges stored as straight chords    OSM edges with no shape are straight lines between their two nodes. Only a
                                    problem if the road really bends (a long chord would cut a corner).
  --with-api: 'max off-route'/'p95'  how far Google's line is from our own graph route. A few metres is normal.
                                    > 25 m over a stretch means the drawn line may be on a different road
                                    (open the printed Google Maps link to look). 'dropped' = sent points Google
                                    discarded; ratio far from 1.0 = loops or shortcuts in the snapped line.""")


if __name__ == '__main__':
    main()
