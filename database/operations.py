"""
All MongoDB read/write operations for BLRNav.

Unified 'journeys' collection schema
─────────────────────────────────────
{
  _id:           ObjectId
  session_id:    str | null         ← filled when nav starts
  status:        planned | navigating | completed | cancelled | rerouted

  origin:        { name, address, lat, lng }
  destination:   { name, address, lat, lng }

  route: {                          ← snapshot captured at computation time
    mode:                    str
    strategy:                str
    path:                    [[lat,lng], ...]   ← full polyline
    waypoints_count:         int
    distance_km:             float
    congested_nodes_avoided: int
    google_base_duration_mins: float | null
    estimated_duration_mins:   float | null
    computed_at:             datetime
  }

  journey: {                        ← filled progressively during navigation
    started_at:             datetime | null
    completed_at:           datetime | null
    actual_duration_secs:   int  | null
    actual_avg_speed_kmh:   float | null
    reroute_count:          int
  }

  reroute_events: [                 ← appended on each off-route event
    { position: {lat, lng}, distance_off_route_m, time_since_start_secs, occurred_at }
  ]

  context: {
    time_of_day_hour:  int
    day_of_week:       str
    is_peak_hour:      bool
  }

  created_at:  datetime
  updated_at:  datetime
}

'route_decisions' collection schema (learning layer)
──────────────────────────────────────────────────────
{
  _id:         ObjectId
  hour_bucket: int
  grid_lat:    int
  grid_lng:    int
  strategy:    str
  recorded_at: datetime
}
"""
from datetime import datetime, timezone, timedelta
from typing import Optional, List, Dict, Any
from bson import ObjectId
from database.mongo_client import get_col, is_connected
from database.models import (
    RouteSnapshotIn,
    JourneyStartPayload,
    JourneyCompletePayload,
    ReroutePayload,
    IncidentCreate,
    IncidentVerify,
    RecordedPointIn,
    RecordedRouteStartPayload,
)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _now() -> datetime:
    return datetime.now(timezone.utc)


def _context(dt: datetime) -> dict:
    weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday",
                "Friday", "Saturday", "Sunday"]
    hour = dt.hour
    return {
        "time_of_day_hour": hour,
        "day_of_week": weekdays[dt.weekday()],
        "is_peak_hour": hour in (7, 8, 9, 17, 18, 19, 20),
    }


# ---------------------------------------------------------------------------
# journeys — create (auto-called on every route computation)
# ---------------------------------------------------------------------------

async def create_journey_from_route(
    snapshot: RouteSnapshotIn,
    from_lat: float,
    from_lng: float,
    to_lat: float,
    to_lng: float,
) -> Optional[str]:
    """
    Inserts a new journey document the moment a route is computed.
    The route snapshot (including the full polyline) is embedded immediately.
    Place names and session_id are filled later when the user starts navigating.

    Returns the journey_id string, or None if MongoDB is unavailable.
    """
    if not is_connected():
        return None

    now = _now()
    doc = {
        # ── Identity ─────────────────────────────────────────────────────
        "session_id": None,         # filled by /journeys/{id}/start
        "status": "planned",

        # ── Places ───────────────────────────────────────────────────────
        "origin": {
            "name": None,           # filled by /journeys/{id}/start
            "address": None,
            "lat": from_lat,
            "lng": from_lng,
        },
        "destination": {
            "name": None,
            "address": None,
            "lat": to_lat,
            "lng": to_lng,
        },

        # ── Route Snapshot ───────────────────────────────────────────────
        "route": {
            "mode": snapshot.mode,
            "strategy": snapshot.strategy,
            "path": snapshot.path,              # [[lat, lng], ...] full polyline
            "waypoints_count": len(snapshot.path),
            "distance_km": snapshot.distance_km,
            "congested_nodes_avoided": snapshot.congested_nodes_avoided,
            "google_base_duration_mins": snapshot.google_base_duration_mins,
            "estimated_duration_mins": snapshot.estimated_duration_mins,
            "computed_at": now,
        },

        # ── Journey Metrics ──────────────────────────────────────────────
        "journey": {
            "started_at": None,
            "completed_at": None,
            "actual_duration_secs": None,
            "actual_avg_speed_kmh": None,
            "reroute_count": 0,
        },

        # ── Reroute Events (grows as user deviates) ──────────────────────
        "reroute_events": [],

        # ── Time Context ─────────────────────────────────────────────────
        "context": _context(now),
        "created_at": now,
        "updated_at": now,
    }

    col = get_col("journeys")
    result = await col.insert_one(doc)
    return str(result.inserted_id)


