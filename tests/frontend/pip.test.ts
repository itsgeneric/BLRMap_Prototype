// Picture-in-Picture bridge (lib/pip.ts) and compact floating window UI (PipOverlay.tsx).
// Run from the repo root:  node --test "tests/frontend/*.test.ts"
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/register.mjs';
import { render, textOf } from './helpers/fakes/react.mjs';
import { installBrowser } from './helpers/env.mjs';

let pipMod: any;
let PipOverlay: any;
const nativePip = () => (globalThis as any).__pip;

before(async () => {
  installBrowser();
  (globalThis as any).__native = true;
  pipMod = await import('../../lib/pip.ts');
  ({ PipOverlay } = await import('../../components/Navigation/PipOverlay.tsx'));
});

beforeEach(() => {
  (globalThis as any).__native = true;
  if (nativePip()) {
    Object.assign(nativePip(), { enabled: false, active: false, supported: true, calls: [] });
  }
});

test('in a browser, PiP calls are safe no-ops', async () => {
  (globalThis as any).__native = false;
  await pipMod.setPipEnabled(true);
  assert.equal(await pipMod.isPipActive(), false);
  assert.equal(await pipMod.enterPip(), false);
  const off = pipMod.onPipModeChange(() => {});
  off();
  assert.deepEqual(nativePip()?.calls ?? [], []);
});

test('on Android, setPipEnabled, enterPip and onPipModeChange talk to the native plugin', async () => {
  const seen: boolean[] = [];
  const off = pipMod.onPipModeChange((active: boolean) => seen.push(active));

  await pipMod.setPipEnabled(true);
  assert.equal(nativePip().enabled, true);
  assert.equal(await pipMod.enterPip(), true);
  assert.equal(await pipMod.isPipActive(), true);

  nativePip().emit('modeChanged', { active: false });
  await pipMod.setPipEnabled(false);

  assert.equal(nativePip().enabled, false);
  assert.ok(seen.includes(true));
  assert.equal(seen.at(-1), false);
  off();
});

test('PipOverlay shows compact turn, distance, ETA and speed while navigating', () => {
  const turn = { type: 'turn_right', road_name: '7th Cross', instruction: '', distance_m: 150, lat: 0, lng: 0 };
  const app = render(PipOverlay, {
    isNavigating: true,
    currentManeuver: turn,
    distanceToManeuverMeters: 150,
    currentRoadName: 'MG Road',
    navState: 'following',
    remainingSeconds: 720,
    arrivalMs: 1,
    remainingMeters: 4200,
    speedKmh: 28,
    tripSummary: null,
  });
  const text = textOf(app.result());
  assert.match(text, /150 m/);
  assert.match(text, /Turn right onto 7th Cross/);
  assert.match(text, /12 min/);
  assert.match(text, /4\.2 km/);
  assert.match(text, /28 km\/h/);
  app.unmount();
});

test('PipOverlay shows rerouting, arrival and ended states cleanly', () => {
  const rerouting = render(PipOverlay, {
    isNavigating: true,
    currentManeuver: null,
    distanceToManeuverMeters: 0,
    navState: 'rerouting',
    remainingSeconds: 0,
    arrivalMs: 0,
    remainingMeters: 500,
    speedKmh: 10,
    tripSummary: null,
  });
  assert.match(textOf(rerouting.result()), /Rerouting/);
  rerouting.unmount();

  const arrived = render(PipOverlay, {
    isNavigating: false,
    currentManeuver: null,
    distanceToManeuverMeters: 0,
    remainingSeconds: 0,
    arrivalMs: 0,
    remainingMeters: 0,
    speedKmh: 0,
    tripSummary: { distanceKm: 1.8, timeTakenSec: 240, avgSpeedKmh: 27, originName: 'A', destinationName: 'Work' },
  });
  assert.match(textOf(arrived.result()), /You Have Arrived!.*Work/);
  arrived.unmount();

  const ended = render(PipOverlay, {
    isNavigating: false,
    currentManeuver: null,
    distanceToManeuverMeters: 0,
    remainingSeconds: 0,
    arrivalMs: 0,
    remainingMeters: 0,
    speedKmh: 0,
    tripSummary: null,
  });
  assert.match(textOf(ended.result()), /Trip ended/);
  ended.unmount();
});
