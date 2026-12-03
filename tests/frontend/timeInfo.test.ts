// What the app may honestly say about a travel time (lib/timeInfo.ts).
// Run from the repo root:  node --test "tests/frontend/*.test.ts"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/register.mjs';

const { timeLabel, isLiveTime, comparableTimes, googleComparison } = await import('../../lib/timeInfo.ts');

const route = (extra: object) => ({ status: 'success', ...extra }) as any;
const live = (ours: number, google: number) =>
  route({ time_source: 'google_traffic', duration_s: ours, google_route_duration_s: google });

test('only a Google time for this route is called live traffic', () => {
  assert.equal(timeLabel(live(600, 700)), 'Live traffic');
  for (const r of [route({ time_source: 'estimate' }), route({ time_source: 'estimate_traffic_adjusted' }),
    route({ google_base_duration_mins: 22 }), route({ time_from_app: true }), null]) {
    assert.equal(timeLabel(r), 'Estimate');
    assert.equal(isLiveTime(r), false);
  }
});

test('a Google time adjusted to rider time is not called live traffic, but can still be compared', () => {
  const adjusted = { ...live(1200, 1488), time_factor: 0.8 };
  assert.equal(timeLabel(adjusted), 'Rider time');
  assert.equal(googleComparison(adjusted)!.tone, 'faster');
  assert.equal(timeLabel({ ...live(1200, 1488), time_factor: 1 }), 'Live traffic');
  assert.equal(timeLabel(route({ time_source: 'estimate', time_factor: 0.8 })), 'Estimate');
});

test('the comparison with Google is shown when our route is as quick or quicker', () => {
  assert.deepEqual(googleComparison(live(1500, 1860)), { text: "6 min faster than Google's route", tone: 'faster' });
  assert.equal(googleComparison(live(1860, 1500)), null, "Google's route being quicker is not advertised");
  assert.deepEqual(googleComparison(live(1500, 1525)), { text: "Same time as Google's route", tone: 'same' });
});

test('no comparison is made from an estimate or without both times', () => {
  assert.equal(googleComparison(route({ time_source: 'estimate', duration_s: 600, google_route_duration_s: 900 })), null);
  assert.equal(googleComparison(route({ time_source: 'google_traffic', duration_s: 600 })), null);
  assert.equal(googleComparison(live(0, 900)), null);
  assert.equal(googleComparison(null), null);
});

test('times are comparable only on the same clock', () => {
  assert.equal(comparableTimes(live(1, 2), live(3, 4)), true);
  assert.equal(comparableTimes(route({ time_source: 'estimate' }), route({})), true);
  assert.equal(comparableTimes(live(1, 2), route({ time_source: 'estimate' })), false);
});
