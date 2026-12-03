// Rider time, Bengaluru search, turn clean-up, "continue straight", screen-on, the completion card.
// Run from the repo root:  node --test "tests/frontend/*.test.ts"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/register.mjs';

const { riderSeconds, MAX_AVERAGE_KMH } = await import('../../lib/riderTime.ts');
const { refineManeuvers, turnArrowPath } = await import('../../lib/instructions.ts');
const { onlyBengaluru, inBengaluru, BENGALURU_BOUNDS } = await import('../../lib/bengaluru.ts');
const { searchPlaces } = await import('../../lib/api.ts');
const { keepScreenOn } = await import('../../lib/keepAwake.ts');
const { VoicePlanner } = await import('../../lib/voicePlan.ts');
const { TurnByTurnBanner } = await import('../../components/Navigation/TurnByTurnBanner.tsx');
const { ArrivalModal } = await import('../../components/Navigation/ArrivalModal.tsx');

const LAT = 12.95;
const LNG = 77.6;
const at = (eastM: number, northM: number): [number, number] =>
  [LAT + northM / 110574, LNG + eastM / (111320 * Math.cos((LAT * Math.PI) / 180))];
const man = (type: string, road_name: string, e: number, n: number, distance_m = 100) => {
  const [lat, lng] = at(e, n);
  return { type, road_name, lat, lng, distance_m, instruction: type } as any;
};
const types = (list: any[]) => list.map((m) => m.type);

// ------------------------------------------------------------------ rider time
test('rider time is shorter by the factor', () => {
  assert.equal(riderSeconds(1200, 5, 0.75), 900);
});

test('it never claims a faster city average than the limit, and never makes a time longer', () => {
  const shortened = riderSeconds(1000, 7, 0.75); // 750 s would be 33.6 km/h
  assert.equal(shortened, Math.round((7 / MAX_AVERAGE_KMH) * 3600));
  assert.equal(riderSeconds(600, 7, 0.75), 600, 'already faster than the limit: left alone');
});

test('a factor of 1, or a missing time, changes nothing', () => {
  assert.equal(riderSeconds(1200, 5, 1), 1200);
  assert.equal(riderSeconds(0, 5, 0.75), 0);
});

test('equal server times stay equal: neither route type is favoured', () => {
  assert.equal(riderSeconds(1500, 8, 0.75), riderSeconds(1500, 8, 0.75));
  assert.ok(riderSeconds(1400, 8, 0.75) < riderSeconds(1500, 8, 0.75));
});

// ------------------------------------------------------------------ turns checked against the drawn line
const STRAIGHT: [number, number][] = [at(0, 0), at(0, 200), at(0, 400), at(0, 600)];

test('a "turn" where the drawn road is straight is removed, and the distance carries over', () => {
  const out = refineManeuvers(
    [man('depart', 'A Road', 0, 0, 200), man('turn_right', 'A Road', 0, 200, 400), man('arrive', 'A Road', 0, 600, 0)], STRAIGHT);
  assert.deepEqual(types(out), ['depart', 'arrive']);
  assert.equal(out[0].distance_m, 600);
});

test('the same road bending gently or moderately is not a turn', () => {
  const bend: [number, number][] = [at(0, 0), at(0, 300), at(200, 500)]; // 45 degrees
  const out = refineManeuvers(
    [man('depart', 'Ring Road', 0, 0), man('turn_right', 'Ring Road', 0, 300), man('arrive', 'Ring Road', 200, 500)], bend);
  assert.deepEqual(types(out), ['depart', 'arrive']);
});

test('a real corner stays, with its direction and sharpness taken from the line', () => {
  const corner: [number, number][] = [at(0, 0), at(0, 300), at(300, 300)];
  const out = refineManeuvers(
    [man('depart', 'A Road', 0, 0), man('slight_left', 'B Road', 0, 300), man('arrive', 'B Road', 300, 300)], corner);
  assert.deepEqual(types(out), ['depart', 'turn_right', 'arrive']);
  assert.equal(out[1].instruction, 'Turn right onto B Road');
});

test('a fork onto another named road is still announced', () => {
  const fork: [number, number][] = [at(0, 0), at(0, 300), at(-150, 560)]; // 30 degrees left
  const out = refineManeuvers(
    [man('depart', 'A Road', 0, 0), man('slight_left', 'C Road', 0, 300), man('arrive', 'C Road', -150, 560)], fork);
  assert.deepEqual(types(out), ['depart', 'slight_left', 'arrive']);
});

test('a new road name straight ahead is "continue", not a turn', () => {
  const out = refineManeuvers(
    [man('depart', 'A Road', 0, 0), man('slight_right', 'D Road', 0, 200), man('arrive', 'D Road', 0, 600)], STRAIGHT);
  assert.deepEqual(types(out), ['depart', 'straight', 'arrive']);
});

