import { Point, RouteMode, RouteResponse, SearchResult, IncidentType, RoadIncident, SimPeakMode } from './types';

import { API_BASE } from './apiBase';
import { completeRoute } from './routeInfo';
import { liveSeconds, liveTimeAvailable } from './liveTime';
import { timeTogether, directIsQuicker } from './routeTiming';
import { requestRoute } from './routeClient';
import { shortPlaceName } from './pinActions';
import { BENGALURU_BOUNDS, onlyBengaluru } from './bengaluru';

// Backend address: see lib/apiBase.ts (NEXT_PUBLIC_API_BASE, set before `npm run build`).
const getApiBase = () => API_BASE;


/** Google's suggestions inside Bengaluru, with their details. */
async function googleSuggestions(placesLib: any, input: string): Promise<SearchResult[]> {
  const { suggestions } = await placesLib.AutocompleteSuggestion.fetchAutocompleteSuggestions({
    input,
    region: 'in',
    includedRegionCodes: ['in'],
    locationRestriction: BENGALURU_BOUNDS,
  });
  const results: (SearchResult | null)[] = await Promise.all(
    (suggestions ?? []).slice(0, 5).map(async (sugg: any) => {
      try {
        const placePrediction = sugg.placePrediction;
        if (!placePrediction) return null;
        const place = placePrediction.toPlace();
        await place.fetchFields({ fields: ['displayName', 'formattedAddress', 'location'] });
        if (place.location) {
          return {
            name: place.displayName || placePrediction.mainText?.text || placePrediction.text?.text,
            address: place.formattedAddress || placePrediction.text?.text || '',
            lat: typeof place.location.lat === 'function' ? place.location.lat() : place.location.lat,
            lng: typeof place.location.lng === 'function' ? place.location.lng() : place.location.lng,
          };
        }
      } catch (err) {}
      return null;
    })
  );
  return results.filter((r): r is SearchResult => r !== null);
}

/** Searches places in Bengaluru only: Google Places in the app first, then the backend. */
export async function searchPlaces(query: string, signal?: AbortSignal): Promise<SearchResult[]> {
  if (!query || query.trim().length < 2) return [];
  const input = query.trim();

  if (typeof window !== 'undefined' && window.google?.maps?.places) {
    try {
      const placesLib = window.google.maps.places as any;
      if (placesLib.AutocompleteSuggestion && placesLib.AutocompleteSuggestion.fetchAutocompleteSuggestions) {
        const results = onlyBengaluru(await googleSuggestions(placesLib, input));
        if (results.length > 0) return results;
      }

      // Older Places library
      if (placesLib.AutocompleteService) {
        const autoService = new placesLib.AutocompleteService();
        const geocoder = new window.google.maps.Geocoder();

        const predictions = await new Promise<any[]>((resolve) => {
          autoService.getPlacePredictions(
            { input, componentRestrictions: { country: 'in' }, locationRestriction: BENGALURU_BOUNDS },
            (res: any, status: any) => {
              if (status === window.google.maps.places.PlacesServiceStatus.OK && res) {
                resolve(res.slice(0, 5));
              } else {
                resolve([]);
              }
            }
          );
        });

        if (predictions && predictions.length > 0) {
          const found = await Promise.all(
            predictions.map(async (pred) => {
              try {
                const geoRes = await geocoder.geocode({ placeId: pred.place_id });
                if (geoRes.results && geoRes.results.length > 0) {
                  const loc = geoRes.results[0].geometry.location;
                  return {
                    name: pred.structured_formatting?.main_text || pred.description.split(',')[0],
                    address: pred.description,
                    lat: loc.lat(),
                    lng: loc.lng(),
                  };
                }
              } catch (e) {}
              return null;
            })
          );
          const results = onlyBengaluru(found.filter((r): r is NonNullable<typeof r> => r !== null));
          if (results.length > 0) return results;
        }
      }
    } catch (e) {
      console.warn('Google Places JS search fallback to backend:', e);
    }
  }

  // Fallback to Python backend search endpoint
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);
    const combinedSignal = signal || controller.signal;

    const res = await fetch(`${getApiBase()}/search?q=${encodeURIComponent(query.trim())}`, {
      signal: combinedSignal,
    });
    clearTimeout(timeoutId);

    if (res.ok) {
      const data = await res.json();
      // the server only leans towards Bengaluru: keep what is really inside it
      if (data.results && data.results.length > 0) return onlyBengaluru(data.results);
    }
  } catch (err: any) {
    if (err.name === 'AbortError') return [];
  }

  return [];
}

