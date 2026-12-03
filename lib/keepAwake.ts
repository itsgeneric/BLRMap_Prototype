/**
 * Keeps the screen on during a trip. On Android this uses the app's own small native plugin (KeepAwakePlugin.java); in a
 * browser, the Screen Wake Lock API where it exists. Never throws.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';

interface KeepAwakePlugin {
  keep(): Promise<void>;
  allow(): Promise<void>;
}

let plugin: KeepAwakePlugin | null = null;
let wanted = false;
let lock: { release(): Promise<void> } | null = null;

async function webLock(): Promise<void> {
  const wakeLock = (typeof navigator !== 'undefined' ? (navigator as any).wakeLock : null);
  if (!wakeLock) return;
  const taken = await wakeLock.request('screen');
  if (wanted) lock = taken;
  else await taken.release();
}

export async function keepScreenOn(on: boolean): Promise<void> {
  wanted = on;
  try {
    if (Capacitor.isNativePlatform()) {
      plugin = plugin ?? registerPlugin<KeepAwakePlugin>('KeepAwake');
      await (on ? plugin.keep() : plugin.allow());
    } else if (on) {
      await webLock();
    } else {
      const held = lock;
      lock = null;
      await held?.release();
    }
  } catch (err) {
    console.warn('Could not change the screen timeout:', err);
  }
}
