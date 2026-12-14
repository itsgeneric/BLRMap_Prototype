import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.blrmap.app',
  appName: 'BLRMap',
  webDir: 'out',
  android: {
    // without this, messages from native code (location) stop reaching the app after about 5 minutes in the background
    useLegacyBridge: true,
  },
  server: {
    androidScheme: 'http',
    cleartext: true,
  },
};

export default config;
