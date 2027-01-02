// Unit & Integration tests for "Know a shorter route? Record", GPS filtering, DB syncing, and UI display.
// Run from repo root: node --test "tests/frontend/*.test.ts"
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/register.mjs';
import { render, find, findAll, textOf } from './helpers/fakes/react.mjs';
import {
  installBrowser, installClock, startBackend, guardNetwork, until, sleep, backendBody, north, east, PATH,
} from './helpers/env.mjs';

let backend: any;
let net: any;
let browser: any;
let clock: any;
let recorderLib: any;
let RecordRoutePanel: any;
let BottomActionBar: any;
let Page: any;
let app: any = null;

const A = { lat: north(0), lng: east(0), name: 'Home' };
const B = { lat: north(600), lng: east(600), name: 'Work' };
let routeAnswer: (url: URL) => any;
let recordStartHandler: () => any;
let recordPointsHandler: (body: any) => any;
let recordCompleteHandler: (body: any) => any;

before(async () => {
  clock = installClock();
  backend = await startBackend((url: URL, method: string, bodyRaw?: string) => {
    if (url.pathname.startsWith('/incidents')) return { body: { status: 'ok', count: 0, incidents: [] } };
    if (url.pathname.startsWith('/journeys')) return { body: { status: 'ok' } };
    if (url.pathname === '/recorded-routes/start') return recordStartHandler();
    if (url.pathname.endsWith('/points')) return recordPointsHandler(JSON.parse(bodyRaw || '{}'));
    if (url.pathname.endsWith('/complete')) return recordCompleteHandler(JSON.parse(bodyRaw || '{}'));
    if (url.pathname === '/recorded-routes/nearby') return { body: { status: 'ok', recordings: [], shortcuts: [] } };
    if (url.pathname.startsWith('/recorded-routes/') && method === 'DELETE') return { body: { status: 'ok' } };
    return routeAnswer(url);
  });
  process.env.NEXT_PUBLIC_API_BASE = backend.url;
  (globalThis as any).__native = true;
  browser = installBrowser();
  (globalThis as any).document = Object.assign(new EventTarget(), { hidden: false });
  net = guardNetwork();
  recorderLib = await import('../../lib/routeRecorder.ts');
  ({ RecordRoutePanel } = await import('../../components/Recording/RecordRoutePanel.tsx'));
  ({ BottomActionBar } = await import('../../components/Navigation/BottomActionBar.tsx'));
  Page = (await import('../../app/page.tsx')).default;
});

beforeEach(() => {
  backend.requests.length = 0;
  browser.gps.current = { latitude: A.lat, longitude: A.lng, accuracy: 6, speed: null, heading: null };
  routeAnswer = () => ({ body: backendBody() });
  recordStartHandler = () => ({ body: { status: 'ok', record_id: 'rec-101' } });
  recordPointsHandler = () => ({ body: { status: 'ok', point_count: 5 } });
  recordCompleteHandler = () => ({
    body: {
      status: 'ok',
      record_id: 'rec-101',
      matched_summary: { roads_matched: 4, match_confidence: 0.92 },
      baseline_comparison: { time_saved_vs_shortest_s: 95 },
      shortcuts_saved: [{ id: 'sc-1', verified: true, road_names: ['19th Main'], sample_count: 1, avg_saved_s: 95 }],
    },
  });
  delete (globalThis as any).window.google;
  localStorage.removeItem(recorderLib.RECORD_DRAFT_STORAGE_KEY);
});

afterEach(async () => {
  app?.unmount();
  app = null;
  await sleep(20);
});

after(async () => {
  await backend.close();
  net.restore();
  clock.restore();
});