/** One route exactly as the backend planned it, with its turn list; not yet timed. */
async function plannedRoute(
  mode: RouteMode,
  from: Point,
  to: Point,
  signal?: AbortSignal,
  simPeak?: SimPeakMode
): Promise<RouteResponse> {
  // All the request logic (timeout, retries, cancel handling, readable errors) lives in lib/routeClient.ts, where it is tested.
  const res = await requestRoute(
    { fetchImpl: (input, init) => fetch(input, init), baseUrl: getApiBase() },
    mode,
    from,
    to,
    signal,
    simPeak
  );
  return completeRoute(res); // turn list (see lib/routeInfo.ts)
}

/** The same routes with the time to show: live traffic for all of them, or one common pace for all of them. */
export async function timeRoutes(routes: RouteResponse[], live = true): Promise<RouteResponse[]> {
  const seconds = await Promise.all(
    routes.map((r) =>
      live && r.time_source !== 'live' && r.sim_peak_mode !== 'peak' ? liveSeconds(r.path, r.distance_km) : null
    )
  );
  return timeTogether(routes, seconds);
}

export interface FetchRouteOptions {
  /** Dynamic only: just the backend's dynamic route, without checking whether the direct one is quicker */
  plain?: boolean;
  /** false: do not ask Google for live times (for a route needed at once) */
  live?: boolean;
  /** Peak-hour simulation override ('auto' | 'peak' | 'off') */
  simPeak?: SimPeakMode;
}

/**
 * Calculates a route with the Python backend and times it. Dynamic mode is also checked against the direct route: when
 * live traffic says the direct one is clearly quicker, that is the one offered.
 */
export async function fetchRoute(
  mode: RouteMode,
  from: Point,
  to: Point,
  signal?: AbortSignal,
  options: FetchRouteOptions = {}
): Promise<RouteResponse> {
  const live = options.live !== false;
  const simPeak = options.simPeak;
  const compare = mode === 'dynamic' && !options.plain && live && (simPeak === 'peak' || liveTimeAvailable());
  const [res, direct] = await Promise.all([
    plannedRoute(mode, from, to, signal, simPeak),
    compare ? plannedRoute('shortest', from, to, signal, simPeak) : Promise.resolve(null),
  ]);
  if (res.status !== 'success' || !res.path) return res;
  if (direct?.status === 'success' && direct.path) {
    const [dynamicTimed, directTimed] = await timeRoutes([res, direct], live);
    return directIsQuicker(directTimed, dynamicTimed) ? { ...directTimed, route_choice: 'direct' } : dynamicTimed;
  }
  return (await timeRoutes([res], live))[0];
}

export interface BothRoutesResponse {
  shortest: RouteResponse | null;
  dynamic: RouteResponse | null;
  fastestChoice: 'shortest' | 'dynamic';
  timeDiffMins: number;
  peakTimeDiffMins?: number;
  /** a request was cancelled by a newer one: the caller should ignore this result silently */
  aborted?: boolean;
}

/**
 * Fetches both Shortest Path and Dynamic Traffic Route in parallel to compare timings.
 */
export async function fetchBothRoutes(
  from: Point,
  to: Point,
  signal?: AbortSignal,
  simPeak?: SimPeakMode
): Promise<BothRoutesResponse> {
  const [shortestRes, dynamicRes] = await Promise.allSettled([
    plannedRoute('shortest', from, to, signal, simPeak),
    plannedRoute('dynamic', from, to, signal, simPeak),
  ]);

  const aborted = [shortestRes, dynamicRes].some((r) => r.status === 'fulfilled' && r.value.aborted === true);

  let shortest =
    shortestRes.status === 'fulfilled' && shortestRes.value.status === 'success'
      ? shortestRes.value
      : null;
  let dynamic =
    dynamicRes.status === 'fulfilled' && dynamicRes.value.status === 'success'
      ? dynamicRes.value
      : null;

  // Both routes are timed the same way, so the cards, the choice and the arrival time during the ride agree.
  const timed = await timeRoutes([shortest, dynamic].filter((r): r is RouteResponse => r !== null), !aborted);
  if (shortest) shortest = timed.shift()!;
  if (dynamic) dynamic = timed.shift()!;
  const minutes = (route: typeof shortest) => (route?.duration_s != null ? Math.max(1, Math.round(route.duration_s / 60)) : Infinity);
  const shortestEstMins = minutes(shortest);
  const dynamicEstMins = minutes(dynamic);

  const fastestChoice: 'shortest' | 'dynamic' =
    dynamicEstMins < shortestEstMins && dynamic ? 'dynamic' : 'shortest';

  const timeDiffMins = Math.abs(shortestEstMins - dynamicEstMins);
  const sPeakMins = shortest?.peak_max_duration_s ? Math.max(1, Math.round(shortest.peak_max_duration_s / 60)) : shortestEstMins;
  const dPeakMins = dynamic?.peak_max_duration_s ? Math.max(1, Math.round(dynamic.peak_max_duration_s / 60)) : dynamicEstMins;
  const peakTimeDiffMins = shortest && dynamic ? Math.max(0, sPeakMins - dPeakMins) : 0;

  return {
    shortest,
    dynamic,
    fastestChoice,
    timeDiffMins: isFinite(timeDiffMins) ? timeDiffMins : 0,
    peakTimeDiffMins: isFinite(peakTimeDiffMins) ? peakTimeDiffMins : 0,
    aborted,
  };
}


