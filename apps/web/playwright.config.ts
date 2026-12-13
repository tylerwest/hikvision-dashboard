import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { AUTH_STATE_FILE } from './test/auth-state';

const webRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(webRoot, '../..');

try {
  loadEnvFile(path.join(repoRoot, '.env'));
} catch {
  // The suite skips itself when NVR credentials are absent.
}

const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:3001';
const API_URL = process.env.API_ORIGIN ?? 'http://127.0.0.1:3000';
const env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

// The API refuses to boot without required config. When the live credentials
// are absent the tests skip, but the dev servers still need to start so the
// suite can report that cleanly (for example on CI without a device).
const apiEnv = {
  ...env,
  NVR_HOST: env.NVR_HOST ?? '127.0.0.1',
  NVR_USER: env.NVR_USER ?? 'admin',
  NVR_PASS: env.NVR_PASS ?? 'unused',
  SESSION_SECRET: env.SESSION_SECRET ?? 'playwright-placeholder-secret-0123456789',
  LOG_LEVEL: env.LOG_LEVEL ?? 'warn',
  // Raise the per-IP login budget for the suite. The suite logs in at most a
  // handful of times (see test/auth.setup.ts and the login budget in the web
  // README); this only stops Playwright's project matrix from tripping the
  // production default of 5 attempts per minute.
  LOGIN_IP_LIMIT: env.LOGIN_IP_LIMIT ?? '20',
};

// One cached session is reused by every project so the NVR sees a single
// authentication instead of one per browser. Evaluate this after loadEnvFile,
// otherwise the .env credentials are not visible yet.
const deviceCredentialsPresent = Boolean(process.env.NVR_USER && process.env.NVR_PASS);
const sessionUse = deviceCredentialsPresent ? { storageState: AUTH_STATE_FILE } : {};

// A packaged run (the application container) is reached through its published
// ports, so the suite must not start host dev servers. Set
// PLAYWRIGHT_EXTERNAL_SERVER=1 and WEB_URL to the container.
const externalServer = process.env.PLAYWRIGHT_EXTERNAL_SERVER === '1';

export default defineConfig({
  testDir: './test',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: WEB_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // The image registers the PWA service worker; once it controls the page,
    // page.route() no longer sees its fetches. Block it so the mocked flows
    // behave the same against dev servers and the shipped container. The PWA
    // spec opts back in because it exercises the worker itself.
    serviceWorkers: 'block',
  },
  webServer: externalServer
    ? undefined
    : [
        {
          command: 'pnpm --filter api dev',
          cwd: repoRoot,
          url: `${API_URL}/healthz`,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
          env: apiEnv,
        },
        {
          command: 'pnpm --filter web dev',
          cwd: repoRoot,
          url: `${WEB_URL}/login`,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
          env: { ...apiEnv, API_ORIGIN: API_URL },
        },
      ],
  projects: [
    // Authenticates once (or reuses a cached session) before the browser
    // projects run. Keeping this as a setup project means it runs after the
    // dev servers are up.
    { name: 'setup', testMatch: /auth\.setup\.ts$/ },
    {
      name: 'chromium',
      dependencies: ['setup'],
      use: {
        ...devices['Desktop Chrome'],
        // go2rtc returns HLS rather than MP4 for user agents lacking "Chrome/";
        // match desktop Chrome rather than Playwright's default HeadlessChrome UA.
        userAgent: devices['Desktop Chrome'].userAgent.replace('HeadlessChrome/', 'Chrome/'),
        ...sessionUse,
      },
    },
    {
      name: 'firefox',
      dependencies: ['setup'],
      use: { ...devices['Desktop Firefox'], ...sessionUse },
    },
    // Branded browsers installed on the workstation. These are skipped
    // automatically by Playwright when the channel is not installed.
    {
      name: 'chrome',
      dependencies: ['setup'],
      use: { ...devices['Desktop Chrome'], channel: 'chrome', ...sessionUse },
    },
    {
      name: 'edge',
      dependencies: ['setup'],
      use: { ...devices['Desktop Edge'], channel: 'msedge', ...sessionUse },
    },
  ],
});
