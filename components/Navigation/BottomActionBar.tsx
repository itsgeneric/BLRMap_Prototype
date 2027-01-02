'use client';

import React, { useState, useEffect, useRef } from 'react';
import { Navigation, Eye, List, ChevronUp, ChevronDown, Check, Zap } from 'lucide-react';
import { RouteResponse, RouteMode, TrafficStatus } from '@/lib/types';
import { formatDistance, maneuverTitle } from '@/lib/geo';
import { maneuverIcon } from './TurnByTurnBanner';
import { routeMinutes } from '@/lib/eta';

interface BottomActionBarProps {
  routeData: RouteResponse | null;
  shortestRouteData?: RouteResponse | null;
  dynamicRouteData?: RouteResponse | null;
  selectedRouteType?: 'shortest' | 'dynamic';
  onSelectRouteType?: (type: 'shortest' | 'dynamic') => void;
  mode: RouteMode;
  isOriginMyLocation: boolean;
  onStartNavigation: (chosenRoute?: 'shortest' | 'dynamic') => void;
  onStartPreview: (chosenRoute?: 'shortest' | 'dynamic') => void;
}

function sourceLabel(source?: RouteResponse['time_source']): string {
  if (source === 'live') return 'Live traffic';
  if (source === 'peak_sim') return 'Peak Sim';
  return 'Estimate';
}

function sourcePillClass(source?: RouteResponse['time_source']): string {
  if (source === 'live') return 'text-emerald-400 bg-emerald-500/10 border-emerald-500/25';
  if (source === 'peak_sim') return 'text-orange-300 bg-orange-500/15 border-orange-500/30';
  return 'text-slate-400 bg-slate-500/10 border-slate-500/20';
}

function trafficStatusText(status?: TrafficStatus): string | null {
  if (status === 'severe') return 'Traffic very bad';
  if (status === 'heavy') return 'Traffic bad';
  if (status === 'moderate') return 'Moderate traffic';
  if (status === 'clear') return 'Traffic clear';
  return null;
}

function trafficStatusClass(status?: TrafficStatus): string {
  if (status === 'severe') return 'text-rose-300 bg-rose-500/15 border-rose-500/35';
  if (status === 'heavy') return 'text-orange-300 bg-orange-500/15 border-orange-500/35';
  if (status === 'moderate') return 'text-amber-300 bg-amber-500/15 border-amber-500/30';
  return 'text-emerald-300 bg-emerald-500/10 border-emerald-500/25';
}

function peakMaxMinutes(route: RouteResponse | null | undefined, currentMins: number): number | null {
  if (!route?.peak_max_duration_s || route.peak_max_duration_s <= 0) return null;
  const maxMins = Math.max(1, Math.round(route.peak_max_duration_s / 60));
  if (maxMins > currentMins || route.traffic_status === 'heavy' || route.traffic_status === 'severe' || route.sim_peak_mode === 'peak') {
    return maxMins;
  }
  return null;
}

