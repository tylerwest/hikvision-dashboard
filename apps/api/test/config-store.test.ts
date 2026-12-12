import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBaseConfig, type DeviceConfig } from '../src/config.js';
import {
  publicDeviceConfig,
  readDeviceConfig,
  resolveRuntimeConfig,
  writeDeviceConfig,
} from '../src/config-store.js';

const base = loadBaseConfig({ SESSION_SECRET: 'a'.repeat(64) } as NodeJS.ProcessEnv);
const temporary: string[] = [];

async function directory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'hikvision-dashboard-config-'));
  temporary.push(dir);
  return dir;
}

const DEVICE: DeviceConfig = {
  version: 1,
  nvr: {
    host: '192.0.2.10',
    user: 'admin',
    password: 'secret-password',
    httpPort: 80,
    rtspPort: 554,
  },
  thumbnails: { retentionDays: 3 },
  bandwidth: { maxMbPerSecond: 12, backgroundPercent: 55 },
};

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('config store', () => {
  it('reports a missing file', async () => {
    const path = join(await directory(), 'config.json');
    expect(await readDeviceConfig(path)).toEqual({ status: 'missing' });
  });

  it('writes and reads the device settings with owner-only permissions', async () => {
    const path = join(await directory(), 'config.json');
    const written = await writeDeviceConfig(path, DEVICE);

    expect(written.updatedAt).toBeTruthy();
    const stored = await readDeviceConfig(path);
    expect(stored.status).toBe('ok');
    if (stored.status === 'ok') expect(stored.config.nvr.host).toBe('192.0.2.10');

    if (process.platform !== 'win32') {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(path, 'utf8')).not.toContain('"password": undefined');
  });

  it('never exposes the password in the public shape', async () => {
    const publicConfig = publicDeviceConfig(DEVICE);
    expect(publicConfig.nvr).toMatchObject({ host: '192.0.2.10', hasPassword: true });
    expect(publicConfig.bandwidth).toEqual({ maxMbPerSecond: 12, backgroundPercent: 55 });
    expect(JSON.stringify(publicConfig)).not.toContain(DEVICE.nvr.password);
  });

  it('defaults bandwidth when reading an older config without the field', async () => {
    const path = join(await directory(), 'config.json');
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        nvr: {
          host: '192.0.2.10',
          user: 'admin',
          password: 'secret-password',
          httpPort: 80,
          rtspPort: 554,
        },
        thumbnails: { retentionDays: 2 },
      }),
      'utf8',
    );

    const stored = await readDeviceConfig(path);
    expect(stored.status).toBe('ok');
    if (stored.status === 'ok') {
      expect(stored.config.bandwidth).toEqual({ maxMbPerSecond: 18, backgroundPercent: 70 });
    }

    const resolved = await resolveRuntimeConfig(base, path, {} as NodeJS.ProcessEnv);
    expect(resolved.mode).toBe('ready');
    if (resolved.mode === 'ready') {
      expect(resolved.config.BANDWIDTH_MAX_MB_PER_SECOND).toBe(18);
      expect(resolved.config.BANDWIDTH_BACKGROUND_PERCENT).toBe(70);
    }
  });

  it('reports invalid JSON and backs it up before replacing it', async () => {
    const path = join(await directory(), 'config.json');
    await writeFile(path, '{not json', 'utf8');
    expect((await readDeviceConfig(path)).status).toBe('invalid');

    await writeDeviceConfig(path, DEVICE);
    expect((await readDeviceConfig(path)).status).toBe('ok');
    const names = await readdir(join(path, '..'));
    expect(names.some((name) => name.startsWith('config.json.invalid-'))).toBe(true);
  });

  it('treats a valid stored file as authoritative over the environment', async () => {
    const path = join(await directory(), 'config.json');
    await writeDeviceConfig(path, DEVICE);
    const resolved = await resolveRuntimeConfig(base, path, {
      NVR_HOST: '198.51.100.9',
      NVR_USER: 'other',
      NVR_PASS: 'other-password',
    } as NodeJS.ProcessEnv);

    expect(resolved.mode).toBe('ready');
    if (resolved.mode === 'ready') {
      expect(resolved.config.NVR_HOST).toBe('192.0.2.10');
      expect(resolved.seededFromEnv).toBe(false);
    }
  });

  it('seeds a missing file once from legacy environment values', async () => {
    const path = join(await directory(), 'config.json');
    const resolved = await resolveRuntimeConfig(base, path, {
      NVR_HOST: '198.51.100.9',
      NVR_USER: 'operator',
      NVR_PASS: 'legacy-password',
      NVR_HTTP_PORT: '8080',
      NVR_RTSP_PORT: '8554',
    } as NodeJS.ProcessEnv);

    expect(resolved.mode).toBe('ready');
    if (resolved.mode === 'ready') {
      expect(resolved.seededFromEnv).toBe(true);
      expect(resolved.config.NVR_HOST).toBe('198.51.100.9');
      expect(resolved.config.NVR_HTTP_PORT).toBe(8080);
    }
    expect((await readDeviceConfig(path)).status).toBe('ok');
  });

  it('starts setup mode when the file is missing and no environment seed exists', async () => {
    const path = join(await directory(), 'config.json');
    expect(await resolveRuntimeConfig(base, path, {} as NodeJS.ProcessEnv)).toEqual({
      mode: 'setup',
      reason: 'missing',
    });
  });

  it('starts setup recovery mode for an invalid file', async () => {
    const path = join(await directory(), 'config.json');
    await writeFile(path, '{}', 'utf8');
    expect(await resolveRuntimeConfig(base, path, {} as NodeJS.ProcessEnv)).toEqual({
      mode: 'setup',
      reason: 'invalid_config',
    });
  });
});
