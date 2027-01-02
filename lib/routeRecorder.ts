/**
 * Pure, testable crowdsourced route-recording logic + backend persistence client.
 * Filters noisy GPS fixes, tracks moving vs stopped time, buffers offline in localStorage,
 * and uploads idempotent telemetry batches to `/recorded-routes/...`.
 */
import { API_BASE } from './apiBase';
import { haversineMeters } from './geo';
import { getSessionId } from './tripTracker';
import type { Point, RecordedCompleteResponse, RecordedPoint, RouteResponse, SimPeakMode } from './types';

export const MAX_RECORD_ACCURACY_M = 45;
export const MAX_JUMP_SPEED_MPS = 35;
export const MIN_POINT_STEP_M = 8;
export const MIN_HEADING_DELTA_DEG = 20;
export const STOP_SPEED_MPS = 0.65;
export const ARRIVAL_RECORD_M = 45;
export const RECORD_DRAFT_STORAGE_KEY = 'blrnav_recorded_draft_v1';

export interface IncomingFix {
  lat: number;
  lng: number;
  accuracy?: number | null;
  speed?: number | null;
  heading?: number | null;
  timestamp: number;
}

function circularDeltaDeg(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

/** Filters noisy/teleporting GPS readings while preserving corners, moves, and stop transitions. */
export function acceptRecordedFix(last: RecordedPoint | null, fix: IncomingFix): { accept: boolean; reason?: string } {
  if (!Number.isFinite(fix.lat) || !Number.isFinite(fix.lng)) return { accept: false, reason: 'invalid' };
  if (fix.accuracy !== null && fix.accuracy !== undefined && fix.accuracy > MAX_RECORD_ACCURACY_M) {
    return { accept: false, reason: 'low_accuracy' };
  }
  if (!last) return { accept: true };

  const dtS = (fix.timestamp - last.t_ms) / 1000;
  if (dtS < 0) return { accept: false, reason: 'stale' };

  const distM = haversineMeters(last.lat, last.lng, fix.lat, fix.lng);
  if (dtS > 0 && distM > 50 && distM / dtS > MAX_JUMP_SPEED_MPS) {
    return { accept: false, reason: 'jump' };
  }

  const movedEnough = distM >= MIN_POINT_STEP_M;
  const headingChanged =
    fix.heading !== null &&
    fix.heading !== undefined &&
    last.heading !== null &&
    distM >= 3 &&
    circularDeltaDeg(fix.heading, last.heading) >= MIN_HEADING_DELTA_DEG;

  const wasStopped = (last.speed_mps ?? 0) < STOP_SPEED_MPS;
  const nowStopped = (fix.speed ?? (dtS > 0 ? distM / dtS : 0)) < STOP_SPEED_MPS;
  const stateFlipped = wasStopped !== nowStopped && dtS >= 2;

  if (!movedEnough && !headingChanged && !stateFlipped) {
    return { accept: false, reason: 'redundant' };
  }
  return { accept: true };
}

export interface RecorderStateSnapshot {
  recordId: string | null;
  origin: Point;
  destination: Point;
  startedAtMs: number;
  points: RecordedPoint[];
  nextFlushIndex: number;
  batchSeq: number;
  distanceM: number;
  movingS: number;
  stoppedS: number;
  arrivedNearDestination: boolean;
}

export function createRecorderSnapshot(
  origin: Point,
  destination: Point,
  startedAtMs: number,
  recordId: string | null = null
): RecorderStateSnapshot {
  return {
    recordId,
    origin,
    destination,
    startedAtMs,
    points: [],
    nextFlushIndex: 0,
    batchSeq: 0,
    distanceM: 0,
    movingS: 0,
    stoppedS: 0,
    arrivedNearDestination: false,
  };
}

/** Pushes a new GPS fix into a recording snapshot, updating distance, moving/stopped time, and arrival proximity. */
export function pushFixToSnapshot(state: RecorderStateSnapshot, fix: IncomingFix): { state: RecorderStateSnapshot; added: boolean } {
  const last = state.points.length > 0 ? state.points[state.points.length - 1] : null;
  const check = acceptRecordedFix(last, fix);
  if (!check.accept) return { state, added: false };

  let distanceM = state.distanceM;
  let movingS = state.movingS;
  let stoppedS = state.stoppedS;
  let impliedSpeedMps = fix.speed ?? null;

  if (last) {
    const segM = haversineMeters(last.lat, last.lng, fix.lat, fix.lng);
    const dtS = Math.max(0, (fix.timestamp - last.t_ms) / 1000);
    distanceM += segM;
    const calcSpd = dtS > 0 ? segM / dtS : 0;
    if (impliedSpeedMps === null) impliedSpeedMps = calcSpd;
    if (Math.max(calcSpd, impliedSpeedMps) < STOP_SPEED_MPS && segM < 4) {
      stoppedS += dtS;
    } else {
      movingS += dtS;
    }
  }

  const point: RecordedPoint = {
    lat: fix.lat,
    lng: fix.lng,
    t_ms: fix.timestamp,
    elapsed_s: Math.max(0, Math.round(((fix.timestamp - state.startedAtMs) / 1000) * 10) / 10),
    speed_mps: impliedSpeedMps,
    heading: fix.heading ?? null,
    accuracy_m: fix.accuracy ?? null,
  };

  const distToDest = haversineMeters(fix.lat, fix.lng, state.destination.lat, state.destination.lng);
  const arrivedNearDestination = state.arrivedNearDestination || (distanceM >= 80 && distToDest <= ARRIVAL_RECORD_M);

  return {
    added: true,
    state: {
      ...state,
      points: [...state.points, point],
      distanceM,
      movingS,
      stoppedS,
      arrivedNearDestination,
    },
  };
}

export function saveRecorderDraft(state: RecorderStateSnapshot | null): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (!state) localStorage.removeItem(RECORD_DRAFT_STORAGE_KEY);
    else localStorage.setItem(RECORD_DRAFT_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota failures
  }
}

