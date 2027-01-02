import sys

# The server prints status lines with symbols. When its output goes to a file or a pipe on Windows (a service, a log redirect,
# a task runner) the default text encoding cannot represent them and printing RAISES, which stopped the server from starting at
# all. Make printing never fail.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

import asyncio
import httpx
import osmnx as ox
import networkx as nx
from contextlib import asynccontextmanager
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware

import threading

from core.config import (
    SNAP_FINAL_POLYLINE, ENABLE_ROAD_VERIFY, ROAD_VERIFY_MAX_ROUNDS, MAX_SNAP_DISTANCE_M,
    ENABLE_GOOGLE_ARRIVAL, ARRIVAL_TRIGGER_M,
)
from routing.graph_manager import graph_manager
from routing.algorithms import build_two_wheeler_penalties
from routing.smart import plan_smart
from routing.arrival import arrival_snaps
from routing.snapping import FAR_PIN_M, NoRoadNearby, find_snaps, nearby_junction_snaps, plan_route, snap_to_node
from routing.edge_blacklist import edge_blacklist
from routing.traffic_sim import (
    TrafficSnapshot,
    build_congested_node_weights,
    compute_route_timing,
    resolve_peak_active,
    resolve_sim_peak_mode,
)
from routing.trace_matcher import (
    extract_shortcut_bridges,
    filter_and_summarize_trace,
    match_trace_to_graph,
)
from services.external_api import (
    search_places,
    fetch_traffic_data,
    fetch_traffic_snapshot,
    fetch_route_live_duration,
    fetch_peak_corridor_duration,
    snap_and_verify_route,
    snap_route_to_roads,
    fetch_arrival_path,
)
_REAL_FETCH_TRAFFIC_DATA = fetch_traffic_data
from database.mongo_client import connect_db, close_db
from database.models import (
    RouteSnapshotIn,
    JourneyStartPayload,
    JourneyCompletePayload,
    ReroutePayload,
    IncidentCreate,
    IncidentVerify,
    RecordedRouteStartPayload,
    RecordedRoutePointsPayload,
    RecordedRouteCompletePayload,
)
import database.operations as db


# Spatial index of every road edge. Used to snap pins to the nearest ROAD (routing/snapping.py) and by the developer
# road-quality tools. Built in a background thread after startup (about a minute); until it is ready, routes fall back
# to the old nearest-junction snapping so the server is usable immediately.
_road_index_state = {"index": None, "building": False, "error": None}


def _build_road_index():
    from routing.graph_qa import RoadIndex
    _road_index_state["building"] = True
    try:
        print("[Index] Building road index in the background...")
        _road_index_state["index"] = RoadIndex.from_graph(
            graph_manager.G, progress=lambda n: print(f"[Index]   indexed {n:,} edges...")
        )
        print(f"[Index] Road index ready: {_road_index_state['index'].size:,} sample points")
    except Exception as exc:
        _road_index_state["error"] = f"{type(exc).__name__}: {exc}"
        print(f"[Index] Road index failed: {_road_index_state['error']}")
    finally:
        _road_index_state["building"] = False


# Landmark bounds that make Dynamic planning several times faster (routing/landmarks.py). Built in the background after the
# road index; until they are ready (or if they cannot be used for a request) the plain, slower heuristic is used.
_landmark_state = {"lm": None, "building": False, "error": None}


def _build_landmarks():
    from routing.landmarks import Landmarks
    _landmark_state["building"] = True
    try:
        print("[Landmarks] Building search landmarks in the background...")
        lm = Landmarks.build(graph_manager.G, build_two_wheeler_penalties())
        _landmark_state["lm"] = lm
        print(f"[Landmarks] Ready: {len(lm.landmark_nodes)} landmarks in {lm.build_seconds:.0f}s")
    except Exception as exc:
        _landmark_state["error"] = f"{type(exc).__name__}: {exc}"
        print(f"[Landmarks] Failed (Dynamic will use the slower heuristic): {_landmark_state['error']}")
    finally:
        _landmark_state["building"] = False


