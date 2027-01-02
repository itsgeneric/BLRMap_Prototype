'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import dynamic from 'next/dynamic';
import {
  Point,
  RouteMode,
  RouteResponse,
  SimPeakMode,
  ThemeMode,
  ToastMessage,
  TripSummary,
  RoadIncident,
} from '@/lib/types';
import { fetchRoute, fetchBothRoutes, timeRoutes, fetchActiveIncidents, reverseGeocode } from '@/lib/api';
import { directIsQuicker } from '@/lib/routeTiming';
import { createLatest } from '@/lib/latest';
import { applyPinAction, PinAction } from '@/lib/pinActions';
import { haversineMeters, pathLengthMeters } from '@/lib/geo';
import { keepScreenOn } from '@/lib/keepAwake';
import { startBackground, updateBackground, stopBackground } from '@/lib/background';
import { setPipEnabled, onPipModeChange } from '@/lib/pip';
import { navNotice } from '@/lib/navNotification';
import { buildRoute, projectOnRoute } from '@/lib/mapMatching';
import { CONTINUE_BEYOND_M } from '@/lib/instructions';
import { useGPS } from '@/hooks/useGPS';
import { useNavigationEngine } from '@/hooks/useNavigationEngine';
import { useTripEta } from '@/hooks/useTripEta';
import { voiceGuidance } from '@/lib/speech';
import { startTrip, completeTrip, reportReroute } from '@/lib/tripTracker';
import { useRouteRecorder } from '@/hooks/useRouteRecorder';

import { TopSearchBar } from '@/components/Navigation/TopSearchBar';
import { ModeSelector } from '@/components/Navigation/ModeSelector';
import { TurnByTurnBanner } from '@/components/Navigation/TurnByTurnBanner';
import { NavigationFooter } from '@/components/Navigation/NavigationFooter';
import { BottomActionBar } from '@/components/Navigation/BottomActionBar';
import { RecordRoutePanel } from '@/components/Recording/RecordRoutePanel';
import { ToastContainer } from '@/components/UI/Toast';
import { ArrivalModal } from '@/components/Navigation/ArrivalModal';
import { IncidentReportModal } from '@/components/Navigation/IncidentReportModal';
import { PlaceSheet } from '@/components/Navigation/PlaceSheet';
import { PipOverlay } from '@/components/Navigation/PipOverlay';
import { Loader2, Bike, Route as RouteIcon } from 'lucide-react';

// Dynamic SSR-disabled GoogleMapContainer
const MapContainer = dynamic(
  () => import('@/components/Map/GoogleMapContainer').then((mod) => mod.GoogleMapContainer),
  {
    ssr: false,
    loading: () => (
      <div className="w-full h-full bg-slate-950 flex flex-col items-center justify-center text-sky-400 font-mono text-xs gap-3">
        <Loader2 className="w-8 h-8 animate-spin text-sky-400" />
        <span>Loading Bengaluru Google Maps Engine...</span>
      </div>
    ),
  }
);

const ROUTE_DEBOUNCE_MS = 250;
const THEME_KEY = 'blr_nav_theme';
/** how close the rider must still be to a better route that arrives after the quick one, for it to take over */
const UPGRADE_WITHIN_M = 40;

/** Identifies what a route was calculated for, so an old route is never offered for a new choice. */
const tripKey = (from: Point | null, to: Point | null, mode: RouteMode, simPeak: SimPeakMode = 'auto') =>
  from && to ? `${from.lat},${from.lng}|${to.lat},${to.lng}|${mode}|${simPeak}` : '';

