"""
GPS trace filtering, OSMnx graph map-matching, and reusable shortcut-bridge extraction
for crowdsourced user-recorded routes ("Know a shorter route? Record").
"""
from __future__ import annotations

import hashlib
from typing import Any, Dict, List, Optional, Tuple

import networkx as nx

from routing.algorithms import astar_on_graph, calc_route_distance, haversine_m
from routing.snapping import edge_class_group

MAX_GPS_ACCURACY_M = 45.0
MAX_JUMP_SPEED_MPS = 35.0
STOP_SPEED_MPS = 0.65
MIN_VALID_DISTANCE_M = 150.0
MIN_VALID_AVG_SPEED_KMH = 1.0
MAX_VALID_AVG_SPEED_KMH = 85.0
MATCH_SEARCH_RADIUS_M = 65.0


def filter_and_summarize_trace(
    points: List[Dict[str, Any]],
    client_total_secs: Optional[int] = None,
    client_moving_secs: Optional[int] = None,
    client_stopped_secs: Optional[int] = None,
) -> Dict[str, Any]:
    """
    Filters noisy/outlier GPS fixes and computes moving vs stopped durations,
    recorded distance, and speed summary from timestamped telemetry points.
    """
    cleaned: List[Dict[str, Any]] = []
    dropped = 0
    for raw in points or []:
        lat = float(raw["lat"])
        lng = float(raw["lng"])
        t_ms = int(raw["t_ms"])
        acc = raw.get("accuracy_m")
        if acc is not None and float(acc) > MAX_GPS_ACCURACY_M:
            dropped += 1
            continue
        if cleaned:
            prev = cleaned[-1]
            dt_s = max(0.0, (t_ms - prev["t_ms"]) / 1000.0)
            dist_m = haversine_m(prev["lat"], prev["lng"], lat, lng)
            if dt_s <= 0 and dist_m < 1.0:
                continue
            if dt_s > 0 and (dist_m / dt_s) > MAX_JUMP_SPEED_MPS and dist_m > 50.0:
                dropped += 1
                continue
        cleaned.append({
            "lat": lat,
            "lng": lng,
            "t_ms": t_ms,
            "elapsed_s": float(raw.get("elapsed_s") or 0.0),
            "speed_mps": float(raw["speed_mps"]) if raw.get("speed_mps") is not None else None,
            "heading": float(raw["heading"]) if raw.get("heading") is not None else None,
            "accuracy_m": float(acc) if acc is not None else None,
        })

    total_dist_m = 0.0
    moving_s = 0.0
    stopped_s = 0.0
    max_speed_mps = 0.0

    for a, b in zip(cleaned, cleaned[1:]):
        seg_m = haversine_m(a["lat"], a["lng"], b["lat"], b["lng"])
        dt_s = max(0.0, (b["t_ms"] - a["t_ms"]) / 1000.0)
        total_dist_m += seg_m
        seg_spd = seg_m / dt_s if dt_s > 0 else 0.0
        obs_spd = b["speed_mps"] if b["speed_mps"] is not None else seg_spd
        max_speed_mps = max(max_speed_mps, min(obs_spd, MAX_JUMP_SPEED_MPS))
        if dt_s > 0:
            if max(seg_spd, obs_spd) < STOP_SPEED_MPS and seg_m < 4.0:
                stopped_s += dt_s
            else:
                moving_s += dt_s

    span_s = max(0.0, (cleaned[-1]["t_ms"] - cleaned[0]["t_ms"]) / 1000.0) if len(cleaned) >= 2 else 0.0
    total_secs = int(round(client_total_secs)) if (client_total_secs and client_total_secs > 0) else int(round(span_s))
    moving_secs = int(round(client_moving_secs)) if (client_moving_secs is not None and client_moving_secs >= 0) else int(round(moving_s))
    stopped_secs = int(round(client_stopped_secs)) if (client_stopped_secs is not None and client_stopped_secs >= 0) else max(0, total_secs - moving_secs)

    avg_speed_kmh = round((total_dist_m / 1000.0) / (total_secs / 3600.0), 2) if total_secs > 0 else 0.0
    moving_avg_kmh = round((total_dist_m / 1000.0) / (moving_secs / 3600.0), 2) if moving_secs > 0 else avg_speed_kmh

    valid = (
        len(cleaned) >= 3
        and total_dist_m >= MIN_VALID_DISTANCE_M
        and total_secs >= 10
        and MIN_VALID_AVG_SPEED_KMH <= avg_speed_kmh <= MAX_VALID_AVG_SPEED_KMH
    )

    return {
        "cleaned_points": cleaned,
        "dropped_points": dropped,
        "recorded_distance_m": round(total_dist_m, 1),
        "recorded_distance_km": round(total_dist_m / 1000.0, 3),
        "total_duration_secs": max(1, total_secs),
        "moving_duration_secs": max(0, moving_secs),
        "stopped_duration_secs": max(0, stopped_secs),
        "avg_speed_kmh": avg_speed_kmh,
        "moving_avg_speed_kmh": moving_avg_kmh,
        "max_speed_kmh": round(max_speed_mps * 3.6, 1),
        "valid": valid,
    }


