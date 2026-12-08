import { describe, expect, it } from 'vitest';
import type { HealthService } from '../src/lib/health.js';
import { buildTestApp, login, unavailableClient } from './helpers.js';

describe('HTTP routes', () => {
  it('returns ok from /healthz without calling the device', async () => {
    const { app } = buildTestApp({ client: unavailableClient });

    const response = await app.inject({ method: 'GET', url: '/healthz' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('ok');
    await app.close();
  });

  it('returns HTTP 200 with degraded data when the device is unreachable', async () => {
    const { app } = buildTestApp({
      client: unavailableClient,
      authenticate: async () => true,
    });
    const { sid } = await login(app);
    expect(sid).toBeTruthy();

    const response = await app.inject({
      method: 'GET',
      url: '/api/health',
      cookies: { sid },
    });
    const body = response.json() as {
      degraded: boolean;
      device: unknown;
      media: unknown;
      warnings: string[];
    };

    expect(response.statusCode).toBe(200);
    expect(body.degraded).toBe(true);
    expect(body.device).toBeNull();
    expect(body.media).toBeNull();
    expect(body.warnings.length).toBeGreaterThan(0);
    expect(response.body).not.toContain('test-password');
    await app.close();
  });

  it('reports not ready with a 503 when the device is unreachable', async () => {
    const { app } = buildTestApp({ client: unavailableClient });

    const response = await app.inject({ method: 'GET', url: '/readyz' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      ready: false,
      reason: 'device_unreachable',
    });
    await app.close();
  });

  it('reports ready with a 200 when the device document is available', async () => {
    const health = {
      get: async () => ({
        checkedAt: '2026-12-07T12:00:00.000Z',
        device: { model: 'TEST-NVR', firmware: 'TEST-FIRMWARE', deviceType: 'NVR' },
        accountLock: null,
      }),
    } as unknown as HealthService;
    const { app } = buildTestApp({ client: unavailableClient, healthService: health });

    const response = await app.inject({ method: 'GET', url: '/readyz' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ready: true, reason: null });
    await app.close();
  });
});