# ---------------------------------------------------------------------------
# journeys — enrich (user taps "Start Navigation")
# ---------------------------------------------------------------------------

async def attach_session_and_places(
    journey_id: str,
    data: JourneyStartPayload,
) -> bool:
    """
    Fills in session_id, place names, and marks the journey as navigating.
    Called the moment the user taps "Start Navigation".
    """
    if not is_connected():
        return False

    now = _now()
    col = get_col("journeys")
    result = await col.update_one(
        {"_id": ObjectId(journey_id)},
        {
            "$set": {
                "session_id": data.session_id,
                "status": "navigating",
                "origin.name": data.origin.name,
                "origin.address": data.origin.address,
                "destination.name": data.destination.name,
                "destination.address": data.destination.address,
                "journey.started_at": now,
                "updated_at": now,
            }
        },
    )
    return result.modified_count > 0


# ---------------------------------------------------------------------------
# journeys — complete (user arrives at destination)
# ---------------------------------------------------------------------------

async def complete_journey(
    journey_id: str,
    data: JourneyCompletePayload,
) -> bool:
    if not is_connected():
        return False

    now = _now()
    col = get_col("journeys")
    result = await col.update_one(
        {"_id": ObjectId(journey_id)},
        {
            "$set": {
                "status": "completed",
                "journey.completed_at": now,
                "journey.actual_duration_secs": data.actual_duration_secs,
                "journey.actual_avg_speed_kmh": round(data.actual_avg_speed_kmh, 2),
                "updated_at": now,
            }
        },
    )
    return result.modified_count > 0


# ---------------------------------------------------------------------------
# journeys — reroute (off-route detected during navigation)
# ---------------------------------------------------------------------------

async def log_reroute(
    journey_id: str,
    data: ReroutePayload,
) -> bool:
    if not is_connected():
        return False

    now = _now()
    event = {
        "position": {"lat": data.lat, "lng": data.lng},
        "distance_off_route_m": data.distance_off_route_m,
        "time_since_start_secs": data.time_since_start_secs,
        "occurred_at": now,
    }
    col = get_col("journeys")
    result = await col.update_one(
        {"_id": ObjectId(journey_id)},
        {
            "$push": {"reroute_events": event},
            "$inc": {"journey.reroute_count": 1},
            "$set": {"status": "rerouted", "updated_at": now},
        },
    )
    return result.modified_count > 0


# ---------------------------------------------------------------------------
# route_decisions — learning layer (async MongoDB replacement for SQLite)
# ---------------------------------------------------------------------------

async def log_route_decision_mongo(
    hour_bucket: int,
    grid_lat: int,
    grid_lng: int,
    strategy: str,
) -> None:
    """Async equivalent of learning_layer.log_route_decision()."""
    if not is_connected():
        return
    col = get_col("route_decisions")
    await col.insert_one({
        "hour_bucket": hour_bucket,
        "grid_lat": grid_lat,
        "grid_lng": grid_lng,
        "strategy": strategy,
        "recorded_at": _now(),
    })


async def get_strategy_rates_mongo(
    hour_bucket: int,
    grid_lat: int,
    grid_lng: int,
) -> dict[str, int]:
    """
    Returns { strategy: count } for the given context bucket.
    Async equivalent of learning_layer.strategy_win_rates().
    """
    if not is_connected():
        return {}
    col = get_col("route_decisions")
    pipeline = [
        {"$match": {
            "hour_bucket": hour_bucket,
            "grid_lat": grid_lat,
            "grid_lng": grid_lng,
        }},
        {"$group": {"_id": "$strategy", "count": {"$sum": 1}}},
    ]
    results: dict[str, int] = {}
    async for doc in col.aggregate(pipeline):
        results[doc["_id"]] = doc["count"]
    return results