test('routeRecorder filters accuracy spikes, teleports, and tracks distance + moving/stopped time', () => {
  const t0 = 1_000_000;
  let snap = recorderLib.createRecorderSnapshot(A, B, t0, 'rec-1');

  // 1. Accepted start fix
  let res = recorderLib.pushFixToSnapshot(snap, { lat: north(0), lng: east(0), accuracy: 6, timestamp: t0 });
  assert.equal(res.added, true);
  snap = res.state;

  // 2. Rejected poor-accuracy fix (80m > 45m)
  res = recorderLib.pushFixToSnapshot(snap, { lat: north(50), lng: east(0), accuracy: 80, timestamp: t0 + 5000 });
  assert.equal(res.added, false);

  // 3. Rejected impossible jump (1000m in 1s)
  res = recorderLib.pushFixToSnapshot(snap, { lat: north(1000), lng: east(0), accuracy: 5, timestamp: t0 + 6000 });
  assert.equal(res.added, false);

  // 4. Valid move (200m in 25s)
  res = recorderLib.pushFixToSnapshot(snap, { lat: north(200), lng: east(0), accuracy: 5, speed: 8, timestamp: t0 + 25_000 });
  assert.equal(res.added, true);
  snap = res.state;
  assert.ok(snap.distanceM >= 195 && snap.distanceM <= 205);
  assert.ok(snap.movingS >= 24);
  assert.equal(snap.arrivedNearDestination, false);

  // 5. Arrive near B -> marks arrivedNearDestination
  res = recorderLib.pushFixToSnapshot(snap, { lat: B.lat, lng: B.lng, accuracy: 5, speed: 4, timestamp: t0 + 80_000 });
  assert.equal(res.added, true);
  assert.equal(res.state.arrivedNearDestination, true);
});

test('RecordRoutePanel transitions through setup -> recording -> review and emits tags', () => {
  const events: string[] = [];
  let savedPayload: any = null;
  const baseSnap = recorderLib.pushFixToSnapshot(
    recorderLib.createRecorderSnapshot(A, B, 1000, 'rec-1'),
    { lat: north(0), lng: east(0), accuracy: 5, timestamp: 1000 }
  ).state;
  const movedSnap = recorderLib.pushFixToSnapshot(baseSnap, { lat: north(350), lng: east(0), accuracy: 5, timestamp: 40_000 }).state;

  const setupTree = render(RecordRoutePanel, {
    phase: 'setup',
    origin: A,
    destination: B,
    snapshot: null,
    elapsedSec: 0,
    speedKmh: 0,
    onStartRecording: () => events.push('start'),
    onStopAndReview() {},
    onSaveRecording() {},
    onCancel() {},
  });
  assert.match(textOf(setupTree.result()), /Record a Shorter Route.*Home.*Work.*Start Journey/s);
  findAll(setupTree.result(), (e: any) => e.type === 'button')
    .find((b: any) => /Start Journey/.test(textOf(b)))!
    .props.onClick();
  assert.deepEqual(events, ['start']);

  const recTree = render(RecordRoutePanel, {
    phase: 'recording',
    origin: A,
    destination: B,
    snapshot: { ...movedSnap, arrivedNearDestination: true },
    elapsedSec: 75,
    speedKmh: 24,
    onStartRecording() {},
    onStopAndReview: () => events.push('stop'),
    onSaveRecording() {},
    onCancel() {},
  });
  assert.match(textOf(recTree.result()), /Recording Route.*Near destination.*01:15.*0\.35 km.*24 km\/h/s);

  const revTree = render(RecordRoutePanel, {
    phase: 'review',
    origin: A,
    destination: B,
    snapshot: movedSnap,
    elapsedSec: 75,
    speedKmh: 0,
    onStartRecording() {},
    onStopAndReview() {},
    onSaveRecording: (tags: string[], surface?: string) => (savedPayload = { tags, surface }),
    onCancel() {},
  });
  findAll(revTree.result(), (e: any) => e.type === 'button')
    .find((b: any) => /Save Route to DB/.test(textOf(b)))!
    .props.onClick();
  assert.deepEqual(savedPayload, { tags: ['inner_cross_street'], surface: 'smooth' });
});

test('BottomActionBar shows Rider Shortcut badge when community_shortcuts_used is present', () => {
  const dyn = {
    ...backendBody({ distance_km: 5.2 }),
    duration_s: 780,
    time_source: 'live',
    traffic_status: 'clear',
    community_shortcuts_used: [
      { id: 'sc-1', road_names: ['19th Main'], sample_count: 6, avg_saved_s: 120, avg_saved_m: 350, coords: PATH },
    ],
  };
  const tree = render(BottomActionBar, {
    routeData: dyn,
    mode: 'dynamic',
    isOriginMyLocation: true,
    onSelectRouteType() {},
    onStartNavigation() {},
    onStartPreview() {},
  }).result();
  assert.match(textOf(tree), /Rider Shortcut/);
});

