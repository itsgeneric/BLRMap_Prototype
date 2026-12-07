/**
 * Which travel time each route shows (pure, testable).
 *
 * The server times a route from a fixed speed per road type with no traffic, so a jammed main road looked quicker than an
 * inner shortcut. That number is no longer shown. Instead:
 *  - Google's live two-wheeler time for each route, when ALL the routes being compared have one;
 *  - otherwise every one of them at the same two-wheeler pace, so a shorter route never shows a longer time.
 * Times from different sources are never compared with each other.
 */
import type { RouteResponse } from './types';

/** Typical Bengaluru two-wheeler pace, used only without live traffic. */
export const PACE_KMH = 24;
/** Dynamic gives way to the direct route only when that saves at least this much in live traffic. */
export const MIN_SAVING_S = 60;

export function timeTogether(routes: RouteResponse[], live: (number | null)[]): RouteResponse[] {
  const allLive = routes.every((_, i) => !!live[i]);
  return routes.map((route, i) => {
    if (allLive) return { ...route, duration_s: live[i]!, time_source: 'live' as const };
    const duration_s = route.distance_km ? Math.round((route.distance_km / PACE_KMH) * 3600) : route.duration_s;
    return { ...route, duration_s, time_source: 'estimate' as const };
  });
}

/** True only when live traffic says the direct route is clearly quicker than the dynamic one. */
export function directIsQuicker(direct: RouteResponse, dynamic: RouteResponse): boolean {
  return (
    direct.time_source === 'live' &&
    dynamic.time_source === 'live' &&
    (dynamic.duration_s ?? 0) - (direct.duration_s ?? Infinity) >= MIN_SAVING_S
  );
}