def _snaps_for(lat: float, lng: float, label: str):
    """Candidate road points for a pin. Raises NoRoadNearby when no road is within MAX_SNAP_DISTANCE_M."""
    index = _road_index_state["index"]
    if index is None:
        return [snap_to_node(graph_manager.G, lat, lng)]
    snaps = find_snaps(graph_manager.G, index, lat, lng, MAX_SNAP_DISTANCE_M)
    if not snaps:
        raise NoRoadNearby(f"No road within {MAX_SNAP_DISTANCE_M:.0f} m of the {label} point. Move the pin closer to a road.")
    if snaps[0].distance_m > FAR_PIN_M:
        # Off the road: also offer nearby junctions, so a one-way segment cannot force a long detour (see nearby_junction_snaps).
        snaps = snaps + nearby_junction_snaps(graph_manager.G, index, lat, lng, snaps[0].distance_m)
    return snaps


async def _checked_route(make_plan):
    """
    Plans, checks the route's roads with Google, and plans again around any road Google does not have.
    Returns (plan, road_check):
        'passed'       every road on this very route was accepted
        'failed'       it still uses a road Google does not have (no way found round it)
        'unavailable'  Google could not be asked
        'off'          the check is disabled
    """
    plan = make_plan()
    if not ENABLE_ROAD_VERIFY:
        return plan, "off"
    for attempt in range(ROAD_VERIFY_MAX_ROUNDS):
        bad, status = await snap_and_verify_route(plan["ridden_edges"], graph_manager.G)
        if not bad:
            if any(edge_blacklist.get_edge_penalty(u, v) > 1.0 for u, v in plan["ridden_edges"]):
                return plan, "failed"          # a blocked road is the only way
            return plan, "passed" if status == "checked" else "unavailable"
        if attempt == ROAD_VERIFY_MAX_ROUNDS - 1:
            break
        try:
            plan = make_plan()
        except nx.NetworkXNoPath:
            break
    return plan, "failed"


async def _destination_snaps(from_lat, from_lng, to_lat, to_lng):
    """
    Where the trip ends. Returns (candidates, arrival):
        'nearest_road'     the road nearest the pin
        'google_approach'  no road is beside the pin, so the trip ends on the road Google approaches it from
    Raises NoRoadNearby when neither finds a road.
    """
    try:
        snaps, no_road = _snaps_for(to_lat, to_lng, "destination"), None
    except NoRoadNearby as exc:
        snaps, no_road = [], exc

    index = _road_index_state["index"]
    if ENABLE_GOOGLE_ARRIVAL and index is not None and (not snaps or snaps[0].distance_m > ARRIVAL_TRIGGER_M):
        async with httpx.AsyncClient() as client:
            google_path = await fetch_arrival_path(client, from_lat, from_lng, to_lat, to_lng)
        approach = arrival_snaps(graph_manager.G, index, google_path, (to_lat, to_lng)) if google_path else None
        if approach:
            return approach, "google_approach"

    if no_road:
        raise no_road
    return snaps, "nearest_road"


@asynccontextmanager
async def lifespan(app: FastAPI):
    graph_manager.load_graph()
    threading.Thread(target=_build_road_index, daemon=True).start()
    threading.Thread(target=_build_landmarks, daemon=True).start()
    await connect_db()
    yield
    graph_manager.G.clear()
    await close_db()