export const BottomActionBar: React.FC<BottomActionBarProps> = ({
  routeData,
  shortestRouteData,
  dynamicRouteData,
  selectedRouteType = 'shortest',
  onSelectRouteType,
  mode,
  isOriginMyLocation,
  onStartNavigation,
  onStartPreview,
}) => {
  const [showSteps, setShowSteps] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  // The panel's height changes (comparison cards, steps list). Publish how much of the screen it covers, measured from the
  // bottom, so the map's compass and Re-center buttons always sit above it (see GoogleMapContainer).
  const visible = !!routeData?.path && routeData.path.length >= 2;
  useEffect(() => {
    const el = panelRef.current;
    if (!visible || !el || typeof ResizeObserver === 'undefined') return;
    const root = document.documentElement;
    const publish = () =>
      root.style.setProperty('--route-panel-height', `${Math.ceil(window.innerHeight - el.getBoundingClientRect().top)}px`);
    const observer = new ResizeObserver(publish);
    observer.observe(el);
    window.addEventListener('resize', publish);
    publish();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', publish);
      root.style.removeProperty('--route-panel-height');
    };
  }, [visible]);

  const isFastestMode = mode === 'fastest' && (shortestRouteData || dynamicRouteData);

  if (!routeData?.path || routeData.path.length < 2) return null;

  const maneuvers = routeData.maneuvers || [];
  const distanceKm = routeData.distance_km || 0;

  // Durations: one model for every route (lib/eta.ts routeMinutes = the server's planned duration), the same one the
  // navigation screen starts from.
  const shortestDurationMins = shortestRouteData ? routeMinutes(shortestRouteData) : 0;
  const dynamicDurationMins = dynamicRouteData ? routeMinutes(dynamicRouteData) : 0;

  const currentDurationMins = isFastestMode
    ? selectedRouteType === 'dynamic'
      ? dynamicDurationMins
      : shortestDurationMins
    : routeMinutes(routeData);

  const timeDiffMins = Math.abs(shortestDurationMins - dynamicDurationMins);
  const isDynamicFaster = dynamicDurationMins < shortestDurationMins;

  const sPeakMins = peakMaxMinutes(shortestRouteData, shortestDurationMins);
  const dPeakMins = peakMaxMinutes(dynamicRouteData, dynamicDurationMins);
  const peakDiffMins =
    shortestRouteData?.peak_max_duration_s && dynamicRouteData?.peak_max_duration_s
      ? Math.max(
          0,
          Math.max(1, Math.round(shortestRouteData.peak_max_duration_s / 60)) -
            Math.max(1, Math.round(dynamicRouteData.peak_max_duration_s / 60))
        )
      : 0;

  const singlePeakMax = peakMaxMinutes(routeData, currentDurationMins);
  const singleTrafficText = trafficStatusText(routeData.traffic_status);

  const handlePreviewClick = (chosen?: 'shortest' | 'dynamic') => {
    if (typeof window !== 'undefined' && 'vibrate' in navigator) navigator.vibrate(8);
    setShowSteps(!showSteps);
    if (chosen && onSelectRouteType) onSelectRouteType(chosen);
    onStartPreview(chosen);
  };

  const handleStartClick = (chosen?: 'shortest' | 'dynamic') => {
    if (typeof window !== 'undefined' && 'vibrate' in navigator) navigator.vibrate(12);
    if (chosen && onSelectRouteType) onSelectRouteType(chosen);
    onStartNavigation(chosen);
  };

  return (
    <div ref={panelRef} className="fixed bottom-2.5 sm:bottom-5 left-2.5 right-2.5 sm:left-1/2 sm:-translate-x-1/2 sm:w-full sm:max-w-xl z-[1000] font-sans pb-[env(safe-area-inset-bottom)] transition-all animate-in fade-in slide-in-from-bottom-3 duration-200">
      <div className="bg-[#0f172a] rounded-2xl sm:rounded-2xl p-3 sm:p-3.5 shadow-2xl shadow-black/90 border border-slate-700/80 space-y-2 sm:space-y-2.5">
        {/* Visual Drawer Handle */}
        <div className="flex justify-center -mt-1 sm:hidden">
          <div className="w-8 h-1 rounded-full bg-slate-700"></div>
        </div>

        {/* FASTEST COMPARE MODE: Dual Interactive Route Cards */}
        {isFastestMode && shortestRouteData && dynamicRouteData ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 text-[11px] font-mono font-bold text-slate-400">
              <span className="flex items-center gap-1 text-amber-400 shrink-0">
                <span>⚡ Comparing Routes</span>
              </span>
              <span className="text-right truncate">
                {timeDiffMins > 0 ? (
                  <span className={isDynamicFaster ? 'text-pink-400' : 'text-sky-400'}>
                    {isDynamicFaster
                      ? `Dynamic saves ${timeDiffMins} min${peakDiffMins > timeDiffMins ? ` · up to ${peakDiffMins} min in peak` : ''}`
                      : `Shortest saves ${timeDiffMins} min${peakDiffMins > 0 ? ` · Dynamic saves up to ${peakDiffMins} min in peak` : ''}`}
                  </span>
                ) : peakDiffMins > 0 ? (
                  <span className="text-pink-400">Similar now · Dynamic saves up to {peakDiffMins} min in peak</span>
                ) : (
                  <span className="text-slate-400">Similar travel time</span>
                )}
              </span>
            </div>

            {/* Comparison Cards Grid */}
            <div className="grid grid-cols-2 gap-2">
              {/* Shortest Route Card */}
              <button
                type="button"
                onClick={() => onSelectRouteType && onSelectRouteType('shortest')}
                className={`p-2.5 sm:p-2.5 rounded-xl sm:rounded-xl border text-left transition-all cursor-pointer relative ${
                  selectedRouteType === 'shortest'
                    ? 'bg-sky-500/10 border-sky-400 shadow-md shadow-sky-500/15 ring-1 ring-sky-400'
                    : 'bg-slate-900/80 border-slate-700/80 hover:bg-slate-850 opacity-75 hover:opacity-100'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-sky-400 flex items-center gap-1 font-mono">
                    <Navigation className="w-3 h-3 text-sky-400" />
                    Shortest
                  </span>
                  {selectedRouteType === 'shortest' && (
                    <span className="w-4 h-4 rounded-full bg-sky-400 text-slate-950 flex items-center justify-center text-[10px]">
                      <Check className="w-3 h-3 stroke-[3]" />
                    </span>
                  )}
                </div>
                <div className="mt-1 flex items-baseline gap-1">
                  <span className="text-lg sm:text-xl font-black text-white font-mono">
                    {shortestDurationMins} min
                  </span>
                  <span className="text-[11px] font-bold text-slate-400 font-mono">
                    ({shortestRouteData.distance_km?.toFixed(1)} km)
                  </span>
                </div>
                <div className="text-[10px] text-slate-400 mt-0.5 truncate font-medium">
                  Direct · {sourceLabel(shortestRouteData.time_source)}
                </div>
                {(sPeakMins !== null || shortestRouteData.traffic_status) && (
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-[9px] font-bold">
                    {sPeakMins !== null && (
                      <span className="px-1.5 py-0.5 rounded bg-orange-500/15 text-orange-300 border border-orange-500/30 font-mono">
                        Up to {sPeakMins} min peak
                      </span>
                    )}
                    {trafficStatusText(shortestRouteData.traffic_status) && (
                      <span className={`px-1.5 py-0.5 rounded border ${trafficStatusClass(shortestRouteData.traffic_status)}`}>
                        {trafficStatusText(shortestRouteData.traffic_status)}
                      </span>
                    )}
                  </div>
                )}
              </button>

              {/* Dynamic Traffic Route Card */}
              <button
                type="button"
                onClick={() => onSelectRouteType && onSelectRouteType('dynamic')}
                className={`p-2.5 sm:p-2.5 rounded-xl sm:rounded-xl border text-left transition-all cursor-pointer relative ${
                  selectedRouteType === 'dynamic'
                    ? 'bg-pink-500/10 border-pink-400 shadow-md shadow-pink-500/15 ring-1 ring-pink-400'
                    : 'bg-slate-900/80 border-slate-700/80 hover:bg-slate-850 opacity-75 hover:opacity-100'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-pink-400 flex items-center gap-1 font-mono">
                    <Zap className="w-3 h-3 text-pink-400" />
                    Dynamic (2W)
                  </span>
                  {selectedRouteType === 'dynamic' && (
                    <span className="w-4 h-4 rounded-full bg-pink-400 text-slate-950 flex items-center justify-center text-[10px]">
                      <Check className="w-3 h-3 stroke-[3]" />
                    </span>
                  )}
                </div>
                <div className="mt-1 flex items-baseline gap-1">
                  <span className="text-lg sm:text-xl font-black text-white font-mono">
                    {dynamicDurationMins} min
                  </span>
                  <span className="text-[11px] font-bold text-slate-400 font-mono">
                    ({dynamicRouteData.distance_km?.toFixed(1)} km)
                  </span>
                </div>
                <div className="text-[10px] text-slate-400 mt-0.5 truncate font-medium">
                  2-wheeler · {sourceLabel(dynamicRouteData.time_source)}
                </div>
                {(dPeakMins !== null || dynamicRouteData.traffic_label || dynamicRouteData.traffic_status) && (
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-[9px] font-bold">
                    {dPeakMins !== null && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-200 border border-slate-600/60 font-mono">
                        Up to {dPeakMins} min peak
                      </span>
                    )}
                    {dynamicRouteData.traffic_status && (
                      <span className={`px-1.5 py-0.5 rounded border ${trafficStatusClass(dynamicRouteData.traffic_status)}`}>
                        {(dynamicRouteData.congested_nodes_avoided ?? 0) > 0 && dynamicRouteData.traffic_status === 'clear'
                          ? `Avoids ${dynamicRouteData.congested_nodes_avoided} jams`
                          : trafficStatusText(dynamicRouteData.traffic_status)}
                      </span>
                    )}
                    {(dynamicRouteData.community_shortcuts_used?.length ?? 0) > 0 && (
                      <span className="px-1.5 py-0.5 rounded border bg-teal-500/15 text-teal-300 border-teal-400/35">
                        Rider Shortcut ({dynamicRouteData.community_shortcuts_used![0].sample_count})
                      </span>
                    )}
                  </div>
                )}
              </button>
            </div>
          </div>
        ) : (
          /* STANDARD SINGLE ROUTE HEADER */
          <div className="flex items-center justify-between gap-2 sm:gap-2.5">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-1.5 sm:gap-2">
                <span className="text-xl sm:text-2xl font-black text-white font-mono">
                  {currentDurationMins} min
                </span>
                <span className="text-xs sm:text-sm font-bold text-slate-300 font-mono">
                  ({distanceKm.toFixed(1)} km)
                </span>
                <span
                  className={`text-[9px] sm:text-[11px] font-bold px-1.5 py-0.5 rounded-md border ${sourcePillClass(routeData.time_source)}`}
                >
                  {sourceLabel(routeData.time_source)}
                </span>
                {singleTrafficText && (
                  <span className={`text-[9px] sm:text-[11px] font-bold px-1.5 py-0.5 rounded-md border ${trafficStatusClass(routeData.traffic_status)}`}>
                    {singleTrafficText}
                  </span>
                )}
                {(routeData.community_shortcuts_used?.length ?? 0) > 0 && (
                  <span className="text-[9px] sm:text-[11px] font-bold px-1.5 py-0.5 rounded-md border text-teal-300 bg-teal-500/15 border-teal-400/35">
                    Rider Shortcut
                  </span>
                )}
              </div>
              {singlePeakMax !== null && (
                <div className="text-[11px] text-orange-300 font-semibold mt-0.5 flex items-center gap-1.5 truncate font-mono">
                  <span>Up to {singlePeakMax} min in peak</span>
                  {routeData.traffic_label && (
                    <>
                      <span className="text-slate-500">•</span>
                      <span className="text-slate-300 font-sans truncate">{routeData.traffic_label}</span>
                    </>
                  )}
                </div>
              )}
              <div className="text-[11px] sm:text-xs text-slate-400 font-medium mt-0.5 flex items-center gap-1.5 truncate">
                <span className="capitalize text-slate-200 font-semibold">
                  {mode === 'shortest' ? 'Shortest Distance' : routeData.route_choice === 'direct' ? 'Direct is quicker now' : 'Dynamic BLR Route'}
                </span>
                <span>•</span>
                <span>{maneuvers.length} maneuvers</span>
              </div>
            </div>

            {maneuvers.length > 0 && (
              <button
                type="button"
                onClick={() => setShowSteps(!showSteps)}
                className="px-2.5 py-1.5 sm:px-2.5 sm:py-1.5 bg-slate-800/90 hover:bg-slate-700 active:scale-95 text-slate-200 rounded-xl sm:rounded-xl text-[11px] sm:text-xs font-bold flex items-center gap-1 sm:gap-1.5 border border-slate-700 cursor-pointer shrink-0 shadow-sm transition"
              >
                <List className="w-3 h-3 sm:w-3.5 sm:h-3.5 text-sky-400" />
                <span>{showSteps ? 'Hide' : 'Steps'}</span>
                {showSteps ? (
                  <ChevronDown className="w-3 h-3 text-slate-400" />
                ) : (
                  <ChevronUp className="w-3 h-3 text-slate-400" />
                )}
              </button>
            )}
          </div>
        )}

        {/* Expandable Step-by-Step Maneuvers Drawer */}
        {showSteps && maneuvers.length > 0 && (
          <div className="bg-[#090d16] rounded-xl sm:rounded-xl p-2 sm:p-2.5 border border-slate-800 max-h-40 sm:max-h-48 overflow-y-auto space-y-1.5 no-scrollbar animate-in fade-in">
            <div className="text-[10px] sm:text-[11px] uppercase tracking-wider font-mono text-sky-400 font-bold border-b border-slate-800 pb-1 flex items-center justify-between">
              <span>Turn Instructions</span>
              <span>{maneuvers.length} Total</span>
            </div>
            {maneuvers.map((m, idx) => (
              <div
                key={idx}
                className="flex items-center justify-between gap-2 text-xs py-1.5 border-b border-slate-800/40 last:border-0"
              >
                <div className="flex items-center gap-2 min-w-0">
                  {maneuverIcon(m.type, 'w-4 h-4 text-sky-400 stroke-[2.5] shrink-0')}
                  <div className="text-slate-200 font-bold truncate text-[11px] sm:text-xs">
                    {maneuverTitle(m)}
                  </div>
                </div>
                <span className="font-mono text-sky-400 text-[10px] sm:text-[11px] shrink-0 font-bold">
                  {m.distance_m > 0 ? formatDistance(m.distance_m) : ''}
                </span>
              </div>
            ))}
          </div>
        )}

        {/* NAVIGATION ACTION BUTTONS */}
        {isFastestMode && shortestRouteData && dynamicRouteData ? (
          /* Two explicit buttons: Start Navigation Shortest & Start Navigation Dynamic Route */
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => handleStartClick('shortest')}
              className="flex-1 py-2.5 sm:py-2.5 px-3 bg-sky-500 hover:bg-sky-400 active:bg-sky-600 text-slate-950 font-black text-xs sm:text-xs rounded-xl sm:rounded-xl shadow-lg shadow-sky-500/20 transition-all flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 border border-sky-300"
            >
              <Navigation className="w-3.5 h-3.5 fill-slate-950" />
              <span>Start Navigation (Shortest)</span>
            </button>

            <button
              type="button"
              onClick={() => handleStartClick('dynamic')}
              className="flex-1 py-2.5 sm:py-2.5 px-3 bg-pink-500 hover:bg-pink-400 active:bg-pink-600 text-slate-950 font-black text-xs sm:text-xs rounded-xl sm:rounded-xl shadow-lg shadow-pink-500/20 transition-all flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 border border-pink-300"
            >
              <Zap className="w-3.5 h-3.5 fill-slate-950" />
              <span>Start Navigation (Dynamic)</span>
            </button>
          </div>
        ) : (
          /* Single start button */
          <div className="flex items-center gap-2 pt-0.5">
            {isOriginMyLocation ? (
              <button
                type="button"
                onClick={() => handleStartClick()}
                className="flex-1 py-2.5 sm:py-2.5 bg-emerald-500 hover:bg-emerald-400 active:bg-emerald-600 text-slate-950 font-black text-xs sm:text-xs rounded-xl sm:rounded-xl shadow-xl shadow-emerald-500/25 transition-all flex items-center justify-center gap-1.5 sm:gap-1.5 cursor-pointer active:scale-95"
              >
                <Navigation className="w-3.5 h-3.5 sm:w-3.5 sm:h-3.5 fill-slate-950" />
                <span>Start Navigation</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => handlePreviewClick()}
                className="flex-1 py-2.5 sm:py-2.5 bg-sky-500 hover:bg-sky-400 active:bg-sky-600 text-slate-950 font-black text-xs sm:text-xs rounded-xl sm:rounded-xl shadow-xl shadow-sky-500/25 transition-all flex items-center justify-center gap-1.5 sm:gap-1.5 cursor-pointer active:scale-95"
              >
                <Eye className="w-3.5 h-3.5 sm:w-3.5 sm:h-3.5" />
                <span>Preview Route</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default BottomActionBar;
