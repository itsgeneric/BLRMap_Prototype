export type LatLng = [number, number];

export interface Point {
  lat: number;
  lng: number;
  name?: string;
  address?: string;
}

export type RouteMode = 'shortest' | 'dynamic' | 'fastest';
export type SimPeakMode = 'auto' | 'peak' | 'off';
export type TrafficStatus = 'clear' | 'moderate' | 'heavy' | 'severe';

export interface TrafficInterval {
  speed: 'NORMAL' | 'SLOW' | 'TRAFFIC_JAM';
  coords: LatLng[];
}

export interface CommunityShortcutRef {
  id?: string;
  road_names: string[];
  sample_count: number;
  avg_saved_s: number;
  avg_saved_m: number;
  coords: LatLng[];
}

export type RecordingPhase = 'idle' | 'setup' | 'recording' | 'review' | 'saving';

export interface RecordedPoint {
  lat: number;
  lng: number;
  t_ms: number;
  elapsed_s: number;
  speed_mps: number | null;
  heading: number | null;
  accuracy_m: number | null;
}

export interface RecordedCompleteResponse {
  status: 'ok' | 'rejected' | 'error';
  record_id?: string;
  message?: string;
  timings?: {
    total_duration_secs: number;
    moving_duration_secs: number;
    stopped_duration_secs: number;
    recorded_distance_km: number;
    avg_speed_kmh: number;
    moving_avg_speed_kmh: number;
    max_speed_kmh: number;
  };
  matched_summary?: {
    match_confidence: number;
    roads_matched: number;
    unmatched_gaps_count: number;
    wrong_way_edges_count: number;
  };
  baseline_comparison?: {
    distance_saved_vs_shortest_m?: number | null;
    time_saved_vs_shortest_s?: number | null;
    beat_app_dynamic?: boolean | null;
  };
  shortcuts_saved?: Array<{
    id?: string;
    verified: boolean;
    road_names: string[];
    sample_count: number;
    avg_saved_s: number;
    avg_saved_m: number;
  }>;
}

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
  /** planned travel time in seconds: sent by the backend, or filled in by the app (lib/routeInfo.ts) */
  duration_s?: number;
  /** how the end point was chosen: 'google_approach' = no road beside the pin, ends where Google comes to it from */
  arrival?: 'nearest_road' | 'google_approach';
  /** the backend's Google road check of this route */
  road_check?: 'passed' | 'failed' | 'unavailable' | 'off';
  /** where the time shown comes from: Google's live traffic, peak-hour simulation, or one common pace */
  time_source?: 'live' | 'estimate' | 'peak_sim';
  /** free-flow zero-traffic baseline duration in seconds */
  static_duration_s?: number;
  /** worst-case peak-hour ceiling duration in seconds (e.g. for "up to 30 min") */
  peak_max_duration_s?: number;
  /** severity bucket derived from live delay / peak congestion */
  traffic_status?: TrafficStatus;
  /** concise user-facing traffic status string */
  traffic_label?: string;
  peak_active?: boolean;
  sim_peak_mode?: SimPeakMode;
  jams_count?: number;
  slow_segments_count?: number;
  signals_count?: number;
  traffic_intervals?: TrafficInterval[];
  community_shortcuts_used?: CommunityShortcutRef[];
  /** 'direct': Dynamic mode is showing the direct route because live traffic makes it quicker */
  route_choice?: 'direct';
  /** true when the app had to estimate duration_s because the backend sent none */
  time_from_app?: boolean;
  /** where the route really starts / ends (on a road) and how far that is from the pin */
  origin_snap?: SnapInfo | null;
  destination_snap?: SnapInfo | null;
  weighted_cost?: number;
  best_strategy?: string;
  google_base_duration_mins?: number | null;
  congested_nodes_avoided?: number;
  candidate_routes?: CandidateRoute[];
  maneuvers?: TurnManeuver[];
  waypoints_used?: number;
  /** true when the request was cancelled because a newer one replaced it: not an error, nothing to show */
  aborted?: boolean;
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

export interface SnapInfo {
  lat: number;
  lng: number;
  distance_m: number;
}