app = FastAPI(lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/")
def root():
    return {"status": "online"}


@app.get("/search")
async def search(q: str):
    return await search_places(q)


async def _resolve_traffic_bundle(client: httpx.AsyncClient, from_lat: float, from_lng: float, to_lat: float, to_lng: float):
    """
    Fetches live traffic snapshot + peak corridor estimate once per trip.
    Respects mocked `api_server.fetch_traffic_data` in automated tests without making external calls.
    """
    is_mocked = fetch_traffic_data is not _REAL_FETCH_TRAFFIC_DATA
    if is_mocked:
        duration_s, jam_coords = await fetch_traffic_data(client, from_lat, from_lng, to_lat, to_lng)
        snap = TrafficSnapshot(duration_s=duration_s, jam_coords=list(jam_coords or []))
        return snap, None, False

    snap, peak_s = await asyncio.gather(
        fetch_traffic_snapshot(client, from_lat, from_lng, to_lat, to_lng),
        fetch_peak_corridor_duration(client, from_lat, from_lng, to_lat, to_lng),
    )
    return snap, peak_s, True


def _map_congestion_nodes(snap: TrafficSnapshot, peak_active: bool):
    """
    Maps slow / jam / severe coordinates onto graph nodes using ONE batched ox.nearest_nodes call.
    Returns (congested_nodes, congested_node_weights).
    """
    tagged: list[tuple[tuple[float, float], str]] = []
    seen_level: dict[tuple[float, float], str] = {}
    rank = {"slow": 1, "jam": 2, "severe": 3}

    def ingest(coords, level):
        for lat, lng in coords or ():
            pt = (round(float(lat), 5), round(float(lng), 5))
            prev = seen_level.get(pt)
            if prev is None or rank[level] > rank[prev]:
                seen_level[pt] = level

    ingest(snap.slow_coords, "slow")
    ingest(snap.jam_coords, "jam")
    ingest(snap.severe_coords, "severe")

    if not seen_level:
        return set(), {}

    pts = sorted(seen_level.keys())
    found = ox.nearest_nodes(graph_manager.G, [lng for _, lng in pts], [lat for lat, _ in pts])
    slow_nodes, jam_nodes, severe_nodes = set(), set(), set()
    for pt, nid in zip(pts, found):
        n = int(nid)
        lvl = seen_level[pt]
        if lvl == "severe":
            severe_nodes.add(n)
        elif lvl == "jam":
            jam_nodes.add(n)
        else:
            slow_nodes.add(n)

    congested_nodes = jam_nodes | severe_nodes
    weights = build_congested_node_weights(
        slow_nodes=slow_nodes,
        jam_nodes=jam_nodes,
        severe_nodes=severe_nodes,
        peak_active=peak_active,
    )
    return congested_nodes, weights


async def _build_shortest_response(
    from_lat: float,
    from_lng: float,
    to_lat: float,
    to_lng: float,
    origins,
    destinations,
    arrival: str,
    sim_peak: str,
    snap: TrafficSnapshot,
    peak_s: float | None,
    allow_live_route_call: bool,
    incident_penalties: dict,
    congested_nodes: set,
    congested_node_weights: dict,
):
    plan, road_check = await _checked_route(
        lambda: plan_route(graph_manager.G, graph_manager, "shortest", origins, destinations)
    )
    coords = plan["coords"]
    dist_km = round(plan["distance_m"] / 1000, 2)

    if SNAP_FINAL_POLYLINE:
        coords = await snap_route_to_roads(coords)

    route_live = None
    if allow_live_route_call and snap.duration_s:
        async with httpx.AsyncClient() as client:
            route_live = await fetch_route_live_duration(client, coords, dist_km)

    timing = compute_route_timing(
        graph_manager.G,
        plan["nodes"],
        coords,
        o=plan.get("origin_obj"),
        d=plan.get("destination_obj"),
        direct_distance_m=plan["distance_m"],
        mode="shortest",
        static_duration_s=plan["duration_s"],
        snapshot=snap,
        route_live=route_live,
        google_peak_duration_s=peak_s,
        congested_nodes=congested_nodes,
        congested_node_weights=congested_node_weights,
        incident_nodes=incident_penalties,
        sim_peak=sim_peak,
    )

    google_mins = round(snap.duration_s / 60, 1) if snap.duration_s else None
    snapshot = RouteSnapshotIn(
        mode="shortest",
        strategy="direct",
        path=coords,
        distance_km=dist_km,
        google_base_duration_mins=google_mins,
        estimated_duration_mins=round(timing["duration_s"] / 60, 1),
    )
    journey_id = await db.create_journey_from_route(snapshot, from_lat, from_lng, to_lat, to_lng)

    response = {
        "status": "success",
        "path": coords,
        "distance_km": dist_km,
        "road_check": road_check,
        "arrival": arrival,
        "google_base_duration_mins": google_mins,
        "origin_snap": plan["origin_snap"],
        "destination_snap": plan["destination_snap"],
        "maneuvers": plan["maneuvers"],
        **timing,
    }
    if journey_id:
        response["journey_id"] = journey_id
    return response


async def _build_dynamic_response(
    from_lat: float,
    from_lng: float,
    to_lat: float,
    to_lng: float,
    origins,
    destinations,
    arrival: str,
    sim_peak: str,
    snap: TrafficSnapshot,
    peak_s: float | None,
    allow_live_route_call: bool,
    incident_penalties: dict,
    congested_nodes: set,
    congested_node_weights: dict,
):
    sim_mode = resolve_sim_peak_mode(sim_peak)
    peak_active_now, _ = resolve_peak_active(sim_mode)
    routing_peak_active = (sim_mode == "peak") or (
        peak_active_now and (bool(snap.duration_s) or bool(congested_nodes) or bool(congested_node_weights))
    )

    # Load verified community shortcut bridges in this corridor for smart Dynamic routing
    corridor_shortcuts = await db.get_corridor_shortcuts(from_lat, from_lng, to_lat, to_lng)
    shortcut_edge_bonus: dict[tuple[int, int], float] = {}
    for sc in corridor_shortcuts:
        seq = sc.get("node_sequence") or []
        for u, v in zip(seq, seq[1:]):
            shortcut_edge_bonus[(int(u), int(v))] = 0.72

    penalties = build_two_wheeler_penalties()
    plan_args = dict(
        penalties=penalties,
        congested_nodes=congested_nodes,
        incident_nodes=incident_penalties,
        landmarks=_landmark_state["lm"],
        congested_node_weights=congested_node_weights or None,
        peak_active=routing_peak_active,
        shortcut_edge_bonus=shortcut_edge_bonus or None,
    )
    plan, road_check = await _checked_route(
        lambda: plan_smart(graph_manager.G, graph_manager, origins, destinations, **plan_args)
    )

    ridden_pairs = {(int(u), int(v)) for u, v in zip(plan["nodes"], plan["nodes"][1:])}
    community_shortcuts_used = []
    for sc in corridor_shortcuts:
        seq = sc.get("node_sequence") or []
        sc_edges = {(int(u), int(v)) for u, v in zip(seq, seq[1:])}
        if sc_edges and (sc_edges & ridden_pairs):
            community_shortcuts_used.append({
                "id": sc.get("id"),
                "road_names": sc.get("road_names") or [],
                "sample_count": int(sc.get("sample_count", 1)),
                "avg_saved_s": float(sc.get("avg_saved_s", 0.0)),
                "avg_saved_m": float(sc.get("avg_saved_m", 0.0)),
                "coords": sc.get("coords") or [],
            })

    coords = plan["coords"]
    dist_km = round(plan["distance_m"] / 1000, 2)
    google_mins = round(snap.duration_s / 60, 1) if snap.duration_s else None

    if SNAP_FINAL_POLYLINE:
        coords = await snap_route_to_roads(coords)

    route_live = None
    if allow_live_route_call and snap.duration_s:
        async with httpx.AsyncClient() as client:
            route_live = await fetch_route_live_duration(client, coords, dist_km)

    timing = compute_route_timing(
        graph_manager.G,
        plan["nodes"],
        coords,
        o=plan.get("origin_obj"),
        d=plan.get("destination_obj"),
        direct_distance_m=plan["distance_m"],
        mode="dynamic",
        static_duration_s=plan["duration_s"],
        snapshot=snap,
        route_live=route_live,
        google_peak_duration_s=peak_s,
        congested_nodes=congested_nodes,
        congested_node_weights=congested_node_weights,
        incident_nodes=incident_penalties,
        sim_peak=sim_peak,
    )

    snapshot = RouteSnapshotIn(
        mode="dynamic",
        strategy="direct",
        path=coords,
        distance_km=dist_km,
        congested_nodes_avoided=len(congested_nodes),
        google_base_duration_mins=google_mins,
        estimated_duration_mins=round(timing["duration_s"] / 60, 1),
    )
    journey_id = await db.create_journey_from_route(snapshot, from_lat, from_lng, to_lat, to_lng)

    response = {
        "status": "success",
        "path": coords,
        "distance_km": dist_km,
        "google_base_duration_mins": google_mins,
        "congested_nodes_avoided": len(congested_nodes),
        "road_check": road_check,
        "arrival": arrival,
        "direct_distance_km": round(plan["direct_distance_m"] / 1000, 2),
        "preference_level": plan["preference_level"],
        "through_traffic": plan["through_traffic"],
        "community_shortcuts_used": community_shortcuts_used,
        "origin_snap": plan["origin_snap"],
        "destination_snap": plan["destination_snap"],
        "maneuvers": plan["maneuvers"],
        **timing,
    }
    if journey_id:
        response["journey_id"] = journey_id
    return response


# ---------------------------------------------------------------------------
# /route  — Shortest path (A*) + live traffic & peak simulation
# ---------------------------------------------------------------------------

@app.get("/route")
async def get_route(from_lat: float, from_lng: float, to_lat: float, to_lng: float, sim_peak: str = "auto"):
    try:
        origins = _snaps_for(from_lat, from_lng, "start")
        destinations, arrival = await _destination_snaps(from_lat, from_lng, to_lat, to_lng)
    except NoRoadNearby as exc:
        return {"status": "error", "message": str(exc)}

    async with httpx.AsyncClient() as client:
        snap, peak_s, allow_live_route_call = await _resolve_traffic_bundle(client, from_lat, from_lng, to_lat, to_lng)

    sim_mode = resolve_sim_peak_mode(sim_peak)
    peak_active_now, _ = resolve_peak_active(sim_mode)
    congested_nodes, congested_node_weights = _map_congestion_nodes(snap, peak_active=(sim_mode == "peak" or peak_active_now))
    incident_penalties = await db.get_active_incident_penalties()

    try:
        return await _build_shortest_response(
            from_lat, from_lng, to_lat, to_lng,
            origins, destinations, arrival, sim_mode,
            snap, peak_s, allow_live_route_call,
            incident_penalties, congested_nodes, congested_node_weights,
        )
    except nx.NetworkXNoPath:
        return {"status": "error", "message": "No shortest path found."}


# ---------------------------------------------------------------------------
# /dynamic-route  — Traffic-aware two-wheeler routing
# ---------------------------------------------------------------------------

@app.get("/dynamic-route")
async def dynamic_route(from_lat: float, from_lng: float, to_lat: float, to_lng: float, sim_peak: str = "auto"):
    try:
        origins = _snaps_for(from_lat, from_lng, "start")
        destinations, arrival = await _destination_snaps(from_lat, from_lng, to_lat, to_lng)
    except NoRoadNearby as exc:
        return {"status": "error", "message": str(exc)}

    async with httpx.AsyncClient() as client:
        snap, peak_s, allow_live_route_call = await _resolve_traffic_bundle(client, from_lat, from_lng, to_lat, to_lng)

    sim_mode = resolve_sim_peak_mode(sim_peak)
    peak_active_now, _ = resolve_peak_active(sim_mode)
    congested_nodes, congested_node_weights = _map_congestion_nodes(snap, peak_active=(sim_mode == "peak" or peak_active_now))
    incident_penalties = await db.get_active_incident_penalties()

    try:
        return await _build_dynamic_response(
            from_lat, from_lng, to_lat, to_lng,
            origins, destinations, arrival, sim_mode,
            snap, peak_s, allow_live_route_call,
            incident_penalties, congested_nodes, congested_node_weights,
        )
    except nx.NetworkXNoPath:
        return {"status": "error", "message": "No dynamic path could be found."}


# ---------------------------------------------------------------------------
# /compare-routes  — Coordinated Shortest vs Dynamic comparison
# ---------------------------------------------------------------------------

@app.get("/compare-routes")
async def compare_routes(from_lat: float, from_lng: float, to_lat: float, to_lng: float, sim_peak: str = "auto"):
    try:
        origins = _snaps_for(from_lat, from_lng, "start")
        destinations, arrival = await _destination_snaps(from_lat, from_lng, to_lat, to_lng)
    except NoRoadNearby as exc:
        return {"status": "error", "message": str(exc)}

    async with httpx.AsyncClient() as client:
        snap, peak_s, allow_live_route_call = await _resolve_traffic_bundle(client, from_lat, from_lng, to_lat, to_lng)

    sim_mode = resolve_sim_peak_mode(sim_peak)
    peak_active_now, _ = resolve_peak_active(sim_mode)
    congested_nodes, congested_node_weights = _map_congestion_nodes(snap, peak_active=(sim_mode == "peak" or peak_active_now))
    incident_penalties = await db.get_active_incident_penalties()

    shortest = dynamic = None
    try:
        shortest = await _build_shortest_response(
            from_lat, from_lng, to_lat, to_lng,
            origins, destinations, arrival, sim_mode,
            snap, peak_s, allow_live_route_call,
            incident_penalties, congested_nodes, congested_node_weights,
        )
    except nx.NetworkXNoPath:
        pass

    try:
        dynamic = await _build_dynamic_response(
            from_lat, from_lng, to_lat, to_lng,
            origins, destinations, arrival, sim_mode,
            snap, peak_s, allow_live_route_call,
            incident_penalties, congested_nodes, congested_node_weights,
        )
    except nx.NetworkXNoPath:
        pass

    if not shortest and not dynamic:
        return {"status": "error", "message": "No viable route found between these locations."}

    s_mins = max(1, round(shortest["duration_s"] / 60)) if shortest else float("inf")
    d_mins = max(1, round(dynamic["duration_s"] / 60)) if dynamic else float("inf")
    fastest_choice = "dynamic" if (dynamic and d_mins < s_mins) else "shortest"
    time_diff_mins = abs(s_mins - d_mins) if (shortest and dynamic) else 0

    s_peak = max(1, round(shortest["peak_max_duration_s"] / 60)) if shortest else float("inf")
    d_peak = max(1, round(dynamic["peak_max_duration_s"] / 60)) if dynamic else float("inf")
    peak_time_diff_mins = max(0, s_peak - d_peak) if (shortest and dynamic) else 0

    return {
        "status": "success",
        "shortest": shortest,
        "dynamic": dynamic,
        "fastest_choice": fastest_choice,
        "time_diff_mins": time_diff_mins,
        "peak_time_diff_mins": peak_time_diff_mins,
    }



# ---------------------------------------------------------------------------
# Journey lifecycle endpoints
# ---------------------------------------------------------------------------

@app.post("/journeys/{journey_id}/start")
async def journey_start(journey_id: str, payload: JourneyStartPayload):
    """
    Called when the user taps 'Start Navigation'.
    Enriches the journey with session_id and human-readable place names,
    and marks status as 'navigating'.
    """
    ok = await db.attach_session_and_places(journey_id, payload)
    if not ok:
        raise HTTPException(status_code=404, detail="Journey not found")
    return {"status": "ok"}


@app.post("/journeys/{journey_id}/complete")
async def journey_complete(journey_id: str, payload: JourneyCompletePayload):
    """
    Called on arrival at the destination.
    Saves actual trip duration and average speed.
    """
    ok = await db.complete_journey(journey_id, payload)
    if not ok:
        raise HTTPException(status_code=404, detail="Journey not found")
    return {"status": "ok"}


@app.post("/journeys/{journey_id}/reroute")
async def journey_reroute(journey_id: str, payload: ReroutePayload):
    """
    Called each time the navigation engine detects an off-route condition.
    Appends a reroute_event to the journey document.
    """
    ok = await db.log_reroute(journey_id, payload)
    if not ok:
        raise HTTPException(status_code=404, detail="Journey not found")
    return {"status": "ok"}


# ---------------------------------------------------------------------------
# Blacklist inspection & reset
# ---------------------------------------------------------------------------

@app.get("/blacklist")
def get_blacklist():
    """Returns the list of Google Maps-verified blacklisted ghost roads."""
    return {
        "status": "ok",
        "count": edge_blacklist.count(),
        "edges": edge_blacklist.records,
    }


@app.post("/blacklist/clear")
def clear_blacklist():
    """Clears the edge blacklist."""
    edge_blacklist.clear()
    return {"status": "ok", "message": "Edge blacklist cleared"}


from pydantic import BaseModel

class BlacklistEdgeRequest(BaseModel):
    u: int | None = None
    v: int | None = None
    lat: float | None = None
    lng: float | None = None
    reason: str = "manual_report"

@app.post("/blacklist/add")
def add_to_blacklist(req: BlacklistEdgeRequest):
    u, v = req.u, req.v
    if (u is None or v is None) and req.lat is not None and req.lng is not None:
        target_node = ox.nearest_nodes(graph_manager.G, req.lng, req.lat)
        neighbors = list(graph_manager.G.neighbors(target_node))
        if neighbors:
            u, v = target_node, neighbors[0]
    if u is not None and v is not None:
        edge_blacklist.mark_edge_bad(u, v, penalty=10000.0, deviation_m=999.0, reason=req.reason)
        return {"status": "ok", "message": f"Blacklisted edge {u}_{v}", "count": edge_blacklist.count()}
    return {"status": "error", "message": "Could not identify edge to blacklist"}




@app.get("/blacklist/reload")
def reload_blacklist():
    """Reloads the edge blacklist from disk."""
    edge_blacklist.load()
    return {"status": "ok", "count": edge_blacklist.count()}


# ---------------------------------------------------------------------------
# Crowd-Sourced Incident Reporting Endpoints (Google Maps style)
# ---------------------------------------------------------------------------

@app.post("/incidents")
async def report_incident(payload: IncidentCreate):
    """
    Rider reports a live incident (crash, slowdown, flooded road, construction, etc.).
    Associates the report with nearest road network nodes and stores in MongoDB with TTL.
    """
    affected_nodes = []
    try:
        if graph_manager.G is not None and len(graph_manager.G) > 0:
            target_node = ox.nearest_nodes(graph_manager.G, payload.lng, payload.lat)
            affected_nodes.append(int(target_node))
            if target_node in graph_manager.G:
                for neighbor in graph_manager.G.neighbors(target_node):
                    affected_nodes.append(int(neighbor))
    except Exception as exc:
        print(f"⚠️ Could not map incident to graph nodes: {exc}")

    result = await db.create_incident(payload, nearest_nodes=affected_nodes)
    return result


@app.get("/incidents")
async def get_active_incidents(
    min_lat: float | None = None,
    min_lng: float | None = None,
    max_lat: float | None = None,
    max_lng: float | None = None,
    lat: float | None = None,
    lng: float | None = None,
    radius_m: float | None = None,
):
    """
    Returns active, unexpired incidents for rendering on the map.
    Can filter by bounding box (viewport) or proximity radius.
    """
    incidents = await db.get_active_incidents(
        min_lat=min_lat,
        min_lng=min_lng,
        max_lat=max_lat,
        max_lng=max_lng,
        lat=lat,
        lng=lng,
        radius_m=radius_m,
    )
    return {"status": "ok", "count": len(incidents), "incidents": incidents}


@app.post("/incidents/{incident_id}/verify")
async def verify_incident_endpoint(incident_id: str, payload: IncidentVerify):
    """
    Handles 'Still here?' rider feedback (vote: 'yes' extends TTL, 'no' can resolve early).
    """
    result = await db.verify_incident(
        incident_id=incident_id,
        vote=payload.vote,
        session_id=payload.session_id,
    )
    return result


@app.get("/incidents/penalties")
async def get_incident_penalties():
    """Returns currently active routing penalties caused by incidents."""
    penalties = await db.get_active_incident_penalties()
    return {"status": "ok", "affected_nodes_count": len(penalties), "penalties": penalties}


# ---------------------------------------------------------------------------
# Crowdsourced Route Recording Endpoints ("Know a shorter route? Record")
# ---------------------------------------------------------------------------

@app.post("/recorded-routes/start")
async def start_recorded_route(payload: RecordedRouteStartPayload):
    """Creates a `recorded_routes` draft when a user begins recording a custom shorter route."""
    record_id = await db.create_recorded_route(payload)
    if not record_id:
        return {"status": "error", "message": "Database not connected — recording unavailable"}
    return {"status": "ok", "record_id": record_id}


@app.post("/recorded-routes/{record_id}/points")
async def append_recorded_route_points(record_id: str, payload: RecordedRoutePointsPayload):
    """Appends buffered GPS telemetry points idempotently using batch_seq."""
    return await db.append_recorded_points(record_id, payload.batch_seq, payload.points)


@app.post("/recorded-routes/{record_id}/complete")
async def complete_recorded_route(record_id: str, payload: RecordedRouteCompletePayload):
    """
    Finalizes a recorded ride: validates telemetry, computes moving/stopped timings,
    map-matches onto OSMnx `graph_manager.G`, extracts reusable shortcut bridges,
    and updates `recorded_routes` + `learned_shortcuts` in MongoDB.
    """
    doc = await db.get_recorded_route_doc(record_id)
    if not doc:
        raise HTTPException(status_code=404, detail="Recording session not found")

    if payload.final_points:
        seq = payload.final_batch_seq if payload.final_batch_seq is not None else 999999
        await db.append_recorded_points(record_id, seq, payload.final_points)
        doc = await db.get_recorded_route_doc(record_id) or doc

    all_points = list((doc.get("raw_trace") or {}).get("points") or [])
    summary = filter_and_summarize_trace(
        all_points,
        client_total_secs=payload.actual_duration_secs,
        client_moving_secs=payload.moving_duration_secs,
        client_stopped_secs=payload.stopped_duration_secs,
    )

    timings = {
        "total_duration_secs": summary["total_duration_secs"],
        "moving_duration_secs": summary["moving_duration_secs"],
        "stopped_duration_secs": summary["stopped_duration_secs"],
        "recorded_distance_km": payload.recorded_distance_km or summary["recorded_distance_km"],
        "avg_speed_kmh": summary["avg_speed_kmh"],
        "moving_avg_speed_kmh": summary["moving_avg_speed_kmh"],
        "max_speed_kmh": summary["max_speed_kmh"],
    }

    if not summary["valid"]:
        await db.finalize_recorded_route(
            record_id=record_id,
            status="rejected",
            timings=timings,
            matched=None,
            baseline_comparison=dict(doc.get("baseline_comparison") or {}),
            tags=list(payload.tags),
            surface_rating=payload.surface_rating,
            note=payload.note,
        )
        return {
            "status": "rejected",
            "record_id": record_id,
            "message": "Recorded ride was too short or lacked valid GPS fixes to save as a route.",
            "timings": timings,
        }

    matched = match_trace_to_graph(graph_manager.G, _road_index_state.get("index"), summary["cleaned_points"])

    baseline = dict(doc.get("baseline_comparison") or {})
    rec_km = float(timings["recorded_distance_km"] or 0.0)
    short_km = baseline.get("shortest_distance_km")
    short_s = baseline.get("shortest_duration_s")
    dyn_s = baseline.get("dynamic_duration_s")

    # Compute baseline shortest path server-side when frontend kept map clear during recording setup
    if (short_km is None or short_s is None) and doc.get("origin") and doc.get("destination"):
        try:
            o_doc, d_doc = doc["origin"], doc["destination"]
            o_snaps = _snaps_for(float(o_doc["lat"]), float(o_doc["lng"]), "start")
            d_snaps = _snaps_for(float(d_doc["lat"]), float(d_doc["lng"]), "destination")
            base_plan = plan_route(graph_manager.G, graph_manager, "shortest", o_snaps, d_snaps)
            short_km = round(base_plan["distance_m"] / 1000.0, 2)
            short_s = round(float(base_plan["duration_s"]), 1)
        except Exception:
            pass

    baseline_comparison = {
        "app_shortest_distance_km": short_km,
        "app_shortest_duration_s": short_s,
        "app_dynamic_distance_km": baseline.get("dynamic_distance_km"),
        "app_dynamic_duration_s": dyn_s,
        "distance_saved_vs_shortest_m": round((float(short_km) - rec_km) * 1000.0, 1) if short_km else None,
        "time_saved_vs_shortest_s": round(float(short_s) - timings["total_duration_secs"], 1) if short_s else None,
        "beat_app_dynamic": (timings["total_duration_secs"] < float(dyn_s)) if dyn_s else None,
    }

    await db.finalize_recorded_route(
        record_id=record_id,
        status="completed",
        timings=timings,
        matched=matched,
        baseline_comparison=baseline_comparison,
        tags=list(payload.tags),
        surface_rating=payload.surface_rating,
        note=payload.note,
    )

    # Extract divergent shortcut bridges & upsert into `learned_shortcuts`
    bridges = extract_shortcut_bridges(
        graph_manager.G,
        matched,
        timings,
        baseline_comparison,
        tags=list(payload.tags),
    )
    shortcuts_saved = []
    session_id = doc.get("session_id") or ""
    is_peak = bool((doc.get("context") or {}).get("is_peak_hour"))
    for bridge in bridges:
        saved = await db.upsert_learned_shortcut(bridge, session_id=session_id, is_peak_hour=is_peak)
        if saved:
            shortcuts_saved.append({
                "id": saved.get("id"),
                "verified": bool(saved.get("verified")),
                "road_names": saved.get("road_names") or [],
                "sample_count": int(saved.get("sample_count", 1)),
                "avg_saved_s": float(saved.get("avg_saved_s", 0.0)),
                "avg_saved_m": float(saved.get("avg_saved_m", 0.0)),
            })

    return {
        "status": "ok",
        "record_id": record_id,
        "timings": timings,
        "matched_summary": {
            "match_confidence": matched.get("match_confidence", 0.0),
            "roads_matched": len(matched.get("edge_breakdown") or []),
            "unmatched_gaps_count": len(matched.get("unmatched_gaps") or []),
            "wrong_way_edges_count": int(matched.get("wrong_way_edges_count", 0)),
        },
        "baseline_comparison": baseline_comparison,
        "shortcuts_saved": shortcuts_saved,
    }


@app.delete("/recorded-routes/{record_id}")
async def delete_recorded_route(record_id: str):
    """Discards a cancelled or aborted route recording."""
    ok = await db.discard_recorded_route(record_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Recording session not found")
    return {"status": "ok"}


@app.get("/recorded-routes/nearby")
async def get_nearby_recorded_routes(
    session_id: str | None = None,
    from_lat: float | None = None,
    from_lng: float | None = None,
    limit: int = 20,
):
    """Returns user's saved recordings and nearby verified rider shortcuts."""
    data = await db.get_recorded_routes_summary(
        session_id=session_id,
        from_lat=from_lat,
        from_lng=from_lng,
        limit=limit,
    )
    return {"status": "ok", **data}


if __name__ == "__main__":
    import uvicorn
    import sys
    reload_flag = "--no-reload" not in sys.argv
    uvicorn.run("api_server:app", host="0.0.0.0", port=8000, reload=reload_flag)