// Full end-to-end frontend integration tests for live traffic, Peak Sim toggle, peak max ETAs, and traffic intervals.
// Run from repo root: node --test "tests/frontend/*.test.ts"
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/register.mjs';
import { render, find, textOf } from './helpers/fakes/react.mjs';
import {
  installBrowser, installClock, startBackend, guardNetwork, until, sleep, backendBody, north, east, PATH,
} from './helpers/env.mjs';

let backend: any;
let net: any;
let browser: any;
let clock: any;
let Page: any;
let BottomActionBar: any;
let app: any = null;

const A = { lat: north(0), lng: east(0), name: 'Home' };
const B = { lat: north(600), lng: east(600), name: 'Work' };
let routeAnswer: (url: URL) => any;

before(async () => {
  clock = installClock();
  backend = await startBackend((url: URL) => {
    if (url.pathname.startsWith('/incidents')) return { body: { status: 'ok', count: 0, incidents: [] } };
    if (url.pathname.startsWith('/journeys')) return { body: { status: 'ok' } };
    return routeAnswer(url);
  });
  process.env.NEXT_PUBLIC_API_BASE = backend.url;
  (globalThis as any).__native = true;
  browser = installBrowser();
  (globalThis as any).document = Object.assign(new EventTarget(), { hidden: false });
  net = guardNetwork();
  Page = (await import('../../app/page.tsx')).default;
  ({ BottomActionBar } = await import('../../components/Navigation/BottomActionBar.tsx'));
});

beforeEach(() => {
  backend.requests.length = 0;
  browser.gps.current = { latitude: A.lat, longitude: A.lng, accuracy: 8, speed: null, heading: null };
  routeAnswer = () => ({ body: backendBody() });
  delete (globalThis as any).window.google;
  app = render(Page, {});
});

afterEach(async () => {
  app?.unmount();
  await sleep(20);
});

after(async () => {
  await backend.close();
  net.restore();
  clock.restore();
});

const tree = () => app.result();
const el = (name: string) => find(tree(), name);
const props = (name: string) => el(name)?.props ?? null;
const map = () => props('DynamicMap');
const search = () => props('TopSearchBar');
const panel = () => props('BottomActionBar');
const modeSel = () => props('ModeSelector');

test('Shortest preserves backend live traffic label, peak ceiling, and passes trafficIntervals to map', async () => {
  const intervals = [{ speed: 'TRAFFIC_JAM', coords: [PATH[0], PATH[2]] }];
  routeAnswer = () => ({
    body: backendBody({
      distance_km: 5.5,
      duration_s: 1140, // 19 min live
      peak_max_duration_s: 1800, // 30 min peak
      time_source: 'live',
      traffic_status: 'heavy',
      traffic_label: 'Traffic bad · Main road delays',
      traffic_intervals: intervals,
    }),
  });

  search().onSelectOrigin(A);
  search().onSelectDestination(B);
  await until(() => panel(), 'route panel');

  const panelTxt = textOf(render(BottomActionBar, panel()).result());
  assert.match(panelTxt, /19 min/);
  assert.match(panelTxt, /Live traffic/);
  assert.match(panelTxt, /Traffic bad/);
  assert.match(panelTxt, /Up to 30 min in peak/);
  assert.deepEqual(map().trafficIntervals, intervals);

  // Starting navigation clears map preview traffic intervals cleanly
  panel().onStartNavigation();
  await until(() => map().isNavigating, 'navigation start');
  assert.equal(map().trafficIntervals, null);
});

test('toggling Peak Sim sends sim_peak=peak, updates comparison cards cleanly, and toggling off returns to auto', async () => {
  routeAnswer = (url: URL) => {
    const isPeak = url.searchParams.get('sim_peak') === 'peak';
    if (url.pathname === '/route') {
      return {
        body: backendBody({
          distance_km: 6,
          duration_s: isPeak ? 1740 : 900,
          peak_max_duration_s: 1800,
          time_source: isPeak ? 'peak_sim' : 'live',
          sim_peak_mode: isPeak ? 'peak' : 'auto',
          traffic_status: isPeak ? 'severe' : 'heavy',
        }),
      };
    }
    return {
      body: backendBody({
        distance_km: 6.4,
        duration_s: isPeak ? 960 : 900,
        peak_max_duration_s: 1080,
        time_source: isPeak ? 'peak_sim' : 'live',
        sim_peak_mode: isPeak ? 'peak' : 'auto',
        traffic_status: 'clear',
        congested_nodes_avoided: 4,
      }),
    };
  };

  modeSel().onSelectMode('fastest');
  search().onSelectOrigin(A);
  search().onSelectDestination(B);
  await until(() => panel(), 'initial comparison');

  // Off-peak tie right now, but Dynamic already shows up to 12 min peak advantage
  assert.equal(backend.routeRequests().every((r: any) => r.query.sim_peak === undefined), true);
  assert.match(textOf(render(BottomActionBar, panel()).result()), /Dynamic saves up to 12 min in peak/);

  // Toggle Peak Sim ON -> requests include sim_peak=peak, Dynamic wins decisively (29 min vs 16 min)
  backend.requests.length = 0;
  modeSel().onToggleSimPeak();
  await until(() => panel()?.dynamicRouteData?.sim_peak_mode === 'peak', 'peak sim refresh');
  assert.equal(backend.routeRequests().every((r: any) => r.query.sim_peak === 'peak'), true);
  assert.equal(panel().selectedRouteType, 'dynamic');
  const txt = textOf(render(BottomActionBar, panel()).result());
  assert.match(txt, /Dynamic saves 13 min/);
  assert.match(txt, /Peak Sim/);

  // Toggle Peak Sim OFF -> reverts to auto without sim_peak param
  backend.requests.length = 0;
  modeSel().onToggleSimPeak();
  await until(() => panel()?.dynamicRouteData?.sim_peak_mode === 'auto', 'auto mode return');
  assert.equal(backend.routeRequests().every((r: any) => r.query.sim_peak === undefined), true);
});