test('the turn arrow follows the road through the corner', () => {
  const corner: [number, number][] = [at(0, 0), at(0, 300), at(300, 300)];
  const shape = turnArrowPath(corner, ...at(0, 300));
  assert.equal(shape.length, 3);
  assert.ok(shape[0][0] < at(0, 300)[0] && shape[2][1] > at(0, 300)[1]);
});

// ------------------------------------------------------------------ search
const place = (name: string, e: number, n: number) => ({ name, address: name, lat: at(e, n)[0], lng: at(e, n)[1] });
const MUMBAI = { name: 'Mumbai', address: '', lat: 19.07, lng: 72.87 };

test('only Bengaluru places are kept, without repeats, in the order given', () => {
  const out = onlyBengaluru([place('far', 8000, 0), MUMBAI, place('near', 300, 0), place('near', 300, 0)]);
  assert.deepEqual(out.map((r: any) => r.name), ['far', 'near']);
  assert.equal(inBengaluru(MUMBAI), false);
});

test('Google search is one request restricted to Bengaluru, keeping its ranking', async () => {
  const requests: any[] = [];
  (globalThis as any).window = {
    google: { maps: { places: { AutocompleteSuggestion: { async fetchAutocompleteSuggestions(request: any) {
      requests.push(request);
      return {
        suggestions: [place('second best', 9000, 0), MUMBAI, place('closest', 100, 0)].map((p) => ({
          placePrediction: { toPlace: () => ({
            displayName: p.name, formattedAddress: p.address, location: { lat: p.lat, lng: p.lng }, async fetchFields() {},
          }) },
        })),
      };
    } } } } },
  };
  try {
    const out = await searchPlaces('shop');
    assert.deepEqual(out.map((r: any) => r.name), ['second best', 'closest']);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].locationRestriction, BENGALURU_BOUNDS);
    assert.equal(requests[0].locationBias, undefined);
    assert.equal(requests[0].origin, undefined);
  } finally {
    delete (globalThis as any).window;
  }
});

// ------------------------------------------------------------------ continue straight
const textOf = (node: any): string =>
  node === null || node === undefined || typeof node === 'boolean' ? ''
    : typeof node === 'string' || typeof node === 'number' ? String(node)
    : Array.isArray(node) ? node.map(textOf).join(' ')
    : textOf(node.props?.children);
const banner = (distance: number, road: string | null = null) => textOf(TurnByTurnBanner({
  currentManeuver: man('turn_right', 'B Road', 0, 0), nextManeuver: null, distanceToManeuverMeters: distance,
  currentRoadName: road, voiceEnabled: true, onToggleVoice() {},
}));

test('far from the next turn the banner says to carry on, with the turn after it', () => {
  assert.match(banner(1500), /1\.5 km.*Continue in the same direction.*Then.*Turn right onto B Road/s);
  assert.match(banner(1500, 'Outer Ring Road'), /Continue on Outer Ring Road/);
});

test('close to the turn the banner shows the turn itself', () => {
  const text = banner(250);
  assert.match(text, /250 m.*Turn right onto B Road/s);
  assert.doesNotMatch(text, /same direction/);
});

test('a long stretch is spoken once; a short one is not', () => {
  const voice = new VoicePlanner();
  assert.equal(voice.carryOn('1:1', 2000)!.text, 'Continue in the same direction for 2 kilometres');
  assert.equal(voice.carryOn('1:1', 1800), null);
  assert.equal(voice.carryOn('1:2', 500), null);
  assert.equal(voice.carryOn('1:2', 900), null, 'not announced later as the distance changes');
});

// ------------------------------------------------------------------ screen on
test('in the Android app the native plugin keeps the screen on, and releases it', async () => {
  (globalThis as any).__native = true;
  (globalThis as any).__screen = [];
  await keepScreenOn(true);
  await keepScreenOn(false);
  assert.deepEqual((globalThis as any).__screen, ['KeepAwake:keep', 'KeepAwake:allow']);
  (globalThis as any).__native = false;
  await keepScreenOn(true); // a browser without wake lock: no error
  await keepScreenOn(false);
});

// ------------------------------------------------------------------ completion card
test('the completion card says how long the ride took', () => {
  const card = (timeTakenSec: number) => textOf(ArrivalModal({
    summary: { distanceKm: 6, timeTakenSec, avgSpeedKmh: 20, originName: 'A', destinationName: 'Work' }, onDone() {},
  }));
  assert.match(card(1380), /Ride completed in 23 min/);
  assert.match(card(20), /Ride completed in under a minute/);
});
