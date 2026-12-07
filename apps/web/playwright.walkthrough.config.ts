import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { AUTH_STATE_FILE } from './test/auth-state';

/**
 * Capture-only Playwright config. Walkthrough specs are excluded from the
 * default suite; run them explicitly against the packaged container:
 *
 *   $env:CAPTURE_WALKTHROUGH='1'
 *   $env:PLAYWRIGHT_EXTERNAL_SERVER='1'
 *   $env:WEB_URL='http://127.0.0.1:3001'
 *   pnpm --filter web exec playwright test -c playwright.walkthrough.config.ts
 */

const webRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(webRoot, '../..');

try {
  loadEnvFile(path.join(repoRoot, '.env'));
} catch {
  // Captures against a container do not need local device credentials, but the
  // setup project logs in through the container when they are present.
}

const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:3001';

export default defineConfig({
  testDir: './scripts/walkthroughs',
  timeout: 240_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: WEB_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'setup', testDir: './test', testMatch: /auth\.setup\.ts$/ },
    {
      name: 'chromium',
      dependencies: ['setup'],
      use: {
        ...devices['Desktop Chrome'],
        userAgent: devices['Desktop Chrome'].userAgent.replace('HeadlessChrome/', 'Chrome/'),
        storageState: AUTH_STATE_FILE,
      },
    },
  ],
});
