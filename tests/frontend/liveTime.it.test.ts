// Travel times from live traffic: lib/liveTime.ts, lib/routeTiming.ts and the real API client against a stand-in backend,
// with a fake Google. Nothing here calls Google.
// Run from the repo root:  node --test "tests/frontend/*.test.ts"
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/register.mjs';
import { startBackend, guardNetwork, installBrowser, backendBody, PATH, north, east } from './helpers/env.mjs';

let backend: any;
let net: any;
let api: any;
let live: any;
let asked: any[] = [];

const FROM = { lat: PATH[0][0], lng: PATH[0][1] };
const TO = { lat: PATH[PATH.length - 1][0], lng: PATH[PATH.length - 1][1] };
/** the main road and the inner shortcut between the same places */
const MAIN = PATH;
const INNER = [PATH[0], [north(0), east(300)], [north(300), east(300)], [north(300), east(600)], PATH[PATH.length - 1]];
const isInner = (request: any) => request.intermediates.some((w: any) => Math.abs(w.location.lng - east(300)) < 1e-6);

/** Google answering with these seconds for the main road and the inner one. */
function google(mainS: number, innerS: number, extra: { metres?: number; error?: string } = {}) {
  (globalThis as any).window.google = {
    maps: {
      async importLibrary() {
        return {
          Route: {
            async computeRoutes(request: any) {
              asked.push(request);
              if (extra.error) throw new Error(extra.error);
              return {
                routes: [{ durationMillis: (isInner(request) ? innerS : mainS) * 1000, distanceMeters: extra.metres ?? 1200 }],
              };
            },
          },
        };
      },
    },
  };
}

/** /route returns the main road, /dynamic-route the inner shortcut; the server claims the main road is quicker. */
const serve = (url: URL) => ({
  body: backendBody(
    url.pathname === '/dynamic-route' ? { path: INNER, distance_km: 1.2, duration_s: 300 } : { path: MAIN, distance_km: 1.2, duration_s: 200 }),
});

before(async () => {
  installBrowser();
  backend = await startBackend(serve);
  process.env.NEXT_PUBLIC_API_BASE = backend.url;
  net = guardNetwork();
  api = await import('../../lib/api.ts');
  live = await import('../../lib/liveTime.ts');
});
beforeEach(() => {
  backend.requests.length = 0;
  asked = [];
  live.resetLiveTime();
  delete (globalThis as any).window.google;
});
after(async () => {
  await backend.close();
  net.restore();
});

test('jammed main road, clear shortcut: the shortcut shows the lower time and is picked', async () => {
  google(900, 420);
  const both = await api.fetchBothRoutes(FROM, TO);
  assert.deepEqual([both.shortest.duration_s, both.dynamic.duration_s], [900, 420]);
  assert.equal(both.fastestChoice, 'dynamic');
  assert.deepEqual([both.shortest.time_source, both.dynamic.time_source], ['live', 'live']);
});

test('when the main road really is quicker, it is not hidden', async () => {
  google(300, 600);
  const both = await api.fetchBothRoutes(FROM, TO);
  assert.deepEqual([both.shortest.duration_s, both.dynamic.duration_s], [300, 600]);
  assert.equal(both.fastestChoice, 'shortest');
});

test('Dynamic mode keeps the shortcut when it is quicker', async () => {
  google(900, 420);
  const route = await api.fetchRoute('dynamic', FROM, TO);
  assert.deepEqual([route.duration_s, route.time_source, route.route_choice], [420, 'live', undefined]);
  assert.deepEqual(route.path, INNER);
});

test('Dynamic mode gives the direct road when live traffic makes it at least a minute quicker', async () => {
  google(300, 600);
  const route = await api.fetchRoute('dynamic', FROM, TO);
  assert.deepEqual([route.duration_s, route.route_choice], [300, 'direct']);
  assert.deepEqual(route.path, MAIN);
});

test('a saving under a minute does not move the rider off the dynamic route', async () => {
  google(400, 440);
  assert.deepEqual((await api.fetchRoute('dynamic', FROM, TO)).path, INNER);
});