# ---------------------------------------------------------------------------
# incidents — Crowd-sourced Google Maps-style incident reporting
# ---------------------------------------------------------------------------

INCIDENT_TTLS_MINUTES: Dict[str, int] = {
    "crash": 45,
    "slowdown": 25,
    "flooded": 240,       # 4 hours
    "construction": 1440, # 24 hours
    "lane_closure": 480,  # 8 hours
    "hazard": 90,         # Object on road - 1.5 hours
    "visibility": 120,    # Low visibility - 2 hours
}

INCIDENT_LABELS: Dict[str, str] = {
    "crash": "Crash",
    "slowdown": "Slowdown",
    "construction": "Construction",
    "lane_closure": "Lane closure",
    "hazard": "Object on road",
    "flooded": "Flooded road",
    "visibility": "Low visibility",
}

INCIDENT_PENALTIES: Dict[str, float] = {
    "flooded": 50.0,      # Two-wheelers must avoid flooded roads
    "crash": 15.0,        # Severe bottleneck
    "slowdown": 4.0,      # Congested
    "lane_closure": 2.5,  # Narrow bottleneck
    "construction": 2.0,  # Slow movement
    "hazard": 2.0,        # Object on road
    "visibility": 1.2,    # Low visibility
}


async def create_incident(data: IncidentCreate, nearest_nodes: Optional[List[int]] = None) -> Dict[str, Any]:
    """Saves a new incident report with calculated TTL."""
    if not is_connected():
        return {"status": "error", "message": "Database not connected"}

    now = _now()
    incident_type = data.type.lower()
    ttl_minutes = INCIDENT_TTLS_MINUTES.get(incident_type, 60)
    expires_at = now + timedelta(minutes=ttl_minutes)

    doc = {
        "type": incident_type,
        "title": INCIDENT_LABELS.get(incident_type, incident_type.capitalize()),
        "location": {
            "type": "Point",
            "coordinates": [data.lng, data.lat],  # GeoJSON [longitude, latitude]
        },
        "lat": data.lat,
        "lng": data.lng,
        "heading": data.heading,
        "road_name": data.road_name,
        "reported_by": data.session_id,
        "created_at": now,
        "expires_at": expires_at,
        "status": "active",
        "upvotes": 1,
        "downvotes": 0,
        "affected_nodes": nearest_nodes or [],
    }

    col = get_col("incidents")
    result = await col.insert_one(doc)
    doc["id"] = str(result.inserted_id)
    doc.pop("_id", None)
    return {"status": "ok", "incident": doc}


async def get_active_incidents(
    min_lat: Optional[float] = None,
    min_lng: Optional[float] = None,
    max_lat: Optional[float] = None,
    max_lng: Optional[float] = None,
    lat: Optional[float] = None,
    lng: Optional[float] = None,
    radius_m: Optional[float] = None,
) -> List[Dict[str, Any]]:
    """Returns active, unexpired incidents within bounding box or near coordinate."""
    if not is_connected():
        return []

    now = _now()
    query: Dict[str, Any] = {
        "status": "active",
        "expires_at": {"$gt": now},
    }

    # Proximity query using $nearSphere
    if lat is not None and lng is not None and radius_m is not None:
        query["location"] = {
            "$nearSphere": {
                "$geometry": {
                    "type": "Point",
                    "coordinates": [lng, lat],
                },
                "$maxDistance": radius_m,
            }
        }
    # Bounding box query
    elif min_lat is not None and min_lng is not None and max_lat is not None and max_lng is not None:
        query["location"] = {
            "$geoWithin": {
                "$box": [
                    [min_lng, min_lat],
                    [max_lng, max_lat],
                ]
            }
        }

    col = get_col("incidents")
    incidents = []
    async for doc in col.find(query).limit(100):
        doc["id"] = str(doc["_id"])
        doc.pop("_id", None)
        incidents.append(doc)
    return incidents


