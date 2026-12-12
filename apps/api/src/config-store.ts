import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  deviceConfigFromEnv,
  deviceConfigSchema,
  toAppConfig,
  type AppConfig,
  type BaseConfig,
  type DeviceConfig,
} from './config.js';

export type DeviceConfigRead =
  | { status: 'ok'; config: DeviceConfig }
  | { status: 'missing' }
  | { status: 'invalid'; reason: string };

export interface PublicDeviceConfig {
  version: 1;
  nvr: {
    host: string;
    user: string;
    httpPort: number;
    rtspPort: number;
    hasPassword: true;
  };
  thumbnails: { retentionDays: number };
  bandwidth: { maxMbPerSecond: number; backgroundPercent: number };
  updatedAt?: string;
}

export type RuntimeConfig =
  | { mode: 'ready'; config: AppConfig; seededFromEnv: boolean }
  | { mode: 'setup'; reason: 'missing' | 'invalid_config' };

export function configPath(value: string): string {
  return resolve(value);
}

function reasonOf(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
    return 'missing';
  }
  return 'unreadable';
}

/** Read and validate the operator config without ever echoing its values. */
export async function readDeviceConfig(path: string): Promise<DeviceConfigRead> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    return reasonOf(error) === 'missing'
      ? { status: 'missing' }
      : {
          status: 'invalid',
          reason: 'The configuration file could not be read.',
        };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: 'invalid', reason: 'The configuration file is not valid JSON.' };
  }

  const result = deviceConfigSchema.safeParse(parsed);
  if (!result.success) {
    const fields = result.error.issues
      .map((issue) => issue.path.join('.'))
      .filter(Boolean)
      .join(', ');
    return {
      status: 'invalid',
      reason: fields
        ? `The configuration file has invalid fields: ${fields}.`
        : 'The configuration file is invalid.',
    };
  }
  return { status: 'ok', config: result.data };
}

/** Keep a corrupt file for recovery instead of deleting the operator's copy. */
export async function backupInvalidConfig(path: string): Promise<string | null> {
  const target = `${path}.invalid-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    await rename(path, target);
    return target;
  } catch {
    return null;
  }
}

/** Write the operator config atomically with owner-only permissions. */
export async function writeDeviceConfig(path: string, config: DeviceConfig): Promise<DeviceConfig> {
  const target = configPath(path);
  const next: DeviceConfig = {
    ...config,
    version: 1,
    updatedAt: new Date().toISOString(),
  };
  const parsed = deviceConfigSchema.parse(next);

  await mkdir(dirname(target), { recursive: true });
  if ((await readDeviceConfig(target)).status === 'invalid') {
    await backupInvalidConfig(target);
  }

  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(temporary, `${JSON.stringify(parsed, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await chmod(temporary, 0o600).catch(() => undefined);
    await rename(temporary, target);
    await chmod(target, 0o600).catch(() => undefined);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  return parsed;
}

export function publicDeviceConfig(config: DeviceConfig): PublicDeviceConfig {
  return {
    version: 1,
    nvr: {
      host: config.nvr.host,
      user: config.nvr.user,
      httpPort: config.nvr.httpPort,
      rtspPort: config.nvr.rtspPort,
      hasPassword: true,
    },
    thumbnails: { retentionDays: config.thumbnails.retentionDays },
    bandwidth: {
      maxMbPerSecond: config.bandwidth.maxMbPerSecond,
      backgroundPercent: config.bandwidth.backgroundPercent,
    },
    ...(config.updatedAt ? { updatedAt: config.updatedAt } : {}),
  };
}

/**
 * Decide whether the API starts configured or in first-run setup mode.
 * A valid file always wins. A missing file may be seeded once from legacy
 * environment values; after that the volume is authoritative.
 */
export async function resolveRuntimeConfig(
  base: BaseConfig,
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimeConfig> {
  const target = configPath(path);
  const stored = await readDeviceConfig(target);

  if (stored.status === 'ok') {
    return { mode: 'ready', config: toAppConfig(base, stored.config), seededFromEnv: false };
  }
  if (stored.status === 'invalid') {
    return { mode: 'setup', reason: 'invalid_config' };
  }

  const legacy = deviceConfigFromEnv(env);
  if (!legacy) return { mode: 'setup', reason: 'missing' };

  try {
    const written = await writeDeviceConfig(target, legacy);
    return { mode: 'ready', config: toAppConfig(base, written), seededFromEnv: true };
  } catch {
    // The volume may be read-only. Start the wizard so the operator sees the
    // problem instead of a crash loop.
    return { mode: 'setup', reason: 'missing' };
  }
}
