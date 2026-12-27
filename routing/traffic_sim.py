"""
Live-traffic analysis and Bengaluru peak-hour simulation engine.

Combines Google Routes API live telemetry (duration, staticDuration, speedReadingIntervals)
with OSM road-class & signal-junction modeling so:
  - Both Shortest and Dynamic routes compute real traffic-adjusted live ETAs (not free-flow guesses).
  - Peak-hour simulation ('peak' / peak-max projections) models heavy arterial & signal stalls
    while reflecting two-wheeler lane-filtering resilience on inner/tertiary roads.
  - Every route reports peak-hour ceiling ('peak_max_duration_s') and human-readable traffic status
    ('traffic_status', 'traffic_label') plus segment-level speed intervals for map rendering.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from core.config import (
    FREE_FLOW_SPEED_KMH,
    JAM_COST_MULTIPLIER,
    JAM_COST_MULTIPLIER_PEAK,
    MAIN_ROAD_TYPES,
    PEAK_HOURS_IST,
    PEAK_ROAD_CONGESTION_FACTOR,
    PEAK_SIGNAL_DELAY_S,
    SEVERE_NODE_MULTIPLIER,
    SLOW_NODE_MULTIPLIER,
)
from routing.algorithms import apply_filtering_discount, count_filterable_junctions, haversine_m
from routing.snapping import SHARP_TURN_DELAY_S, edge_class_group, turn_angle_deg

IST = timezone(timedelta(hours=5, minutes=30))
DEFAULT_SPEED_KMH = 16.3
MIN_LIVE_FACTOR = 0.85
MAX_LIVE_FACTOR = 3.2


@dataclass
class TrafficSnapshot:
    """Structured live traffic data for an origin -> destination corridor."""
    duration_s: Optional[float] = None
    static_duration_s: Optional[float] = None
    distance_m: Optional[float] = None
    poly_coords: list[list[float]] = field(default_factory=list)
    intervals: list[dict[str, Any]] = field(default_factory=list)
    slow_coords: list[list[float]] = field(default_factory=list)
    jam_coords: list[list[float]] = field(default_factory=list)
    severe_coords: list[list[float]] = field(default_factory=list)


def parse_duration_s(raw: Any) -> Optional[float]:
    """Parses Google Routes API duration strings like '1234s' or numeric values into seconds."""
    if raw is None:
        return None
    if isinstance(raw, (int, float)):
        return float(raw) if raw > 0 else None
    text = str(raw).strip().rstrip("s")
    if not text:
        return None
    try:
        val = float(text)
        return val if val > 0 else None
    except ValueError:
        return None


def resolve_sim_peak_mode(sim_peak: Optional[str]) -> str:
    """Normalizes sim_peak query parameter into 'auto' | 'peak' | 'off'."""
    val = (sim_peak or "auto").strip().lower()
    if val in ("auto", "peak", "off"):
        return val
    return "auto"


def resolve_peak_active(sim_peak: Optional[str] = "auto", now_utc: Optional[datetime] = None) -> tuple[bool, str]:
    """
    Determines whether peak-hour conditions are currently active and returns (peak_active, sim_peak_mode).
    In 'auto' mode, checks current IST time against PEAK_HOURS_IST.
    """
    mode = resolve_sim_peak_mode(sim_peak)
    if mode == "peak":
        return True, "peak"
    if mode == "off":
        return False, "off"
    now_ist = (now_utc or datetime.now(timezone.utc)).astimezone(IST)
    hour = now_ist.hour
    in_peak = any(start <= hour < end for start, end in PEAK_HOURS_IST)
    return in_peak, "auto"


def next_peak_departure_iso(now_utc: Optional[datetime] = None) -> str:
    """
    Returns an RFC 3339 UTC timestamp for an upcoming weekday 18:30 IST evening peak
    at least 15 minutes in the future (for Google Routes API departureTime forecast).
    """
    now_ist = (now_utc or datetime.now(timezone.utc)).astimezone(IST)
    candidate = now_ist.replace(hour=18, minute=30, second=0, microsecond=0)
    if candidate <= now_ist + timedelta(minutes=15):
        candidate += timedelta(days=1)
    # Advance weekend to next Monday so peak forecast reflects weekday office commute
    while candidate.weekday() >= 5:
        candidate += timedelta(days=1)
    return candidate.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _min_dist_to_coords(lat: float, lng: float, points: list[list[float]], bbox_pad_deg: float = 0.0007) -> float:
    """Fast minimum haversine distance in metres from (lat, lng) to a list of coordinates (or inf)."""
    best = float("inf")
    for p in points:
        if abs(p[0] - lat) > bbox_pad_deg or abs(p[1] - lng) > bbox_pad_deg:
            continue
        d = haversine_m(lat, lng, p[0], p[1])
        if d < best:
            best = d
    return best


def sample_heading_waypoints(path_coords: list[list[float]], max_points: int = 25, min_spacing_m: float = 200.0) -> list[dict[str, Any]]:
    """
    Samples pass-through intermediates with travel heading clear of sharp corner vertices
    so Google Routes API follows our polyline without U-turn loops.
    """
    import math
    if not path_coords or len(path_coords) < 3:
        return []
    along = [0.0]
    for a, b in zip(path_coords, path_coords[1:]):
        along.append(along[-1] + haversine_m(a[0], a[1], b[0], b[1]))
    total = along[-1]
    if total <= 0:
        return []
    count = min(max_points, int(total // min_spacing_m))
    if count <= 0:
        return []

    def point_at(dist_m: float) -> tuple[float, float]:
        if dist_m <= 0:
            return float(path_coords[0][0]), float(path_coords[0][1])
        if dist_m >= total:
            return float(path_coords[-1][0]), float(path_coords[-1][1])
        k = 0
        while k + 1 < len(along) - 1 and along[k + 1] < dist_m:
            k += 1
        span = (along[k + 1] - along[k]) or 1.0
        t = min(1.0, max(0.0, (dist_m - along[k]) / span))
        return (
            path_coords[k][0] + t * (path_coords[k + 1][0] - path_coords[k][0]),
            path_coords[k][1] + t * (path_coords[k + 1][1] - path_coords[k][1]),
        )

    def heading_deg(p1: tuple[float, float], p2: tuple[float, float]) -> int:
        dx = (p2[1] - p1[1]) * math.cos(math.radians(p1[0]))
        dy = p2[0] - p1[0]
        return int(round((math.degrees(math.atan2(dx, dy)) + 360.0) % 360.0)) % 360

    waypoints = []
    idx = 0
    for n in range(1, count + 1):
        target = (total * n) / (count + 1)
        while idx + 1 < len(along) - 1 and along[idx + 1] < target:
            idx += 1
        seg_len = (along[idx + 1] - along[idx]) or 1.0
        margin = min(25.0, seg_len / 2.0)
        pos_m = along[idx] + min(seg_len - margin, max(margin, target - along[idx]))
        lat, lng = point_at(pos_m)
        if seg_len >= 25.0:
            hdg = heading_deg(
                (float(path_coords[idx][0]), float(path_coords[idx][1])),
                (float(path_coords[idx + 1][0]), float(path_coords[idx + 1][1])),
            )
        else:
            hdg = heading_deg(point_at(pos_m - 20.0), point_at(pos_m + 20.0))
        waypoints.append({"lat": lat, "lng": lng, "heading": hdg})
    return waypoints


def build_congested_node_weights(
    slow_nodes: set[int] | None = None,
    jam_nodes: set[int] | None = None,
    severe_nodes: set[int] | None = None,
    peak_active: bool = False,
) -> dict[int, float]:
    """Builds graduated edge-node congestion multipliers (SLOW < TRAFFIC_JAM < SEVERE, raised during peak sim)."""
    weights: dict[int, float] = {}
    slow_w = SLOW_NODE_MULTIPLIER * (1.2 if peak_active else 1.0)
    jam_w = JAM_COST_MULTIPLIER_PEAK if peak_active else JAM_COST_MULTIPLIER
    sev_w = SEVERE_NODE_MULTIPLIER * (1.15 if peak_active else 1.0)

    for n in slow_nodes or ():
        weights[int(n)] = max(weights.get(int(n), 1.0), slow_w)
    for n in jam_nodes or ():
        weights[int(n)] = max(weights.get(int(n), 1.0), jam_w)
    for n in severe_nodes or ():
        weights[int(n)] = max(weights.get(int(n), 1.0), sev_w)
    return weights


def count_signal_nodes(G, nodes: list[int]) -> int:
    """Counts traffic_signals intersections along `nodes`."""
    if not nodes:
        return 0
    count = 0
    for n in nodes:
        tag = G.nodes[n].get("highway", "")
        if isinstance(tag, list):
            tag = tag[0] if tag else ""
        if str(tag).lower() == "traffic_signals":
            count += 1
    return count


def _edge_stats(G, nodes: list[int], o=None, d=None, direct_distance_m: Optional[float] = None) -> dict[str, Any]:
    """Collects per-edge road class, length, free-flow seconds, and signal/turn geometry stats."""
    segments: list[tuple[Optional[int], Optional[int], str, float, float]] = []

    def add_seg(u, v, attrs, length_m: float):
        if length_m <= 0:
            return
        hw = edge_class_group(attrs.get("highway"))
        spd = FREE_FLOW_SPEED_KMH.get(hw, DEFAULT_SPEED_KMH) / 3.6
        ff_s = length_m / spd
        segments.append((u, v, hw, length_m, ff_s))

    if not nodes:
        if o is not None and getattr(o, "edge", None) and direct_distance_m:
            u, v, key = o.edge
            add_seg(u, v, G[u][v][key], float(direct_distance_m))
    else:
        if o is not None and getattr(o, "edge", None):
            u, v, key = o.edge
            add_seg(u, v, G[u][v][key], float(o.after_m))
        for a, b in zip(nodes, nodes[1:]):
            best = min(G[a][b].values(), key=lambda e: float(e.get("length", 1.0)))
            add_seg(a, b, best, float(best.get("length", 0.0)))
        if d is not None and getattr(d, "edge", None):
            u, v, key = d.edge
            add_seg(u, v, G[u][v][key], float(d.before_m))

    ext = ([o.node_before] if (o is not None and getattr(o, "edge", None)) else []) + list(nodes) + (
        [d.node_after] if (d is not None and getattr(d, "edge", None)) else []
    )
    deduped = []
    for n in ext:
        if not deduped or deduped[-1] != n:
            deduped.append(n)
    sharp_turns = sum(1 for a, b, c in zip(deduped, deduped[1:], deduped[2:]) if turn_angle_deg(G, a, b, c) >= 60.0)
    signals = count_signal_nodes(G, deduped)
    filterable = count_filterable_junctions(G, deduped) if deduped else 0
    return {
        "segments": segments,
        "sharp_turns": sharp_turns,
        "signals": signals,
        "filterable_signals": filterable,
    }


def _project_route_intervals(
    coords: list[list[float]],
    snapshot: TrafficSnapshot,
    route_live: Optional[dict[str, Any]] = None,
    sim_peak_mode: str = "auto",
) -> tuple[list[dict[str, Any]], int, int]:
    """
    Produces simplified route traffic intervals [{speed, coords}] for map rendering
    plus counts of slow segments and jam segments along the route.
    """
    if not coords or len(coords) < 2:
        return [], 0, 0

    # If Google computed speedReadingIntervals directly on THIS exact path, use them directly!
    direct_intervals = (route_live or {}).get("intervals") or []
    direct_poly = (route_live or {}).get("poly_coords") or []
    if direct_intervals and direct_poly and len(direct_poly) >= 2:
        out = []
        slow_cnt = 0
        jam_cnt = 0
        for iv in direct_intervals:
            spd = str(iv.get("speed") or "NORMAL").upper()
            if spd == "SEVERE":
                spd = "TRAFFIC_JAM"
            if spd == "SLOW":
                slow_cnt += 1
            elif spd == "TRAFFIC_JAM":
                jam_cnt += 1
            s_i = max(0, int(iv.get("startPolylinePointIndex", 0)))
            e_i = min(len(direct_poly) - 1, int(iv.get("endPolylinePointIndex", len(direct_poly) - 1)))
            if e_i > s_i:
                out.append({"speed": spd, "coords": direct_poly[s_i:e_i + 1]})
        if out:
            return out, slow_cnt, jam_cnt

    if not snapshot.jam_coords and not snapshot.slow_coords and not snapshot.severe_coords:
        return [], 0, 0

    jam_pool = snapshot.jam_coords + snapshot.severe_coords
    slow_pool = snapshot.slow_coords
    # Test segment MIDPOINTS rather than boundary junction vertices so shared start/end junctions
    # never cause an inner-road bypass to inherit a main-arterial jam at origin/destination.
    seg_speeds: list[str] = []
    for a, b in zip(coords, coords[1:]):
        mid_lat = (a[0] + b[0]) / 2.0
        mid_lng = (a[1] + b[1]) / 2.0
        if jam_pool and _min_dist_to_coords(mid_lat, mid_lng, jam_pool) <= 45.0:
            seg_speeds.append("TRAFFIC_JAM")
        elif slow_pool and _min_dist_to_coords(mid_lat, mid_lng, slow_pool) <= 45.0:
            seg_speeds.append("SLOW")
        else:
            seg_speeds.append("NORMAL")

    runs: list[dict[str, Any]] = []
    slow_cnt = 0
    jam_cnt = 0
    start_seg = 0
    for idx in range(1, len(seg_speeds) + 1):
        if idx == len(seg_speeds) or seg_speeds[idx] != seg_speeds[start_seg]:
            spd = seg_speeds[start_seg]
            span_coords = coords[start_seg:idx + 1]
            span_m = sum(haversine_m(p[0], p[1], q[0], q[1]) for p, q in zip(span_coords, span_coords[1:]))
            if len(span_coords) >= 2 and span_m >= 50.0:
                if spd == "SLOW":
                    slow_cnt += 1
                elif spd == "TRAFFIC_JAM":
                    jam_cnt += 1
                runs.append({"speed": spd, "coords": span_coords})
            start_seg = idx

    # Suppress all-NORMAL noise when only corridor telemetry exists without segments
    if slow_cnt == 0 and jam_cnt == 0:
        return [], 0, 0
    return runs, slow_cnt, jam_cnt


def compute_route_timing(
    G,
    nodes: list[int],
    coords: list[list[float]],
    o=None,
    d=None,
    direct_distance_m: Optional[float] = None,
    mode: str = "shortest",
    static_duration_s: float = 0.0,
    snapshot: Optional[TrafficSnapshot] = None,
    route_live: Optional[dict[str, Any]] = None,
    google_peak_duration_s: Optional[float] = None,
    congested_nodes: Optional[set[int]] = None,
    congested_node_weights: Optional[dict[int, float]] = None,
    incident_nodes: Optional[dict[int, float]] = None,
    sim_peak: Optional[str] = "auto",
    now_utc: Optional[datetime] = None,
) -> dict[str, Any]:
    """
    Computes live traffic duration, peak-hour ceiling ('peak_max_duration_s'),
    traffic severity status ('clear'|'moderate'|'heavy'|'severe'), and route traffic intervals.
    """
    peak_active, sim_peak_mode = resolve_peak_active(sim_peak, now_utc=now_utc)
    snap = snapshot or TrafficSnapshot()
    stats = _edge_stats(G, nodes, o=o, d=d, direct_distance_m=direct_distance_m)
    segments = stats["segments"]

    static_s = float(static_duration_s) if static_duration_s > 0 else (
        sum(s[4] for s in segments) + stats["sharp_turns"] * SHARP_TURN_DELAY_S
    )
    static_s = max(30.0, round(static_s, 1))

    # Project Google traffic speed intervals onto our route polyline
    intervals, slow_cnt, jam_cnt = _project_route_intervals(coords, snap, route_live=route_live, sim_peak_mode=sim_peak_mode)

    total_len = sum(s[3] for s in segments) or 1.0
    main_len = sum(s[3] for s in segments if s[2] in MAIN_ROAD_TYPES)
    main_share = main_len / total_len
    congested_nodes = congested_nodes or set()
    congested_node_weights = congested_node_weights or {}
    incident_nodes = incident_nodes or {}

    # 1. Analytical peak-hour model (always computed for peak_max_duration_s AND used directly when sim_peak=='peak')
    peak_edge_s = 0.0
    for u, v, hw, _, ff_s in segments:
        factor = PEAK_ROAD_CONGESTION_FACTOR.get(hw, 1.12)
        # Active crowd-reported incidents or Google jams add extra localized delay even on peak projection
        node_mult = 1.0
        for nid in (u, v):
            if nid is None:
                continue
            w = congested_node_weights.get(nid, JAM_COST_MULTIPLIER if nid in congested_nodes else 1.0)
            node_mult = max(node_mult, w)
            node_mult = max(node_mult, float(incident_nodes.get(nid, 1.0)))
        if node_mult > 1.0:
            # Cap per-segment peak multiplier contribution cleanly so one node doesn't explode ETA unnaturally
            factor *= min(1.85, 1.0 + 0.35 * (node_mult - 1.0))
        peak_edge_s += ff_s * factor

    # Signal queues scale heavily on arterial routes in peak hours; two-wheelers filter partially at multi-lane signals
    signals = stats["signals"]
    raw_signal_delay = signals * PEAK_SIGNAL_DELAY_S
    if mode == "dynamic":
        signal_delay_s = apply_filtering_discount(raw_signal_delay, stats["filterable_signals"]) * 0.72
    else:
        signal_delay_s = apply_filtering_discount(raw_signal_delay, stats["filterable_signals"])

    # If the graph carries no explicit highway='traffic_signals' nodes on a synthetic/coarse stretch,
    # estimate typical main-road intersection delay proportionally to arterial km (approx 1.4 signals/km).
    if signals == 0 and main_len > 250.0:
        est_signals = (main_len / 1000.0) * 1.5
        signal_delay_s += est_signals * PEAK_SIGNAL_DELAY_S * (0.65 if mode == "dynamic" else 1.0)

    analytical_peak_s = peak_edge_s + stats["sharp_turns"] * (SHARP_TURN_DELAY_S * 1.4) + signal_delay_s

    # Factor in Google's real peak forecast when available for main/direct routes (or baseline comparison)
    if google_peak_duration_s and google_peak_duration_s > 0:
        if mode == "shortest":
            analytical_peak_s = max(analytical_peak_s, float(google_peak_duration_s))
        else:
            # Dynamic only scales partially with Google's main-road peak if it stays mainly off arterials
            analytical_peak_s = max(
                analytical_peak_s,
                float(google_peak_duration_s) * (0.65 + 0.35 * main_share),
            )

    # 2. Live traffic duration right now
    has_corridor_live = snap.duration_s is not None and snap.duration_s > 0
    has_route_live = bool(route_live and (route_live.get("duration_s") or 0) > 0)

    corridor_live_factor = 1.0
    if has_corridor_live and snap.static_duration_s and snap.static_duration_s > 0:
        corridor_live_factor = min(MAX_LIVE_FACTOR, max(MIN_LIVE_FACTOR, snap.duration_s / snap.static_duration_s))
    elif has_corridor_live and static_s > 0:
        corridor_live_factor = min(MAX_LIVE_FACTOR, max(MIN_LIVE_FACTOR, snap.duration_s / static_s))

    if sim_peak_mode == "peak":
        # User explicitly enabled Peak Hour Simulation: model full peak-hour speed & congestion directly
        duration_s = round(max(static_s, analytical_peak_s), 1)
        time_source = "peak_sim"
        peak_max_s = round(max(duration_s * 1.15, analytical_peak_s * 1.15), 1)
    elif has_route_live:
        duration_s = round(float(route_live["duration_s"]), 1)
        # Keep Google's staticDuration if available, otherwise our graph static_s
        if (route_live.get("static_duration_s") or 0) > 0:
            static_s = round(float(route_live["static_duration_s"]), 1)
        time_source = "live"
        # Worst-case peak ceiling is never below current live duration (and widens for arterial-heavy Shortest)
        worst_buffer = 1.25 if mode == "shortest" else 1.10
        peak_max_s = round(max(duration_s * (1.12 if main_share > 0.35 else 1.04), analytical_peak_s, duration_s if not peak_active else duration_s * worst_buffer), 1)
    elif has_corridor_live:
        # Derive live segment duration from Google's live corridor factor & jam/slow node hits
        live_edge_s = 0.0
        for u, v, hw, _, ff_s in segments:
            on_jam = any((nid in congested_nodes) or (nid in congested_node_weights) for nid in (u, v) if nid is not None)
            inc = max(
                float(incident_nodes.get(u, 1.0)) if u is not None else 1.0,
                float(incident_nodes.get(v, 1.0)) if v is not None else 1.0,
            )
            if mode == "dynamic" and not on_jam and hw not in MAIN_ROAD_TYPES:
                # Clear inner-road segments do not inherit the main arterial's live traffic jam
                edge_factor = min(corridor_live_factor, 1.12)
            elif on_jam:
                edge_factor = max(corridor_live_factor, 1.45)
            else:
                edge_factor = corridor_live_factor if (hw in MAIN_ROAD_TYPES or mode == "shortest") else min(corridor_live_factor, 1.20)
            if inc > 1.0:
                edge_factor *= min(1.8, 1.0 + 0.3 * (inc - 1.0))
            live_edge_s += ff_s * edge_factor

        turn_factor = 1.15 if corridor_live_factor > 1.2 else 1.0
        computed_live = live_edge_s + stats["sharp_turns"] * SHARP_TURN_DELAY_S * turn_factor
        if mode == "shortest":
            # Align Shortest closely with Google's live baseline corridor when corridor distance matches
            computed_live = max(computed_live, float(snap.duration_s) * 0.92 if snap.distance_m and abs(total_len - snap.distance_m) <= 0.15 * total_len + 150 else computed_live)
        duration_s = round(max(30.0, computed_live), 1)
        time_source = "live"
        peak_max_s = round(max(duration_s, analytical_peak_s), 1)
    else:
        # Offline / unit tests without Google traffic mock -> preserve static free-flow duration_s cleanly
        duration_s = round(static_s, 1)
        time_source = "estimate"
        peak_max_s = round(max(duration_s, analytical_peak_s), 1)

    # Ensure peak_max_duration_s is always >= duration_s
    peak_max_s = round(max(duration_s, peak_max_s), 1)

    # 3. Determine traffic severity status & readable label
    live_ratio = duration_s / max(static_s, 1.0)
    peak_ratio = peak_max_s / max(static_s, 1.0)
    effective_ratio = max(live_ratio, peak_ratio * 0.88 if (sim_peak_mode == "peak" or mode == "shortest") else live_ratio)
    incident_hits = sum(1 for u, v, *_ in segments if (u in incident_nodes) or (v in incident_nodes))

    if incident_hits > 0 or jam_cnt >= 2 or effective_ratio >= 1.85:
        traffic_status = "severe"
    elif jam_cnt >= 1 or effective_ratio >= 1.48 or (sim_peak_mode == "peak" and mode == "shortest" and main_share >= 0.35):
        traffic_status = "heavy"
    elif slow_cnt >= 1 or effective_ratio >= 1.20:
        traffic_status = "moderate"
    else:
        traffic_status = "clear"

    # Build concise, informative status summary
    avoided_cnt = len(congested_nodes) if mode == "dynamic" and jam_cnt == 0 else 0
    if mode == "dynamic" and avoided_cnt > 0 and traffic_status in ("clear", "moderate"):
        traffic_label = f"Bypassing {avoided_cnt} jam point{'s' if avoided_cnt != 1 else ''} · Inner roads"
    elif traffic_status == "severe":
        traffic_label = f"Traffic very bad · {jam_cnt} jam{'s' if jam_cnt != 1 else ''} ahead" if jam_cnt else "Traffic very bad · Heavy arterial delays"
    elif traffic_status == "heavy":
        if mode == "shortest" and sim_peak_mode != "peak" and live_ratio < 1.35:
            traffic_label = "Traffic bad in peak · Main road queues"
        else:
            traffic_label = f"Traffic bad · {jam_cnt} jam{'s' if jam_cnt != 1 else ''}" if jam_cnt else "Traffic bad · Slow main road"
    elif traffic_status == "moderate":
        traffic_label = "Moderate traffic · Some slowdowns"
    else:
        traffic_label = "Smooth 2W route" if mode == "dynamic" else "Traffic clear"

    return {
        "duration_s": duration_s,
        "static_duration_s": static_s,
        "peak_max_duration_s": peak_max_s,
        "time_source": time_source,
        "traffic_status": traffic_status,
        "traffic_label": traffic_label,
        "peak_active": peak_active,
        "sim_peak_mode": sim_peak_mode,
        "slow_segments_count": slow_cnt,
        "jams_count": jam_cnt,
        "signals_count": signals,
        "traffic_intervals": intervals,
    }
