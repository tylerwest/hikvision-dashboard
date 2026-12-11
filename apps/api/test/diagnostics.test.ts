import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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
});
