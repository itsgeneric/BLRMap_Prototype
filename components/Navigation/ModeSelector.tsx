'use client';

import React from 'react';
import { Zap, Navigation, Timer, Flame } from 'lucide-react';
import { RouteMode, SimPeakMode } from '@/lib/types';

interface ModeSelectorProps {
  mode: RouteMode;
  onSelectMode: (mode: RouteMode) => void;
  simPeak?: SimPeakMode;
  onToggleSimPeak?: () => void;
}

export const ModeSelector: React.FC<ModeSelectorProps> = ({
  mode,
  onSelectMode,
  simPeak = 'auto',
  onToggleSimPeak,
}) => {
  const modes: { id: RouteMode; label: string; shortLabel: string; icon: React.ReactNode; color: string }[] = [
    {
      id: 'shortest',
      label: 'Shortest Path',
      shortLabel: 'Shortest',
      icon: <Navigation className="w-3 h-3 sm:w-3 sm:h-3 text-lime-400 fill-lime-400/20 shrink-0" />,
      color: 'border-lime-400/40 text-lime-400 bg-lime-400/15 shadow-lime-500/20',
    },
    {
      id: 'dynamic',
      label: 'Dynamic Route',
      shortLabel: 'Dynamic',
      icon: <Zap className="w-3 h-3 sm:w-3 sm:h-3 text-pink-400 fill-pink-400/20 shrink-0" />,
      color: 'border-pink-400/40 text-pink-400 bg-pink-400/15 shadow-pink-500/20',
    },
    {
      id: 'fastest',
      label: 'Fastest (Compare)',
      shortLabel: 'Fastest',
      icon: <Timer className="w-3 h-3 sm:w-3 sm:h-3 text-amber-400 shrink-0" />,
      color: 'border-amber-400/40 text-amber-400 bg-amber-400/15 shadow-amber-500/20',
    },
  ];

  const isPeakSim = simPeak === 'peak';

  return (
    <div className="bg-[#0f172a]/95 backdrop-blur-md p-1 rounded-xl sm:rounded-xl border border-slate-700/80 flex items-center justify-center gap-1 shadow-lg w-full sm:w-auto">
      {modes.map((m) => {
        const active = mode === m.id;
        return (
          <button
            key={m.id}
            type="button"
            onClick={() => onSelectMode(m.id)}
            className={`flex-1 sm:flex-initial px-2 py-1.5 sm:px-2.5 sm:py-1 rounded-lg sm:rounded-lg text-[11px] sm:text-[11px] font-bold flex items-center justify-center gap-1 sm:gap-1.5 whitespace-nowrap transition-all border cursor-pointer active:scale-95 text-center ${
              active
                ? `${m.color} shadow-sm font-black`
                : 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
            }`}
          >
            {m.icon}
            <span className="hidden md:inline">{m.label}</span>
            <span className="inline md:hidden">{m.shortLabel}</span>
          </button>
        );
      })}

      {onToggleSimPeak && (
        <button
          type="button"
          onClick={onToggleSimPeak}
          aria-pressed={isPeakSim}
          title={isPeakSim ? 'Disable Peak Hour Simulation (use Live traffic)' : 'Simulate Bengaluru Peak Hour (5–9 PM)'}
          className={`px-2 py-1.5 sm:px-2.5 sm:py-1 rounded-lg text-[10px] sm:text-[11px] font-bold flex items-center justify-center gap-1 whitespace-nowrap transition-all border cursor-pointer active:scale-95 shrink-0 ${
            isPeakSim
              ? 'border-orange-400/60 text-orange-300 bg-orange-500/20 shadow-sm shadow-orange-500/20 font-black'
              : 'border-slate-700/60 text-slate-300 hover:text-white hover:bg-slate-800/50'
          }`}
        >
          <Flame className={`w-3 h-3 shrink-0 ${isPeakSim ? 'text-orange-400 fill-orange-400/30' : 'text-slate-400'}`} />
          <span>{isPeakSim ? 'Peak Sim ON' : 'Peak Sim'}</span>
        </button>
      )}
    </div>
  );
};

export default ModeSelector;
