"""
Pydantic v2 models for BLRNav's unified MongoDB schema.

All collections share a consistent field naming convention.
"""
from pydantic import BaseModel, Field
from typing import Optional, List


# ---------------------------------------------------------------------------
# Shared sub-models
# ---------------------------------------------------------------------------

class PlaceInfo(BaseModel):
    name: str
    address: str = ""
    lat: float
    lng: float


# ---------------------------------------------------------------------------
# Route snapshot — captured at computation time inside the backend
# ---------------------------------------------------------------------------

class RouteSnapshotIn(BaseModel):
    """
    Passed internally when a route is computed.
    The `path` field is the full polyline already produced by graph_manager.
    """
    mode: str                                           # shortest | dynamic | fastest
    strategy: str = "direct"                            # direct | line_split
    path: List[List[float]]                             # [[lat, lng], ...]
    distance_km: float
    congested_nodes_avoided: int = 0
    google_base_duration_mins: Optional[float] = None
    estimated_duration_mins: Optional[float] = None


# ---------------------------------------------------------------------------
# Journey lifecycle payloads (received from the frontend)
# ---------------------------------------------------------------------------

class JourneyStartPayload(BaseModel):
    """
    Sent by the frontend when the user taps "Start Navigation".
    Enriches the journey document with session_id and human-readable place names.
    """
    session_id: str
    origin: PlaceInfo
    destination: PlaceInfo


class JourneyCompletePayload(BaseModel):
    """Sent on arrival. Captures actual trip performance."""
    actual_duration_secs: int
    actual_avg_speed_kmh: float


class ReroutePayload(BaseModel):
    """Sent each time the navigation engine detects an off-route condition."""
    lat: float
    lng: float
    distance_off_route_m: float = 0.0
    time_since_start_secs: int = 0


# ---------------------------------------------------------------------------
# Incident reporting models (Google Maps-style crowdsourced reports)
# ---------------------------------------------------------------------------

class IncidentCreate(BaseModel):
    """Payload sent when a rider reports an incident on the road."""
    type: str  # crash | slowdown | construction | lane_closure | hazard | flooded | visibility
    lat: float
    lng: float
    heading: Optional[float] = None
    road_name: Optional[str] = None
    session_id: Optional[str] = None


class IncidentVerify(BaseModel):
    """Sent when a rider answers 'Still here?' for an existing incident."""
    vote: str  # "yes" or "no"
    session_id: Optional[str] = None


# ---------------------------------------------------------------------------
# Crowdsourced route recording models ("Know a shorter route? Record")
# ---------------------------------------------------------------------------

class RecordedPointIn(BaseModel):
    lat: float
    lng: float
    t_ms: int
    elapsed_s: float = 0.0
    speed_mps: Optional[float] = None
    heading: Optional[float] = None
    accuracy_m: Optional[float] = None


class RecordedRouteBaselineIn(BaseModel):
    shortest_distance_km: Optional[float] = None
    shortest_duration_s: Optional[float] = None
    shortest_path: Optional[List[List[float]]] = None
    dynamic_distance_km: Optional[float] = None
    dynamic_duration_s: Optional[float] = None


class RecordedRouteStartPayload(BaseModel):
    session_id: str
    origin: PlaceInfo
    destination: PlaceInfo
    sim_peak_mode: str = "auto"
    baseline: Optional[RecordedRouteBaselineIn] = None


class RecordedRoutePointsPayload(BaseModel):
    batch_seq: int = 0
    points: List[RecordedPointIn] = Field(default_factory=list)


class RecordedRouteCompletePayload(BaseModel):
    actual_duration_secs: int
    moving_duration_secs: Optional[int] = None
    stopped_duration_secs: Optional[int] = None
    recorded_distance_km: Optional[float] = None
    tags: List[str] = Field(default_factory=list)
    surface_rating: Optional[str] = None
    note: Optional[str] = None
    final_points: List[RecordedPointIn] = Field(default_factory=list)
    final_batch_seq: Optional[int] = None

