export type LatLng = [number, number];

export interface Point {
  lat: number;
  lng: number;
  name?: string;
  address?: string;
}

export type RouteMode = 'shortest' | 'dynamic' | 'fastest';

export interface TurnManeuver {
  type: 'depart' | 'turn_left' | 'slight_left' | 'straight' | 'slight_right' | 'turn_right' | 'u_turn' | 'arrive';
  instruction: string;
  road_name: string;
  distance_m: number;
  lat: number;
  lng: number;
}

export interface CandidateRoute {
  strategy: string;
  distance_km?: number | null;
  weighted_cost?: number | null;
  traffic_minutes?: number | null;
  traffic_seconds?: number | null;
  split_fraction?: number | null;
}

export interface RouteResponse {
  status: 'success' | 'error';
  message?: string;
  journey_id?: string;
  path?: LatLng[];
  distance_km?: number;
  /** planned travel time in seconds (the server sums road length / free-flow speed per road class, plus turn delays) */
  duration_s?: number;
  weighted_cost?: number;
  best_strategy?: string;
  google_base_duration_mins?: number | null;
  congested_nodes_avoided?: number;
  candidate_routes?: CandidateRoute[];
  maneuvers?: TurnManeuver[];
  waypoints_used?: number;
  /** true when the request was cancelled because a newer one replaced it: not an error, nothing to show */
  aborted?: boolean;
  /** Where the route really starts / ends (on a road) and how far the pin was from it. */
  origin_snap?: SnapInfo | null;
  destination_snap?: SnapInfo | null;
}

export interface SnapInfo {
  lat: number;
  lng: number;
  distance_m: number;
}

export interface GPSPosition {
  lat: number;
  lng: number;
  heading: number | null; // 0-360 degrees
  speed: number | null;   // meters per second
  accuracy?: number;      // meters
  timestamp: number;
}

export interface SearchResult {
  name: string;
  address: string;
  lat: number;
  lng: number;
}

export interface TwoWheelerOptions {
  mainRoadPenalty: number;
  innerRoadMultiplier: number;
  serviceMultiplier: number;
  segmentKm: number;
}

export type ThemeMode = 'dark' | 'light';

export interface ToastMessage {
  id: string;
  type: 'info' | 'success' | 'warning' | 'error';
  text: string;
  duration?: number;
}

export interface TripSummary {
  distanceKm: number;
  timeTakenSec: number;
  avgSpeedKmh: number;
  originName: string;
  destinationName: string;
}

export interface JourneyPlaceInfo {
  name: string;
  address?: string;
  lat: number;
  lng: number;
}

export interface JourneyStartPayload {
  session_id: string;
  origin: JourneyPlaceInfo;
  destination: JourneyPlaceInfo;
}

export interface JourneyCompletePayload {
  actual_duration_secs: number;
  actual_avg_speed_kmh: number;
}

export interface ReroutePayload {
  lat: number;
  lng: number;
  distance_off_route_m: number;
  time_since_start_secs: number;
}

// ---------------------------------------------------------------------------
// Incident Reporting Types
// ---------------------------------------------------------------------------

export type IncidentType =
  | 'crash'
  | 'slowdown'
  | 'construction'
  | 'lane_closure'
  | 'hazard'
  | 'flooded'
  | 'visibility';

export interface RoadIncident {
  id: string;
  type: IncidentType;
  title: string;
  lat: number;
  lng: number;
  heading?: number;
  road_name?: string;
  created_at: string;
  expires_at: string;
  status: 'active' | 'resolved' | 'expired';
  upvotes: number;
  downvotes: number;
}

// ---------------------------------------------------------------------------
// Road-quality tools (/qa page, backend ENABLE_QA_TOOLS)
// ---------------------------------------------------------------------------

export interface QaStatus {
  enabled: boolean;
  index_ready: boolean;
  index_building: boolean;
  index_points: number;
  error: string | null;
}

export type CoverageKind = 'covered' | 'missing' | 'wrong_direction';

export interface CoverageSegment {
  kind: CoverageKind;
  length_m: number;
  path: LatLng[];
}

export interface CoverageGap {
  kind: 'missing' | 'wrong_direction';
  length_m: number;
  lat: number;
  lng: number;
}

export interface RoadCoverageResponse {
  status: 'success' | 'error';
  message?: string;
  google?: {
    path: LatLng[];
    distance_m: number;
    duration_s: number | null;
    static_duration_s: number | null;
  };
  coverage?: {
    total_m: number;
    covered_m: number;
    missing_m: number;
    wrong_direction_m: number;
    covered_pct: number;
    segments: CoverageSegment[];
    gaps: CoverageGap[];
    class_metres: Record<string, number>;
  };
  ours?: { path: LatLng[]; distance_km: number } | null;
}



export interface ModelRoute {
  key: 'shortest' | 'hierarchy' | 'time';
  label: string;
  error?: string;
  path?: LatLng[];
  distance_km?: number;
  minutes?: number;
  sharp_turns?: number;
  pct_fast?: number;
  pct_arterial?: number;
  pct_inner?: number;
}

export interface CompareModelsResponse {
  status: 'success' | 'error';
  message?: string;
  routes?: ModelRoute[];
}
