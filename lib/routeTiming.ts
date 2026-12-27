/**
 * Which travel time each route shows (pure, testable).
 *
 * Precedence per route:
 *  1. When Peak Hour Simulation is active (`sim_peak_mode === 'peak'`), keep the backend's simulated peak duration
 *     and `peak_max_duration_s` so Shortest reflects arterial stalls while Dynamic preserves inner-road advantages.
 *  2. Client-side Google `Route.computeRoutes` live time (`live[i]`), or backend live time (`route.time_source === 'live'`)
 *     is preserved per route — Shortest is never downgraded to 'estimate' just because an alternate alley didn't match.
 *  3. Otherwise, when Google's live corridor baseline (`google_base_duration_mins`) or a live companion route is
 *     available, pace remaining routes consistently from that live speed (without penalizing jam-bypass routes with
 *     main-road jam delays).
 *  4. Otherwise fall back to the shared two-wheeler pace (`PACE_KMH`) so offline / test routes stay monotonic.
 */
import type { RouteResponse } from './types';

/** Typical Bengaluru two-wheeler pace, used only without any live traffic reference. */
export const PACE_KMH = 24;
/** Dynamic gives way to the direct route only when that saves at least this much in live traffic. */
export const MIN_SAVING_S = 60;

const MIN_CORRIDOR_KMH = 10;
const MAX_CORRIDOR_KMH = 55;

function corridorSpeedKmh(routes: RouteResponse[], live: (number | null)[]): number | null {
  // Prefer Google's direct corridor baseline from /dynamic-route
  const ref = routes.find((r) => (r.google_base_duration_mins ?? 0) > 0 && (r.distance_km ?? 0) > 0);
  if (ref) {
    const baseline = routes.find((r) => r !== ref && (r.distance_km ?? 0) > 0) ?? ref;
    const baselineKm = baseline.distance_km!;
    const hours = ref.google_base_duration_mins! / 60;
    if (hours > 0 && baselineKm > 0) {
      return Math.min(MAX_CORRIDOR_KMH, Math.max(MIN_CORRIDOR_KMH, baselineKm / hours));
    }
  }

  // Fallback: speed observed on any route that already got a live time from client or backend
  for (let i = 0; i < routes.length; i++) {
    const r = routes[i];
    const sec = live[i] && live[i]! > 0 ? live[i]! : r.time_source === 'live' && (r.duration_s ?? 0) > 0 ? r.duration_s! : 0;
    if (sec > 0 && (r.distance_km ?? 0) > 0) {
      return Math.min(MAX_CORRIDOR_KMH, Math.max(MIN_CORRIDOR_KMH, r.distance_km! / (sec / 3600)));
    }
  }
  return null;
}

export function timeTogether(routes: RouteResponse[], live: (number | null)[]): RouteResponse[] {
  const allClientLive = routes.length > 0 && routes.every((_, i) => !!(live[i] && live[i]! > 0));
  if (allClientLive && !routes.some((r) => r.sim_peak_mode === 'peak')) {
    return routes.map((route, i) => {
      const duration_s = live[i]!;
      const peak_max_duration_s =
        route.peak_max_duration_s && route.peak_max_duration_s > duration_s
          ? route.peak_max_duration_s
          : route.peak_max_duration_s
          ? duration_s
          : undefined;
      return {
        ...route,
        duration_s,
        ...(peak_max_duration_s !== undefined ? { peak_max_duration_s } : {}),
        time_source: 'live' as const,
      };
    });
  }

  const googleKmh = corridorSpeedKmh(routes, live);
  return routes.map((route, i) => {
    // Peak simulation uses backend's arterial/signal peak computation directly
    if (route.sim_peak_mode === 'peak' && (route.duration_s ?? 0) > 0) {
      return {
        ...route,
        time_source: route.time_source ?? ('peak_sim' as const),
      };
    }

    // Preserve per-route client live time or backend Google live time
    const clientLive = live[i];
    if (clientLive && clientLive > 0) {
      const peak_max_duration_s =
        route.peak_max_duration_s !== undefined ? Math.max(route.peak_max_duration_s, clientLive) : undefined;
      return {
        ...route,
        duration_s: clientLive,
        ...(peak_max_duration_s !== undefined ? { peak_max_duration_s } : {}),
        time_source: 'live' as const,
      };
    }
    if (route.time_source === 'live' && (route.duration_s ?? 0) > 0) {
      return route;
    }

    if (!route.distance_km) {
      return { ...route, duration_s: route.duration_s, time_source: 'estimate' as const };
    }

    let kmh = googleKmh ?? PACE_KMH;
    // If Dynamic explicitly avoided reported main-road traffic jams and Google's base corridor is slower than
    // typical two-wheeler pace, do not penalize the clear inner-road detour with the main road's jam speed.
    if (googleKmh !== null && (route.congested_nodes_avoided ?? 0) > 0 && kmh < PACE_KMH) {
      kmh = PACE_KMH;
    }

    const duration_s = Math.max(60, Math.round((route.distance_km / kmh) * 3600));
    return { ...route, duration_s, time_source: 'estimate' as const };
  });
}

/** True only when live traffic says the direct route is clearly quicker than the dynamic one. */
export function directIsQuicker(direct: RouteResponse, dynamic: RouteResponse): boolean {
  if (dynamic.sim_peak_mode === 'peak' && direct.sim_peak_mode !== 'peak') {
    return false;
  }
  const directOk = direct.time_source === 'live' || direct.time_source === 'peak_sim';
  const dynOk = dynamic.time_source === 'live' || dynamic.time_source === 'peak_sim';
  return directOk && dynOk && (dynamic.duration_s ?? 0) - (direct.duration_s ?? Infinity) >= MIN_SAVING_S;
}
