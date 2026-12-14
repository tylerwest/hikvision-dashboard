import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceUnreachableError } from '../src/auth/device-auth.js';
import type { DeviceConfig } from '../src/config.js';
import { readDeviceConfig, writeDeviceConfig } from '../src/config-store.js';
import { registerConfigRoutes } from '../src/routes/config.js';
import {
  ConfigurationAuthError,
  ConfigurationService,
  deviceFromInput,
} from '../src/setup/config-service.js';
import { buildTestApp, loginWithCsrf, TEST_CONFIG } from './helpers.js';

const temporary: string[] = [];

const DEVICE: DeviceConfig = {
  version: 1,
  nvr: {
    host: '192.0.2.10',
    user: 'admin',
    password: 'secret-password',
    httpPort: 80,
    rtspPort: 554,
  },
  thumbnails: { retentionDays: 1 },
  bandwidth: { maxMbPerSecond: 18, backgroundPercent: 70 },
};

/**
 * Route-level harness with a stubbed service and a fake live policy, so the
 * bandwidth route's save/mutate/400/500 behaviour can be asserted directly
 * (the full-app harness cannot reach the policy object).
 */
async function makeBandwidthRouteApp(
  saveBandwidth: (max: number, pct: number) => Promise<unknown>,
) {
  const bandwidthPolicy = { maxMbPerSecond: 18, backgroundPercent: 70 };
  const service = { saveBandwidth } as unknown as ConfigurationService;
  const app = Fastify();
  registerConfigRoutes(app, { base: TEST_CONFIG, service, bandwidthPolicy });
  return { app, bandwidthPolicy };
}

