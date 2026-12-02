import { createTrekkClient, type TokenStore, type Tokens } from '@trekk/api-client';
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

const extra = (Constants.expoConfig?.extra ?? {}) as { tenant?: string; apiUrl?: string };
export const TENANT = extra.tenant ?? 'demo-lagos';
export const API_URL = extra.apiUrl ?? 'http://localhost:3000';

// Separate key from the customer app: both can run inside Expo Go on one test device.
const KEY = `trekk.rider.tokens.${TENANT}`;

/**
 * Tokens live in the OS keychain/keystore (expo-secure-store), never in AsyncStorage.
 * The web export (used only for automated UI tests) keeps them in memory.
 */
function secureTokenStore(): TokenStore {
  let cache: Tokens | null | undefined;
  if (Platform.OS === 'web') {
    return { get: () => cache ?? null, set: (t) => { cache = t; }, clear: () => { cache = null; } };
  }
  return {
    async get() {
      if (cache === undefined) {
        const raw = await SecureStore.getItemAsync(KEY);
        cache = raw ? (JSON.parse(raw) as Tokens) : null;
      }
      return cache;
    },
    async set(t) {
      cache = t;
      await SecureStore.setItemAsync(KEY, JSON.stringify(t), { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY });
    },
    async clear() {
      cache = null;
      await SecureStore.deleteItemAsync(KEY);
    },
  };
}

let onExpired: () => void = () => undefined;
export const setSessionExpiredHandler = (fn: () => void) => { onExpired = fn; };

export const client = createTrekkClient({
  baseUrl: API_URL,
  tenant: TENANT,
  tokens: secureTokenStore(),
  onSessionExpired: () => onExpired(),
});

/** A stable id per install, shown in the account's device list. */
export const deviceId = `${Platform.OS}-rider-app`;
