// Background navigation: the bridge to the native service (lib/background.ts) and the notification text.
// The phone is faked here; the Android side has its own JUnit test (android/app/src/test).
// Run from the repo root:  node --test "tests/frontend/*.test.ts"
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/register.mjs';
import { sleep } from './helpers/env.mjs';

(globalThis as any).__native = true;
const bg = await import('../../lib/background.ts');
const { navNotice } = await import('../../lib/navNotification.ts');
const nav = () => (globalThis as any).__nav;
const kinds = () => nav().calls.map((c: any) => c[0]);
const handlers = { onEnd() {}, onProblem() {} };
const fix = (time: number, extra: object = {}) => ({ latitude: 12.9, longitude: 77.5, accuracy: 5, time, ...extra });

beforeEach(async () => {
  (globalThis as any).__native = true;
  await bg.stopBackground();
  if (nav()) Object.assign(nav(), { calls: [], notifications: true, fail: null });
});

test('in a browser nothing is started', async () => {
  (globalThis as any).__native = false;
  assert.equal(await bg.startBackground({ title: 't', text: '' }, handlers), true);
  await bg.updateBackground({ title: 'u', text: '' });
  assert.equal(nav()?.calls.length ?? 0, 0);
});

test('start, update and stop reach the phone in order', async () => {
  void bg.startBackground({ title: 'a', text: '' }, handlers);
  void bg.updateBackground({ title: 'b', text: '' });
  await bg.stopBackground({ title: 'done', text: 'Work' });
  assert.deepEqual(kinds(), ['start', 'update', 'stop']);
  assert.deepEqual(nav().calls[2][1], { title: 'done', text: 'Work' });
});

test('nothing is sent when no trip is running, and stopping twice is harmless', async () => {
  await bg.updateBackground({ title: 'x', text: '' });
  await bg.stopBackground();
  assert.deepEqual(kinds(), []);
});

test('positions are passed on during a trip only, newest only', async () => {
  const got: number[] = [];
  const off = bg.onNativeFix((f: any) => got.push(f.time));
  await bg.startBackground({ title: 'a', text: '' }, handlers);
  assert.equal(bg.nativeFixIsFresh(), false, 'nothing has arrived yet: the web view GPS still counts');
  nav().emit('location', fix(1000));
  nav().emit('location', fix(900));
  nav().emit('location', fix(1000));
  nav().emit('location', fix(2000));
  assert.deepEqual(got, [1000, 2000]);
  assert.equal(bg.nativeFixIsFresh(), true);
  await bg.stopBackground();
  nav().emit('location', fix(3000));
  assert.deepEqual(got, [1000, 2000]);
  assert.equal(bg.nativeFixIsFresh(), false);
  off();
});

test('"End trip" on the notification and a location problem reach the app', async () => {
  let ended = 0;
  const problems: string[] = [];
  await bg.startBackground({ title: 'a', text: '' }, { onEnd: () => ended++, onProblem: (m: string) => problems.push(m) });
  nav().emit('endRequested', {});
  nav().emit('problem', { message: 'Location is switched off.' });
  assert.equal(ended, 1);
  assert.deepEqual(problems, ['Location is switched off.']);
});

test('a refusal to start is reported and does not stop later calls', async () => {
  const problems: string[] = [];
  nav() && (nav().fail = 'Allow precise location');
  await bg.startBackground({ title: 'a', text: '' }, { onEnd() {}, onProblem: (m: string) => problems.push(m) });
  assert.match(problems.join(), /precise location/);
  await bg.stopBackground();
  await sleep(1);
  assert.equal(kinds().at(-1), 'stop');
});

test('a blocked notification is reported to the caller', async () => {
  await bg.startBackground({ title: 'a', text: '' }, handlers);
  await bg.stopBackground();
  nav().notifications = false;
  assert.equal(await bg.startBackground({ title: 'a', text: '' }, handlers), false);
});

const turn = { type: 'turn_right', road_name: '7th Cross', instruction: '', distance_m: 0, lat: 0, lng: 0 } as any;
const base = { rerouting: false, maneuver: turn, distanceToManeuverM: 200, currentRoadName: 'MG Road', remainingS: 720, remainingM: 4200, arrivalMs: 1 };

test('the notification names the next turn, the time left and the arrival time', () => {
  const n = navNotice(base);
  assert.equal(n.title, '200 m · Turn right onto 7th Cross');
  assert.match(n.text, /^12 min · 4\.2 km · arrive /);
});

test('a far turn says to carry on; rerouting and "no turn yet" are covered', () => {
  assert.equal(navNotice({ ...base, distanceToManeuverM: 1500 }).title, '1.5 km · Continue on MG Road');
  assert.equal(navNotice({ ...base, rerouting: true }).title, 'Rerouting…');
  assert.deepEqual(navNotice({ ...base, maneuver: null, currentRoadName: null, arrivalMs: 0 }), {
    title: 'Continue in the same direction',
    text: '',
  });
});