test('Full app flow: locks source to live GPS, shows NO route preview, builds growing line as user moves, and saves to DB', async () => {
  app = render(Page, {});
  const tree = () => app.result();
  const findBtn = (rx: RegExp) =>
    findAll(tree(), (e: any) => e.type === 'button').find((b: any) => rx.test(textOf(b)));

  // Emit a live GPS fix first so the rider has an active GPS position
  const t0 = Date.now();
  browser.gps.emit({ latitude: A.lat, longitude: A.lng, accuracy: 6, speed: 0, heading: 0 }, t0);
  await sleep(20);

  // 1. Tap "Know a shorter route? Record" pill on main screen
  const entryBtn = findBtn(/Know a shorter route\? Record/);
  assert.ok(entryBtn, 'entry button should be visible in idle mode');
  entryBtn!.props.onClick();

  await until(() => find(tree(), 'RecordRoutePanel'), 'record setup panel');
  const search = () => find(tree(), 'TopSearchBar')!.props;
  assert.equal(search().lockOriginToGps, true, 'origin input must stay locked to rider GPS');

  // Trying to select a distant arbitrary origin must be blocked while recording mode is active
  search().onSelectOrigin({ lat: 13.05, lng: 77.7, name: 'Remote Place' });
  await sleep(20);
  assert.equal(search().origin.name, 'My Location');

  // 2. Select Destination -> MUST NOT trigger /route or /dynamic-route or draw any route line
  search().onSelectDestination(B);
  await sleep(350);
  assert.equal(backend.routeRequests().length, 0, 'no route should be calculated or fetched while recording setup');
  assert.equal(find(tree(), 'DynamicMap')!.props.routePath, null, 'no pre-computed route shown on map');
  assert.equal(find(tree(), 'BottomActionBar'), null);

  // 3. Start recording from rider's live GPS
  const recProps = () => find(tree(), 'RecordRoutePanel')!.props;
  assert.equal(recProps().phase, 'setup');
  recProps().onStartRecording();
  await until(() => recProps().phase === 'recording', 'recording active');
  await until(() => backend.requests.some((r: any) => r.path === '/recorded-routes/start'), 'start request');
  assert.equal(find(tree(), 'DynamicMap')!.props.isRecording, true);

  // 4. As user moves, the line grows smoothly from Source to rider's live GPS position
  browser.gps.emit({ latitude: north(150), longitude: east(40), accuracy: 6, speed: 7, heading: 15 }, t0 + 15_000);
  await until(() => (find(tree(), 'DynamicMap')!.props.recordedPath?.length ?? 0) >= 2, 'first movement grows path');
  const lenAfterMove1 = find(tree(), 'DynamicMap')!.props.recordedPath.length;

  browser.gps.emit({ latitude: north(400), longitude: east(300), accuracy: 5, speed: 8, heading: 45 }, t0 + 45_000);
  browser.gps.emit({ latitude: B.lat, longitude: B.lng, accuracy: 5, speed: 4, heading: 90 }, t0 + 75_000);
  await until(() => (find(tree(), 'DynamicMap')!.props.recordedPath?.length ?? 0) > lenAfterMove1, 'line builds further as user moves');
  assert.equal(find(tree(), 'DynamicMap')!.props.routePath, null, 'still no calculated guide route overlay');

  // 5. Stop -> Review -> Save Route to DB
  recProps().onStopAndReview();
  await until(() => recProps().phase === 'review', 'review phase');
  recProps().onSaveRecording(['inner_cross_street', '2w_cut_through'], 'smooth', 'Cut behind park');

  await until(() => backend.requests.some((r: any) => r.path === '/recorded-routes/rec-101/complete'), 'complete saved');
  await until(() => find(tree(), 'RecordRoutePanel') === null, 'returned to idle');

  // Crucial regression check: completing a recorded route MUST NOT automatically trigger /route or /dynamic-route
  // or display a route line back on the map!
  await sleep(400);
  assert.equal(backend.routeRequests().length, 0, 'no route fetch may trigger after saving recorded route');
  assert.equal(find(tree(), 'DynamicMap')!.props.routePath, null, 'map must return clean with no route overlay');
  assert.equal(find(tree(), 'BottomActionBar'), null, 'route action bar must stay hidden');
  assert.equal(find(tree(), 'TopSearchBar')!.props.origin, null);
  assert.equal(find(tree(), 'TopSearchBar')!.props.destination, null);

  const toasts = find(tree(), 'ToastContainer')!.props.toasts as Array<{ text: string }>;
  assert.ok(toasts.some((t) => /Shortcut saved|Route recorded/.test(t.text)));
});
