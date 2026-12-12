import type { FastifyInstance } from 'fastify';
import { buildApp, type BuildAppOptions } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import type { BinaryResponse } from '../src/isapi/client.js';
import type { LiveClient } from '../src/lib/channels.js';
import { HealthService } from '../src/lib/health.js';

export const TEST_CONFIG: AppConfig = {
  NODE_ENV: 'test',
  PORT: 3000,
  LOG_LEVEL: 'silent',
  HEALTH_POLL_SECONDS: 0,
  NVR_HOST: '192.0.2.10',
  NVR_USER: 'admin',
  NVR_PASS: 'test-password',
  NVR_HTTP_PORT: 80,
  NVR_RTSP_PORT: 554,
  SESSION_SECRET: 'a'.repeat(64),
  COOKIE_SECURE: false,
  LOGIN_IP_LIMIT: 5,
  GO2RTC_URL: 'http://localhost:1984',
  GO2RTC_PUBLIC_URL: 'http://localhost:1984',
  EXPORT_DIR: './.data/exports',
  THUMBNAIL_DIR: './.data/test-thumbnails',
  THUMBNAIL_CACHE_BYTES: 0,
  THUMBNAIL_POLL_SECONDS: 300,
  THUMBNAIL_RETENTION_DAYS: 5,
  BANDWIDTH_MAX_MB_PER_SECOND: 18,
  BANDWIDTH_BACKGROUND_PERCENT: 70,
  AUDIT_LOG_PATH: './.data/test-audit.jsonl',
  AUDIT_MAX_BYTES: 5 * 1024 * 1024,
  FFMPEG_PATH: 'ffmpeg',
  FFPROBE_PATH: 'ffprobe',
  EXPORT_MAX_MINUTES: 60,
  EXPORT_MAX_BYTES: 5 * 1024 * 1024 * 1024,
  EXPORT_TTL_MS: 60 * 60_000,
  NTP_SERVER: 'pool.ntp.org',
  NTP_PORT: 123,
  CONFIG_PATH: './.data/test-config.json',
  LOG_DIR: './.data/test-logs',
};

export const unavailableClient: LiveClient = {
  async get<T>(): Promise<T> {
    throw new Error('device unreachable');
  },
  async getBinary(): Promise<BinaryResponse> {
    throw new Error('device unreachable');
  },
};

export interface TestApp {
  app: FastifyInstance;
  sessions: ReturnType<typeof buildApp>['sessions'];
  loginLimiter: ReturnType<typeof buildApp>['loginLimiter'];
}

/**
 * Build the real app graph with device calls stubbed out. Tests opt into
 * authentication behaviour and timing rather than reaching the NVR.
 */
export function buildTestApp(
  options: BuildAppOptions & { config?: Partial<AppConfig> } = {},
): TestApp {
  const { config: configOverrides, ...appOptions } = options;
  const config: AppConfig = { ...TEST_CONFIG, ...configOverrides };
  const health = new HealthService(unavailableClient);

  const built = buildApp(config, {
    logger: false,
    client: unavailableClient,
    healthService: health,
    authenticate: async () => false,
    loginFailureDelayMs: 0,
    sleep: async () => {},
    ...appOptions,
  });

  return { app: built.app, sessions: built.sessions, loginLimiter: built.loginLimiter };
}

export interface LoginResult {
  response: Awaited<ReturnType<FastifyInstance['inject']>>;
  sid?: string;
}

export async function login(
  app: FastifyInstance,
  credentials: { username?: string; password?: string } = {},
): Promise<LoginResult> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/session',
    payload: {
      username: credentials.username ?? 'admin',
      password: credentials.password ?? 'test-password',
    },
  });

  const sid = response.cookies.find((cookie) => cookie.name === 'sid' && cookie.value)?.value;
  return { response, ...(sid ? { sid } : {}) };
}

export interface SessionTicket {
  sid: string;
  csrfCookie: string;
  csrfToken: string;
}

/** Log in and fetch a usable CSRF token for mutation tests. */
export async function loginWithCsrf(app: FastifyInstance): Promise<SessionTicket> {
  const { response, sid } = await login(app);
  if (response.statusCode !== 200 || !sid) {
    throw new Error(`login failed: ${response.statusCode} ${response.body}`);
  }

  const sessionResponse = await app.inject({
    method: 'GET',
    url: '/api/session',
    cookies: { sid },
  });
  const csrfCookie = sessionResponse.cookies.find(
    (cookie) => cookie.name === '_csrf' && cookie.value,
  )?.value;
  const body = sessionResponse.json() as { csrfToken?: string };
  if (!csrfCookie || !body.csrfToken) {
    throw new Error('session response did not include a CSRF token');
  }

  return { sid, csrfCookie, csrfToken: body.csrfToken };
}
