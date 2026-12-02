import { defineConfig, devices } from '@playwright/test';
import { join } from 'node:path';

/**
 * Drives the courier app through its web export against the real API, with the dispatch engine
 * ticking every second. Prerequisites: Docker services up, migrated and seeded (`seed:demo`);
 * `pnpm export:web` with EXPO_PUBLIC_API_URL=http://localhost:3300.
 */
export const SMS_OUTBOX = join(__dirname, 'test-results', 'sms-outbox.jsonl');
export const API = 'http://localhost:3000';

export default defineConfig({
  testDir: 'e2e',
  timeout: 90_000,
  reporter: [['list']],
  use: {
    ...devices['Pixel 7'], baseURL: 'http://localhost:3300',
    // Near CarePoint Pharmacy, Victoria Island (the 24-hour demo store).
    geolocation: { latitude: 6.4312, longitude: 3.4235 }, permissions: ['geolocation'],
  },
  webServer: [
    {
      command: 'node --env-file=../../.env dist/main.js',
      cwd: '../api',
      url: 'http://localhost:3000/v1/health',
      env: { DEV_SMS_OUTBOX_FILE: SMS_OUTBOX, PORT: '3000', DISPATCH_TICK_MS: '1000' },
      timeout: 60_000,
    },
    { command: 'node e2e/serve.mjs', url: 'http://localhost:3300', env: { PORT: '3300' }, timeout: 30_000 },
  ],
});
