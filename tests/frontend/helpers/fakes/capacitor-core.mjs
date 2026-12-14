export const Capacitor = { isNativePlatform: () => globalThis.__native === true };
// The native navigation service: records what the app asks for, and lets a test send what the phone would send.
const nav = (globalThis.__nav ??= {
  calls: [], listeners: {}, notifications: true, fail: null,
  emit(event, data) { (this.listeners[event] ?? []).forEach((fn) => fn(data)); },
});
const navigationPlugin = {
  async start(notice) {
    nav.calls.push(['start', notice]);
    if (nav.fail) throw new Error(nav.fail);
    return { notifications: nav.notifications };
  },
  async update(notice) { nav.calls.push(['update', notice]); },
  async stop(done) { nav.calls.push(['stop', done]); },
  async addListener(event, fn) { (nav.listeners[event] ??= []).push(fn); return { remove() {} }; },
};

// The native Picture-in-Picture plugin: records enabled state and lets tests toggle PiP transitions.
const pip = (globalThis.__pip ??= {
  enabled: false, active: false, supported: true, calls: [], listeners: {},
  emit(event, data) {
    if (event === 'modeChanged') this.active = Boolean(data?.active);
    (this.listeners[event] ?? []).forEach((fn) => fn(data));
  },
});
const pipPlugin = {
  async setEnabled({ enabled }) {
    pip.enabled = Boolean(enabled);
    pip.calls.push(['setEnabled', pip.enabled]);
  },
  async isActive() { return { active: pip.active }; },
  async isSupported() { return { supported: pip.supported }; },
  async enter() {
    pip.calls.push(['enter']);
    if (pip.supported && pip.enabled && !pip.active) {
      pip.emit('modeChanged', { active: true });
      return { entered: true };
    }
    return { entered: false };
  },
  async addListener(event, fn) { (pip.listeners[event] ??= []).push(fn); return { remove() {} }; },
};

export const registerPlugin = (name) => {
  if (name === 'Navigation') return navigationPlugin;
  if (name === 'PictureInPicture') return pipPlugin;
  return {
    keep: async () => { (globalThis.__screen ??= []).push(`${name}:keep`); },
    allow: async () => { (globalThis.__screen ??= []).push(`${name}:allow`); },
  };
};
