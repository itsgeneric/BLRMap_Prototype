'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import {
  GPSPosition,
  Point,
  RecordedCompleteResponse,
  RecordingPhase,
  RouteResponse,
  SimPeakMode,
} from '@/lib/types';
import {
  apiAppendRecordedPoints,
  apiCompleteRecordedRoute,
  apiDiscardRecordedRoute,
  apiFetchNearbyRecorded,
  apiStartRecordedRoute,
  createRecorderSnapshot,
  pushFixToSnapshot,
  RecorderStateSnapshot,
  saveRecorderDraft,
} from '@/lib/routeRecorder';
import { keepScreenOn } from '@/lib/keepAwake';
import { startBackground, updateBackground, stopBackground, onNativeFix, nativeFixIsFresh } from '@/lib/background';

const BATCH_FLUSH_COUNT = 12;

interface UseRouteRecorderOptions {
  gpsPosition: GPSPosition | null;
  simPeak: SimPeakMode;
  onNotify?: (msg: string, type?: 'info' | 'success' | 'warning' | 'error') => void;
  onSessionEnd?: () => void;
}

export function useRouteRecorder({ gpsPosition, simPeak, onNotify, onSessionEnd }: UseRouteRecorderOptions) {
  const [phase, setPhase] = useState<RecordingPhase>('idle');
  const [snapshot, setSnapshot] = useState<RecorderStateSnapshot | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [savedCount, setSavedCount] = useState(0);
  const [lastResult, setLastResult] = useState<RecordedCompleteResponse | null>(null);

  const snapshotRef = useRef<RecorderStateSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const flushingRef = useRef(false);

  // Refresh rider's existing recording count on mount
  useEffect(() => {
    void apiFetchNearbyRecorded().then(({ recordingsCount }) => setSavedCount(recordingsCount));
  }, []);

  // Tick elapsed timer every second while actively recording
  useEffect(() => {
    if (phase !== 'recording' || !snapshot) return;
    const updateClock = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - snapshot.startedAtMs) / 1000)));
    updateClock();
    const id = setInterval(updateClock, 1000);
    return () => clearInterval(id);
  }, [phase, snapshot?.startedAtMs]);

  const flushPendingPoints = useCallback(async (forceAll = false) => {
    const snap = snapshotRef.current;
    if (!snap || !snap.recordId || flushingRef.current) return;
    const pending = snap.points.slice(snap.nextFlushIndex);
    if (pending.length === 0 || (!forceAll && pending.length < BATCH_FLUSH_COUNT)) return;

    flushingRef.current = true;
    const seq = snap.batchSeq;
    try {
      const ok = await apiAppendRecordedPoints(snap.recordId, seq, pending);
      if (ok && snapshotRef.current && snapshotRef.current.recordId === snap.recordId) {
        setSnapshot((prev) => {
          if (!prev) return prev;
          const next = {
            ...prev,
            nextFlushIndex: Math.min(prev.points.length, prev.nextFlushIndex + pending.length),
            batchSeq: prev.batchSeq + 1,
          };
          saveRecorderDraft(next);
          return next;
        });
      }
    } finally {
      flushingRef.current = false;
    }
  }, []);

  const ingestFix = useCallback(
    (fix: { lat: number; lng: number; accuracy?: number | null; speed?: number | null; heading?: number | null; timestamp: number }) => {
      if (phase !== 'recording') return;
      setSnapshot((prev) => {
        if (!prev) return prev;
        const { state: next, added } = pushFixToSnapshot(prev, fix);
        if (!added) return prev;
        saveRecorderDraft(next);
        return next;
      });
    },
    [phase]
  );

  // Trigger batch upload when buffer hits BATCH_FLUSH_COUNT
  useEffect(() => {
    if (phase === 'recording' && snapshot && snapshot.recordId) {
      if (snapshot.points.length - snapshot.nextFlushIndex >= BATCH_FLUSH_COUNT) {
        void flushPendingPoints(false);
      }
    }
  }, [phase, snapshot, flushPendingPoints]);

  // Listen to WebView GPS fixes while recording (unless fresh native fix is streaming)
  useEffect(() => {
    if (phase !== 'recording' || !gpsPosition || nativeFixIsFresh()) return;
    ingestFix({
      lat: gpsPosition.lat,
      lng: gpsPosition.lng,
      accuracy: gpsPosition.accuracy ?? null,
      speed: gpsPosition.speed ?? null,
      heading: gpsPosition.heading ?? null,
      timestamp: gpsPosition.timestamp || Date.now(),
    });
  }, [phase, gpsPosition, ingestFix]);

  // Listen to Android background foreground service fixes while recording (even with screen off)
  useEffect(() => {
    if (phase !== 'recording') return;
    return onNativeFix((fix) => {
      ingestFix({
        lat: fix.latitude,
        lng: fix.longitude,
        accuracy: fix.accuracy,
        speed: fix.speed ?? null,
        heading: fix.heading ?? null,
        timestamp: fix.time,
      });
    });
  }, [phase, ingestFix]);

  // Keep Android foreground notification updated with live recording progress
  useEffect(() => {
    if (phase !== 'recording' || !snapshot) return;
    const km = (snapshot.distanceM / 1000).toFixed(2);
    void updateBackground({
      title: 'Recording shorter route',
      text: `${km} km recorded · ${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s`,
    });
  }, [phase, snapshot?.distanceM, elapsedSec, snapshot]);

  const openSetup = useCallback(() => {
    setLastResult(null);
    setPhase('setup');
  }, []);

  const closeRecorder = useCallback(async () => {
    const cur = snapshotRef.current;
    if (phase === 'recording') {
      void keepScreenOn(false);
      void stopBackground();
    }
    if (cur?.recordId && phase !== 'review' && phase !== 'saving') {
      void apiDiscardRecordedRoute(cur.recordId);
    }
    saveRecorderDraft(null);
    setSnapshot(null);
    setElapsedSec(0);
    onSessionEnd?.();
    setPhase('idle');
  }, [phase, onSessionEnd]);

  const startRecording = useCallback(
    async (
      origin: Point,
      destination: Point,
      shortestBaseline?: RouteResponse | null,
      dynamicBaseline?: RouteResponse | null
    ) => {
      // Source MUST be anchored at the rider's current live GPS position (cannot record from a remote location).
      if (!gpsPosition?.lat || !gpsPosition?.lng) {
        onNotify?.('Waiting for your current GPS location before starting recording.', 'warning');
        return;
      }
      const liveOrigin: Point = {
        lat: gpsPosition.lat,
        lng: gpsPosition.lng,
        name: 'My Location',
        address: 'Current GPS Location',
      };
      const now = Date.now();
      let initial = createRecorderSnapshot(liveOrigin, destination, now, null);
      initial = pushFixToSnapshot(initial, {
        lat: gpsPosition.lat,
        lng: gpsPosition.lng,
        accuracy: gpsPosition.accuracy ?? null,
        speed: gpsPosition.speed ?? null,
        heading: gpsPosition.heading ?? null,
        timestamp: now,
      }).state;
      setSnapshot(initial);
      setElapsedSec(0);
      setPhase('recording');
      saveRecorderDraft(initial);

      void keepScreenOn(true);
      void startBackground(
        { title: 'Recording shorter route', text: `${liveOrigin.name} -> ${destination.name || 'Destination'}` },
        {
          onEnd: () => setPhase('review'),
          onProblem: (msg) => onNotify?.(msg, 'warning'),
        }
      );

      const recordId = await apiStartRecordedRoute(liveOrigin, destination, simPeak, shortestBaseline, dynamicBaseline);
      if (recordId) {
        setSnapshot((prev) => {
          if (!prev) return prev;
          const next = { ...prev, recordId };
          saveRecorderDraft(next);
          return next;
        });
      } else {
        onNotify?.('Recording offline — route will save once backend is reachable.', 'info');
      }
    },
    [gpsPosition, simPeak, onNotify]
  );

  const stopAndReview = useCallback(async () => {
    void keepScreenOn(false);
    void stopBackground();
    await flushPendingPoints(true);
    setPhase('review');
  }, [flushPendingPoints]);

  const saveRecording = useCallback(
    async (tags: string[], surfaceRating?: string, note?: string) => {
      const cur = snapshotRef.current;
      if (!cur) return;
      setPhase('saving');

      let recordId = cur.recordId;
      if (!recordId) {
        recordId = await apiStartRecordedRoute(cur.origin, cur.destination, simPeak);
      }
      if (!recordId) {
        setPhase('review');
        onNotify?.('Could not reach server to save your recorded route. Try again.', 'error');
        return;
      }

      const unsynced = cur.points.slice(cur.nextFlushIndex);
      const totalSecs = Math.max(1, Math.round((Date.now() - cur.startedAtMs) / 1000));
      const res = await apiCompleteRecordedRoute(recordId, {
        actual_duration_secs: totalSecs,
        moving_duration_secs: Math.round(cur.movingS),
        stopped_duration_secs: Math.round(cur.stoppedS),
        recorded_distance_km: Number((cur.distanceM / 1000).toFixed(3)),
        tags,
        surface_rating: surfaceRating,
        note: note?.trim() || undefined,
        final_points: unsynced,
        final_batch_seq: cur.batchSeq,
      });

      if (res.status === 'ok') {
        saveRecorderDraft(null);
        setLastResult(res);
        setSavedCount((c) => c + 1);
        setSnapshot(null);
        onSessionEnd?.();
        setPhase('idle');
        const savedS = res.baseline_comparison?.time_saved_vs_shortest_s ?? 0;
        const scCount = res.shortcuts_saved?.length ?? 0;
        onNotify?.(
          savedS > 15
            ? `Shortcut saved! ${Math.round(savedS)}s faster (${scCount} bridge${scCount === 1 ? '' : 's'} learned).`
            : `Route recorded & matched (${res.matched_summary?.roads_matched ?? 0} roads saved).`,
          'success'
        );
      } else if (res.status === 'rejected') {
        saveRecorderDraft(null);
        setSnapshot(null);
        onSessionEnd?.();
        setPhase('idle');
        onNotify?.(res.message || 'Ride was too short to store.', 'warning');
      } else {
        setPhase('review');
        onNotify?.(res.message || 'Failed to save recorded route.', 'error');
      }
    },
    [simPeak, onNotify, onSessionEnd]
  );

  // Build a continuous growing path from Source -> saved GPS breadcrumbs -> live current position
  const recordedPath: [number, number][] | null = snapshot
    ? (() => {
        const pts: [number, number][] = [[snapshot.origin.lat, snapshot.origin.lng]];
        for (const p of snapshot.points) pts.push([p.lat, p.lng]);
        if (phase === 'recording' && gpsPosition?.lat && gpsPosition?.lng) {
          const last = pts[pts.length - 1];
          if (Math.abs(last[0] - gpsPosition.lat) > 1e-6 || Math.abs(last[1] - gpsPosition.lng) > 1e-6) {
            pts.push([gpsPosition.lat, gpsPosition.lng]);
          }
        }
        return pts;
      })()
    : null;

  return {
    phase,
    snapshot,
    elapsedSec,
    savedCount,
    lastResult,
    recordedPath,
    openSetup,
    closeRecorder,
    startRecording,
    stopAndReview,
    saveRecording,
  };
}
