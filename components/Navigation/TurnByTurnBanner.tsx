'use client';

import React from 'react';
import {
  ArrowUp,
  ArrowUpLeft,
  ArrowUpRight,
  CornerUpLeft,
  CornerUpRight,
  RotateCcw,
  Flag,
  Volume2,
  VolumeX,
  Loader2,
  TriangleAlert,
} from 'lucide-react';
import { TurnManeuver } from '@/lib/types';
import { maneuverTitle, formatManeuverDistance } from '@/lib/geo';
import { CONTINUE_BEYOND_M } from '@/lib/instructions';
import type { NavState } from '@/hooks/useNavigationEngine';

interface TurnByTurnBannerProps {
  /** the next turn ahead (from the engine) */
  currentManeuver: TurnManeuver | null;
  /** the one after it, shown as "Then ..." */
  nextManeuver: TurnManeuver | null;
  distanceToManeuverMeters: number;
  currentRoadName?: string | null;
  navState?: NavState;
  voiceEnabled: boolean;
  onToggleVoice: () => void;
}

const ICON_CLASS = 'w-8 h-8 text-white stroke-[2.5]';

export function maneuverIcon(type?: TurnManeuver['type'], className = ICON_CLASS) {
  switch (type) {
    case 'turn_left':
      return <CornerUpLeft className={className} />;
    case 'slight_left':
      return <ArrowUpLeft className={className} />;
    case 'turn_right':
      return <CornerUpRight className={className} />;
    case 'slight_right':
      return <ArrowUpRight className={className} />;
    case 'u_turn':
      return <RotateCcw className={className} />;
    case 'arrive':
      return <Flag className={className} />;
    default:
      return <ArrowUp className={className} />;
  }
}

export const TurnByTurnBanner: React.FC<TurnByTurnBannerProps> = ({
  currentManeuver,
  nextManeuver,
  distanceToManeuverMeters,
  currentRoadName,
  navState = 'following',
  voiceEnabled,
  onToggleVoice,
}) => {
  const rerouting = navState === 'rerouting';
  const offRoute = navState === 'off_route';
  const approaching = navState === 'approaching';

  const voiceButton = (
    <button
      type="button"
      onClick={onToggleVoice}
      className={`w-11 h-11 rounded-full flex items-center justify-center border transition-colors shrink-0 active:scale-95 ${
        voiceEnabled ? 'bg-white/20 border-white/30 text-white' : 'bg-black/25 border-white/10 text-white/70'
      }`}
      title={voiceEnabled ? 'Mute voice guidance' : 'Turn on voice guidance'}
      aria-label={voiceEnabled ? 'Mute voice guidance' : 'Turn on voice guidance'}
    >
      {voiceEnabled ? <Volume2 className="w-5 h-5" /> : <VolumeX className="w-5 h-5" />}
    </button>
  );

  // Off route / rerouting: one clear state, no stale turn instruction
  if (rerouting || offRoute) {
    return (
      <div className="w-full max-w-lg mx-auto font-sans relative z-[1000] px-2 sm:px-0">
        <div className="bg-[#b06000] text-white p-3.5 rounded-2xl shadow-2xl flex items-center gap-3">
          <div className="w-12 h-12 rounded-xl bg-black/15 flex items-center justify-center shrink-0">
            {rerouting ? <Loader2 className="w-7 h-7 animate-spin" /> : <TriangleAlert className="w-7 h-7" />}
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-lg font-black leading-tight">{rerouting ? 'Rerouting…' : 'You are off route'}</div>
            <div className="text-sm text-white/85">Finding the best way from where you are</div>
          </div>
          {voiceButton}
        </div>
      </div>
    );
  }

  // Nothing to do for a while: say so, and keep the far-off turn in the "Then" line.
  const carryOn = !!currentManeuver && currentManeuver.type !== 'arrive' && distanceToManeuverMeters > CONTINUE_BEYOND_M;
  const title = carryOn
    ? currentRoadName
      ? `Continue on ${currentRoadName}`
      : 'Continue in the same direction'
    : currentManeuver
    ? maneuverTitle(currentManeuver)
    : currentRoadName
    ? `Continue on ${currentRoadName}`
    : 'Continue in the same direction';
  const dist = currentManeuver ? formatManeuverDistance(distanceToManeuverMeters) : '';
  const thenManeuver = carryOn ? currentManeuver : currentManeuver?.type !== 'arrive' ? nextManeuver : null;
  const then = thenManeuver ? maneuverTitle(thenManeuver) : null;

  return (
    <div className="w-full max-w-lg mx-auto font-sans relative z-[1000] px-2 sm:px-0">
      <div
        className={`text-white p-3.5 rounded-2xl shadow-2xl shadow-black/40 transition-colors ${
          approaching ? 'bg-[#0a6b38]' : 'bg-[#0b8043]'
        }`}
      >
        <div className="flex items-center gap-3">
          {/* arrow with the distance under it */}
          <div className="w-[72px] flex flex-col items-center shrink-0">
            {maneuverIcon(carryOn ? 'straight' : currentManeuver?.type, 'w-11 h-11 text-white stroke-[2.75]')}
            {dist && <div className="text-base font-black leading-none mt-1 tabular-nums">{dist}</div>}
          </div>

          <div className="flex-1 min-w-0">
            <div className="text-2xl font-black text-white leading-tight line-clamp-2">{title}</div>
          </div>

          {voiceButton}
        </div>
      </div>

      {then && (
        <div className="inline-flex max-w-full items-center gap-2 text-sm text-white bg-[#08632f] px-3 py-1.5 rounded-b-xl ml-2 shadow-lg">
          <span className="font-bold">Then</span>
          {maneuverIcon(thenManeuver?.type, 'w-5 h-5 text-white stroke-[2.5] shrink-0')}
          <span className="font-semibold truncate">{then}</span>
        </div>
      )}
    </div>
  );
};

export default TurnByTurnBanner;
