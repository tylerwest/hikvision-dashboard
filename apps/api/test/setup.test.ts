import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DeviceUnreachableError } from '../src/auth/device-auth.js';
import { readDeviceConfig } from '../src/config-store.js';
import { buildSetupApp } from '../src/setup-app.js';
import { ConfigurationService } from '../src/setup/config-service.js';
import { TEST_CONFIG } from './helpers.js';

const temporary: string[] = [];
const BODY = {
  host: '192.0.2.10',
  user: 'admin',
  password: 'secret-password',
  httpPort: 80,
  rtspPort: 554,
};

async function makeApp(options: { authenticate?: () => Promise<boolean> } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'hikvision-dashboard-setup-'));
  temporary.push(dir);
  const configPath = join(dir, 'config.json');
  const state = { restarts: 0, cleared: 0 };
  const service = new ConfigurationService({
    base: TEST_CONFIG,
    configPath,
    authenticate: options.authenticate ?? (async () => true),
    restart: () => {
      state.restarts += 1;
    },
    clearStreams: async () => {
      state.cleared += 1;
    },
  });
  const { app } = buildSetupApp(TEST_CONFIG, {
    reason: 'missing',
    configPath,
    logger: false,
    service,
  });
  return { app, configPath, state };
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('first-run setup routes', () => {
  it('reports setup required from /readyz', async () => {
    const { app } = await makeApp();
    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ ready: false, reason: 'setup_required' });
    await app.close();
  });

  it('reports setup required without a session', async () => {
    const { app } = await makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/setup' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ required: true, reason: 'missing' });
    await app.close();
  });

  it('tests credentials without writing a file', async () => {
    const { app, configPath } = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/setup/test',
      payload: BODY,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(await readDeviceConfig(configPath)).toEqual({ status: 'missing' });
    await app.close();
  });

  it('rejects bad credentials without writing a file', async () => {
    const { app, configPath } = await makeApp({ authenticate: async () => false });
    const response = await app.inject({ method: 'POST', url: '/api/setup', payload: BODY });
    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain(BODY.password);
    expect(await readDeviceConfig(configPath)).toEqual({ status: 'missing' });
    await app.close();
  });

  it('returns 502 device_unreachable (not 500) when the device cannot be reached', async () => {
    const { app, configPath } = await makeApp({
      authenticate: async () => {
        throw new DeviceUnreachableError();
      },
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/setup/test',
      payload: BODY,
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({
      error: 'device_unreachable',
      message:
        'The NVR did not complete the sign-in check. Check that the device is reachable, then try again.',
    });
    expect(response.body).not.toContain('config_save_failed');
    expect(response.body).not.toContain(BODY.password);
    expect(await readDeviceConfig(configPath)).toEqual({ status: 'missing' });
    await app.close();
  });

  it('saves the settings, clears media streams, and schedules a restart', async () => {
    const { app, configPath, state } = await makeApp();
    const response = await app.inject({ method: 'POST', url: '/api/setup', payload: BODY });

    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(BODY.password);
    expect(response.json()).toMatchObject({
      restarting: true,
      config: { nvr: { host: BODY.host, user: BODY.user, hasPassword: true } },
    });
    expect(state.restarts).toBe(1);
    expect(state.cleared).toBe(1);

    const stored = await readDeviceConfig(configPath);
    expect(stored.status).toBe('ok');
    if (stored.status === 'ok') expect(stored.config.nvr.password).toBe(BODY.password);
    await app.close();
  });

  it('is disabled once a valid configuration exists', async () => {
    const { app } = await makeApp();
    await app.inject({ method: 'POST', url: '/api/setup', payload: BODY });

    const status = await app.inject({ method: 'GET', url: '/api/setup' });
    expect(status.json()).toEqual({ required: false });

    const again = await app.inject({ method: 'POST', url: '/api/setup', payload: BODY });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: 'already_configured' });
    await app.close();
  });

  it('rejects invalid input with field paths and no credential echo', async () => {
    const { app } = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: { ...BODY, host: '' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: 'invalid_request' });
    expect(response.body).not.toContain(BODY.password);
    await app.close();
  });

  it('keeps the API healthy in setup mode and blocks the session route', async () => {
    const { app } = await makeApp();
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    expect(health.statusCode).toBe(200);
    expect(health.body).toBe('ok');

    const session = await app.inject({ method: 'GET', url: '/api/session' });
    expect(session.statusCode).toBe(503);
    expect(session.json()).toMatchObject({ error: 'setup_required' });
    await app.close();
  });
});
