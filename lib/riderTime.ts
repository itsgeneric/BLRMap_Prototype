/**
 * Two-wheeler travel time shown by the app (pure, testable). The server's estimate comes out longer than real two-wheeler
 * rides, so it is shortened here, the same way for every route, so that comparing Shortest with Dynamic stays fair.
 *
 * The factor is a starting value, NOT measured. Tune it from real rides: new = current * (actual minutes / minutes shown),
 * then set NEXT_PUBLIC_RIDER_TIME_FACTOR before `npm run build` (1 = show the server's time unchanged).
 */
const configured = Number(process.env.NEXT_PUBLIC_RIDER_TIME_FACTOR ?? 0.75);
export const RIDER_TIME_FACTOR = Number.isFinite(configured) ? Math.min(1, Math.max(0.5, configured)) : 0.75;

/** Shortening never claims a faster average than this over a whole city trip. */
export const MAX_AVERAGE_KMH = 30;

export function riderSeconds(seconds: number, distanceKm?: number, factor = RIDER_TIME_FACTOR): number {
  if (!(seconds > 0) || factor >= 1) return seconds;
  const quickestBelievable = ((distanceKm || 0) / MAX_AVERAGE_KMH) * 3600;
  return Math.round(Math.max(seconds * factor, Math.min(seconds, quickestBelievable)));
}
