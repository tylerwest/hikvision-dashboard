import { z } from 'zod';
import { createDeviceAuthenticator } from '../auth/device-auth.js';
import type { AppConfig, BaseConfig, DeviceConfig } from '../config.js';
import { DEFAULT_BANDWIDTH, toAppConfig } from '../config.js';
import { publicDeviceConfig, readDeviceConfig, writeDeviceConfig } from '../config-store.js';
import { IsapiLockedError } from '../isapi/errors.js';
import { Go2RtcClient } from '../lib/go2rtc.js';

const port = z.coerce.number().int().min(1).max(65_535);

export const connectionInputSchema = z.object({
  host: z.string().trim().min(1, 'NVR host is required').max(255),
  user: z.string().trim().min(1, 'NVR user is required').max(128),
  password: z.string().max(512).optional(),
  httpPort: port.default(80),
  rtspPort: port.default(554),
});

export const setupInputSchema = connectionInputSchema.extend({
  password: z.string().min(1, 'NVR password is required').max(512),
});

export type ConnectionInput = z.output<typeof connectionInputSchema>;
export type SetupInput = z.output<typeof setupInputSchema>;

export class ConfigurationAuthError extends Error {
  constructor() {
    super('The NVR rejected these credentials.');
    this.name = 'ConfigurationAuthError';
  }
}

export interface ConfigServiceOptions {
  base: BaseConfig;
  configPath: string;
  logger?: {
    debug: (fields: object, message?: string) => void;
    info: (fields: object, message?: string) => void;
    warn: (fields: object, message?: string) => void;
  };
  /** Injectable for tests; defaults to a one-shot Digest userCheck. */
  authenticate?: (config: AppConfig) => Promise<boolean>;
  /** Injectable for tests; defaults to exiting so the supervisor restarts us. */
  restart?: () => void;
  /** Injectable for tests; defaults to deleting managed go2rtc streams. */
  clearStreams?: (base: BaseConfig) => Promise<void>;
}

export function deviceFromInput(
  input: ConnectionInput,
  base: BaseConfig,
  existing?: DeviceConfig,
): DeviceConfig {
  const password = input.password?.length ? input.password : existing?.nvr.password;
  if (!password) throw new ConfigurationAuthError();
  return {
    version: 1,
    nvr: {
      host: input.host,
      user: input.user,
      password,
      httpPort: input.httpPort,
      rtspPort: input.rtspPort,
    },
    // A connection change keeps the operator's preview policy.
    thumbnails: existing?.thumbnails ?? { retentionDays: 1 },
    // A connection change keeps the operator's bandwidth policy.
    bandwidth: existing?.bandwidth ?? { ...DEFAULT_BANDWIDTH },
  };
}

async function defaultAuthenticate(
  config: AppConfig,
  logger?: ConfigServiceOptions['logger'],
): Promise<boolean> {
  const authenticate = createDeviceAuthenticator(config, { logger });
  return authenticate(config.NVR_USER, config.NVR_PASS);
}

async function defaultClearStreams(base: BaseConfig): Promise<void> {
  const client = new Go2RtcClient({ url: base.GO2RTC_URL });
  const streams = await client.listStreams();
  const managed = Object.keys(streams).filter((name) => /^ch\d+_(main|sub)$/.test(name));
  for (const name of managed) {
    await client.deleteStream(name);
  }
}

/** Shared setup and configuration behaviour: validate, test, persist, apply. */
export class ConfigurationService {
  private readonly options: ConfigServiceOptions;

  constructor(options: ConfigServiceOptions) {
    this.options = options;
  }

  async test(input: ConnectionInput, existing?: DeviceConfig): Promise<void> {
    const device = deviceFromInput(input, this.options.base, existing);
    const config = toAppConfig(this.options.base, device);
    const authenticate =
      this.options.authenticate ??
      ((candidate: AppConfig) => defaultAuthenticate(candidate, this.options.logger));
    const valid = await authenticate(config);
    if (!valid) throw new ConfigurationAuthError();
  }

  async saveSetup(input: SetupInput): Promise<DeviceConfig> {
    const device = deviceFromInput(input, this.options.base);
    return this.persist(device);
  }

  async saveUpdate(input: ConnectionInput): Promise<DeviceConfig> {
    const stored = await readDeviceConfig(this.options.configPath);
    const existing = stored.status === 'ok' ? stored.config : undefined;
    const device = deviceFromInput(input, this.options.base, existing);
    return this.persist(device);
  }

  async current(): Promise<DeviceConfig | null> {
    const stored = await readDeviceConfig(this.options.configPath);
    return stored.status === 'ok' ? stored.config : null;
  }

  /**
   * Save the preview retention window. This is not an NVR connection change, so
   * it applies in place: no device authentication, no restart.
   */
  async saveThumbnailRetention(retentionDays: number): Promise<DeviceConfig> {
    const stored = await readDeviceConfig(this.options.configPath);
    if (stored.status !== 'ok') throw new ConfigurationAuthError();
    return writeDeviceConfig(this.options.configPath, {
      ...stored.config,
      thumbnails: { retentionDays },
    });
  }

  /**
   * Save the bandwidth cap and background share. This is not an NVR
   * connection change, so it applies in place: no device authentication,
   * no restart.
   */
  async saveBandwidth(maxMbPerSecond: number, backgroundPercent: number): Promise<DeviceConfig> {
    const stored = await readDeviceConfig(this.options.configPath);
    if (stored.status !== 'ok') throw new ConfigurationAuthError();
    return writeDeviceConfig(this.options.configPath, {
      ...stored.config,
      bandwidth: { maxMbPerSecond, backgroundPercent },
    });
  }

  private async persist(device: DeviceConfig): Promise<DeviceConfig> {
    const config = toAppConfig(this.options.base, device);
    const authenticate =
      this.options.authenticate ??
      ((candidate: AppConfig) => defaultAuthenticate(candidate, this.options.logger));
    const valid = await authenticate(config);
    if (!valid) throw new ConfigurationAuthError();

    const written = await writeDeviceConfig(this.options.configPath, device);

    const clearStreams = this.options.clearStreams ?? defaultClearStreams;
    try {
      await clearStreams(this.options.base);
    } catch (error) {
      // The media plane may already be down; the save still has to apply. The
      // next successful save or go2rtc restart clears the managed names.
      this.options.logger?.warn(
        { reason: error instanceof Error ? error.message : String(error) },
        'could not clear managed go2rtc streams',
      );
    }

    const restart =
      this.options.restart ??
      (() => {
        setTimeout(() => process.exit(0), 250).unref();
      });
    restart();
    return written;
  }
}

export function publicConfiguration(config: DeviceConfig) {
  return publicDeviceConfig(config);
}

export { IsapiLockedError };
