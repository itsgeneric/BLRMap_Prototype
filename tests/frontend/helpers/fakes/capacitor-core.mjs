export const Capacitor = { isNativePlatform: () => globalThis.__native === true };
export const registerPlugin = (name) => ({
  keep: async () => { (globalThis.__screen ??= []).push(`${name}:keep`); },
  allow: async () => { (globalThis.__screen ??= []).push(`${name}:allow`); },
});
