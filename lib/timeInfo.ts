/**
 * What the route panel may honestly say about a travel time (pure, testable with `node --test`).
 *
 * "Live traffic" is shown ONLY when the number itself is Google's live-traffic time for this route, unchanged. When the
 * server adjusted it to two-wheeler riding (time_factor), it is labelled "Rider time". A comparison with
 * Google's route is shown only when both numbers come from Google, so they are on the same clock.
 */
import type { RouteResponse } from './types';

export const isLiveTime = (route: RouteResponse | null | undefined) => route?.time_source === 'google_traffic';

export function timeLabel(route: RouteResponse | null | undefined): 'Live traffic' | 'Rider time' | 'Estimate' {
  if (!isLiveTime(route)) return 'Estimate';
  return (route?.time_factor ?? 1) === 1 ? 'Live traffic' : 'Rider time';
}

/** Two times may be compared only when both are Google's, or both are our own estimates. */
export function comparableTimes(a: RouteResponse | null | undefined, b: RouteResponse | null | undefined): boolean {
  return isLiveTime(a) === isLiveTime(b);
}

export interface GoogleComparison {
  text: string;
  tone: 'faster' | 'same';
}

/**
 * How this route compares with Google's own route for the same trip. Null when that cannot be said honestly, and also when
 * Google's route is quicker: the app does not advertise it.
 */
export function googleComparison(route: RouteResponse | null | undefined): GoogleComparison | null {
  const ours = route?.duration_s;
  const google = route?.google_route_duration_s;
  if (!isLiveTime(route) || !ours || !google) return null;
  const minutes = Math.round(Math.abs(google - ours) / 60);
  if (minutes < 1) return { text: "Same time as Google's route", tone: 'same' };
  return google > ours ? { text: `${minutes} min faster than Google's route`, tone: 'faster' } : null;
}