def _nearest_graph_node(G, road_index, lat: float, lng: float, max_m: float = MATCH_SEARCH_RADIUS_M) -> Optional[int]:
    """Finds nearest graph junction node within `max_m` using RoadIndex (fast) or graph scan fallback."""
    if road_index is not None:
        from routing.snapping import find_snaps
        snaps = find_snaps(G, road_index, lat, lng, max_m=max_m, limit=2)
        if not snaps:
            return None
        s = snaps[0]
        return int(s.node_after if s.after_m <= s.before_m else s.node_before)

    best_n = None
    best_d = max_m
    for n, attrs in G.nodes(data=True):
        d = haversine_m(lat, lng, float(attrs["y"]), float(attrs["x"]))
        if d <= best_d:
            best_d = d
            best_n = int(n)
    return best_n


def _edge_road_info(G, u: int, v: int) -> Tuple[float, str, str]:
    best = min(G[u][v].values(), key=lambda d: float(d.get("length", 1.0)))
    length = float(best.get("length", 1.0))
    hw = edge_class_group(best.get("highway"))
    name = best.get("name", "")
    if isinstance(name, list):
        name = name[0] if name else ""
    return length, hw, str(name or "")


def match_trace_to_graph(G, road_index, cleaned_points: List[Dict[str, Any]]) -> Dict[str, Any]:
    """
    Map-matches cleaned GPS points onto legal edges of `G`.
    Records per-edge observed speed/duration (`edge_breakdown`), wrong-way counts,
    unmapped cut-through gaps (`unmatched_gaps`), and GeoJSON LineString geometry.
    """
    if not cleaned_points or len(cleaned_points) < 2:
        return {
            "match_confidence": 0.0,
            "geometry": {"type": "LineString", "coordinates": []},
            "coords": [],
            "node_sequence": [],
            "edge_breakdown": [],
            "unmatched_gaps": [],
            "wrong_way_edges_count": 0,
        }

    # Subsample points spaced >= 20m apart for fast graph matching while keeping endpoints
    sampled: List[Dict[str, Any]] = [cleaned_points[0]]
    for pt in cleaned_points[1:-1]:
        if haversine_m(sampled[-1]["lat"], sampled[-1]["lng"], pt["lat"], pt["lng"]) >= 20.0:
            sampled.append(pt)
    sampled.append(cleaned_points[-1])

    stitched_nodes: List[int] = []
    unmatched_gaps: List[Dict[str, Any]] = []
    wrong_way_edges_count = 0

    prev_node: Optional[int] = None
    prev_pt: Optional[Dict[str, Any]] = None

    for pt in sampled:
        node = _nearest_graph_node(G, road_index, pt["lat"], pt["lng"])
        if node is None:
            if prev_pt is not None:
                gap_m = haversine_m(prev_pt["lat"], prev_pt["lng"], pt["lat"], pt["lng"])
                unmatched_gaps.append({
                    "from_point": [prev_pt["lat"], prev_pt["lng"]],
                    "to_point": [pt["lat"], pt["lng"]],
                    "gap_m": round(gap_m, 1),
                    "reason": "missing_in_graph_or_off_road",
                    "coords": [[prev_pt["lat"], prev_pt["lng"]], [pt["lat"], pt["lng"]]],
                })
            prev_pt = pt
            continue

        if prev_node is None:
            stitched_nodes.append(node)
        elif node != prev_node:
            seg_dist = haversine_m(
                float(G.nodes[prev_node]["y"]), float(G.nodes[prev_node]["x"]),
                float(G.nodes[node]["y"]), float(G.nodes[node]["x"]),
            )
            try:
                sub = astar_on_graph(G, prev_node, node)
                sub_len = calc_route_distance(G, sub)
                if sub_len <= max(seg_dist * 2.5, seg_dist + 180.0):
                    stitched_nodes.extend(sub[1:])
                else:
                    unmatched_gaps.append({
                        "from_point": [float(G.nodes[prev_node]["y"]), float(G.nodes[prev_node]["x"])],
                        "to_point": [float(G.nodes[node]["y"]), float(G.nodes[node]["x"])],
                        "gap_m": round(seg_dist, 1),
                        "reason": "unmapped_shortcut_or_detour_gap",
                        "coords": [
                            [float(G.nodes[prev_node]["y"]), float(G.nodes[prev_node]["x"])],
                            [float(G.nodes[node]["y"]), float(G.nodes[node]["x"])],
                        ],
                    })
            except nx.NetworkXNoPath:
                # Check if reverse direction exists (one-way contra-flow)
                try:
                    rev = nx.shortest_path(G, node, prev_node, weight="length")
                    if len(rev) >= 2:
                        wrong_way_edges_count += len(rev) - 1
                except Exception:
                    pass
                unmatched_gaps.append({
                    "from_point": [float(G.nodes[prev_node]["y"]), float(G.nodes[prev_node]["x"])],
                    "to_point": [float(G.nodes[node]["y"]), float(G.nodes[node]["x"])],
                    "gap_m": round(seg_dist, 1),
                    "reason": "missing_in_graph_or_one_way",
                    "coords": [
                        [float(G.nodes[prev_node]["y"]), float(G.nodes[prev_node]["x"])],
                        [float(G.nodes[node]["y"]), float(G.nodes[node]["x"])],
                    ],
                })
        prev_node = node
        prev_pt = pt

    # Collapse trivial immediate backtracks [a, b, a]
    deduped_nodes: List[int] = []
    for n in stitched_nodes:
        if len(deduped_nodes) >= 2 and deduped_nodes[-2] == n:
            deduped_nodes.pop()
            continue
        if not deduped_nodes or deduped_nodes[-1] != n:
            deduped_nodes.append(n)

    # Estimate per-edge observed duration & speed by mapping each node to nearest telemetry timestamp
    node_times: List[int] = []
    for n in deduped_nodes:
        ny, nx_coord = float(G.nodes[n]["y"]), float(G.nodes[n]["x"])
        nearest_pt = min(cleaned_points, key=lambda p: haversine_m(ny, nx_coord, p["lat"], p["lng"]))
        node_times.append(int(nearest_pt["t_ms"]))

    edge_breakdown: List[Dict[str, Any]] = []
    for i in range(len(deduped_nodes) - 1):
        u, v = deduped_nodes[i], deduped_nodes[i + 1]
        if v not in G[u]:
            continue
        length_m, hw, road_name = _edge_road_info(G, u, v)
        dt_s = max(0.0, (node_times[i + 1] - node_times[i]) / 1000.0)
        spd_kmh = round((length_m / 1000.0) / (dt_s / 3600.0), 1) if dt_s >= 1.0 else None
        edge_breakdown.append({
            "u": u,
            "v": v,
            "road_name": road_name,
            "highway": hw,
            "length_m": round(length_m, 1),
            "observed_duration_s": round(dt_s, 1) if dt_s > 0 else None,
            "observed_speed_kmh": spd_kmh,
        })

    coords = [[float(G.nodes[n]["y"]), float(G.nodes[n]["x"])] for n in deduped_nodes]
    if not coords:
        coords = [[p["lat"], p["lng"]] for p in cleaned_points]

    def _dist_to_polyline_m(lat: float, lng: float, poly: List[List[float]]) -> float:
        if len(poly) == 1:
            return haversine_m(lat, lng, poly[0][0], poly[0][1])
        import math
        cos_lat = math.cos(math.radians(lat))
        best = float("inf")
        for p1, p2 in zip(poly, poly[1:]):
            ax = (p1[1] - lng) * 111320.0 * cos_lat
            ay = (p1[0] - lat) * 110574.0
            bx = (p2[1] - lng) * 111320.0 * cos_lat
            by = (p2[0] - lat) * 110574.0
            dx, dy = bx - ax, by - ay
            l2 = dx * dx + dy * dy
            if l2 <= 0.0:
                d = math.hypot(ax, ay)
            else:
                t = max(0.0, min(1.0, -(ax * dx + ay * dy) / l2))
                d = math.hypot(ax + t * dx, ay + t * dy)
            if d < best:
                best = d
        return best

    # Match confidence = share of cleaned telemetry points within 45 m of the matched road centerline
    hits = 0
    for p in cleaned_points:
        if _dist_to_polyline_m(p["lat"], p["lng"], coords) <= 45.0:
            hits += 1
    match_confidence = round(hits / max(1, len(cleaned_points)), 2)

    return {
        "match_confidence": match_confidence,
        "geometry": {
            "type": "LineString",
            "coordinates": [[c[1], c[0]] for c in coords],
        },
        "coords": coords,
        "node_sequence": deduped_nodes,
        "edge_breakdown": edge_breakdown,
        "unmatched_gaps": unmatched_gaps,
        "wrong_way_edges_count": wrong_way_edges_count,
    }