async def verify_incident(incident_id: str, vote: str, session_id: Optional[str] = None) -> Dict[str, Any]:
    """Records a 'Still here?' vote (yes/no) and updates TTL or resolves incident."""
    if not is_connected():
        return {"status": "error", "message": "Database not connected"}

    try:
        oid = ObjectId(incident_id)
    except Exception:
        return {"status": "error", "message": "Invalid incident ID"}

    col = get_col("incidents")
    incident = await col.find_one({"_id": oid})
    if not incident:
        return {"status": "error", "message": "Incident not found"}

    now = _now()
    if vote.lower() == "yes":
        # Extend TTL by 50% of original default TTL
        orig_ttl = INCIDENT_TTLS_MINUTES.get(incident.get("type", ""), 45)
        extension = timedelta(minutes=int(orig_ttl * 0.5))
        curr_exp = incident.get("expires_at", now)
        if hasattr(curr_exp, "tzinfo") and curr_exp.tzinfo is None:
            curr_exp = curr_exp.replace(tzinfo=timezone.utc)
        new_expires_at = max(curr_exp, now) + extension
        await col.update_one(
            {"_id": oid},
            {
                "$inc": {"upvotes": 1},
                "$set": {"expires_at": new_expires_at, "updated_at": now},
            },
        )
        return {"status": "ok", "message": "Incident verified; lifespan extended"}
    elif vote.lower() == "no":
        downvotes = incident.get("downvotes", 0) + 1
        upvotes = incident.get("upvotes", 1)
        # If downvotes exceed upvotes, mark as resolved immediately
        if downvotes > upvotes:
            await col.update_one(
                {"_id": oid},
                {"$inc": {"downvotes": 1}, "$set": {"status": "resolved", "updated_at": now}},
            )
            return {"status": "ok", "message": "Incident marked as cleared"}
        else:
            await col.update_one(
                {"_id": oid},
                {"$inc": {"downvotes": 1}, "$set": {"updated_at": now}},
            )
            return {"status": "ok", "message": "Downvote recorded"}

    return {"status": "error", "message": "Invalid vote value"}


async def get_active_incident_penalties() -> Dict[int, float]:
    """
    Returns a dict mapping { node_id: penalty_multiplier } for all currently active incidents.
    Used by the routing engine to avoid reported hazards and slowdowns.
    """
    if not is_connected():
        return {}

    now = _now()
    col = get_col("incidents")
    penalties: Dict[int, float] = {}

    query = {"status": "active", "expires_at": {"$gt": now}}
    async for doc in col.find(query, {"affected_nodes": 1, "type": 1}):
        incident_type = doc.get("type", "")
        penalty_mult = INCIDENT_PENALTIES.get(incident_type, 2.0)
        for node in doc.get("affected_nodes", []):
            penalties[node] = max(penalties.get(node, 1.0), penalty_mult)

    return penalties


# ---------------------------------------------------------------------------
# recorded_routes & learned_shortcuts — Crowdsourced shorter route storage
# ---------------------------------------------------------------------------

def _ist_context(dt: datetime) -> dict:
    """Computes Bengaluru IST hour/weekday/peak context for a timestamp."""
    ist_dt = dt.astimezone(timezone(timedelta(hours=5, minutes=30)))
    weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
    hour = ist_dt.hour
    return {
        "time_of_day_hour": hour,
        "day_of_week": weekdays[ist_dt.weekday()],
        "is_peak_hour": (8 <= hour < 11) or (17 <= hour < 21),
    }


async def create_recorded_route(data: RecordedRouteStartPayload) -> Optional[str]:
    """Creates a new `recorded_routes` document when the user taps Start Recording."""
    if not is_connected():
        return None

    now = _now()
    ctx = _ist_context(now)
    ctx["sim_peak_mode"] = data.sim_peak_mode
    ctx["tags"] = []
    ctx["surface_rating"] = None
    ctx["note"] = None

    baseline = data.baseline.model_dump() if data.baseline else {}
    doc = {
        "session_id": data.session_id,
        "status": "recording",
        "vehicle_type": "two_wheeler",
        "origin": {
            "name": data.origin.name,
            "address": data.origin.address,
            "lat": data.origin.lat,
            "lng": data.origin.lng,
            "point": {"type": "Point", "coordinates": [data.origin.lng, data.origin.lat]},
        },
        "destination": {
            "name": data.destination.name,
            "address": data.destination.address,
            "lat": data.destination.lat,
            "lng": data.destination.lng,
            "point": {"type": "Point", "coordinates": [data.destination.lng, data.destination.lat]},
        },
        "raw_trace": {
            "points": [],
            "point_count": 0,
            "batch_seqs": [],
        },
        "timings": {
            "started_at": now,
            "completed_at": None,
            "total_duration_secs": None,
            "moving_duration_secs": None,
            "stopped_duration_secs": None,
            "recorded_distance_km": None,
            "avg_speed_kmh": None,
            "moving_avg_speed_kmh": None,
            "max_speed_kmh": None,
        },
        "context": ctx,
        "baseline_comparison": baseline,
        "matched": None,
        "created_at": now,
        "updated_at": now,
    }
    col = get_col("recorded_routes")
    result = await col.insert_one(doc)
    return str(result.inserted_id)


