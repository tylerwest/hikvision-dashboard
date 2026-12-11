import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DeviceLogService } from '../src/isapi/logs.js';
import type { HealthService } from '../src/lib/health.js';
import { buildTestApp, loginWithCsrf } from './helpers.js';

async function setup() {
  await mkdir(join('.data/test-logs/api'), { recursive: true });
  await writeFile(
    join('.data/test-logs/api/current'),
    'dial rtsp://admin:test-password@192.0.2.10:554/Streaming/Channels/101 failed\n',
    'utf8',
  );
  return buildTestApp({
    authenticate: async (user, pass) => user === 'admin' && pass === 'test-password',
  });
}

describe('diagnostics and client-event routes', () => {
  it('requires a session for diagnostics', async () => {
    const { app } = await setup();
    const response = await app.inject({ method: 'GET', url: '/api/system/diagnostics' });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('accepts scrubbed client events and includes them in diagnostics', async () => {
    const { app } = await setup();
    const { sid, csrfCookie, csrfToken } = await loginWithCsrf(app);

    const posted = await app.inject({
      method: 'POST',
      url: '/api/client-events',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
      payload: {
        events: [
          {
            type: 'player.transport',
            transport: 'webrtc',
            message: 'rtsp://admin:test-password@192.0.2.10/x WebRTC timed out',
            durationMs: 15_000,
            data: { attempts: 2 },
          },
        ],
      },
    });
    expect(posted.statusCode).toBe(202);
    expect(posted.json()).toEqual({ accepted: 1 });

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/client-events',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
      payload: { events: [{ type: 'bogus' }] },
    });
    expect(invalid.statusCode).toBe(400);

    const diagnostics = await app.inject({
      method: 'GET',
      url: '/api/system/diagnostics',
      cookies: { sid },
    });
    expect(diagnostics.statusCode).toBe(200);
    const body = diagnostics.json() as {
      runtime: { logLevel: string };
      clientEvents: Array<{ type: string; message?: string }>;
      logTails: { api: { exists: boolean; tail?: string } } | null;
      transitions: Array<{ event: string }>;
    };
    expect(body.runtime.logLevel).toBe('silent');
    expect(body.clientEvents).toHaveLength(1);
    expect(body.clientEvents[0]?.type).toBe('player.transport');
    expect(body.clientEvents[0]?.message).not.toContain('test-password');
    expect(body.logTails?.api.exists).toBe(true);
    expect(body.logTails?.api.tail).not.toContain('test-password');
    expect(diagnostics.body).not.toContain('test-password');
    expect(body.transitions.map((entry) => entry.event)).toContain('device.degraded');
    await app.close();
  });

  it('fetches device logs only via POST, never via GET ?deviceLogs=1', async () => {
    const search = vi.fn(async () => [{ message: 'device log line' }]);
    const healthService = {
      get: async () => ({ clock: { deviceTime: '2026-12-11T00:00:00Z' } }),
      transitions: () => [],
      failureCountsSnapshot: () => ({}),
    } as unknown as HealthService;
    const { app } = buildTestApp({
      healthService,
      logsService: { search } as unknown as DeviceLogService,
      authenticate: async () => true,
    });
    const { sid, csrfCookie, csrfToken } = await loginWithCsrf(app);

    const get = await app.inject({
      method: 'GET',
      url: '/api/system/diagnostics?deviceLogs=1',
      cookies: { sid },
    });
    expect(get.statusCode).toBe(200);
    const getBody = get.json() as {
      deviceLogs: unknown;
      recordedSlot: { snapshotsActive: number };
    };
    expect(search).not.toHaveBeenCalled();
    expect(getBody.deviceLogs).toBeNull();
    expect(getBody.recordedSlot.snapshotsActive).toBe(0);

    const post = await app.inject({
      method: 'POST',
      url: '/api/system/diagnostics',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
      payload: { deviceLogs: true },
    });
    expect(post.statusCode, post.body).toBe(200);
    expect(search).toHaveBeenCalledTimes(1);
    expect(post.json()).toMatchObject({ deviceLogs: [{ message: 'device log line' }] });

    const noTails = await app.inject({
      method: 'POST',
      url: '/api/system/diagnostics',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
      payload: { logs: false },
    });
    expect(noTails.statusCode).toBe(200);
    expect(noTails.json()).toMatchObject({ logTails: null });

    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/system/diagnostics',
      cookies: { sid },
      payload: { deviceLogs: true },
    });
    expect(noCsrf.statusCode).toBe(403);

    await app.close();
  });
});