test('Google is asked for a two-wheeler, with traffic, along the route', async () => {
  google(900, 420);
  await api.fetchRoute('shortest', FROM, TO);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].travelMode, 'TWO_WHEELER');
  assert.equal(asked[0].routingPreference, 'TRAFFIC_AWARE');
  assert.ok(asked[0].intermediates.length >= 3 && asked[0].intermediates.every((w: any) => w.via));
});

test('if Google did not follow our route, no time of its is shown for either route', async () => {
  google(900, 420, { metres: 3000 });
  const both = await api.fetchBothRoutes(FROM, TO);
  assert.deepEqual([both.shortest.time_source, both.dynamic.time_source], ['estimate', 'estimate']);
  assert.equal(both.shortest.duration_s, both.dynamic.duration_s, 'same length, same pace');
});

test('if Google refuses, times are estimates and it is not asked again for a while', async () => {
  google(0, 0, { error: 'Routes API has not been used' });
  const first = await api.fetchRoute('shortest', FROM, TO);
  assert.deepEqual([first.time_source, first.duration_s], ['estimate', 180]);
  asked = [];
  backend.requests.length = 0;
  await api.fetchRoute('dynamic', FROM, TO);
  assert.equal(asked.length, 0);
  assert.deepEqual(backend.requests.map((r: any) => r.path), ['/dynamic-route'], 'no pointless second route request');
});

test('a route needed at once is not sent to Google', async () => {
  google(900, 420);
  await api.fetchRoute('shortest', FROM, TO, undefined, { live: false });
  assert.equal(asked.length, 0);
});

test('the same line is not paid for twice within a minute', async () => {
  google(900, 420);
  await api.fetchRoute('shortest', FROM, TO);
  await api.fetchRoute('shortest', FROM, TO);
  assert.equal(asked.length, 1);
});

test('every point sent to Google carries the direction of travel', async () => {
  google(900, 420);
  await api.fetchRoute('shortest', FROM, TO);
  const { origin, destination, intermediates } = asked[0];
  assert.deepEqual([origin.heading, destination.heading], [0, 90]); // north first, east at the end
  for (const { location } of intermediates) assert.ok([0, 90].includes(location.heading), `got ${location.heading}`);
});

test('points are kept clear of corners', () => {
  const corner = live.viaPoints(PATH);
  for (const p of corner) {
    const fromCorner = Math.hypot((p.lat - north(600)) * 110574, (p.lng - east(0)) * 108000);
    assert.ok(fromCorner >= 20, `a point ${Math.round(fromCorner)} m from the corner`);
  }
});

test('a rejected answer is tried once more with fewer points, and used if Google then follows', async () => {
  const LONG = Array.from({ length: 41 }, (_, i) => [12.9 + i * 0.001, 77.5]);
  const metres: number[] = [7000, 4430];
  (globalThis as any).window.google = { maps: { async importLibrary() {
    return { Route: { async computeRoutes(request: any) {
      asked.push(request);
      return { routes: [{ durationMillis: 600000, distanceMeters: metres[asked.length - 1] }] };
    } } };
  } } };
  assert.equal(await live.liveSeconds(LONG, 4.42), 600);
  assert.deepEqual(asked.map((r) => r.intermediates.length), [22, 8]);
});

test('via points: at most 25, spread along the route, none on a very short one', () => {
  const long = [[12.9, 77.5], [12.95, 77.5], [13.0, 77.5]];
  assert.equal(live.viaPoints(long).length, 25);
  assert.deepEqual(live.viaPoints([[12.9, 77.5], [12.9005, 77.5], [12.901, 77.5]]), []);
});

test('via points: smooths heading across short corner-jog segments under 25m', () => {
  const route = [
    [12.9000, 77.5000],
    [12.9050, 77.5000],
    [12.9050, 77.50004], // ~4.3m East corner jog
    [12.9135, 77.50004],
  ];
  const pts = live.viaPoints(route);
  assert.ok(pts.length > 0);
  for (const pt of pts as Array<{ heading?: number }>) {
    if (typeof pt.heading === 'number') {
      assert.ok(pt.heading < 20 || pt.heading > 340, `expected North heading near 0, got ${pt.heading}`);
    }
  }
});
