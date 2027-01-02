'use client';

import React, { useState } from 'react';
import { CircleDot, Play, Square, Trash2, Check, Sparkles, Loader2, Route } from 'lucide-react';
import { Point, RecordingPhase } from '@/lib/types';
import { RecorderStateSnapshot } from '@/lib/routeRecorder';

interface RecordRoutePanelProps {
  phase: RecordingPhase;
  origin: Point | null;
  destination: Point | null;
  snapshot: RecorderStateSnapshot | null;
  elapsedSec: number;
  speedKmh: number;
  onStartRecording: () => void;
  onStopAndReview: () => void;
  onSaveRecording: (tags: string[], surfaceRating?: string, note?: string) => void;
  onCancel: () => void;
}

const CONTEXT_TAGS = [
  { id: 'inner_cross_street', label: 'Inner cross street' },
  { id: '2w_cut_through', label: '2W cut-through' },
  { id: 'avoided_signal', label: 'Avoided signal' },
  { id: 'less_traffic', label: 'Less traffic' },
];

const SURFACE_OPTIONS = [
  { id: 'smooth', label: 'Smooth' },
  { id: 'narrow', label: 'Narrow' },
  { id: 'bumpy', label: 'Bumpy' },
];

function formatStopwatch(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const RecordRoutePanel: React.FC<RecordRoutePanelProps> = ({
  phase,
  origin,
  destination,
  snapshot,
  elapsedSec,
  speedKmh,
  onStartRecording,
  onStopAndReview,
  onSaveRecording,
  onCancel,
}) => {
  const [selectedTags, setSelectedTags] = useState<string[]>(['inner_cross_street']);
  const [surface, setSurface] = useState<string>('smooth');
  const [note, setNote] = useState('');

  if (phase === 'idle') return null;

  const toggleTag = (id: string) => {
    setSelectedTags((prev) => (prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]));
  };

  return (
    <div className="fixed bottom-2.5 sm:bottom-5 left-2.5 right-2.5 sm:left-1/2 sm:-translate-x-1/2 sm:w-full sm:max-w-xl z-[1000] font-sans pb-[env(safe-area-inset-bottom)]">
      <div className="bg-[#0f172a] rounded-2xl p-3.5 shadow-2xl shadow-black/90 border border-emerald-500/40 space-y-3">
        {phase === 'setup' && (
          <>
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-1.5 text-emerald-400 text-xs font-black uppercase tracking-wider font-mono">
                  <Route className="w-3.5 h-3.5" />
                  <span>Record a Shorter Route</span>
                </div>
                <p className="text-[11px] text-slate-300 mt-1">
                  Your start is locked to <b>your live GPS location</b>. Pick your Destination above, then tap <b>Start Journey</b> — we&apos;ll draw &amp; save your route as you move.
                </p>
              </div>
              <button
                type="button"
                onClick={onCancel}
                className="text-[11px] text-slate-400 hover:text-white px-2 py-1 rounded-lg bg-slate-800/80 cursor-pointer shrink-0"
              >
                Cancel
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2 text-[11px] bg-slate-900/90 p-2.5 rounded-xl border border-slate-800">
              <div className="truncate">
                <span className="text-emerald-400 font-bold uppercase text-[9px] block">From (Your Live GPS)</span>
                <span className="text-slate-200 font-semibold">{origin ? (origin.name || 'My Location') : 'Acquiring GPS...'}</span>
              </div>
              <div className="truncate">
                <span className="text-slate-500 font-bold uppercase text-[9px] block">To (Destination)</span>
                <span className="text-slate-200 font-semibold">{destination?.name || 'Pick destination above'}</span>
              </div>
            </div>

            <button
              type="button"
              disabled={!origin || !destination}
              onClick={onStartRecording}
              className="w-full py-2.5 px-4 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-black text-xs flex items-center justify-center gap-2 transition cursor-pointer disabled:cursor-not-allowed shadow-lg shadow-emerald-500/20"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>{origin && destination ? 'Start Journey (Record)' : 'Set Source & Destination First'}</span>
            </button>
          </>
        )}

        {phase === 'recording' && snapshot && (
          <>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="flex items-center gap-1.5 text-emerald-400 text-xs font-black font-mono uppercase">
                  <CircleDot className="w-3.5 h-3.5 animate-pulse text-rose-400" />
                  <span>Recording Route</span>
                </span>
                {snapshot.arrivedNearDestination && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-400/40">
                    Near destination
                  </span>
                )}
              </div>
              <span className="text-[11px] font-mono text-slate-400">
                {snapshot.points.length} GPS pts
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2 bg-slate-900/90 p-2.5 rounded-xl border border-slate-800 text-center font-mono">
              <div>
                <div className="text-[9px] uppercase text-slate-400">Time</div>
                <div className="text-base font-black text-white">{formatStopwatch(elapsedSec)}</div>
              </div>
              <div>
                <div className="text-[9px] uppercase text-slate-400">Distance</div>
                <div className="text-base font-black text-emerald-400">{(snapshot.distanceM / 1000).toFixed(2)} km</div>
              </div>
              <div>
                <div className="text-[9px] uppercase text-slate-400">Speed</div>
                <div className="text-base font-black text-sky-400">{speedKmh} km/h</div>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onCancel}
                className="px-3 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-xs flex items-center gap-1.5 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5 text-rose-400" />
                <span>Discard</span>
              </button>
              <button
                type="button"
                onClick={onStopAndReview}
                className="flex-1 py-2.5 px-4 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black text-xs flex items-center justify-center gap-1.5 cursor-pointer shadow-lg shadow-emerald-500/20"
              >
                <Square className="w-3.5 h-3.5 fill-slate-950" />
                <span>Reached Destination · Save</span>
              </button>
            </div>
          </>
        )}

        {(phase === 'review' || phase === 'saving') && snapshot && (
          <>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-emerald-400 text-xs font-black font-mono uppercase">
                <Sparkles className="w-3.5 h-3.5" />
                <span>How did you go?</span>
              </div>
              <span className="text-xs font-mono font-bold text-white">
                {(snapshot.distanceM / 1000).toFixed(2)} km · {formatStopwatch(elapsedSec)}
              </span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {CONTEXT_TAGS.map((t) => {
                const active = selectedTags.includes(t.id);
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => toggleTag(t.id)}
                    className={`px-2.5 py-1 rounded-full text-[11px] font-bold border transition cursor-pointer ${
                      active
                        ? 'bg-emerald-500/20 border-emerald-400 text-emerald-300'
                        : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1.5 text-[11px]">
              <span className="text-slate-400 font-semibold mr-1">Road feel:</span>
              {SURFACE_OPTIONS.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSurface(s.id)}
                  className={`px-2 py-0.5 rounded-lg border font-bold cursor-pointer ${
                    surface === s.id
                      ? 'bg-sky-500/20 border-sky-400 text-sky-300'
                      : 'bg-slate-900 border-slate-700 text-slate-400'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>

            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Optional note (e.g. cut via 19th Main lane)"
              maxLength={120}
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-400"
            />

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={phase === 'saving'}
                onClick={onCancel}
                className="px-3 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-xs cursor-pointer disabled:opacity-50"
              >
                Discard
              </button>
              <button
                type="button"
                disabled={phase === 'saving'}
                onClick={() => onSaveRecording(selectedTags, surface, note)}
                className="flex-1 py-2.5 px-4 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60 shadow-lg shadow-emerald-500/20"
              >
                {phase === 'saving' ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Saving & Matching Roads...</span>
                  </>
                ) : (
                  <>
                    <Check className="w-3.5 h-3.5 stroke-[3]" />
                    <span>Save Route to DB</span>
                  </>
                )}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default RecordRoutePanel;
