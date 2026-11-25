'use client';

/**
 * Route model comparison (developer tool): http://localhost:3000/compare
 *
 * Pick a trip (preset, or click the map: 1st click = start, 2nd = end). The backend plans it with three models and this
 * page draws them together so you can SEE which roads each one uses:
 *   grey   = Shortest (distance only)       red = Hierarchy (avoids arterials)      blue = Time (current Dynamic)
 * Needs the backend started with ENABLE_QA_TOOLS=true. No Google calls are made, so it is free to use.
 * Also accepts /compare?from=LAT,LNG&to=LAT,LNG
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { APIProvider, Map as GMap, AdvancedMarker, Pin, useMap } from '@vis.gl/react-google-maps';
import { fetchCompareModels, fetchQaStatus } from '@/lib/api';
import { CompareModelsResponse, ModelRoute, Point, QaStatus } from '@/lib/types';

const MAPS_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY;

const STYLE: Record<ModelRoute['key'], { color: string; weight: number; z: number }> = {
  shortest: { color: '#6B7280', weight: 12, z: 1 },
  hierarchy: { color: '#E53935', weight: 8, z: 2 },
  time: { color: '#1A73E8', weight: 5, z: 3 },
};

const PRESETS: { name: string; from: Point; to: Point }[] = [
  { name: 'Reported B → A (Cubbon Park)', from: { lat: 12.97039, lng: 77.59527 }, to: { lat: 12.98376, lng: 77.59697 } },
  { name: 'MG Road → Vidhana Soudha', from: { lat: 12.9756, lng: 77.6066 }, to: { lat: 12.9796, lng: 77.5909 } },
  { name: 'Vidhana Soudha → MG Road', from: { lat: 12.9796, lng: 77.5909 }, to: { lat: 12.9756, lng: 77.6066 } },
  { name: 'BNMIT → MG Road', from: { lat: 12.9237, lng: 77.5714 }, to: { lat: 12.9756, lng: 77.6066 } },
  { name: 'Koramangala → Whitefield', from: { lat: 12.9352, lng: 77.6245 }, to: { lat: 12.9863, lng: 77.7346 } },
  { name: 'Electronic City → Indiranagar', from: { lat: 12.8452, lng: 77.6602 }, to: { lat: 12.9784, lng: 77.6408 } },
];

function ClickHandler({ onClick }: { onClick: (p: Point) => void }) {
  const map = useMap();
  useEffect(() => {
    if (!map) return;
    const l = map.addListener('click', (e: google.maps.MapMouseEvent) => {
      if (e.latLng) onClick({ lat: Number(e.latLng.lat().toFixed(6)), lng: Number(e.latLng.lng().toFixed(6)) });
    });
    return () => google.maps.event.removeListener(l);
  }, [map, onClick]);
  return null;
}

function Routes({ routes, visible }: { routes: ModelRoute[]; visible: Record<string, boolean> }) {
  const map = useMap();
  const lines = useRef<google.maps.Polyline[]>([]);

  useEffect(() => {
    lines.current.forEach((l) => l.setMap(null));
    lines.current = [];
    if (!map) return;
    routes.forEach((r) => {
      if (!r.path || r.path.length < 2 || !visible[r.key]) return;
      const st = STYLE[r.key];
      lines.current.push(
        new google.maps.Polyline({
          map,
          path: r.path.map(([lat, lng]) => ({ lat, lng })),
          strokeColor: st.color,
          strokeOpacity: r.key === 'shortest' ? 0.55 : 0.95,
          strokeWeight: st.weight,
          zIndex: st.z,
        })
      );
    });
  }, [map, routes, visible]);

  useEffect(() => {
    if (!map || routes.length === 0) return;
    const b = new google.maps.LatLngBounds();
    routes.forEach((r) => r.path?.forEach(([lat, lng]) => b.extend({ lat, lng })));
    if (!b.isEmpty()) map.fitBounds(b, { top: 60, bottom: 60, left: 400, right: 40 });
  }, [map, routes]);

  useEffect(() => () => lines.current.forEach((l) => l.setMap(null)), []);
  return null;
}

export default function ComparePage() {
  const [status, setStatus] = useState<QaStatus | null | undefined>(undefined);
  const [from, setFrom] = useState<Point | null>(null);
  const [to, setTo] = useState<Point | null>(null);
  const [result, setResult] = useState<CompareModelsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [visible, setVisible] = useState<Record<string, boolean>>({ shortest: true, hierarchy: true, time: true });
  const clicks = useRef(0);
  const pending = useRef<{ from: Point; to: Point } | null>(null);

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
    setLoading(true);
    setResult(null);
    setResult(await fetchCompareModels(a, b));
    setLoading(false);
  }, []);

  const ready = !!status && status.enabled && status.index_ready;

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const parse = (v: string | null): Point | null => {
      if (!v) return null;
      const [lat, lng] = v.split(',').map(Number);
      return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
    };
    const a = parse(q.get('from'));
    const b = parse(q.get('to'));
    if (a && b) {
      pending.current = { from: a, to: b };
      clicks.current = 2;
      setFrom(a);
      setTo(b);
    }
  }, []);
  useEffect(() => {
    if (ready && pending.current) {
      const { from: a, to: b } = pending.current;
      pending.current = null;
      analyse(a, b);
    }
  }, [ready, analyse]);

  const onMapClick = useCallback((p: Point) => {
    clicks.current += 1;
    if (clicks.current % 2 === 1) {
      setFrom(p);
      setTo(null);
      setResult(null);
    } else {
      setTo(p);
    }
  }, []);

  const preset = (p: (typeof PRESETS)[number]) => {
    clicks.current = 2;
    setFrom(p.from);
    setTo(p.to);
    analyse(p.from, p.to);
  };

  if (!MAPS_KEY) {
    return <div className="p-6 text-slate-100 bg-slate-900 min-h-screen">Set NEXT_PUBLIC_GOOGLE_MAPS_KEY in .env and restart npm run dev.</div>;
  }

  const routes = result?.status === 'success' ? result.routes ?? [] : [];

  return (
    <div className="relative w-screen h-screen bg-slate-950">
      <APIProvider apiKey={MAPS_KEY}>
        <GMap defaultCenter={{ lat: 12.9716, lng: 77.5946 }} defaultZoom={13} mapId="DEMO_MAP_ID"
          gestureHandling="greedy" mapTypeControl={true} style={{ width: '100%', height: '100%' }}>
          <ClickHandler onClick={onMapClick} />
          <Routes routes={routes} visible={visible} />
          {from && <AdvancedMarker position={from} title="Start"><Pin background="#1A73E8" borderColor="#1557B0" glyphColor="#FFF" /></AdvancedMarker>}
          {to && <AdvancedMarker position={to} title="End"><Pin background="#EA4335" borderColor="#B31412" glyphColor="#FFF" /></AdvancedMarker>}
        </GMap>
      </APIProvider>

      <div className="absolute top-3 left-3 z-10 w-[min(92vw,380px)] max-h-[94vh] overflow-y-auto rounded-2xl border border-slate-700 bg-slate-900/95 p-4 text-sm text-slate-100 shadow-2xl space-y-3">
        <div>
          <div className="text-base font-bold">Route model comparison</div>
          <div className="text-xs text-slate-400">The same trip, three cost models. Switch the map to satellite and look at the roads.</div>
        </div>

        {status === undefined && <div className="text-slate-400">Contacting backend…</div>}
        {status === null && <div className="rounded-lg bg-red-900/40 p-3 text-red-200">Cannot reach the backend.</div>}
        {status && !status.enabled && (
          <div className="rounded-lg bg-amber-900/40 p-3 text-amber-200">Add ENABLE_QA_TOOLS=true to .env and restart the backend.</div>
        )}
        {status?.enabled && !status.index_ready && !status.error && (
          <div className="rounded-lg bg-sky-900/40 p-3 text-sky-200">Building the road index (about a minute after each start)…</div>
        )}

        {ready && (
          <>
            <div className="flex flex-wrap gap-1.5">
              {PRESETS.map((p) => (
                <button key={p.name} type="button" disabled={loading} onClick={() => preset(p)}
                  className="rounded-lg border border-slate-600 bg-slate-800 px-2.5 py-2 text-xs hover:bg-slate-700 disabled:opacity-50">
                  {p.name}
                </button>
              ))}
            </div>
            <div className="text-xs text-slate-300">
              Or click the map: 1st click = start, 2nd = end.
              <div className="mt-1 font-mono text-slate-400">
                start {from ? `${from.lat}, ${from.lng}` : '–'}<br />end&nbsp;&nbsp;&nbsp;{to ? `${to.lat}, ${to.lng}` : '–'}
              </div>
            </div>
            <button type="button" disabled={!from || !to || loading} onClick={() => from && to && analyse(from, to)}
              className="w-full rounded-xl bg-sky-600 py-3 font-bold hover:bg-sky-500 disabled:opacity-40">
              {loading ? 'Planning…' : 'Compare routes'}
            </button>
          </>
        )}

        {result?.status === 'error' && <div className="rounded-lg bg-red-900/40 p-3 text-red-200">{result.message}</div>}

        {routes.map((r) => (
          <label key={r.key} className="block cursor-pointer rounded-xl bg-slate-800 p-3 space-y-1">
            <div className="flex items-center gap-2 font-semibold">
              <input type="checkbox" checked={visible[r.key]} onChange={(e) => setVisible({ ...visible, [r.key]: e.target.checked })} />
              <span style={{ color: STYLE[r.key].color }}>■</span> {r.label}
            </div>
            {r.error ? (
              <div className="text-xs text-red-300">{r.error}</div>
            ) : (
              <div className="text-xs text-slate-300">
                {r.distance_km} km · ~{r.minutes} min · {r.sharp_turns} sharp turns
                <div className="text-slate-400">
                  main/fast roads {r.pct_fast}% · arterial {r.pct_arterial}% · inner {r.pct_inner}%
                </div>
              </div>
            )}
          </label>
        ))}
        {routes.length > 0 && (
          <div className="text-[11px] text-slate-400">
            Minutes = free-flow estimate with the fitted road speeds (no live traffic) + 5 s per sharp turn.
          </div>
        )}
      </div>
    </div>
  );
}