async function makeApp(options: { authenticate?: () => Promise<boolean> } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'hikvision-dashboard-config-route-'));
  temporary.push(dir);
  const configPath = join(dir, 'config.json');
  await writeDeviceConfig(configPath, DEVICE);
  const state = { restarts: 0, cleared: 0 };
  const configurationService = new ConfigurationService({
    base: { ...TEST_CONFIG, CONFIG_PATH: configPath },
    configPath,
    authenticate: options.authenticate ?? (async () => true),
    restart: () => {
      state.restarts += 1;
    },
    clearStreams: async () => {
      state.cleared += 1;
    },
  });
  const { app } = buildTestApp({
    config: { CONFIG_PATH: configPath },
    configurationService,
    authenticate: async () => true,
  });
  return { app, configPath, state };
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('configuration routes', () => {
  it('requires a session', async () => {
    const { app } = await makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/config' });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('returns public settings and deployment facts without the password', async () => {
    const { app } = await makeApp();
    const ticket = await loginWithCsrf(app);
    const response = await app.inject({
      method: 'GET',
      url: '/api/config',
      cookies: { sid: ticket.sid },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(DEVICE.nvr.password);
    expect(response.json()).toMatchObject({
      config: { nvr: { host: DEVICE.nvr.host, user: 'admin', hasPassword: true } },
      deployment: { apiPort: 3000 },
    });
    await app.close();
  });

  it('requires CSRF for a save', async () => {
    const { app } = await makeApp();
    const ticket = await loginWithCsrf(app);
    const response = await app.inject({
      method: 'PUT',
      url: '/api/config',
      cookies: { sid: ticket.sid },
      payload: { ...DEVICE.nvr, password: 'new-password' },
    });
    expect(response.statusCode).toBe(403);
    await app.close();
  });

  it('keeps the stored password when the field is blank and schedules a restart', async () => {
    const { app, configPath, state } = await makeApp();
    const ticket = await loginWithCsrf(app);
    const response = await app.inject({
      method: 'PUT',
      url: '/api/config',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: {
        host: '198.51.100.7',
        user: 'admin',
        password: '',
        httpPort: 8080,
        rtspPort: 8554,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(DEVICE.nvr.password);
    expect(state.restarts).toBe(1);
    expect(state.cleared).toBe(1);

    const stored = await readDeviceConfig(configPath);
    expect(stored.status).toBe('ok');
    if (stored.status === 'ok') {
      expect(stored.config.nvr.host).toBe('198.51.100.7');
      expect(stored.config.nvr.password).toBe(DEVICE.nvr.password);
      expect(stored.config.nvr.httpPort).toBe(8080);
    }
    await app.close();
  });

  it('saves the preview retention window without restarting the API', async () => {
    const { app, configPath, state } = await makeApp();
    const ticket = await loginWithCsrf(app);
    const response = await app.inject({
      method: 'PUT',
      url: '/api/config/thumbnails',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { retentionDays: 3 },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ retentionDays: 3 });
    expect(state.restarts).toBe(0);
    const stored = await readDeviceConfig(configPath);
    expect(stored.status).toBe('ok');
    if (stored.status === 'ok') {
      expect(stored.config.thumbnails.retentionDays).toBe(3);
      expect(stored.config.nvr.host).toBe(DEVICE.nvr.host);
    }
    await app.close();
  });

  it('rejects a retention window outside the allowed range', async () => {
    const { app } = await makeApp();
    const ticket = await loginWithCsrf(app);
    const response = await app.inject({
      method: 'PUT',
      url: '/api/config/thumbnails',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { retentionDays: 0 },
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it('saves the bandwidth settings in place without restarting the API', async () => {
    const { app, configPath, state } = await makeApp();
    const ticket = await loginWithCsrf(app);
    const response = await app.inject({
      method: 'PUT',
      url: '/api/config/bandwidth',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { maxMbPerSecond: 9.5, backgroundPercent: 40 },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ maxMbPerSecond: 9.5, backgroundPercent: 40 });
    expect(state.restarts).toBe(0);
    const stored = await readDeviceConfig(configPath);
    expect(stored.status).toBe('ok');
    if (stored.status === 'ok') {
      expect(stored.config.bandwidth).toEqual({ maxMbPerSecond: 9.5, backgroundPercent: 40 });
      expect(stored.config.nvr.host).toBe(DEVICE.nvr.host);
      expect(stored.config.thumbnails).toEqual(DEVICE.thumbnails);
    }
    await app.close();
  });

  it('persists bandwidth and mutates the live policy on success', async () => {
    const saveBandwidth = vi.fn(async (maxMbPerSecond: number, backgroundPercent: number) => ({
      ...DEVICE,
      bandwidth: { maxMbPerSecond, backgroundPercent },
    }));
    const { app, bandwidthPolicy } = await makeBandwidthRouteApp(saveBandwidth);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/config/bandwidth',
      payload: { maxMbPerSecond: 9.5, backgroundPercent: 40 },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ maxMbPerSecond: 9.5, backgroundPercent: 40 });
    expect(saveBandwidth).toHaveBeenCalledWith(9.5, 40);
    expect(bandwidthPolicy).toEqual({ maxMbPerSecond: 9.5, backgroundPercent: 40 });
    await app.close();
  });

  it('rejects bandwidth settings outside the allowed range', async () => {
    const cases: Array<{ payload: Record<string, number>; field: string }> = [
      { payload: { maxMbPerSecond: 18, backgroundPercent: 0 }, field: 'backgroundPercent' },
      { payload: { maxMbPerSecond: 18, backgroundPercent: 101 }, field: 'backgroundPercent' },
      { payload: { maxMbPerSecond: 18, backgroundPercent: 40.5 }, field: 'backgroundPercent' },
      { payload: { maxMbPerSecond: 0, backgroundPercent: 40 }, field: 'maxMbPerSecond' },
      { payload: { maxMbPerSecond: 101, backgroundPercent: 40 }, field: 'maxMbPerSecond' },
    ];

    for (const { payload, field } of cases) {
      const saveBandwidth = vi.fn(async () => DEVICE);
      const { app, bandwidthPolicy } = await makeBandwidthRouteApp(saveBandwidth);
      const response = await app.inject({
        method: 'PUT',
        url: '/api/config/bandwidth',
        payload,
      });

      expect(response.statusCode, `${field}=${payload[field]}`).toBe(400);
      const body = response.json() as {
        error: string;
        fields: Array<{ path: string }>;
      };
      expect(body.error).toBe('invalid_request');
      expect(body.fields.map((entry) => entry.path)).toContain(field);
      expect(saveBandwidth).not.toHaveBeenCalled();
      expect(bandwidthPolicy).toEqual({ maxMbPerSecond: 18, backgroundPercent: 70 });
      await app.close();
    }
  });

  it('reports a save failure and leaves the live policy unchanged', async () => {
    const saveBandwidth = vi.fn(async () => {
      throw new Error('disk full');
    });
    const { app, bandwidthPolicy } = await makeBandwidthRouteApp(saveBandwidth);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/config/bandwidth',
      payload: { maxMbPerSecond: 9.5, backgroundPercent: 40 },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: 'config_save_failed',
      message: 'Could not save the setting on /data. Check the volume permissions.',
    });
    expect(saveBandwidth).toHaveBeenCalledWith(9.5, 40);
    expect(bandwidthPolicy).toEqual({ maxMbPerSecond: 18, backgroundPercent: 70 });
    await app.close();
  });

  it('saveBandwidth persists in place without authenticating or restarting', async () => {
    const { configPath } = await makeApp();
    const authenticate = vi.fn(async () => false);
    const restart = vi.fn();
    const service = new ConfigurationService({
      base: { ...TEST_CONFIG, CONFIG_PATH: configPath },
      configPath,
      authenticate,
      restart,
      clearStreams: async () => undefined,
    });

    const saved = await service.saveBandwidth(9, 40);
    expect(saved.bandwidth).toEqual({ maxMbPerSecond: 9, backgroundPercent: 40 });
    expect(authenticate).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();

    const stored = await readDeviceConfig(configPath);
    expect(stored.status).toBe('ok');
    if (stored.status === 'ok') {
      expect(stored.config.bandwidth).toEqual({ maxMbPerSecond: 9, backgroundPercent: 40 });
      expect(stored.config.nvr.host).toBe(DEVICE.nvr.host);
      expect(stored.config.thumbnails).toEqual(DEVICE.thumbnails);
    }
  });

  it('saveBandwidth rejects when no valid config is stored', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hikvision-dashboard-bandwidth-'));
    temporary.push(dir);
    const configPath = join(dir, 'config.json');
    const service = new ConfigurationService({
      base: TEST_CONFIG,
      configPath,
      authenticate: async () => true,
      restart: () => undefined,
      clearStreams: async () => undefined,
    });
    await expect(service.saveBandwidth(9, 40)).rejects.toBeInstanceOf(ConfigurationAuthError);
  });

  it('keeps the stored bandwidth across a connection change', async () => {
    const existing: DeviceConfig = {
      ...DEVICE,
      bandwidth: { maxMbPerSecond: 7, backgroundPercent: 25 },
    };
    const changed = deviceFromInput(
      { host: '198.51.100.7', user: 'admin', httpPort: 80, rtspPort: 554 },
      TEST_CONFIG,
      existing,
    );
    expect(changed.bandwidth).toEqual({ maxMbPerSecond: 7, backgroundPercent: 25 });
    expect(changed.nvr.host).toBe('198.51.100.7');

    const fresh = deviceFromInput(
      {
        host: '198.51.100.7',
        user: 'admin',
        password: 'new-password',
        httpPort: 80,
        rtspPort: 554,
      },
      TEST_CONFIG,
    );
    expect(fresh.bandwidth).toEqual({ maxMbPerSecond: 18, backgroundPercent: 70 });
  });

  it('tests a candidate connection without saving', async () => {
    const { app, configPath } = await makeApp();
    const ticket = await loginWithCsrf(app);
    const before = await readDeviceConfig(configPath);
    const response = await app.inject({
      method: 'POST',
      url: '/api/config/test',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { host: DEVICE.nvr.host, user: 'admin', password: '', httpPort: 80, rtspPort: 554 },
    });
    expect(response.statusCode).toBe(200);
    expect(await readDeviceConfig(configPath)).toEqual(before);
    await app.close();
  });

  it('returns 502 device_unreachable (not 500) when a candidate connection cannot be tested', async () => {
    const { app } = await makeApp({
      authenticate: async () => {
        throw new DeviceUnreachableError();
      },
    });
    const ticket = await loginWithCsrf(app);
    const response = await app.inject({
      method: 'POST',
      url: '/api/config/test',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { host: DEVICE.nvr.host, user: 'admin', password: '', httpPort: 80, rtspPort: 554 },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({
      error: 'device_unreachable',
      message:
        'The NVR did not complete the sign-in check. Check that the device is reachable, then try again.',
    });
    expect(response.body).not.toContain('config_save_failed');
    expect(response.body).not.toContain(DEVICE.nvr.password);
    await app.close();
  });

  it('exposes the public setup status without a session', async () => {
    const { app } = await makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/setup' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ required: false });
    await app.close();
  });
});
