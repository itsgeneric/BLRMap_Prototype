/**
 * Android Picture-in-Picture (PiP) bridge (see MainActivity.java and PipPlugin.java).
 * While a trip is running, touching the Home button shrinks the app into a floating window.
 * In a browser everything here does nothing. Never throws.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';

interface PipPlugin {
  setEnabled(options: { enabled: boolean }): Promise<void>;
  isActive(): Promise<{ active: boolean }>;
  isSupported(): Promise<{ supported: boolean }>;
  enter(): Promise<{ entered: boolean }>;
  addListener(
    event: string,
    listener: (data: { active: boolean }) => void
  ): Promise<{ remove?: () => void }> | { remove?: () => void } | unknown;
}

let plugin: PipPlugin | null = null;
const listeners = new Set<(active: boolean) => void>();
let currentActive = false;
let subscribedNative = false;

const isNative = () => {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
};

function connect(): PipPlugin {
  if (plugin) return plugin;
  const made = registerPlugin<PipPlugin>('PictureInPicture');
  if (!subscribedNative && typeof made.addListener === 'function') {
    subscribedNative = true;
    try {
      made.addListener('modeChanged', (data: { active?: boolean }) => {
        const next = Boolean(data?.active);
        if (currentActive !== next) {
          currentActive = next;
          listeners.forEach((fn) => fn(next));
        }
      });
    } catch {
      // Ignore listener errors in non-native environments
    }
  }
  return (plugin = made);
}

/** Tells Android whether pressing Home should enter Picture-in-Picture (true during a trip). */
export async function setPipEnabled(enabled: boolean): Promise<void> {
  if (!isNative()) return;
  try {
    await connect().setEnabled({ enabled });
  } catch (err) {
    console.warn('[pip] Could not update PiP state:', err);
  }
}

/** Checks whether the app is currently displayed in a Picture-in-Picture floating window. */
export async function isPipActive(): Promise<boolean> {
  if (!isNative()) return false;
  try {
    const res = await connect().isActive();
    currentActive = Boolean(res?.active);
    return currentActive;
  } catch {
    return false;
  }
}

/** Requests entering Picture-in-Picture immediately (Android 8+). */
export async function enterPip(): Promise<boolean> {
  if (!isNative()) return false;
  try {
    const res = await connect().enter();
    return Boolean(res?.entered);
  } catch {
    return false;
  }
}

/** Subscribes to PiP window open/close transitions and syncs initial state. */
export function onPipModeChange(listener: (active: boolean) => void): () => void {
  if (!isNative()) return () => {};
  listeners.add(listener);
  const p = connect();
  if (typeof p.isActive === 'function') {
    void p
      .isActive()
      .then((res) => {
        const active = Boolean(res?.active);
        if (currentActive !== active) {
          currentActive = active;
          listeners.forEach((fn) => fn(active));
        } else {
          listener(active);
        }
      })
      .catch(() => {});
  }
  return () => {
    listeners.delete(listener);
  };
}
