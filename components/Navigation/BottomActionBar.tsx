'use client';

import React, { useState, useEffect, useRef } from 'react';
import { Navigation, Eye, List, ChevronUp, ChevronDown, Check, Zap, ArrowRight } from 'lucide-react';
import { RouteResponse, RouteMode } from '@/lib/types';
import { cleanManeuverText, formatDistance } from '@/lib/geo';
import { routeMinutes } from '@/lib/eta';
import { timeLabel, isLiveTime, comparableTimes, googleComparison } from '@/lib/timeInfo';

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
  const isShortestFaster = shortestDurationMins < dynamicDurationMins;

  const handlePreviewClick = (chosen?: 'shortest' | 'dynamic') => {
    if (typeof window !== 'undefined' && 'vibrate' in navigator) navigator.vibrate(8);
    setShowSteps(!showSteps);
    // Selecting a route for preview confirms the choice → hides the ghost line
    if (chosen && onSelectRouteType) onSelectRouteType(chosen);
    onStartPreview(chosen);
  };

  const handleStartClick = (chosen?: 'shortest' | 'dynamic') => {
    if (typeof window !== 'undefined' && 'vibrate' in navigator) navigator.vibrate(12);
    // Starting navigation confirms the route choice → hides the ghost line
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
            <div className="flex items-center justify-between text-[11px] font-mono font-bold text-slate-400">
              <span className="flex items-center gap-1 text-amber-400">
                <span>⚡ Comparing Routes</span>
              </span>
              <span>
                {!comparableTimes(shortestRouteData, dynamicRouteData) ? (
                  <span className="text-slate-400">Times can't be compared</span>
                ) : timeDiffMins > 0 ? (
                  <span className={isDynamicFaster ? 'text-pink-400' : 'text-sky-400'}>
                    {isDynamicFaster ? `Dynamic saves ${timeDiffMins} min` : `Shortest saves ${timeDiffMins} min`}
                  </span>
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
                  Direct · {timeLabel(shortestRouteData)}
                </div>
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
                  2-wheeler · {timeLabel(dynamicRouteData)}
                </div>
              </button>
            </div>
          </div>
        ) : (
          /* STANDARD SINGLE ROUTE HEADER */
          <div className="flex items-center justify-between gap-2 sm:gap-2.5">
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-1.5 sm:gap-2">
                <span className="text-xl sm:text-2xl font-black text-white font-mono">
                  {currentDurationMins} min
                </span>
                <span className="text-xs sm:text-sm font-bold text-slate-300 font-mono">
                  ({distanceKm.toFixed(1)} km)
                </span>
                {/* "Live traffic" only when this number really is Google's live time for this route */}
                <span
                  className={`text-[9px] sm:text-[11px] font-bold px-1.5 py-0.5 rounded-md border ${
                    isLiveTime(routeData)
                      ? 'text-pink-400 bg-pink-500/10 border-pink-500/20'
                      : 'text-slate-400 bg-slate-500/10 border-slate-500/20'
                  }`}
                >
                  {timeLabel(routeData)}
                </span>
              </div>
              <div className="text-[11px] sm:text-xs text-slate-400 font-medium mt-0.5 flex items-center gap-1.5 truncate">
                <span className="capitalize text-slate-200 font-semibold">
                  {mode === 'shortest' ? 'Shortest Distance' : 'Dynamic BLR Route'}
                </span>
                <span>•</span>
                <span>{maneuvers.length} maneuvers</span>
              </div>
              {googleComparison(routeData) && (
                <div
                  className={`text-[11px] sm:text-xs font-bold mt-0.5 ${
                    googleComparison(routeData)!.tone === 'faster' ? 'text-emerald-400' : 'text-slate-300'
                  }`}
                >
                  {googleComparison(routeData)!.text}
                </div>
              )}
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
                  <span className="font-mono text-slate-500 text-[10px] w-4 text-right shrink-0 font-bold">
                    {idx + 1}.
                  </span>
                  <div className="text-slate-200 font-bold truncate text-[11px] sm:text-xs">
                    {cleanManeuverText(m)}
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
