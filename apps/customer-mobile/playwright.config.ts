import { defineConfig, devices } from '@playwright/test';
import { join } from 'node:path';

/**
 * Drives the React Native app through its web export (react-native-web) against the real API.
 * Covers the app's screens and logic; native-only parts (keychain, push) need a device test later.
 * Prerequisites: Docker services up and migrated; `pnpm export:web` with EXPO_PUBLIC_API_URL=http://localhost:3200.
 */
export const SMS_OUTBOX = join(__dirname, 'test-results', 'sms-outbox.jsonl');

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  reporter: [['list']],
  use: { ...devices['Pixel 7'], baseURL: 'http://localhost:3200' },
  webServer: [
    {
      command: 'node --env-file=../../.env dist/main.js',
      cwd: '../api',
      url: 'http://localhost:3000/v1/health',
      env: { DEV_SMS_OUTBOX_FILE: SMS_OUTBOX, PORT: '3000' },
      timeout: 60_000,
    },
    { command: 'node e2e/serve.mjs', url: 'http://localhost:3200', env: { PORT: '3200' }, timeout: 30_000 },
  ],
});
