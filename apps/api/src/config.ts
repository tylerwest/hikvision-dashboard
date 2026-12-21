import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

/**
 * Infrastructure configuration. These are image defaults and deployment
 * options; none of them are required for a normal `docker run`. The operator's
 * NVR settings live in `/data/config.json` and are merged in at boot.
 */
const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /**
   * Server-side health poll interval in seconds. `0` (default) builds health
   * only on demand (browser poll, events, log ranges), so a closed dashboard
   * observes no device transitions. Non-zero keeps transition logging and the
   * diagnostics trail running while the dashboard is closed, at the cost of
   * one fan-out of read-only ISAPI requests per interval.
   */
  HEALTH_POLL_SECONDS: z.coerce
    .number()
    .int()
    .min(0)
    .max(3600)
    .default(0)
    .refine((value) => value === 0 || value >= 10, {
      message: 'HEALTH_POLL_SECONDS must be 0 (off) or at least 10',
    }),

  SESSION_SECRET: z.string().min(16, 'SESSION_SECRET must be at least 16 characters'),

  /**
   * Mark session/CSRF cookies `Secure`. The supported deployment is plain HTTP
   * on a trusted LAN (TLS is out of scope), where a Secure cookie would be
   * discarded by browsers on any address other than localhost. Set
   * `COOKIE_SECURE=true` only when an HTTPS-terminating proxy is in front.
   */
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  /**
   * Login attempts accepted per client IP per minute. The default protects the
   * NVR, which locks accounts after repeated failed authentications. Test
   * suites raise it deliberately; never disable the limiter in production.
   */
  LOGIN_IP_LIMIT: z.coerce.number().int().min(1).max(1000).default(5),

  GO2RTC_URL: z.string().url().default('http://localhost:1984'),
  /**
   * Browser-facing go2rtc origin. Unset means derive it per request from the
   * forwarded `Host` as `http://<host>:1984`, so one image works on any host.
   */
  GO2RTC_PUBLIC_URL: z.string().url().optional(),
  EXPORT_DIR: z.string().min(1).default('./.data/exports'),

  /** Timeline preview cache. One JPEG per 10 s per recorded segment. */
  THUMBNAIL_DIR: z.string().min(1).default('./.data/thumbnails'),
  /**
   * Safety bound for the preview directory. The retention window is the
   * primary bound: with a trusted device clock this cap never evicts a segment
   * inside the window, so it cannot shorten the operator's choice. Pruning
   * requires a device clock that agrees with the newest segment; without one
   * nothing is deleted (the server clock is never used in its place). A
   * cached segment is roughly 1 GB per 40 minutes per channel; size `/data` for
   * the window (tens of GiB per day per channel). `0` disables the cap.
   */
  THUMBNAIL_CACHE_BYTES: z.coerce
    .number()
    .int()
    .min(0)
    .default(4 * 1024 * 1024 * 1024),
  /** How often the background scheduler looks for finalized segments. */
  THUMBNAIL_POLL_SECONDS: z.coerce.number().int().min(60).default(300),

  /** Append-only JSONL audit log for every device write attempt. */
  AUDIT_LOG_PATH: z.string().min(1).default('./.data/audit.jsonl'),
  /** Rotate the audit log to `audit.jsonl.1` before it grows past this size. */
  AUDIT_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(65_536)
    .default(5 * 1024 * 1024),

  /** ffmpeg/ffprobe binaries. Override when they are not on PATH. */
  FFMPEG_PATH: z.string().min(1).default('ffmpeg'),
  FFPROBE_PATH: z.string().min(1).default('ffprobe'),

  /** Export limits. The reference NVR cannot handle more than one job. */
  EXPORT_MAX_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),
  EXPORT_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1_048_576)
    .default(5 * 1024 * 1024 * 1024),
  EXPORT_TTL_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .default(60 * 60_000),

  /**
   * NTP server suggested on the time page. The admin still reviews and saves
   * it, so a public default does not silently reconfigure an isolated NVR.
   */
  NTP_SERVER: z.string().min(1).default('pool.ntp.org'),
  NTP_PORT: z.coerce.number().int().min(1).max(65_535).default(123),

  /** Operator settings persisted on the mapped volume. */
  CONFIG_PATH: z.string().min(1).default('./.data/config.json'),

  /** s6-log output directories (`<LOG_DIR>/<service>/current`), for diagnostics tails. */
  LOG_DIR: z.string().min(1).default('./.data/logs'),
});

/** Default aggregate device egress cap and background share. */
export const DEFAULT_BANDWIDTH = { maxMbPerSecond: 18, backgroundPercent: 70 } as const;

