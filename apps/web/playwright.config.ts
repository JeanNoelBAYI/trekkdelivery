import { defineConfig, devices } from '@playwright/test';
import { join } from 'node:path';

/**
 * End to end: real browser → Next.js (built) → API (built) → Postgres + Redis from `pnpm infra:up`.
 * Prerequisites: Docker services running and migrated, demo tenant seeded (`pnpm --filter @trekk/api seed:demo`).
 */
export const SMS_OUTBOX = join(__dirname, 'test-results', 'sms-outbox.jsonl');

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  retries: 0,
  reporter: [['list']],
  use: { baseURL: 'http://localhost:3100', trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
  ],
  webServer: [
    {
      command: 'node --env-file=../../.env dist/main.js',
      cwd: '../api',
      url: 'http://localhost:3000/v1/health',
      env: { DEV_SMS_OUTBOX_FILE: SMS_OUTBOX, PORT: '3000', DISPATCH_TICK_MS: '1000' },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: 'pnpm start',
      url: 'http://localhost:3100/sign-in',
      env: { API_URL: 'http://localhost:3000', TENANT_SLUG: 'demo-lagos' },
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