// ---------------------------------------------------------------------------
// Incident Reporting API Client
// ---------------------------------------------------------------------------

export async function reportIncident(
  type: IncidentType,
  lat: number,
  lng: number,
  heading?: number | null,
  roadName?: string,
  sessionId?: string
): Promise<{ status: string; incident?: RoadIncident; message?: string }> {
  try {
    const res = await fetch(`${getApiBase()}/incidents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type,
        lat,
        lng,
        heading: heading ?? null,
        road_name: roadName ?? null,
        session_id: sessionId ?? null,
      }),
    });
    return await res.json();
  } catch (err) {
    console.error('Failed to report incident:', err);
    return { status: 'error', message: 'Failed to submit report' };
  }
}

export async function fetchActiveIncidents(params?: {
  minLat?: number;
  minLng?: number;
  maxLat?: number;
  maxLng?: number;
  lat?: number;
  lng?: number;
  radiusM?: number;
}): Promise<RoadIncident[]> {
  try {
    const url = new URL(`${getApiBase()}/incidents`);
    if (params) {
      if (params.minLat !== undefined) url.searchParams.set('min_lat', params.minLat.toString());
      if (params.minLng !== undefined) url.searchParams.set('min_lng', params.minLng.toString());
      if (params.maxLat !== undefined) url.searchParams.set('max_lat', params.maxLat.toString());
      if (params.maxLng !== undefined) url.searchParams.set('max_lng', params.maxLng.toString());
      if (params.lat !== undefined) url.searchParams.set('lat', params.lat.toString());
      if (params.lng !== undefined) url.searchParams.set('lng', params.lng.toString());
      if (params.radiusM !== undefined) url.searchParams.set('radius_m', params.radiusM.toString());
    }
    const res = await fetch(url.toString());
    const data = await res.json();
    return data.incidents || [];
  } catch (err) {
    console.error('Failed to fetch active incidents:', err);
    return [];
  }
}

export async function verifyIncident(
  incidentId: string,
  vote: 'yes' | 'no',
  sessionId?: string
): Promise<{ status: string; message?: string }> {
  try {
    const res = await fetch(`${getApiBase()}/incidents/${incidentId}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vote, session_id: sessionId }),
    });
    return await res.json();
  } catch (err) {
    console.error('Failed to verify incident:', err);
    return { status: 'error', message: 'Network error verifying incident' };
  }
}


/** Name and address of a point on the map (Google Geocoder, already loaded with the map). Always resolves, with a fallback. */
export async function reverseGeocode(lat: number, lng: number): Promise<{ name: string; address: string }> {
  const fallback = { name: 'Dropped pin', address: `${lat.toFixed(5)}, ${lng.toFixed(5)}` };
  if (typeof window === 'undefined' || !(window as any).google?.maps?.Geocoder) return fallback;
  try {
    const geocoder = new (window as any).google.maps.Geocoder();
    const answer: any = await Promise.race([
      geocoder.geocode({ location: { lat, lng } }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('geocoder timeout')), 4000)),
    ]);
    const best = answer?.results?.[0];
    if (!best?.formatted_address) return fallback;
    return { name: shortPlaceName(best.formatted_address), address: best.formatted_address };
  } catch {
    return fallback;
  }
}