/** Operator-owned settings stored in `/data/config.json`. */
export const deviceConfigSchema = z.object({
  version: z.literal(1).default(1),
  nvr: z.object({
    host: z.string().trim().min(1, 'NVR host is required').max(255),
    user: z.string().trim().min(1, 'NVR user is required').max(128),
    password: z.string().min(1, 'NVR password is required').max(512),
    httpPort: z.coerce.number().int().min(1).max(65_535).default(80),
    rtspPort: z.coerce.number().int().min(1).max(65_535).default(554),
  }),
  /** Timeline preview cache policy. Older previews are deleted by the scheduler. */
  thumbnails: z
    .object({
      retentionDays: z.coerce.number().int().min(1).max(30).default(1),
    })
    .default({ retentionDays: 1 }),
  /**
   * Aggregate device egress cap and the share background downloads may use.
   * The measured device ceiling is about 18 MB/s, so the defaults keep
   * background thumbnail downloads near 12.6 MB/s (70% of 18 MB/s).
   */
  bandwidth: z
    .object({
      maxMbPerSecond: z.coerce.number().min(1).max(100).default(18),
      backgroundPercent: z.coerce.number().int().min(1).max(100).default(70),
    })
    .default({ ...DEFAULT_BANDWIDTH }),
  updatedAt: z.string().optional(),
});

export type BaseConfig = z.infer<typeof baseEnvSchema>;
export type DeviceConfig = z.output<typeof deviceConfigSchema>;
export type AppConfig = BaseConfig & {
  NVR_HOST: string;
  NVR_USER: string;
  NVR_PASS: string;
  NVR_HTTP_PORT: number;
  NVR_RTSP_PORT: number;
  NTP_SERVER: string;
  NTP_PORT: number;
  /** Derived from the stored operator settings, not the environment. */
  THUMBNAIL_RETENTION_DAYS: number;
  /** Derived from the stored operator settings, not the environment. */
  BANDWIDTH_MAX_MB_PER_SECOND: number;
  /** Derived from the stored operator settings, not the environment. */
  BANDWIDTH_BACKGROUND_PERCENT: number;
};

/**
 * Load the closest .env file. `pnpm --filter api dev` runs with the package as
 * cwd, so the workspace root is two levels up. Running from the repo root also
 * works.
 */
export function loadEnvFiles(): void {
  const candidates = [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')];
  for (const path of candidates) {
    if (existsSync(path)) {
      loadDotenv({ path, override: false, quiet: true });
      return;
    }
  }
}

function invalidEnvironment(error: z.ZodError): Error {
  const details = error.issues
    .map((issue) => `  - ${issue.path.join('.') || 'environment'}: ${issue.message}`)
    .join('\n');
  return new Error(`Invalid environment configuration:\n${details}\n\nCopy .env.example to .env.`);
}

export function loadBaseConfig(env: NodeJS.ProcessEnv = process.env): BaseConfig {
  const result = baseEnvSchema.safeParse(env);
  if (!result.success) throw invalidEnvironment(result.error);
  return result.data;
}

/** Flatten stored operator settings into the shape the services already use. */
export function toAppConfig(base: BaseConfig, device: DeviceConfig): AppConfig {
  return {
    ...base,
    NVR_HOST: device.nvr.host,
    NVR_USER: device.nvr.user,
    NVR_PASS: device.nvr.password,
    NVR_HTTP_PORT: device.nvr.httpPort,
    NVR_RTSP_PORT: device.nvr.rtspPort,
    THUMBNAIL_RETENTION_DAYS: device.thumbnails.retentionDays,
    BANDWIDTH_MAX_MB_PER_SECOND: device.bandwidth.maxMbPerSecond,
    BANDWIDTH_BACKGROUND_PERCENT: device.bandwidth.backgroundPercent,
  };
}

/**
 * Legacy host/test values. The container no longer requires these, but an
 * existing deployment can seed the volume once. After the file exists it is the
 * only operator configuration source.
 */
export function deviceConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DeviceConfig | null {
  const host = env.NVR_HOST?.trim();
  const password = env.NVR_PASS;
  if (!host || !password) return null;

  const result = deviceConfigSchema.safeParse({
    version: 1,
    nvr: {
      host,
      user: env.NVR_USER?.trim() || 'admin',
      password,
      httpPort: env.NVR_HTTP_PORT ?? 80,
      rtspPort: env.NVR_RTSP_PORT ?? 554,
    },
  });
  return result.success ? result.data : null;
}

/**
 * Compatibility loader for host development and unit fixtures. The container
 * boot path uses `loadBaseConfig` plus the stored file instead.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const legacySchema = baseEnvSchema.extend({
    NVR_HOST: z.string().trim().min(1, 'NVR_HOST is required'),
    NVR_USER: z.string().trim().min(1, 'NVR_USER is required'),
    NVR_PASS: z.string().min(1, 'NVR_PASS is required'),
    NVR_HTTP_PORT: z.coerce.number().int().min(1).max(65_535).default(80),
    NVR_RTSP_PORT: z.coerce.number().int().min(1).max(65_535).default(554),
  });
  const result = legacySchema.safeParse(env);
  if (!result.success) throw invalidEnvironment(result.error);

  const { NVR_HOST, NVR_USER, NVR_PASS, NVR_HTTP_PORT, NVR_RTSP_PORT, ...base } = result.data;
  return {
    ...base,
    NVR_HOST,
    NVR_USER,
    NVR_PASS,
    NVR_HTTP_PORT,
    NVR_RTSP_PORT,
    THUMBNAIL_RETENTION_DAYS: 1,
    BANDWIDTH_MAX_MB_PER_SECOND: DEFAULT_BANDWIDTH.maxMbPerSecond,
    BANDWIDTH_BACKGROUND_PERCENT: DEFAULT_BANDWIDTH.backgroundPercent,
  };
}
