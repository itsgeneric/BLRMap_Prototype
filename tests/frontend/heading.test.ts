// Which way the map faces during a trip (lib/heading.ts).
// Run from the repo root:  node --test "tests/frontend/*.test.ts"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/register.mjs';

const { NavHeading, routeBearing, easeHeading, turnDeg, MAX_TURN_DEG_PER_S } = await import('../../lib/heading.ts');
const { buildRoute } = await import('../../lib/mapMatching.ts');

const LAT = 12.95;
const LNG = 77.6;
const at = (eastM: number, northM: number): [number, number] =>
  [LAT + northM / 110574, LNG + eastM / (111320 * Math.cos((LAT * Math.PI) / 180))];

/** 500 m north, then a right turn and 500 m east. */
const L_ROUTE = buildRoute([at(0, 0), at(0, 500), at(500, 500)]);
const near = (actual: number | null, expected: number, within = 4, message = '') => {
  assert.ok(actual !== null && Math.abs(turnDeg(actual, expected)) <= within, `${message} expected ${expected}, got ${actual}`);
};

/** A rider at (east, north) metres; alongM as the route matcher would report it. */
const fix = (e: number, n: number, speedMps: number, alongM = n, snapped = true) => {
  const [lat, lng] = at(e, n);
  return { route: L_ROUTE, alongM, snapped, lat, lng, speedMps, accuracy: 6 };
};

test('the road direction comes from the route, including at its very end', () => {
  near(routeBearing(L_ROUTE, 100, 25), 0);
  near(routeBearing(L_ROUTE, 700, 25), 90);
  near(routeBearing(L_ROUTE, 1000, 25), 90, 4, 'end of the route');
  assert.equal(routeBearing(buildRoute([at(0, 0), at(0, 0)]), 0, 25), null);
});

test('stopped at the start of a trip, the map already faces along the road', () => {
  near(new NavHeading().update(fix(0, 100, 0)), 0);
});

test('through a turn the map rotates steadily from the old road to the new one, never backwards', () => {
  const h = new NavHeading();
  const seen: number[] = [];
  for (let along = 420; along <= 580; along += 6) {
    seen.push(h.update(along <= 500 ? fix(0, along, 6) : fix(along - 500, 500, 6, along))!);
  }
  near(seen[0], 0);
  near(seen.at(-1)!, 90);
  seen.slice(1).forEach((value, i) => assert.ok(turnDeg(seen[i], value) >= -0.01, `turned back: ${seen.join(', ')}`));
  assert.ok(seen.some((v) => v > 20 && v < 70), 'there are in-between directions, not one 90 degree jump');
});

test('GPS wandering while stopped never turns the map', () => {
  const h = new NavHeading();
  const first = h.update(fix(0, 495, 6));
  for (const [e, n, along] of [[3, 497, 497], [-4, 492, 492], [6, 501, 506], [-2, 489, 489]]) {
    assert.equal(h.update(fix(e, n, 0.3, along)), first);
  }
});

test('crawling around walking pace does not flicker between holding and turning', () => {
  const h = new NavHeading();
  h.update(fix(0, 100, 3));
  near(h.update(fix(100, 500, 1.0, 600)), 90, 4, 'still counted as moving at 1 m/s once moving');
  h.update(fix(100, 500, 0.5, 600));
  near(h.update(fix(0, 100, 1.0)), 90, 0.5, 'once stopped, 1 m/s is not enough to move the map again');
});

test('off the route the map follows the way the rider is actually going', () => {
  const h = new NavHeading();
  h.update(fix(0, 200, 6));
  let value: number | null = null;
  for (let e = -40; e >= -100; e -= 12) value = h.update(fix(e, 200, 6, 200, false));
  near(value, 270);
});

test('off the route and stopped, the last direction is kept', () => {
  const h = new NavHeading();
  h.update(fix(0, 200, 6));
  assert.equal(h.update(fix(-60, 200, 0, 200, false)), 0);
});

test('riding against the route turns the map round, but one odd measurement does not', () => {
  const h = new NavHeading();
  h.update(fix(0, 300, 6));
  h.update(fix(0, 290, 6)); // 10 m backwards: one disagreeing measurement
  near(h.update(fix(0, 290, 6)), 0, 4, 'one is not enough');
  const value = h.update(fix(0, 278, 6));
  near(value, 180);
});

test('a new trip forgets the previous direction', () => {
  const h = new NavHeading();
  h.update(fix(100, 500, 6, 600));
  h.reset();
  near(h.update(fix(0, 100, 0)), 0);
});

const turnFor = (from: number, to: number, seconds: number, hz: number) => {
  let h = from;
  for (let i = 0; i < Math.round(seconds * hz); i++) h = easeHeading(h, to, 1 / hz);
  return h;
};

test('a 90 degree turn is gradual: not instant, and finished within a few seconds', () => {
  assert.ok(turnFor(0, 90, 0.25, 60) < 30, 'after a quarter of a second it has only started');
  const after1 = turnFor(0, 90, 1, 60);
  assert.ok(after1 > 55 && after1 < 88, `after 1 s: ${after1}`);
  near(turnFor(0, 90, 3, 60), 90, 1);
});

test('rotation is never faster than the limit, takes the short way round, and does not overshoot', () => {
  let h = 350;
  for (let i = 0; i < 400; i++) {
    const next = easeHeading(h, 170, 1 / 60);
    assert.ok(Math.abs(turnDeg(h, next)) <= MAX_TURN_DEG_PER_S / 60 + 1e-9);
    h = next;
  }
  near(h, 170, 0.5);
  const short = easeHeading(350, 10, 1 / 60);
  assert.ok(short > 350 && short < 360, `through north, got ${short}`);
});

test('60 Hz and 120 Hz screens turn at the same speed, and a long pause cannot cause a jump', () => {
  near(turnFor(0, 90, 1, 120), turnFor(0, 90, 1, 60), 1);
  assert.ok(Math.abs(turnDeg(0, easeHeading(0, 180, 30))) <= MAX_TURN_DEG_PER_S * 0.1 + 1e-9);
});