async def append_recorded_points(
    record_id: str,
    batch_seq: int,
    points: List[RecordedPointIn],
) -> Dict[str, Any]:
    """Appends a GPS telemetry batch idempotently using `batch_seq` deduplication."""
    if not is_connected():
        return {"status": "error", "message": "Database not connected"}
    try:
        oid = ObjectId(record_id)
    except Exception:
        return {"status": "error", "message": "Invalid record ID"}

    col = get_col("recorded_routes")
    existing = await col.find_one({"_id": oid}, {"raw_trace.batch_seqs": 1, "raw_trace.point_count": 1})
    if not existing:
        return {"status": "error", "message": "Recording session not found"}

    seen_seqs = existing.get("raw_trace", {}).get("batch_seqs", [])
    if batch_seq in seen_seqs:
        return {"status": "ok", "deduplicated": True, "point_count": existing.get("raw_trace", {}).get("point_count", 0)}

    serialized = [p.model_dump() for p in points]
    now = _now()
    if serialized:
        await col.update_one(
            {"_id": oid},
            {
                "$push": {"raw_trace.points": {"$each": serialized}, "raw_trace.batch_seqs": batch_seq},
                "$inc": {"raw_trace.point_count": len(serialized)},
                "$set": {"updated_at": now},
            },
        )
    else:
        await col.update_one(
            {"_id": oid},
            {"$addToSet": {"raw_trace.batch_seqs": batch_seq}, "$set": {"updated_at": now}},
        )
    return {
        "status": "ok",
        "deduplicated": False,
        "point_count": existing.get("raw_trace", {}).get("point_count", 0) + len(serialized),
    }


async def get_recorded_route_doc(record_id: str) -> Optional[Dict[str, Any]]:
    if not is_connected():
        return None
    try:
        oid = ObjectId(record_id)
    except Exception:
        return None
    return await get_col("recorded_routes").find_one({"_id": oid})


async def finalize_recorded_route(
    record_id: str,
    status: str,
    timings: Dict[str, Any],
    matched: Optional[Dict[str, Any]],
    baseline_comparison: Dict[str, Any],
    tags: List[str],
    surface_rating: Optional[str],
    note: Optional[str],
) -> bool:
    if not is_connected():
        return False
    try:
        oid = ObjectId(record_id)
    except Exception:
        return False

    now = _now()
    col = get_col("recorded_routes")
    result = await col.update_one(
        {"_id": oid},
        {
            "$set": {
                "status": status,
                "timings.completed_at": now,
                **{f"timings.{k}": v for k, v in timings.items()},
                "matched": matched,
                "baseline_comparison": baseline_comparison,
                "context.tags": tags,
                "context.surface_rating": surface_rating,
                "context.note": note,
                "updated_at": now,
            }
        },
    )
    return result.matched_count > 0


async def discard_recorded_route(record_id: str) -> bool:
    if not is_connected():
        return False
    try:
        oid = ObjectId(record_id)
    except Exception:
        return False
    result = await get_col("recorded_routes").update_one(
        {"_id": oid},
        {"$set": {"status": "discarded", "updated_at": _now()}},
    )
    return result.matched_count > 0