export default function NavigationApp() {
  const [theme, setTheme] = useState<ThemeMode>('light');
  useEffect(() => {
    try {
      if (localStorage.getItem(THEME_KEY) === 'dark') setTheme('dark');
    } catch (e) {}
  }, []);
  const toggleTheme = useCallback(() => {
    setTheme((current) => {
      const next: ThemeMode = current === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem(THEME_KEY, next);
      } catch (e) {}
      return next;
    });
  }, []);
  const [origin, setOrigin] = useState<Point | null>(null);
  const [destination, setDestination] = useState<Point | null>(null);
  const [activeInput, setActiveInput] = useState<'origin' | 'destination'>('origin');
  const [mode, setMode] = useState<RouteMode>('shortest');
  const [simPeak, setSimPeak] = useState<SimPeakMode>('auto');
  const toggleSimPeak = useCallback(() => {
    setSimPeak((current) => (current === 'peak' ? 'auto' : 'peak'));
  }, []);
  const [routeData, setRouteData] = useState<RouteResponse | null>(null);
  const [shortestRouteData, setShortestRouteData] = useState<RouteResponse | null>(null);
  const [dynamicRouteData, setDynamicRouteData] = useState<RouteResponse | null>(null);
  const [selectedRouteType, setSelectedRouteType] = useState<'shortest' | 'dynamic'>('shortest');
  const [loading, setLoading] = useState(false);
  const [routeFor, setRouteFor] = useState(''); // tripKey() of the route on screen
  const [isRerouting, setIsRerouting] = useState(false);
  const [isFollowingCamera, setIsFollowingCamera] = useState(true);
  const [voiceEnabled, setVoiceEnabled] = useState(true);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [tripSummary, setTripSummary] = useState<TripSummary | null>(null);
  const [activeIncidents, setActiveIncidents] = useState<RoadIncident[]>([]);
  const [isInPip, setIsInPip] = useState(false);

  const routeAbortControllerRef = useRef<AbortController | null>(null);
  // "Latest request wins": only the newest route request may change the screen (see lib/latest.ts)
  const latestRoute = useRef(createLatest());
  // The place dropped by press-and-hold, waiting for the rider to choose Directions / Start here
  const [droppedPin, setDroppedPin] = useState<Point | null>(null);
  const [pinResolving, setPinResolving] = useState(false);
  // A slow GPS or place-name answer must not overwrite what the rider has done in the meantime
  const latestGpsOrigin = useRef(createLatest());
  const latestPinName = useRef(createLatest());
  const tripStartTimeRef = useRef<number>(0);
  const activeJourneyIdRef = useRef<string | null>(null);
  const reroutedRef = useRef(false); // this trip replaced the planned route (or is trying to)
  const arrivedAtRef = useRef<string | null>(null); // where this trip arrived, for the last notification
  const endTripRef = useRef<() => void>(() => {}); // "End trip" on the notification
  const cancelRerouteRef = useRef<(() => void) | null>(null);
  // Stable ref so onRerouteNeeded can call rerouteFromPosition even before it's defined
  const rerouteFromPositionRef = useRef<((lat: number, lng: number) => void) | null>(null);

  // Live crowd-reported incidents fetching & periodic refresh
  const refreshIncidents = useCallback(async () => {
    try {
      const list = await fetchActiveIncidents();
      setActiveIncidents(list);
    } catch (err) {
      console.error('Failed to refresh incidents:', err);
    }
  }, []);

  useEffect(() => {
    refreshIncidents();
    const interval = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) refreshIncidents(); // 30s live poll, only while visible
    }, 30000);
    return () => clearInterval(interval);
  }, [refreshIncidents]);

  // Toast Helpers (Reserved only for genuine errors)
  const addToast = useCallback((text: string, type: ToastMessage['type'] = 'error', duration = 4000) => {
    const id = `${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    setToasts((prev) => (prev.some((t) => t.text === text) ? prev : [...prev, { id, text, type, duration }]));
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, duration);
  }, []);

  const removeToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // hasConfirmedRoute: user has explicitly clicked a route card in compare mode
  // When true, the alternate ghost polyline is hidden from the map.
  const [hasConfirmedRoute, setHasConfirmedRoute] = useState(false);

  // Single Centralized GPS & Compass Hook
  const {
    gpsPosition: realGpsPosition,
    deviceHeading,
    isLocating,
    getCurrentLocation,
    requestCompassPermission,
  } = useGPS();

  const gpsRef = useRef(realGpsPosition);
  gpsRef.current = realGpsPosition;

  const clearRecordedTripState = useCallback(() => {
    if (routeAbortControllerRef.current) routeAbortControllerRef.current.abort();
    latestRoute.current.invalidate();
    latestGpsOrigin.current.invalidate();
    setLoading(false);
    setOrigin(null);
    setDestination(null);
    setRouteData(null);
    setShortestRouteData(null);
    setDynamicRouteData(null);
    setRouteFor('');
    setDroppedPin(null);
    setActiveInput('origin');
  }, []);

  const recorder = useRouteRecorder({
    gpsPosition: realGpsPosition,
    simPeak,
    onNotify: addToast,
    onSessionEnd: clearRecordedTripState,
  });

  // Check if Origin is user's current live location
  const isOriginMyLocation = useMemo(() => {
    if (!origin) return false;
    const name = (origin.name || '').toLowerCase();
    const addr = (origin.address || '').toLowerCase();
    if (
      name.includes('my location') ||
      addr.includes('my location') ||
      name.includes('current location') ||
      addr.includes('current location')
    ) {
      return true;
    }
    // Check if within 80m of current GPS fix
    if (realGpsPosition && realGpsPosition.lat && realGpsPosition.lng) {
      const dist = haversineMeters(origin.lat, origin.lng, realGpsPosition.lat, realGpsPosition.lng);
      if (dist < 80) return true;
    }
    return false;
  }, [origin, realGpsPosition]);

  // Turn-by-Turn Navigation Engine Hook
  const {
    isNavigating,
    navState,
    progress,
    nearestSegmentIndex,
    distanceToManeuverMeters,
    remainingMeters,
    currentManeuver,
    nextManeuver,
    currentRoadName,
    startNavigation,
    stopNavigation,
  } = useNavigationEngine({
    routeData,
    gpsPosition: realGpsPosition,
    voiceEnabled,
    isRerouting,
    onRerouteNeeded: (info) => {
      // Log the off-route event to the backend for analytics
      if (info && activeJourneyIdRef.current) {
        const timeSinceStart = tripStartTimeRef.current > 0
          ? Math.round((Date.now() - tripStartTimeRef.current) / 1000)
          : 0;
        reportReroute(
          activeJourneyIdRef.current,
          info.lat,
          info.lng,
          info.distanceOffRouteM,
          timeSinceStart
        );
      }
      // Reroute FROM the current GPS position, not from the original origin
      if (info && destination) {
        rerouteFromPositionRef.current?.(info.lat, info.lng);
      }
    },
    onArrival: ({ travelledMeters }) => {
      if (reroutedRef.current) cancelRerouteRef.current?.();
      arrivedAtRef.current = destination?.name || 'Destination';
      const timeTakenSec = Math.max(1, Math.round((Date.now() - tripStartTimeRef.current) / 1000));
      // distance actually travelled (counted along the route, so rerouting and GPS jitter do not distort it)
      const distKm = travelledMeters > 50 ? travelledMeters / 1000 : routeData?.distance_km || 0;
      if (voiceEnabled) voiceGuidance.speak('You have arrived', true);
      const summary: TripSummary = {
        distanceKm: distKm,
        timeTakenSec,
        avgSpeedKmh: distKm > 0 ? distKm / (timeTakenSec / 3600) : 0,
        originName: origin?.name || 'Start Point',
        destinationName: destination?.name || 'Destination',
      };
      setTripSummary(summary);
      if (activeJourneyIdRef.current) {
        completeTrip(activeJourneyIdRef.current, summary);
      }
    },
  });

  // The screen stays on for as long as a trip is running, and only then.
  useEffect(() => {
    if (!isNavigating) return;
    void keepScreenOn(true);
    // a browser drops its wake lock when the page is hidden: take it again on return
    const again = () => {
      if (typeof document !== 'undefined' && !document.hidden) void keepScreenOn(true);
    };
    document.addEventListener?.('visibilitychange', again);
    return () => {
      document.removeEventListener?.('visibilitychange', again);
      void keepScreenOn(false);
    };
  }, [isNavigating]);

  // Remaining time, arrival time and speedometer: one model for all of them (lib/eta.ts).
  // progress is measured along the drawn line, so the total must be that line's length too
  const routeTotalM = useMemo(() => pathLengthMeters(routeData?.path), [routeData?.path]);
  const trip = useTripEta({
    isNavigating,
    totalM: routeTotalM,
    plannedDurationS: routeData?.duration_s ?? null,
    remainingM: remainingMeters || routeTotalM,
    gpsPosition: realGpsPosition,
  });

  // Navigation carries on in the background: the native service runs for exactly as long as the trip does.
  useEffect(() => {
    if (!isNavigating) return;
    arrivedAtRef.current = null;
    void startBackground(
      { title: 'Navigating', text: '' },
      { onEnd: () => endTripRef.current(), onProblem: (message) => addToast(message, 'warning', 8000) }
    ).then((visible) => {
      if (!visible) addToast('Allow notifications to see the next turn while the app is in the background.', 'info', 7000);
    });
    return () => {
      const arrived = arrivedAtRef.current;
      void stopBackground(arrived ? { title: 'You have arrived', text: arrived } : undefined);
    };
  }, [isNavigating, addToast]);

  // The notification follows the turn banner.
  const notice = navNotice({
    rerouting: isRerouting,
    maneuver: currentManeuver,
    distanceToManeuverM: distanceToManeuverMeters,
    currentRoadName,
    remainingS: trip.remainingS,
    remainingM: remainingMeters || routeTotalM,
    arrivalMs: trip.arrivalMs,
  });
  useEffect(() => {
    if (isNavigating) void updateBackground({ title: notice.title, text: notice.text });
  }, [isNavigating, notice.title, notice.text]);

  // Picture-in-Picture (PiP): enable floating window on Home press during a trip, and listen for window transitions.
  useEffect(() => onPipModeChange(setIsInPip), []);
  useEffect(() => {
    void setPipEnabled(isNavigating);
  }, [isNavigating]);

  // The route starts and ends on the nearest road. When that is far from a pin, say so instead of leaving the rider to
  // wonder why the line stops short.
  const notifySnap = useCallback(
    (res: RouteResponse) => {
      const parts: string[] = [];
      const start = res.origin_snap?.distance_m ?? 0;
      const end = res.destination_snap?.distance_m ?? 0;
      if (start > 75) parts.push(`The route starts ${Math.round(start)} m from your start point`);
      const googleApproach = res.arrival === 'google_approach';
      if (end > 75 && !googleApproach) parts.push(`The route ends ${Math.round(end)} m from your destination`);
      if (parts.length > 0) addToast(`${parts.join('. ')}: no road in our map goes closer.`, 'info', 6000);
      if (googleApproach) {
        addToast(
          `No road goes right to your destination. The route ends where Google Maps approaches it, about ${Math.round(end)} m away.`,
          'info',
          8000
        );
      }
      if (res.road_check === 'failed') {
        addToast('Part of this route uses a road that Google Maps does not have. Check it before you ride.', 'warning', 8000);
      } else if (res.road_check === 'unavailable') {
        addToast('The roads on this route could not be checked with Google.', 'warning', 6000);
      }
    },
    [addToast]
  );

  // Route Fetch Function (for initial + mode change loads).
  // Answers of superseded requests are dropped: they never show an error, never clear the route, never touch the spinner.
  const loadRoute = useCallback(async () => {
    if (routeAbortControllerRef.current) {
      routeAbortControllerRef.current.abort();
    }

    // While recording (or setting up a custom shortcut recording), do NOT compute or show normal routes on the map.
    if (recorder.phase !== 'idle' || !origin || !destination) {
      latestRoute.current.invalidate();
      setLoading(false);
      setRouteData(null);
      setShortestRouteData(null);
      setDynamicRouteData(null);
      return;
    }

    const controller = new AbortController();
    routeAbortControllerRef.current = controller;
    const token = latestRoute.current.begin();
    // Reset confirmation on every new fetch: show both routes again
    setHasConfirmedRoute(false);

    setLoading(true);
    try {
      if (mode === 'fastest') {
        const both = await fetchBothRoutes(origin, destination, controller.signal, simPeak);
        if (!latestRoute.current.isCurrent(token) || both.aborted) return;
        setShortestRouteData(both.shortest);
        setDynamicRouteData(both.dynamic);

        const chosenType = both.fastestChoice;
        setSelectedRouteType(chosenType);

        const activeRes = both[chosenType] || both.shortest || both.dynamic;
        if (activeRes && activeRes.path && activeRes.path.length > 0) {
          setRouteData(activeRes);
          notifySnap(activeRes);
          setRouteFor(tripKey(origin, destination, mode, simPeak));
        } else {
          setRouteData(null);
          addToast('Could not calculate fastest route comparison.', 'error');
        }
      } else {
        const res = await fetchRoute(mode, origin, destination, controller.signal, { simPeak });
        if (!latestRoute.current.isCurrent(token) || res.aborted) return;
        if (res.status === 'success' && res.path && res.path.length > 0) {
          setRouteData(res);
          notifySnap(res);
          setRouteFor(tripKey(origin, destination, mode, simPeak));
          if (mode === 'shortest') {
            setShortestRouteData(res);
            setDynamicRouteData(null);
            setSelectedRouteType('shortest');
          } else {
            setDynamicRouteData(res);
            setShortestRouteData(null);
            setSelectedRouteType('dynamic');
          }
        } else {
          setRouteData(null);
          setShortestRouteData(null);
          setDynamicRouteData(null);
          addToast(res.message || 'No viable route found between these locations.', 'error');
        }
      }
    } catch (err: any) {
      if (!latestRoute.current.isCurrent(token) || err?.name === 'AbortError') return;
      addToast('Failed to calculate route. Check backend connection.', 'error');
    } finally {
      if (latestRoute.current.isCurrent(token)) setLoading(false);
    }
  }, [origin, destination, mode, simPeak, recorder.phase, addToast, notifySnap]);

  /**
   * Reroute from an arbitrary GPS position to the destination.
   * Called ONLY by the navigation engine when the user goes off-route.
   * Uses the current GPS coordinates as the new origin — NOT the original start point.
   */
  const rerouteFromPosition = useCallback(async (fromLat: number, fromLng: number) => {
    if (!destination) return;

    // Abort any in-flight route request; its answer (if it still arrives) must not overwrite the new route
    if (routeAbortControllerRef.current) {
      routeAbortControllerRef.current.abort();
    }
    const token = latestRoute.current.begin();
    routeAbortControllerRef.current = new AbortController();
    reroutedRef.current = true;

    setIsRerouting(true);

    const rerouteOrigin: Point = {
      lat: fromLat,
      lng: fromLng,
      name: 'Current Position',
      address: 'GPS Reroute Point',
    };

    // Use the same mode as the active route (prefer 'shortest' or 'dynamic', not 'fastest')
    const rerouteMode: RouteMode = mode === 'fastest' ? selectedRouteType : mode;

    const signal = routeAbortControllerRef.current.signal;
    const usable = (res: RouteResponse) => res.status === 'success' && !!res.path && res.path.length > 0;
    const show = (res: RouteResponse) => {
      // Replace active routeData with the new rerouted path.
      // Keep origin/destination state unchanged so UI labels stay correct.
      setRouteData(res);
      if (rerouteMode === 'dynamic') {
        setDynamicRouteData(res);
      } else {
        setShortestRouteData(res);
      }
    };

    try {
      // A Dynamic route takes the server much longer to work out. So ask for the quick one first and ride it at once,
      // then switch to the Dynamic route when it arrives, if the rider is still on it.
      let shownQuick: RouteResponse | null = null;
      if (rerouteMode === 'dynamic') {
        const quick = await fetchRoute('shortest', rerouteOrigin, destination, signal, { live: false, simPeak });
        if (quick.aborted || !latestRoute.current.isCurrent(token)) return;
        if (usable(quick)) {
          show(quick);
          shownQuick = quick;
          setIsRerouting(false);
          if (voiceEnabled) voiceGuidance.speak('New route found');
        }
      }

      const res = await fetchRoute(rerouteMode, rerouteOrigin, destination, signal, { plain: true, live: !shownQuick, simPeak });
      if (res.aborted || !latestRoute.current.isCurrent(token)) return;

      if (usable(res)) {
        if (shownQuick) {
          // switch only if live traffic does not favour the route already being ridden
          const [quickTimed, betterTimed] = await timeRoutes([shownQuick, res]);
          if (!latestRoute.current.isCurrent(token)) return;
          const here = gpsRef.current;
          const off = here ? projectOnRoute(buildRoute(res.path!), here.lat, here.lng).distanceM : 0;
          if (off <= UPGRADE_WITHIN_M && !directIsQuicker(quickTimed, betterTimed)) show(betterTimed);
        } else {
          show(res);
          if (voiceEnabled) voiceGuidance.speak('New route found');
        }
      } else if (!shownQuick) {
        addToast('Could not reroute from your position. Stay on course.', 'warning');
      }
    } catch (err: any) {
      if (err.name !== 'AbortError' && latestRoute.current.isCurrent(token)) {
        addToast('Rerouting failed. Check backend connection.', 'error');
      }
    } finally {
      if (latestRoute.current.isCurrent(token)) setIsRerouting(false);
    }
  }, [destination, mode, selectedRouteType, simPeak, addToast, voiceEnabled]);

  // Keep the ref always pointing to the latest version of rerouteFromPosition
  // so the navigation engine can call it via a stable ref without stale closures
  rerouteFromPositionRef.current = rerouteFromPosition;

  // Fetch the route whenever origin, destination or mode changes. Debounced, so several quick changes make ONE request.
  useEffect(() => {
    const timer = setTimeout(() => {
      void loadRoute();
    }, ROUTE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [loadRoute]);

  // Route Type Switcher (Shortest vs Dynamic)
  // Also marks the selection as confirmed — removes alternate ghost line.
  const handleSelectRouteType = useCallback(
    (type: 'shortest' | 'dynamic', confirmed = false) => {
      setSelectedRouteType(type);
      if (confirmed) setHasConfirmedRoute(true);
      const target = type === 'dynamic' ? dynamicRouteData : shortestRouteData;
      if (target) {
        setRouteData(target);
      }
    },
    [shortestRouteData, dynamicRouteData]
  );

  // Select Origin Handler
  const handleSelectOrigin = useCallback((loc: Point | null) => {
    if (recorder.phase !== 'idle' && loc !== null) {
      addToast('Start location stays on your current GPS while recording a route.', 'info', 3000);
      return;
    }
    latestGpsOrigin.current.invalidate();
    setOrigin(loc);
    if (loc && !destination) {
      setActiveInput('destination');
    }
  }, [destination, recorder.phase, addToast]);

  // Use Current GPS as Origin
  const handleUseGpsOrigin = useCallback(async () => {
    const token = latestGpsOrigin.current.begin();
    try {
      const pos = await getCurrentLocation();
      if (!latestGpsOrigin.current.isCurrent(token)) return;
      setOrigin({
        lat: pos.lat,
        lng: pos.lng,
        name: 'My Location',
        address: 'Current GPS Location',
      });
      if (!destination) {
        setActiveInput('destination');
      }
    } catch (err: any) {
      if (!latestGpsOrigin.current.isCurrent(token)) return;
      addToast('Could not acquire GPS position. Ensure location services are enabled.', 'error');
    }
  }, [getCurrentLocation, destination, addToast]);

  // Enter "Know a shorter route? Record" mode: clear any previous route and anchor Start onto the rider's own live GPS.
  const handleOpenRecorder = useCallback(() => {
    if (routeAbortControllerRef.current) routeAbortControllerRef.current.abort();
    latestRoute.current.invalidate();
    setLoading(false);
    setRouteData(null);
    setShortestRouteData(null);
    setDynamicRouteData(null);
    setDroppedPin(null);

    if (realGpsPosition?.lat && realGpsPosition?.lng) {
      setOrigin({
        lat: realGpsPosition.lat,
        lng: realGpsPosition.lng,
        name: 'My Location',
        address: 'Current GPS Location',
      });
    } else {
      setOrigin(null);
    }
    void handleUseGpsOrigin();
    setActiveInput('destination');
    recorder.openSetup();
  }, [realGpsPosition, handleUseGpsOrigin, recorder]);

  // Select Destination Handler: with no start chosen yet, start from the rider's own location
  const handleSelectDestination = useCallback(
    (loc: Point | null) => {
      setDestination(loc);
      if (loc && !origin) void handleUseGpsOrigin();
    },
    [origin, handleUseGpsOrigin]
  );

  // Press-and-hold on the map: drop a pin and show the card (name looked up in the background)
  const handleLongPress = useCallback((position: { lat: number; lng: number }) => {
    const fallback: Point = {
      lat: position.lat,
      lng: position.lng,
      name: 'Dropped pin',
      address: `${position.lat.toFixed(5)}, ${position.lng.toFixed(5)}`,
    };
    setDroppedPin(fallback);
    setPinResolving(true);
    const token = latestPinName.current.begin();
    reverseGeocode(position.lat, position.lng).then((place) => {
      if (!latestPinName.current.isCurrent(token)) return; // the rider has pressed somewhere else since
      // only if the same pin is still showing (the rider may have pressed somewhere else meanwhile)
      setDroppedPin((current) =>
        current && current.lat === position.lat && current.lng === position.lng
          ? { ...current, name: place.name, address: place.address }
          : current
      );
      setPinResolving(false);
    });
  }, []);

  const handlePinAction = useCallback(
    (action: PinAction) => {
      if (!droppedPin) return;
      if (recorder.phase !== 'idle' && action === 'start_here') {
        setDroppedPin(null);
        addToast('Start location is locked to your live GPS while recording.', 'info', 3000);
        return;
      }
      const next = applyPinAction(action, droppedPin, { origin, destination });
      setDroppedPin(null);
      latestGpsOrigin.current.invalidate();
      if (recorder.phase === 'idle') {
        setOrigin(next.origin);
      }
      setDestination(next.destination);
      if (next.needGpsOrigin && recorder.phase === 'idle') void handleUseGpsOrigin();
      else if (next.origin && !next.destination) setActiveInput('destination');
    },
    [droppedPin, origin, destination, handleUseGpsOrigin, recorder.phase, addToast]
  );

  // Start Navigation Handlers
  const handleStartNavigation = useCallback(
    (chosenRoute?: 'shortest' | 'dynamic') => {
      const typeToUse = chosenRoute || selectedRouteType;
      const targetRoute =
        typeToUse === 'dynamic'
          ? dynamicRouteData || routeData
          : shortestRouteData || routeData;

      if (!targetRoute?.path) return;
      setSelectedRouteType(typeToUse);
      setRouteData(targetRoute);
      tripStartTimeRef.current = Date.now();
      reroutedRef.current = false;
      activeJourneyIdRef.current = targetRoute.journey_id || null;
      if (activeJourneyIdRef.current) {
        startTrip(activeJourneyIdRef.current, origin, destination);
      }
      setDroppedPin(null);
      requestCompassPermission();
      voiceGuidance.unlock(); // phones only allow speech after a tap: this is that tap
      startNavigation();
      setIsFollowingCamera(true);
    },
    [routeData, shortestRouteData, dynamicRouteData, selectedRouteType, startNavigation, requestCompassPermission, addToast, origin, destination]
  );

  // If the device cannot speak (no speech engine / no voice installed), say so once instead of staying silently mute.
  useEffect(() => {
    return voiceGuidance.onProblem((reason) => {
      addToast(
        reason === 'unsupported'
          ? "Voice guidance isn't available on this device"
          : `Voice guidance couldn't start (${reason}). Check the phone's text-to-speech settings`,
        'warning',
        6000
      );
    });
  }, [addToast]);

  // Preview Route Handler (Fits bounds to show full route)
  const handleStartPreview = useCallback((chosenRoute?: 'shortest' | 'dynamic') => {
    if (chosenRoute) {
      handleSelectRouteType(chosenRoute);
    }
    setIsFollowingCamera(false);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('fit-route-bounds'));
    }
  }, [handleSelectRouteType]);

  /** Drop a reroute that is still on its way: its answer must not arrive after the trip is over. */
  const cancelPendingReroute = useCallback(() => {
    routeAbortControllerRef.current?.abort();
    latestRoute.current.invalidate();
    setIsRerouting(false);
    setLoading(false);
  }, []);
  cancelRerouteRef.current = cancelPendingReroute;

  const handleEndNavigation = useCallback(() => {
    stopNavigation();
    if (reroutedRef.current) {
      // back to browsing: show the planned trip again, not the piece that started where the rider left the route
      reroutedRef.current = false;
      cancelPendingReroute();
      setRouteFor('');
      void loadRoute();
    }
  }, [stopNavigation, cancelPendingReroute, loadRoute]);

  endTripRef.current = handleEndNavigation;

  const handleRecenter = useCallback(() => {
    setIsFollowingCamera(true);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('recenter-map'));
    }
  }, []);

  // After a finished trip: clear everything and go back to the normal starting map, centred on the rider.
  // (The selected route mode is kept; it is a preference, not trip state.)
  const resetToStart = useCallback(() => {
    stopNavigation();
    latestGpsOrigin.current.invalidate();
    setDroppedPin(null);
    setTripSummary(null);
    setOrigin(null);
    setDestination(null);
    setRouteData(null);
    setShortestRouteData(null);
    setDynamicRouteData(null);
    setHasConfirmedRoute(false);
    setActiveInput('origin');
    activeJourneyIdRef.current = null;
    tripStartTimeRef.current = 0;
    setIsFollowingCamera(true);
    if (typeof window !== 'undefined') {
      // after React has applied the cleared state, so the map recentres as "browsing" (flat, north-up), not "navigating"
      setTimeout(() => window.dispatchEvent(new CustomEvent('recenter-map')), 120);
    }
  }, [stopNavigation]);

  // Listen for user panning/dragging the map to unlink camera follow
  useEffect(() => {
    const handleCameraUnlink = () => setIsFollowingCamera(false);
    window.addEventListener('camera-unlinked', handleCameraUnlink);
    return () => window.removeEventListener('camera-unlinked', handleCameraUnlink);
  }, []);

  return (
    <div className="relative w-screen h-screen h-[100dvh] overflow-hidden flex flex-col font-sans select-none bg-slate-950">
      {/* Toast Notifications */}
      {!isInPip && <ToastContainer toasts={toasts} onDismiss={removeToast} />}

      {/* Arrival Completion Summary Modal */}
      {!isInPip && <ArrivalModal summary={tripSummary} onDone={resetToStart} />}

      {/* Card for a pin dropped by press-and-hold */}
      {!isNavigating && !isInPip && (
        <PlaceSheet
          pin={droppedPin}
          resolving={pinResolving}
          hasOrigin={!!origin}
          onAction={handlePinAction}
          onClose={() => setDroppedPin(null)}
        />
      )}

      {/* Google Maps-style Incident Reporting Button & Modal */}
      {!isInPip && (
        <IncidentReportModal
          isNavigating={isNavigating}
          currentLat={realGpsPosition?.lat ?? origin?.lat ?? routeData?.path?.[0]?.[0]}
          currentLng={realGpsPosition?.lng ?? origin?.lng ?? routeData?.path?.[0]?.[1]}
          currentHeading={deviceHeading || realGpsPosition?.heading}
          currentRoadName={currentRoadName ?? currentManeuver?.road_name}
          activeIncidents={activeIncidents}
          onIncidentReported={(newInc) => {
            setActiveIncidents((prev) => [newInc, ...prev.filter((i) => i.id !== newInc.id)]);
            addToast(`Reported: ${newInc.title}`, 'success', 3000);
          }}
          onIncidentUpdated={refreshIncidents}
          onReportFailed={() => addToast('Your report could not be sent. Check your connection and try again.', 'warning', 5000)}
        />
      )}

      {/* Fullscreen Map Canvas */}
      <MapContainer
        origin={origin}
        destination={destination}
        activeInput={activeInput}
        routePath={recorder.phase !== 'idle' ? null : routeData?.path || null}
        alternateRoutePath={
          // Only show the ghost alternate route while both routes are loaded, unconfirmed, and NOT recording
          recorder.phase === 'idle' && mode === 'fastest' && shortestRouteData && dynamicRouteData && !hasConfirmedRoute
            ? selectedRouteType === 'dynamic'
              ? shortestRouteData?.path
              : dynamicRouteData?.path
            : null
        }
        selectedRouteType={selectedRouteType}
        onSelectRouteType={handleSelectRouteType}
        traveledIndex={nearestSegmentIndex}
        displayPosition={progress ? { lat: progress.displayLat, lng: progress.displayLng } : null}
        navHeading={progress?.heading ?? null}
        routePoint={progress ? { lat: progress.routeLat, lng: progress.routeLng } : null}
        gpsPosition={realGpsPosition}
        deviceHeading={deviceHeading}
        theme={theme}
        onToggleTheme={toggleTheme}
        turnPoint={
          isNavigating && currentManeuver && currentManeuver.type !== 'arrive' && distanceToManeuverMeters <= CONTINUE_BEYOND_M
            ? { lat: currentManeuver.lat, lng: currentManeuver.lng }
            : null
        }
        mode={mode}
        isFollowingCamera={isFollowingCamera}
        isNavigating={isNavigating}
        isRecording={recorder.phase === 'recording'}
        isInPip={isInPip}
        trafficIntervals={isNavigating || recorder.phase !== 'idle' ? null : routeData?.traffic_intervals}
        recordedPath={recorder.phase === 'recording' || recorder.phase === 'review' ? recorder.recordedPath : null}
        communityShortcutCoords={
          isNavigating || recorder.phase !== 'idle'
            ? null
            : routeData?.community_shortcuts_used?.map((s) => s.coords).filter((c) => c.length >= 2) ?? null
        }
        activeIncidents={activeIncidents}
        droppedPin={droppedPin}
        onLongPress={handleLongPress}
        onRecenter={handleRecenter}
        onCameraUnlink={() => setIsFollowingCamera(false)}
      />

      {isInPip ? (
        <PipOverlay
          isNavigating={isNavigating}
          currentManeuver={currentManeuver}
          distanceToManeuverMeters={distanceToManeuverMeters}
          currentRoadName={currentRoadName}
          navState={isRerouting ? 'rerouting' : navState}
          remainingSeconds={trip.remainingS}
          arrivalMs={trip.arrivalMs}
          remainingMeters={remainingMeters || routeTotalM}
          speedKmh={trip.speedKmh}
          tripSummary={tripSummary}
        />
      ) : (
        <>
          {/* Floating Top UI Layer */}
          <div className="absolute top-2 sm:top-4 left-2 right-2 sm:left-4 sm:right-4 z-20 space-y-2 pointer-events-none safe-top">
            {/* Top Header Bar with Brand and Mode Selector (hidden while riding: the room goes to the turn banner) */}
            <div className={`${isNavigating ? 'hidden ' : ''}pointer-events-auto max-w-lg mx-auto w-full space-y-1.5 sm:space-y-2`}>
              {/* Header Row */}
              <div className="flex items-center justify-between gap-2 sm:gap-3">
                {/* Brand Logo Pill */}
                <div className="bg-[#0f172a]/95 backdrop-blur-md border border-slate-700/80 px-2.5 py-1.5 sm:px-2.5 sm:py-1 rounded-xl sm:rounded-xl flex items-center gap-1.5 text-[11px] sm:text-[11px] font-mono font-bold tracking-widest text-slate-200 shadow-md shrink-0">
                  <Bike className="w-3.5 h-3.5 sm:w-3.5 sm:h-3.5 text-sky-400" />
                  <span>
                    BLR<b className="text-lime-400 font-black">NAV</b>
                  </span>
                </div>

                {/* Desktop Mode Selector */}
                {!isNavigating && (
                  <div className="hidden sm:flex flex-1 justify-end">
                    <ModeSelector mode={mode} onSelectMode={setMode} simPeak={simPeak} onToggleSimPeak={toggleSimPeak} />
                  </div>
                )}
              </div>

              {/* Mobile Mode Selector (Centered responsive tabs) */}
              {!isNavigating && (
                <div className="flex sm:hidden justify-center w-full">
                  <ModeSelector mode={mode} onSelectMode={setMode} simPeak={simPeak} onToggleSimPeak={toggleSimPeak} />
                </div>
              )}

              {/* Crowdsourced shortcut recording entry */}
              {!isNavigating && recorder.phase === 'idle' && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    onClick={handleOpenRecorder}
                    className="px-3 py-1 rounded-full bg-[#0f172a]/90 hover:bg-slate-800 border border-emerald-500/40 text-emerald-300 text-[11px] font-bold flex items-center gap-1.5 shadow-md transition cursor-pointer active:scale-95"
                  >
                    <RouteIcon className="w-3 h-3 text-emerald-400" />
                    <span>Know a shorter route? Record</span>
                    {recorder.savedCount > 0 && (
                      <span className="px-1.5 py-0.2 rounded-full bg-emerald-500/20 text-emerald-300 text-[10px] font-mono">
                        {recorder.savedCount}
                      </span>
                    )}
                  </button>
                </div>
              )}
            </div>

            {/* Search Bar Input (When not navigating and not mid-recording) */}
            {!isNavigating && recorder.phase !== 'recording' && (
              <div className="pointer-events-auto">
                <TopSearchBar
                  origin={origin}
                  destination={destination}
                  activeInput={activeInput}
                  setActiveInput={setActiveInput}
                  onSelectOrigin={handleSelectOrigin}
                  onSelectDestination={handleSelectDestination}
                  onUseGpsOrigin={handleUseGpsOrigin}
                  gpsLoading={isLocating}
                  lockOriginToGps={recorder.phase !== 'idle'}
                  onSwap={() => {
                    latestGpsOrigin.current.invalidate();
                    const temp = origin;
                    setOrigin(destination);
                    setDestination(temp);
                  }}
                  onClear={() => {
                    latestGpsOrigin.current.invalidate();
                    setDroppedPin(null);
                    if (recorder.phase === 'idle') setOrigin(null);
                    setDestination(null);
                    setRouteData(null);
                    setActiveInput(recorder.phase === 'idle' ? 'origin' : 'destination');
                    if (recorder.phase === 'idle') handleEndNavigation();
                  }}
                  isNavigating={isNavigating}
                />
              </div>
            )}

            {/* Turn-by-Turn Navigation Header Banner */}
            {isNavigating && (
              <div className="pointer-events-auto">
                <TurnByTurnBanner
                  currentManeuver={currentManeuver}
                  nextManeuver={nextManeuver}
                  distanceToManeuverMeters={distanceToManeuverMeters}
                  currentRoadName={currentRoadName}
                  navState={isRerouting ? 'rerouting' : navState}
                  voiceEnabled={voiceEnabled}
                  onToggleVoice={() => setVoiceEnabled(!voiceEnabled)}
                />
              </div>
            )}
          </div>

          {/* Floating Bottom Navigation Controls & Drawer */}
          <div className="pointer-events-none">
            {isNavigating ? (
              <div className="pointer-events-auto">
                <NavigationFooter
                  remainingSeconds={trip.remainingS}
                  arrivalMs={trip.arrivalMs}
                  speedKmh={trip.speedKmh}
                  remainingMeters={remainingMeters || routeTotalM}
                  isFollowingCamera={isFollowingCamera}
                  onRecenter={handleRecenter}
                  onEndNavigation={handleEndNavigation}
                />
              </div>
            ) : recorder.phase !== 'idle' ? (
              <div className="pointer-events-auto">
                <RecordRoutePanel
                  phase={recorder.phase}
                  origin={origin}
                  destination={destination}
                  snapshot={recorder.snapshot}
                  elapsedSec={recorder.elapsedSec}
                  speedKmh={trip.speedKmh}
                  onStartRecording={() => {
                    if (origin && destination) {
                      void recorder.startRecording(origin, destination);
                    }
                  }}
                  onStopAndReview={() => void recorder.stopAndReview()}
                  onSaveRecording={(tags, surface, note) => void recorder.saveRecording(tags, surface, note)}
                  onCancel={() => void recorder.closeRecorder()}
                />
              </div>
            ) : (
              routeData?.path && routeFor === tripKey(origin, destination, mode, simPeak) && (
                <div className="pointer-events-auto">
                  <BottomActionBar
                    routeData={routeData}
                    shortestRouteData={shortestRouteData}
                    dynamicRouteData={dynamicRouteData}
                    selectedRouteType={selectedRouteType}
                    onSelectRouteType={(type) => handleSelectRouteType(type, true)}
                    mode={mode}
                    isOriginMyLocation={isOriginMyLocation}
                    onStartNavigation={handleStartNavigation}
                    onStartPreview={handleStartPreview}
                  />
                </div>
              )
            )}
          </div>

          {/* Rerouting Banner — shown briefly while new route is being calculated */}
          {isRerouting && (
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-50 pointer-events-none">
              <div className="glass-panel-heavy px-5 py-3 rounded-2xl flex items-center gap-3 text-amber-400 font-bold text-xs shadow-2xl border border-amber-500/40 animate-in fade-in zoom-in-95 duration-200">
                <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
                <span>Rerouting from your position...</span>
              </div>
            </div>
          )}

          {/* Loading Spinner Overlay */}
          {loading && (
            <div className="absolute inset-0 bg-slate-950/40 backdrop-blur-xs z-50 flex items-center justify-center pointer-events-none">
              <div className="glass-panel-heavy px-5 py-3 sm:px-5 sm:py-3 rounded-2xl sm:rounded-2xl flex items-center gap-2.5 sm:gap-3 text-sky-400 font-bold text-xs sm:text-xs shadow-2xl border border-slate-700/80">
                <Loader2 className="w-4 h-4 sm:w-4 sm:h-4 animate-spin text-sky-400" />
                <span>Finding optimal Bangalore route...</span>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
