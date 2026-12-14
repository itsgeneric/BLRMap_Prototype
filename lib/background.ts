/**
 * Navigation while the app is in the background. Android stops the web view's own location when the app is not on screen,
 * so during a trip the app's native service (NavigationService.java) supplies it and shows the next turn in a notification.
 * In a browser everything here does nothing. Never throws.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';

export interface NativeFix {
  latitude: number;
  longitude: number;
  accuracy: number;
  /** absent when the phone does not know it */
  speed?: number | null;
  heading?: number | null;
  /** epoch milliseconds, the phone's clock */
  time: number;
}

export interface Notice {
  title: string;
  text: string;
}

export interface BackgroundHandlers {
  /** "End trip" was tapped on the notification */
  onEnd: () => void;
  onProblem: (message: string) => void;
}

/** While a native reading is this fresh, the web view's own readings are ignored. */
const NATIVE_FRESH_MS = 5000;

interface NavigationPlugin {
  start(notice: Notice): Promise<{ notifications: boolean }>;
  update(notice: Notice): Promise<void>;
  stop(done: Partial<Notice>): Promise<void>;
  addListener(event: string, listener: (data: any) => void): unknown;
}

let plugin: NavigationPlugin | null = null;
let handlers: BackgroundHandlers | null = null;
let active = false;
let lastFixAt = 0; // when it arrived
let lastFixTime = 0; // when it was measured
let queue: Promise<unknown> = Promise.resolve();
const subscribers = new Set<(fix: NativeFix) => void>();

const isNative = () => {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
};

/** Start, update and stop reach the phone in the order they were asked for, even when one of them waits for a permission. */
function inOrder<T>(task: () => Promise<T>, fallback: T): Promise<T> {
  const next = queue.then(task).catch((err: any) => {
    console.warn('[background]', err?.message ?? err);
    handlers?.onProblem(String(err?.message || 'Navigation may stop when the app is in the background.'));
    return fallback;
  });
  queue = next;
  return next;
}

function connect(): NavigationPlugin {
  if (plugin) return plugin;
  const made = registerPlugin<NavigationPlugin>('Navigation');
  made.addListener('location', (fix: NativeFix) => {
    if (!active || !(fix.time > lastFixTime)) return; // after the trip, or older than what we already have
    lastFixTime = fix.time;
    lastFixAt = Date.now();
    subscribers.forEach((fn) => fn(fix));
  });
  made.addListener('endRequested', () => handlers?.onEnd());
  made.addListener('problem', (data: { message: string }) => handlers?.onProblem(data.message));
  return (plugin = made);
}

export function onNativeFix(listener: (fix: NativeFix) => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

/** True while the native service is supplying positions, so a late reading from the web view must not be used. */
export const nativeFixIsFresh = (): boolean => active && Date.now() - lastFixAt < NATIVE_FRESH_MS;

/** Resolves to false when the notification is not allowed (navigation still runs). */
export function startBackground(notice: Notice, on: BackgroundHandlers): Promise<boolean> {
  if (!isNative()) return Promise.resolve(true);
  handlers = on;
  active = true;
  lastFixAt = 0;
  lastFixTime = 0;
  return inOrder(async () => (await connect().start(notice))?.notifications !== false, true);
}

export function updateBackground(notice: Notice): Promise<void> {
  if (!isNative() || !active) return Promise.resolve();
  return inOrder(async () => {
    await connect().update(notice);
  }, undefined);
}

/** `done` leaves a final notification, for example after arriving. */
export function stopBackground(done?: Notice): Promise<void> {
  if (!isNative() || !active) return Promise.resolve();
  active = false;
  lastFixAt = 0;
  return inOrder(async () => {
    await connect().stop(done ?? {});
  }, undefined);
}