def extract_shortcut_bridges(
    G,
    matched: Dict[str, Any],
    timings: Dict[str, Any],
    baseline_comparison: Dict[str, Any],
    tags: Optional[List[str]] = None,
) -> List[Dict[str, Any]]:
    """
    Compares a matched user route against the baseline shortest path between the same start/end nodes
    to extract divergent reusable `(entry_node -> exit_node)` shortcut bridges.
    """
    nodes: List[int] = matched.get("node_sequence") or []
    unmatched_gaps: List[Dict[str, Any]] = matched.get("unmatched_gaps") or []
    wrong_way = int(matched.get("wrong_way_edges_count") or 0)
    confidence = float(matched.get("match_confidence") or 0.0)
    total_dur_s = float(timings.get("total_duration_secs") or 0.0)

    if len(nodes) < 2:
        return []

    start_n, end_n = nodes[0], nodes[-1]
    try:
        baseline_nodes = astar_on_graph(G, start_n, end_n)
    except nx.NetworkXNoPath:
        baseline_nodes = []

    baseline_set = set(baseline_nodes)
    baseline_idx = {n: idx for idx, n in enumerate(baseline_nodes)}
    app_shortest_s = float(baseline_comparison.get("app_shortest_duration_s") or 0.0)
    app_shortest_km = float(baseline_comparison.get("app_shortest_distance_km") or 0.0)
    rec_km = float(timings.get("recorded_distance_km") or 0.0)
    total_saved_s = max(0.0, app_shortest_s - total_dur_s) if app_shortest_s > 0 else 0.0
    total_saved_m = max(0.0, (app_shortest_km - rec_km) * 1000.0) if app_shortest_km > 0 else 0.0

    bridges: List[Dict[str, Any]] = []

    # Locate contiguous sub-spans where recorded nodes diverge off `baseline_nodes`
    i = 0
    while i < len(nodes) - 1:
        if nodes[i] in baseline_set and nodes[i + 1] not in baseline_set:
            entry_n = nodes[i]
            j = i + 1
            while j < len(nodes) and nodes[j] not in baseline_set:
                j += 1
            if j < len(nodes):
                exit_n = nodes[j]
                sub_nodes = nodes[i:j + 1]
                # Calculate matched bridge length & road names
                valid_chain = all(sub_nodes[k + 1] in G[sub_nodes[k]] for k in range(len(sub_nodes) - 1))
                bridge_len = calc_route_distance(G, sub_nodes) if valid_chain else sum(
                    haversine_m(
                        float(G.nodes[sub_nodes[k]]["y"]), float(G.nodes[sub_nodes[k]]["x"]),
                        float(G.nodes[sub_nodes[k + 1]]["y"]), float(G.nodes[sub_nodes[k + 1]]["x"]),
                    )
                    for k in range(len(sub_nodes) - 1)
                )
                base_span_len = bridge_len
                if entry_n in baseline_idx and exit_n in baseline_idx and baseline_idx[exit_n] > baseline_idx[entry_n]:
                    base_span = baseline_nodes[baseline_idx[entry_n]:baseline_idx[exit_n] + 1]
                    base_span_len = calc_route_distance(G, base_span)

                span_saved_m = max(total_saved_m, base_span_len - bridge_len)
                # Pro-rate trip time saved or fall back to distance saving
                span_frac = min(1.0, bridge_len / max(1.0, rec_km * 1000.0))
                span_saved_s = total_saved_s * span_frac if total_saved_s > 0 else max(0.0, span_saved_m / 6.0)
                if span_saved_s >= 15.0 or span_saved_m >= 50.0 or unmatched_gaps:
                    names = []
                    for u, v in zip(sub_nodes, sub_nodes[1:]):
                        if v in G[u]:
                            _, _, rname = _edge_road_info(G, u, v)
                            if rname and (not names or names[-1] != rname):
                                names.append(rname)
                    sub_coords = [[float(G.nodes[n]["y"]), float(G.nodes[n]["x"])] for n in sub_nodes]
                    sig = hashlib.sha1(",".join(str(n) for n in sub_nodes).encode("utf-8")).hexdigest()[:10]
                    bridges.append({
                        "bridge_key": f"{entry_n}->{exit_n}:{sig}",
                        "entry_node_id": entry_n,
                        "exit_node_id": exit_n,
                        "node_sequence": sub_nodes,
                        "coords": sub_coords,
                        "road_names": names,
                        "custom_gap_coords": [g["coords"] for g in unmatched_gaps] if not valid_chain else [],
                        "has_unmapped_gap": not valid_chain or bool(unmatched_gaps),
                        "wrong_way_edges_count": wrong_way,
                        "distance_m": round(bridge_len, 1),
                        "duration_s": round(total_dur_s * span_frac, 1),
                        "saved_s": round(span_saved_s, 1),
                        "saved_m": round(span_saved_m, 1),
                        "match_confidence": confidence,
                        "tags": list(tags or []),
                    })
                i = j
                continue
        i += 1

    # Fallback: if whole corridor differed cleanly (or used unmapped gap across corridor) and beat baseline
    if not bridges and (total_saved_s >= 15.0 or total_saved_m >= 80.0 or unmatched_gaps):
        coords = matched.get("coords") or []
        if len(coords) >= 2:
            names = []
            for eb in matched.get("edge_breakdown") or []:
                rn = eb.get("road_name")
                if rn and (not names or names[-1] != rn):
                    names.append(rn)
            sig = hashlib.sha1(",".join(str(n) for n in nodes).encode("utf-8")).hexdigest()[:10]
            bridges.append({
                "bridge_key": f"{start_n}->{end_n}:{sig}",
                "entry_node_id": start_n,
                "exit_node_id": end_n,
                "node_sequence": nodes,
                "coords": coords,
                "road_names": names,
                "custom_gap_coords": [g["coords"] for g in unmatched_gaps],
                "has_unmapped_gap": bool(unmatched_gaps),
                "wrong_way_edges_count": wrong_way,
                "distance_m": round(rec_km * 1000.0, 1),
                "duration_s": round(total_dur_s, 1),
                "saved_s": round(total_saved_s, 1),
                "saved_m": round(total_saved_m, 1),
                "match_confidence": confidence,
                "tags": list(tags or []),
            })

    return bridges
