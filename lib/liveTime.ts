/**
 * Google's live-traffic, two-wheeler travel time along OUR route, asked from the app (the backend is not involved).
 *
 * Google is given points spread along the route as pass-through waypoints, each with the direction of travel (without it a
 * point can land on the opposite carriageway and Google loops round to reach it). If the distance it then reports differs from
 * ours, it did not follow our route (a one-way point, a lane it does not have), so its time belongs to another ride and is
 * not used; one more try is made with fewer points. Paid: one Routes API request per route timed, two when the first is
 * rejected. Never throws; null = not available.
 *
 * Needs "Routes API" to be allowed for the app's Maps key.
 */
import type { LatLng } from './types';

const MAX_VIA = 25; // the API's limit
const RETRY_VIA = 8; // fewer points: fewer chances for one to be misplaced
const CLEAR_OF_CORNERS_M = 25; // a point at a junction can be matched to the cross street
const MIN_VIA_SPACING_M = 200;
const MAX_DISTANCE_MISMATCH = 0.05;
const MAX_DISTANCE_SLACK_M = 60;
const TIMEOUT_MS = 5000;
const CACHE_MS = 60000;
const REFUSED_PAUSE_MS = 5 * 60000; // after Google refuses or fails, stop asking (and paying) for a while

const cache = new Map<string, { at: number; seconds: number }>();
let pausedUntil = 0;

const maps = (): any => (typeof window === 'undefined' ? null : (window as any).google?.maps ?? null);

export const liveTimeAvailable = (): boolean => !!maps()?.importLibrary && Date.now() >= pausedUntil;

/** For tests. */
export function resetLiveTime(): void {
  cache.clear();
  pausedUntil = 0;
}

function metres(a: LatLng, b: LatLng): number {
  const dy = (b[0] - a[0]) * 110574;
  const dx = (b[1] - a[1]) * 111320 * Math.cos((a[0] * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

export interface Heading {
  lat: number;
  lng: number;
  /** direction of travel there, degrees clockwise from north */
  heading: number;
}

function headingOf(a: LatLng, b: LatLng): number {
  const dx = (b[1] - a[1]) * Math.cos((a[0] * Math.PI) / 180);
  return Math.round((Math.atan2(dx, b[0] - a[0]) * 180) / Math.PI + 360) % 360;
}

const spot = (a: LatLng, b: LatLng, t: number): Heading => ({
  lat: a[0] + t * (b[0] - a[0]),
  lng: a[1] + t * (b[1] - a[1]),
  heading: headingOf(a, b),
});

function pointAtAlong(path: LatLng[], along: number[], distM: number): LatLng {
  if (distM <= 0) return path[0];
  const total = along[along.length - 1];
  if (distM >= total) return path[path.length - 1];
  let idx = 0;
  while (idx + 1 < along.length - 1 && along[idx + 1] < distM) idx++;
  const span = along[idx + 1] - along[idx] || 1;
  const t = Math.min(1, Math.max(0, (distM - along[idx]) / span));
  return [
    path[idx][0] + t * (path[idx + 1][0] - path[idx][0]),
    path[idx][1] + t * (path[idx + 1][1] - path[idx][1]),
  ];
}

/** Points spread along the route (never its two ends), moved clear of corners, each with the direction of travel. */
export function viaPoints(path: LatLng[], max = MAX_VIA): Heading[] {
  if (path.length < 3) return [];
  const along = [0];
  for (let i = 1; i < path.length; i++) along.push(along[i - 1] + metres(path[i - 1], path[i]));
  const total = along[along.length - 1];
  const count = Math.min(max, Math.floor(total / MIN_VIA_SPACING_M));
  const points: Heading[] = [];
  let i = 0;
  for (let n = 1; n <= count; n++) {
    const target = (total * n) / (count + 1);
    while (along[i + 1] < target) i++;
    const length = along[i + 1] - along[i] || 1;
    const margin = Math.min(CLEAR_OF_CORNERS_M, length / 2);
    const segAt = Math.min(length - margin, Math.max(margin, target - along[i]));
    const posM = along[i] + segAt;
    const p = pointAtAlong(path, along, posM);
    // Smooth heading across +-20m when a short OSM vertex sits near the sample so Google does not loop on micro-angles
    const heading =
      length >= 25
        ? headingOf(path[i], path[i + 1])
        : headingOf(pointAtAlong(path, along, posM - 20), pointAtAlong(path, along, posM + 20));
    points.push({ lat: p[0], lng: p[1], heading });
  }
  return points;
}

async function ask(request: object): Promise<any> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = (async () => {
      const { Route } = await maps().importLibrary('routes');
      return Route.computeRoutes(request);
    })();
    return await Promise.race([
      answer,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function liveSeconds(path: LatLng[] | undefined, distanceKm: number | undefined): Promise<number | null> {
  if (!path || path.length < 2 || !distanceKm || !liveTimeAvailable()) return null;
  const key = JSON.stringify([path[0], path[path.length - 1], path.length, distanceKm, viaPoints(path, RETRY_VIA)]);
  const known = cache.get(key);
  if (known && Date.now() - known.at < CACHE_MS) return known.seconds;

  const origin = spot(path[0], path[1], 0);
  const destination = spot(path[path.length - 2], path[path.length - 1], 1);
  const ours = distanceKm * 1000;
  let tried = -1;
  try {
    for (const max of [MAX_VIA, RETRY_VIA]) {
      const intermediates = viaPoints(path, max).map((location) => ({ location, via: true }));
      if (intermediates.length === tried) break; // a short route: the same request again would get the same answer
      tried = intermediates.length;
      const answer = await ask({
        origin,
        destination,
        intermediates,
        travelMode: 'TWO_WHEELER',
        routingPreference: 'TRAFFIC_AWARE',
        fields: ['durationMillis', 'distanceMeters'],
      });
      const route = answer?.routes?.[0];
      const seconds = Math.round(Number(route?.durationMillis) / 1000);
      if (!(seconds > 0)) return null;
      if (Math.abs(Number(route.distanceMeters) - ours) <= MAX_DISTANCE_MISMATCH * ours + MAX_DISTANCE_SLACK_M) {
        cache.set(key, { at: Date.now(), seconds });
        return seconds;
      }
      console.warn(
        `[live time] Google did not follow our route with ${tried} points (${route.distanceMeters} m against ${Math.round(ours)} m)`
      );
    }
    return null;
  } catch (err: any) {
    pausedUntil = Date.now() + REFUSED_PAUSE_MS;
    console.warn(`[live time] not available: ${err?.message ?? err}`);
    return null;
  }
}
