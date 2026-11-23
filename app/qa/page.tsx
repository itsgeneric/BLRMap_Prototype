'use client';

/**
 * Road Check (developer tool): http://localhost:3000/qa
 *
 * Pick a start and an end (click the map, or use a preset). The backend fetches Google's two-wheeler route and
 * reports which stretches of it OUR road graph can follow:
 *   green  = our graph has a road there, in the right direction
 *   red    = no road in our graph (missing)
 *   orange = a road exists but only for the opposite direction (one-way mistake)
 * Our own route for the same trip is drawn as a purple dashed line. Switch the map to satellite to judge who is right.
 *
 * Needs the backend started with ENABLE_QA_TOOLS=true (see CLAUDE.md). Google's route is only displayed, never stored.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { APIProvider, Map as GMap, AdvancedMarker, Pin, useMap } from '@vis.gl/react-google-maps';
import { fetchQaStatus, fetchRoadCoverage } from '@/lib/api';
import { LatLng, Point, QaStatus, RoadCoverageResponse } from '@/lib/types';

const MAPS_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY;

const COLORS = {
  covered: '#34A853',
  missing: '#EA4335',
  wrong_direction: '#FB8C00',
  google: '#9AA0A6',
  ours: '#8E24AA',
} as const;

const PRESETS: { name: string; from: Point; to: Point }[] = [
  { name: 'BNMIT → MG Road', from: { lat: 12.9237, lng: 77.5714 }, to: { lat: 12.9756, lng: 77.6066 } },
  { name: 'Koramangala → Whitefield', from: { lat: 12.9352, lng: 77.6245 }, to: { lat: 12.9863, lng: 77.7346 } },
  { name: 'Electronic City → Indiranagar', from: { lat: 12.8452, lng: 77.6602 }, to: { lat: 12.9784, lng: 77.6408 } },
  { name: 'Indiranagar → Koramangala', from: { lat: 12.9784, lng: 77.6408 }, to: { lat: 12.9352, lng: 77.6245 } },
  { name: 'Whitefield → Electronic City', from: { lat: 12.9863, lng: 77.7346 }, to: { lat: 12.8452, lng: 77.6602 } },
];

const toPath = (pts: LatLng[]) => pts.map(([lat, lng]) => ({ lat, lng }));

// ---------------------------------------------------------------------------------------------- map layers

function ClickHandler({ onClick }: { onClick: (p: Point) => void }) {
  const map = useMap();
  useEffect(() => {
    if (!map) return;
    const listener = map.addListener('click', (e: google.maps.MapMouseEvent) => {
      if (!e.latLng) return;
      onClick({ lat: Number(e.latLng.lat().toFixed(6)), lng: Number(e.latLng.lng().toFixed(6)) });
    });
    return () => google.maps.event.removeListener(listener);
  }, [map, onClick]);
  return null;
}

function Layers({
  result,
  showGoogle,
  showOurs,
  focus,
}: {
  result: RoadCoverageResponse | null;
  showGoogle: boolean;
  showOurs: boolean;
  focus: { lat: number; lng: number; k: number } | null;
}) {
  const map = useMap();
  const lines = useRef<google.maps.Polyline[]>([]);

  // Draw
  useEffect(() => {
    lines.current.forEach((l) => l.setMap(null));
    lines.current = [];
    if (!map || !result || result.status !== 'success') return;

    const add = (path: LatLng[], options: google.maps.PolylineOptions) => {
      if (path.length < 2) return;
      lines.current.push(new google.maps.Polyline({ ...options, path: toPath(path), map }));
    };

    if (showGoogle && result.google) {
      add(result.google.path, { strokeColor: COLORS.google, strokeOpacity: 0.7, strokeWeight: 12, zIndex: 1 });
    }
    result.coverage?.segments.forEach((seg) =>
      add(seg.path, {
        strokeColor: COLORS[seg.kind],
        strokeOpacity: 1,
        strokeWeight: seg.kind === 'covered' ? 5 : 8,
        zIndex: seg.kind === 'covered' ? 3 : 5,
      })
    );
    if (showOurs && result.ours?.path) {
      add(result.ours.path, {
        strokeOpacity: 0,
        zIndex: 4,
        icons: [
          {
            icon: { path: 'M 0,-1 0,1', strokeOpacity: 1, strokeColor: COLORS.ours, scale: 3 },
            offset: '0',
            repeat: '14px',
          },
        ],
      });
    }
  }, [map, result, showGoogle, showOurs]);

  // Fit the map to a new result
  useEffect(() => {
    if (!map || !result || result.status !== 'success' || !result.google) return;
    const bounds = new google.maps.LatLngBounds();
    result.google.path.forEach(([lat, lng]) => bounds.extend({ lat, lng }));
    map.fitBounds(bounds, { top: 60, bottom: 60, left: 400, right: 40 });
  }, [map, result]);

  // Zoom to a gap
  useEffect(() => {
    if (!map || !focus) return;
    map.panTo({ lat: focus.lat, lng: focus.lng });
    map.setZoom(18);
  }, [map, focus]);

  useEffect(() => () => lines.current.forEach((l) => l.setMap(null)), []);
  return null;
}

// ---------------------------------------------------------------------------------------------- page

const fmtMin = (s: number | null | undefined) => (s ? `${(s / 60).toFixed(1)} min` : '–');

export default function RoadCheckPage() {
  const [status, setStatus] = useState<QaStatus | null | undefined>(undefined); // undefined = still loading
  const [from, setFrom] = useState<Point | null>(null);
  const [to, setTo] = useState<Point | null>(null);
  const [result, setResult] = useState<RoadCoverageResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [showGoogle, setShowGoogle] = useState(true);
  const [showOurs, setShowOurs] = useState(true);
  const [focus, setFocus] = useState<{ lat: number; lng: number; k: number } | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Poll the backend until the road index is ready
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const s = await fetchQaStatus();
      if (stopped) return;
      setStatus(s);
      if (s && s.enabled && !s.index_ready && !s.error) timer = setTimeout(poll, 3000);
    };
    poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const analyse = useCallback(async (a: Point, b: Point) => {
    abortRef.current?.abort();
    abortRef.current = new AbortController();
    setLoading(true);
    setResult(null);
    const res = await fetchRoadCoverage(a, b, abortRef.current.signal);
    setResult(res);
    setLoading(false);
  }, []);

  // Click flow: 1st click = start, 2nd = end, 3rd = start a new trip
  const clickCount = useRef(0);
  const onMapClick = useCallback((p: Point) => {
    clickCount.current += 1;
    if (clickCount.current % 2 === 1) {
      setFrom(p);
      setTo(null);
      setResult(null);
    } else {
      setTo(p);
    }
  }, []);

  const applyPreset = (preset: (typeof PRESETS)[number]) => {
    clickCount.current = 2;
    setFrom(preset.from);
    setTo(preset.to);
    analyse(preset.from, preset.to);
  };

  const cov = result?.status === 'success' ? result.coverage : undefined;
  const ready = !!status && status.enabled && status.index_ready;

  // Open a trip straight from a link:  /qa?from=LAT,LNG&to=LAT,LNG   (analysed as soon as the road index is ready)
  const pendingTrip = useRef<{ from: Point; to: Point } | null>(null);
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const parse = (value: string | null): Point | null => {
      if (!value) return null;
      const [lat, lng] = value.split(',').map(Number);
      return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
    };
    const a = parse(query.get('from'));
    const b = parse(query.get('to'));
    if (a && b) {
      pendingTrip.current = { from: a, to: b };
      clickCount.current = 2;
      setFrom(a);
      setTo(b);
    }
  }, []);
  useEffect(() => {
    if (ready && pendingTrip.current) {
      const { from: a, to: b } = pendingTrip.current;
      pendingTrip.current = null;
      analyse(a, b);
    }
  }, [ready, analyse]);

  if (!MAPS_KEY) {
    return (
      <div className="p-6 text-slate-100 bg-slate-900 min-h-screen">
        Set <code>NEXT_PUBLIC_GOOGLE_MAPS_KEY</code> in <code>.env</code> and restart <code>npm run dev</code>.
      </div>
    );
  }

  return (
    <div className="relative w-screen h-screen bg-slate-950">
      <APIProvider apiKey={MAPS_KEY}>
        <GMap
          defaultCenter={{ lat: 12.9716, lng: 77.5946 }}
          defaultZoom={12}
          mapId="DEMO_MAP_ID"
          gestureHandling="greedy"
          mapTypeControl={true}
          style={{ width: '100%', height: '100%' }}
        >
          <ClickHandler onClick={onMapClick} />
          <Layers result={result} showGoogle={showGoogle} showOurs={showOurs} focus={focus} />
          {from && (
            <AdvancedMarker position={from} title="Start">
              <Pin background="#1A73E8" borderColor="#1557B0" glyphColor="#FFFFFF" />
            </AdvancedMarker>
          )}
          {to && (
            <AdvancedMarker position={to} title="End">
              <Pin background="#EA4335" borderColor="#B31412" glyphColor="#FFFFFF" />
            </AdvancedMarker>
          )}
        </GMap>
      </APIProvider>

      <div className="absolute top-3 left-3 z-10 w-[min(92vw,370px)] max-h-[94vh] overflow-y-auto rounded-2xl border border-slate-700 bg-slate-900/95 p-4 text-sm text-slate-100 shadow-2xl space-y-3">
        <div>
          <div className="text-base font-bold">Road Check</div>
          <div className="text-xs text-slate-400">
            Can our road graph follow Google&apos;s two-wheeler route? Switch the map to satellite to judge who is right.
          </div>
        </div>

        {status === undefined && <div className="text-slate-400">Contacting backend…</div>}
        {status === null && (
          <div className="rounded-lg bg-red-900/40 p-3 text-red-200">
            Cannot reach the backend. Is <code>python api_server.py</code> running, and do <code>lib/api.ts</code> and{' '}
            <code>lib/tripTracker.ts</code> point at it?
          </div>
        )}
        {status && !status.enabled && (
          <div className="rounded-lg bg-amber-900/40 p-3 text-amber-200">
            QA tools are disabled on the backend. Add <code>ENABLE_QA_TOOLS=true</code> to <code>.env</code> and restart
            the backend.
          </div>
        )}
        {status?.enabled && status.error && (
          <div className="rounded-lg bg-red-900/40 p-3 text-red-200">Road index failed: {status.error}</div>
        )}
        {status?.enabled && !status.index_ready && !status.error && (
          <div className="rounded-lg bg-sky-900/40 p-3 text-sky-200">
            Building the road index in the backend (about a minute after each start)…
          </div>
        )}

        {ready && (
          <>
            <div className="space-y-1">
              <div className="text-xs uppercase tracking-wide text-slate-400">Presets</div>
              <div className="flex flex-wrap gap-1.5">
                {PRESETS.map((p) => (
                  <button
                    key={p.name}
                    type="button"
                    onClick={() => applyPreset(p)}
                    disabled={loading}
                    className="rounded-lg border border-slate-600 bg-slate-800 px-2.5 py-2 text-xs hover:bg-slate-700 disabled:opacity-50"
                  >
                    {p.name}
                  </button>
                ))}
              </div>
            </div>

            <div className="text-xs text-slate-300">
              Or click the map: 1st click = start, 2nd = end.
              <div className="mt-1 font-mono text-slate-400">
                start {from ? `${from.lat}, ${from.lng}` : '–'}
                <br />
                end&nbsp;&nbsp;&nbsp;{to ? `${to.lat}, ${to.lng}` : '–'}
              </div>
            </div>

            <button
              type="button"
              disabled={!from || !to || loading}
              onClick={() => from && to && analyse(from, to)}
              className="w-full rounded-xl bg-sky-600 py-3 font-bold hover:bg-sky-500 disabled:opacity-40"
            >
              {loading ? 'Checking…' : 'Check roads'}
            </button>
          </>
        )}

        {result?.status === 'error' && (
          <div className="rounded-lg bg-red-900/40 p-3 text-red-200">{result.message}</div>
        )}

        {cov && result?.google && (
          <>
            <div className="rounded-xl bg-slate-800 p-3 space-y-1">
              <div className="text-2xl font-bold" style={{ color: cov.covered_pct >= 95 ? COLORS.covered : COLORS.missing }}>
                {cov.covered_pct.toFixed(1)}% covered
              </div>
              <div className="text-xs text-slate-300">
                Google route {(cov.total_m / 1000).toFixed(1)} km · missing{' '}
                <span style={{ color: COLORS.missing }}>{cov.missing_m.toFixed(0)} m</span> · wrong direction{' '}
                <span style={{ color: COLORS.wrong_direction }}>{cov.wrong_direction_m.toFixed(0)} m</span>
              </div>
              <div className="text-xs text-slate-400">
                Google (no traffic) {fmtMin(result.google.static_duration_s)} · our route{' '}
                {result.ours ? `${result.ours.distance_km} km` : 'not found'}
              </div>
            </div>

            <div className="flex flex-wrap gap-3 text-xs">
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={showGoogle} onChange={(e) => setShowGoogle(e.target.checked)} />
                <span style={{ color: COLORS.google }}>Google route</span>
              </label>
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={showOurs} onChange={(e) => setShowOurs(e.target.checked)} />
                <span style={{ color: COLORS.ours }}>Our route (dashed)</span>
              </label>
            </div>

            <div className="flex gap-3 text-xs">
              <span style={{ color: COLORS.covered }}>■ covered</span>
              <span style={{ color: COLORS.missing }}>■ missing</span>
              <span style={{ color: COLORS.wrong_direction }}>■ wrong direction</span>
            </div>

            <div className="space-y-1">
              <div className="text-xs uppercase tracking-wide text-slate-400">
                Gaps ({cov.gaps.length}) — tap to zoom
              </div>
              {cov.gaps.length === 0 && <div className="text-xs text-slate-400">None: the whole route is covered.</div>}
              {cov.gaps.slice(0, 25).map((g, i) => (
                <button
                  key={`${g.lat}-${g.lng}-${i}`}
                  type="button"
                  onClick={() => setFocus({ lat: g.lat, lng: g.lng, k: Date.now() })}
                  className="flex w-full items-center justify-between rounded-lg border border-slate-700 bg-slate-800 px-3 py-2.5 text-left text-xs hover:bg-slate-700"
                >
                  <span style={{ color: COLORS[g.kind] }}>
                    {g.kind === 'missing' ? 'Missing road' : 'Wrong direction'}
                  </span>
                  <span className="font-mono">{g.length_m.toFixed(0)} m</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
