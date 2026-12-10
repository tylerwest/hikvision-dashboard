import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DeviceConfig } from '../src/config.js';
import { readDeviceConfig, writeDeviceConfig } from '../src/config-store.js';
import { ConfigurationService } from '../src/setup/config-service.js';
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
};

async function makeApp() {
  const dir = await mkdtemp(join(tmpdir(), 'hikvision-dashboard-config-route-'));
  temporary.push(dir);
  const configPath = join(dir, 'config.json');
  await writeDeviceConfig(configPath, DEVICE);
  const state = { restarts: 0, cleared: 0 };
  const configurationService = new ConfigurationService({
    base: { ...TEST_CONFIG, CONFIG_PATH: configPath },
    configPath,
    authenticate: async () => true,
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

  it('exposes the public setup status without a session', async () => {
    const { app } = await makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/setup' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ required: false });
    await app.close();
  });
});