export function loadRecorderDraft(): RecorderStateSnapshot | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(RECORD_DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.origin && parsed.destination && Array.isArray(parsed.points)) return parsed;
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// API client calls for `/recorded-routes/*`
// ---------------------------------------------------------------------------

export async function apiStartRecordedRoute(
  origin: Point,
  destination: Point,
  simPeak: SimPeakMode,
  shortestBaseline?: RouteResponse | null,
  dynamicBaseline?: RouteResponse | null
): Promise<string | null> {
  try {
    const res = await fetch(`${API_BASE}/recorded-routes/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: getSessionId(),
        origin: {
          name: origin.name || 'Start',
          address: origin.address || '',
          lat: origin.lat,
          lng: origin.lng,
        },
        destination: {
          name: destination.name || 'Destination',
          address: destination.address || '',
          lat: destination.lat,
          lng: destination.lng,
        },
        sim_peak_mode: simPeak,
        baseline: {
          shortest_distance_km: shortestBaseline?.distance_km ?? null,
          shortest_duration_s: shortestBaseline?.duration_s ?? null,
          shortest_path: shortestBaseline?.path ?? null,
          dynamic_distance_km: dynamicBaseline?.distance_km ?? null,
          dynamic_duration_s: dynamicBaseline?.duration_s ?? null,
        },
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.status === 'ok' && data.record_id ? String(data.record_id) : null;
  } catch {
    return null;
  }
}

export async function apiAppendRecordedPoints(
  recordId: string,
  batchSeq: number,
  points: RecordedPoint[]
): Promise<boolean> {
  if (!recordId || points.length === 0) return false;
  try {
    const res = await fetch(`${API_BASE}/recorded-routes/${recordId}/points`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batch_seq: batchSeq, points }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data.status === 'ok';
  } catch {
    return false;
  }
}

export async function apiCompleteRecordedRoute(
  recordId: string,
  payload: {
    actual_duration_secs: number;
    moving_duration_secs: number;
    stopped_duration_secs: number;
    recorded_distance_km: number;
    tags: string[];
    surface_rating?: string;
    note?: string;
    final_points: RecordedPoint[];
    final_batch_seq: number;
  }
): Promise<RecordedCompleteResponse> {
  try {
    const res = await fetch(`${API_BASE}/recorded-routes/${recordId}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    return data as RecordedCompleteResponse;
  } catch {
    return { status: 'error', message: 'Failed to upload recorded route. Check connection.' };
  }
}

export async function apiDiscardRecordedRoute(recordId: string | null): Promise<void> {
  if (!recordId) return;
  try {
    await fetch(`${API_BASE}/recorded-routes/${recordId}`, { method: 'DELETE' });
  } catch {
    // ignore
  }
}

export async function apiFetchNearbyRecorded(from?: Point | null): Promise<{ recordingsCount: number; shortcutsCount: number }> {
  try {
    const qs = new URLSearchParams({ session_id: getSessionId() });
    if (from) {
      qs.set('from_lat', String(from.lat));
      qs.set('from_lng', String(from.lng));
    }
    const res = await fetch(`${API_BASE}/recorded-routes/nearby?${qs.toString()}`);
    if (!res.ok) return { recordingsCount: 0, shortcutsCount: 0 };
    const data = await res.json();
    return {
      recordingsCount: Array.isArray(data.recordings) ? data.recordings.length : 0,
      shortcutsCount: Array.isArray(data.shortcuts) ? data.shortcuts.length : 0,
    };
  } catch {
    return { recordingsCount: 0, shortcutsCount: 0 };
  }
}
