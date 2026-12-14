'use client';

import React from 'react';
import { Flag, Loader2, TriangleAlert } from 'lucide-react';
import { TurnManeuver, TripSummary } from '@/lib/types';
import { maneuverTitle, formatManeuverDistance, formatDistance } from '@/lib/geo';
import { formatRemaining } from '@/lib/eta';
import { CONTINUE_BEYOND_M } from '@/lib/instructions';
import { maneuverIcon } from './TurnByTurnBanner';
import type { NavState } from '@/hooks/useNavigationEngine';

interface PipOverlayProps {
  isNavigating: boolean;
  currentManeuver: TurnManeuver | null;
  distanceToManeuverMeters: number;
  currentRoadName?: string | null;
  navState?: NavState;
  remainingSeconds: number;
  arrivalMs: number;
  remainingMeters: number;
  speedKmh: number;
  tripSummary: TripSummary | null;
}

/**
 * Compact HUD rendered inside the Android Picture-in-Picture floating window.
 * Keeps the live map unobstructed while showing the next turn, remaining time/distance, and speed.
 */
export const PipOverlay: React.FC<PipOverlayProps> = ({
  isNavigating,
  currentManeuver,
  distanceToManeuverMeters,
  currentRoadName,
  navState = 'following',
  remainingSeconds,
  arrivalMs,
  remainingMeters,
  speedKmh,
  tripSummary,
}) => {
  if (!isNavigating) {
    if (tripSummary) {
      return (
        <div className="fixed inset-0 z-[1000] pointer-events-none flex flex-col justify-between p-1.5 font-sans">
          <div className="bg-[#0b8043] text-white px-2.5 py-2 rounded-xl shadow-lg flex items-center gap-2">
            <Flag className="w-5 h-5 text-white shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-xs font-black leading-tight">You Have Arrived!</div>
              <div className="text-[11px] font-semibold text-emerald-50 truncate">
                {tripSummary.destinationName || 'Destination reached'}
              </div>
            </div>
          </div>
          <div className="bg-white/95 text-slate-900 px-2.5 py-1 rounded-xl shadow-lg border border-slate-200/80 text-center text-[11px] font-bold">
            {tripSummary.distanceKm.toFixed(1)} km · Tap to view summary
          </div>
        </div>
      );
    }

    return (
      <div className="fixed inset-0 z-[1000] pointer-events-none flex flex-col justify-end p-1.5 font-sans">
        <div className="bg-slate-900/95 text-white px-2.5 py-1.5 rounded-xl shadow-lg border border-slate-700/80 text-center text-[11px] font-semibold">
          Trip ended · Tap to open
        </div>
      </div>
    );
  }

  const rerouting = navState === 'rerouting';
  const offRoute = navState === 'off_route';
  const approaching = navState === 'approaching';
  const hasEta = arrivalMs > 0;

  const carryOn =
    !!currentManeuver &&
    currentManeuver.type !== 'arrive' &&
    distanceToManeuverMeters > CONTINUE_BEYOND_M;

  const title = carryOn
    ? currentRoadName
      ? `Continue on ${currentRoadName}`
      : 'Continue straight'
    : currentManeuver
    ? maneuverTitle(currentManeuver)
    : currentRoadName
    ? `Continue on ${currentRoadName}`
    : 'Continue straight';

  const dist = currentManeuver ? formatManeuverDistance(distanceToManeuverMeters) : '';

  return (
    <div className="fixed inset-0 z-[1000] pointer-events-none flex flex-col justify-between p-1.5 font-sans">
      {/* Compact top turn banner */}
      {rerouting || offRoute ? (
        <div className="bg-[#b06000] text-white px-2.5 py-1.5 rounded-xl shadow-lg flex items-center gap-2">
          {rerouting ? (
            <Loader2 className="w-5 h-5 animate-spin shrink-0" />
          ) : (
            <TriangleAlert className="w-5 h-5 shrink-0" />
          )}
          <div className="text-xs font-black truncate">
            {rerouting ? 'Rerouting…' : 'Off route'}
          </div>
        </div>
      ) : (
        <div
          className={`text-white px-2.5 py-1.5 rounded-xl shadow-lg flex items-center gap-2 transition-colors ${
            approaching ? 'bg-[#0a6b38]' : 'bg-[#0b8043]'
          }`}
        >
          {maneuverIcon(
            carryOn ? 'straight' : currentManeuver?.type,
            'w-6 h-6 text-white stroke-[2.5] shrink-0'
          )}
          <div className="min-w-0 flex-1">
            {dist && (
              <div className="text-sm font-black leading-none tabular-nums">{dist}</div>
            )}
            <div className="text-[11px] font-bold text-emerald-50 truncate leading-tight mt-0.5">
              {title}
            </div>
          </div>
        </div>
      )}

      {/* Compact bottom ETA & speed bar */}
      <div className="bg-white/95 text-slate-900 px-2.5 py-1 rounded-xl shadow-lg border border-slate-200/80 flex items-center justify-between gap-2">
        <div className="flex items-baseline gap-1.5 min-w-0 truncate">
          <span className="text-xs font-black text-[#188038] tabular-nums">
            {hasEta ? formatRemaining(remainingSeconds) : '–'}
          </span>
          <span className="text-[11px] font-semibold text-slate-600 tabular-nums">
            · {formatDistance(remainingMeters)}
          </span>
        </div>
        <span className="text-[11px] font-black text-slate-800 tabular-nums shrink-0">
          {speedKmh} km/h
        </span>
      </div>
    </div>
  );
};

export default PipOverlay;