async def upsert_learned_shortcut(
    bridge: Dict[str, Any],
    session_id: str,
    is_peak_hour: bool,
) -> Optional[Dict[str, Any]]:
    """
    Upserts a reusable shortcut bridge `(entry -> exit)` into `learned_shortcuts`.
    Verifies immediately for clean legal in-graph bridges saving meaningful time/distance,
    and promotes unmapped GPS gaps once verified by >= 2 distinct sessions.
    """
    if not is_connected():
        return None

    col = get_col("learned_shortcuts")
    now = _now()
    bridge_key = bridge["bridge_key"]
    existing = await col.find_one({"bridge_key": bridge_key})

    coords = bridge["coords"]  # [[lat, lng], ...]
    geojson_coords = [[float(lng), float(lat)] for lat, lng in coords]
    entry_lat, entry_lng = float(coords[0][0]), float(coords[0][1])
    exit_lat, exit_lng = float(coords[-1][0]), float(coords[-1][1])
    dur_s = float(bridge.get("duration_s") or 0.0)
    saved_s = float(bridge.get("saved_s") or 0.0)
    saved_m = float(bridge.get("saved_m") or 0.0)

    if not existing:
        sessions = [session_id] if session_id else []
        in_graph_ok = (
            not bridge.get("has_unmapped_gap")
            and bridge.get("wrong_way_edges_count", 0) == 0
            and float(bridge.get("match_confidence", 0.0)) >= 0.65
            and (saved_s >= 15.0 or saved_m >= 80.0)
        )
        verified = in_graph_ok or (len(sessions) >= 2 and bridge.get("wrong_way_edges_count", 0) == 0)
        doc = {
            "bridge_key": bridge_key,
            "entry_node_id": bridge.get("entry_node_id"),
            "exit_node_id": bridge.get("exit_node_id"),
            "entry_point": {"type": "Point", "coordinates": [entry_lng, entry_lat]},
            "exit_point": {"type": "Point", "coordinates": [exit_lng, exit_lat]},
            "geometry": {"type": "LineString", "coordinates": geojson_coords},
            "coords": coords,
            "node_sequence": bridge.get("node_sequence", []),
            "road_names": bridge.get("road_names", []),
            "custom_gap_coords": bridge.get("custom_gap_coords", []),
            "has_unmapped_gap": bool(bridge.get("has_unmapped_gap")),
            "wrong_way_edges_count": int(bridge.get("wrong_way_edges_count", 0)),
            "distance_km": round(float(bridge.get("distance_m", 0.0)) / 1000.0, 3),
            "sample_count": 1,
            "contributor_sessions": sessions,
            "durations_s": [dur_s] if dur_s > 0 else [],
            "peak_durations_s": [dur_s] if (is_peak_hour and dur_s > 0) else [],
            "median_duration_s": round(dur_s, 1) if dur_s > 0 else None,
            "median_peak_duration_s": round(dur_s, 1) if (is_peak_hour and dur_s > 0) else None,
            "avg_saved_s": round(saved_s, 1),
            "avg_saved_m": round(saved_m, 1),
            "tags": list(bridge.get("tags") or []),
            "match_confidence": float(bridge.get("match_confidence", 0.0)),
            "verified": verified,
            "active": True,
            "created_at": now,
            "updated_at": now,
        }
        res = await col.insert_one(doc)
        doc["id"] = str(res.inserted_id)
        doc.pop("_id", None)
        return doc

    sessions = list(existing.get("contributor_sessions") or [])
    if session_id and session_id not in sessions:
        sessions.append(session_id)
    sample_count = int(existing.get("sample_count", 1)) + 1
    durations = (list(existing.get("durations_s") or []) + ([dur_s] if dur_s > 0 else []))[-25:]
    peak_durations = (list(existing.get("peak_durations_s") or []) + ([dur_s] if (is_peak_hour and dur_s > 0) else []))[-25:]

    def _median(vals):
        if not vals:
            return None
        s = sorted(vals)
        return round(float(s[len(s) // 2]), 1)

    avg_saved_s = round(((float(existing.get("avg_saved_s", 0.0)) * (sample_count - 1)) + saved_s) / sample_count, 1)
    avg_saved_m = round(((float(existing.get("avg_saved_m", 0.0)) * (sample_count - 1)) + saved_m) / sample_count, 1)
    merged_tags = sorted(set(existing.get("tags") or []) | set(bridge.get("tags") or []))

    in_graph_ok = (
        not existing.get("has_unmapped_gap")
        and int(existing.get("wrong_way_edges_count", 0)) == 0
        and float(existing.get("match_confidence", 0.0)) >= 0.65
        and (avg_saved_s >= 15.0 or avg_saved_m >= 80.0)
    )
    verified = bool(existing.get("verified")) or in_graph_ok or (
        len(sessions) >= 2 and int(existing.get("wrong_way_edges_count", 0)) == 0
    )

    update_fields = {
        "sample_count": sample_count,
        "contributor_sessions": sessions,
        "durations_s": durations,
        "peak_durations_s": peak_durations,
        "median_duration_s": _median(durations),
        "median_peak_duration_s": _median(peak_durations),
        "avg_saved_s": avg_saved_s,
        "avg_saved_m": avg_saved_m,
        "tags": merged_tags,
        "verified": verified,
        "updated_at": now,
    }
    await col.update_one({"_id": existing["_id"]}, {"$set": update_fields})
    existing.update(update_fields)
    existing["id"] = str(existing.pop("_id"))
    return existing


async def get_corridor_shortcuts(
    from_lat: float,
    from_lng: float,
    to_lat: float,
    to_lng: float,
    pad_deg: float = 0.012,
    limit: int = 25,
) -> List[Dict[str, Any]]:
    """
    Returns verified active community shortcuts whose entry AND exit lie within the
    padded bounding box of a rider's trip `(from -> to)`.
    """
    if not is_connected():
        return []

    min_lat = min(from_lat, to_lat) - pad_deg
    max_lat = max(from_lat, to_lat) + pad_deg
    min_lng = min(from_lng, to_lng) - pad_deg
    max_lng = max(from_lng, to_lng) + pad_deg

    query = {
        "verified": True,
        "active": True,
        "entry_point": {"$geoWithin": {"$box": [[min_lng, min_lat], [max_lng, max_lat]]}},
        "exit_point": {"$geoWithin": {"$box": [[min_lng, min_lat], [max_lng, max_lat]]}},
    }
    out = []
    async for doc in get_col("learned_shortcuts").find(query).sort("avg_saved_s", -1).limit(limit):
        doc["id"] = str(doc.pop("_id"))
        out.append(doc)
    return out


async def get_recorded_routes_summary(
    session_id: Optional[str] = None,
    from_lat: Optional[float] = None,
    from_lng: Optional[float] = None,
    limit: int = 20,
) -> Dict[str, Any]:
    """Lists recent completed recordings (for the user's My Recordings count / nearby feed)."""
    if not is_connected():
        return {"recordings": [], "shortcuts": []}

    rec_query: Dict[str, Any] = {"status": "completed"}
    if session_id:
        rec_query["session_id"] = session_id

    recordings = []
    projection = {
        "origin.name": 1, "origin.lat": 1, "origin.lng": 1,
        "destination.name": 1, "destination.lat": 1, "destination.lng": 1,
        "timings": 1, "context": 1, "baseline_comparison": 1,
        "matched.geometry": 1, "matched.match_confidence": 1, "created_at": 1,
    }
    async for doc in get_col("recorded_routes").find(rec_query, projection).sort("created_at", -1).limit(limit):
        doc["id"] = str(doc.pop("_id"))
        recordings.append(doc)

    shortcuts = []
    sc_query: Dict[str, Any] = {"verified": True, "active": True}
    if from_lat is not None and from_lng is not None:
        sc_query["entry_point"] = {
            "$nearSphere": {
                "$geometry": {"type": "Point", "coordinates": [from_lng, from_lat]},
                "$maxDistance": 5000,
            }
        }
    sc_proj = {
        "bridge_key": 1, "entry_node_id": 1, "exit_node_id": 1, "coords": 1,
        "road_names": 1, "sample_count": 1, "avg_saved_s": 1, "avg_saved_m": 1,
        "median_duration_s": 1, "distance_km": 1, "tags": 1,
    }
    async for doc in get_col("learned_shortcuts").find(sc_query, sc_proj).limit(limit):
        doc["id"] = str(doc.pop("_id"))
        shortcuts.append(doc)

    return {"recordings": recordings, "shortcuts": shortcuts}

