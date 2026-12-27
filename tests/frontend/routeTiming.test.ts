import test from 'node:test';
import assert from 'node:assert/strict';
import { PACE_KMH, timeTogether } from '../../lib/routeTiming.ts';
import type { RouteResponse } from '../../lib/types.ts';

function makeRoute(overrides: Partial<RouteResponse>): RouteResponse {
  return {
    status: 'success',
    distance_km: 6,
    duration_s: 1500,
    path: [[12.9, 77.5], [12.95, 77.5]],
    ...overrides,
  };
}

test('falls back to Google live corridor speed instead of fixed 24 km/h when client live fails', () => {
  // Main corridor: 6 km in 10 min => 36 km/h (faster than PACE_KMH = 24).
  const shortest = makeRoute({ distance_km: 6 });
  const dynamic = makeRoute({ distance_km: 5.4, google_base_duration_mins: 10 });

  const timed = timeTogether([shortest, dynamic], [null, null]);
  assert.equal(timed[0].duration_s, 600);
  assert.equal(timed[1].duration_s, 540);
  assert.equal(timed[0].time_source, 'estimate');
  assert.equal(timed[1].time_source, 'estimate');
});

test('jam-bypass dynamic route does not inherit slow main-road jam speed', () => {
  // Main corridor is jammed: 6 km in 30 min => 12 km/h (< PACE_KMH = 24).
  const shortest = makeRoute({ distance_km: 6, congested_nodes_avoided: 0 });
  const dynamic = makeRoute({
    distance_km: 6,
    google_base_duration_mins: 30,
    congested_nodes_avoided: 3,
  });

  const timed = timeTogether([shortest, dynamic], [null, null]);
  assert.equal(timed[0].duration_s, 1800); // 12 km/h -> 30 min
  assert.equal(timed[1].duration_s, Math.round((6 / PACE_KMH) * 3600)); // capped up to 24 km/h -> 15 min
});

test('clamps corridor speed to [10, 55] km/h and falls back to PACE_KMH without google_base_duration_mins', () => {
  const veryFast = makeRoute({ distance_km: 10, google_base_duration_mins: 5 }); // raw 120 km/h -> clamped to 55 km/h
  const timedFast = timeTogether([veryFast], [null]);
  assert.equal(timedFast[0].duration_s, Math.round((10 / 55) * 3600));

  const verySlow = makeRoute({ distance_km: 5, google_base_duration_mins: 60 }); // raw 5 km/h -> clamped to 10 km/h
  const timedSlow = timeTogether([verySlow], [null]);
  assert.equal(timedSlow[0].duration_s, Math.round((5 / 10) * 3600));

  const noGoogle = makeRoute({ distance_km: 6, google_base_duration_mins: null });
  const timedFallback = timeTogether([noGoogle], [null]);
  assert.equal(timedFallback[0].duration_s, Math.round((6 / PACE_KMH) * 3600));
});

test('preserves server-computed live time on Shortest even when Dynamic client live returns null', () => {
  const shortest = makeRoute({
    distance_km: 6,
    duration_s: 1200, // 20 min live traffic from backend
    peak_max_duration_s: 1800, // up to 30 min in peak
    time_source: 'live',
    traffic_status: 'heavy',
  });
  const dynamic = makeRoute({
    distance_km: 6.4,
    duration_s: 840,
    congested_nodes_avoided: 4,
    google_base_duration_mins: 20, // 6 km in 20 min = 18 km/h (< PACE_KMH)
  });

  const timed = timeTogether([shortest, dynamic], [null, null]);
  assert.equal(timed[0].time_source, 'live');
  assert.equal(timed[0].duration_s, 1200);
  assert.equal(timed[0].peak_max_duration_s, 1800);
  // Dynamic still uses jam-bypass cap (24 km/h) -> 6.4 km at 24 km/h = 960s, faster than Shortest's 1200s!
  assert.equal(timed[1].duration_s, 960);
});

test('preserves Peak Sim duration and time_source when sim_peak_mode is peak', () => {
  const shortest = makeRoute({
    distance_km: 6,
    duration_s: 1620,
    peak_max_duration_s: 1860,
    time_source: 'peak_sim',
    sim_peak_mode: 'peak',
    traffic_status: 'severe',
  });
  const dynamic = makeRoute({
    distance_km: 6.5,
    duration_s: 960,
    peak_max_duration_s: 1140,
    time_source: 'peak_sim',
    sim_peak_mode: 'peak',
    traffic_status: 'clear',
  });

  const timed = timeTogether([shortest, dynamic], [900, 1200]);
  assert.equal(timed[0].time_source, 'peak_sim');
  assert.equal(timed[0].duration_s, 1620);
  assert.equal(timed[1].time_source, 'peak_sim');
  assert.equal(timed[1].duration_s, 960);
});
