import pino, { type DestinationStream } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildTestApp, loginWithCsrf } from './helpers.js';

function captureLogger(): { output: () => string; destination: DestinationStream } {
  const chunks: string[] = [];
  return {
    output: () => chunks.join(''),
    destination: {
      write(chunk: string) {
        chunks.push(chunk);
      },
    },
  };
}

function clientEventLevels(output: string): Record<string, number> {
  const levels: Record<string, number> = {};
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as { level: number; msg?: string; clientEventType?: string };
    if (entry.msg === 'client event' && entry.clientEventType) {
      levels[entry.clientEventType] = entry.level;
    }
  }
  return levels;
}

async function setup() {
  return buildTestApp({ authenticate: async () => true });
}

describe('client-events route', () => {
  it('accepts ten data keys and rejects eleven', async () => {
    const { app } = await setup();
    const { sid, csrfCookie, csrfToken } = await loginWithCsrf(app);
    const post = (data: Record<string, number>) =>
      app.inject({
        method: 'POST',
        url: '/api/client-events',
        cookies: { sid, _csrf: csrfCookie },
        headers: { 'x-csrf-token': csrfToken },
        payload: { events: [{ type: 'player.transport', data }] },
      });

    const ten = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`k${index}`, index]));
    expect((await post(ten)).statusCode).toBe(202);

    const eleven = { ...ten, k10: 10 };
    expect((await post(eleven)).statusCode).toBe(400);

    await app.close();
  });

  it('accepts and stores click-path event types and rejects unknown types', async () => {
    const { app } = await setup();
    const { sid, csrfCookie, csrfToken } = await loginWithCsrf(app);
    const post = (events: unknown[]) =>
      app.inject({
        method: 'POST',
        url: '/api/client-events',
        cookies: { sid, _csrf: csrfCookie },
        headers: { 'x-csrf-token': csrfToken, 'x-forwarded-for': '192.0.2.10, 127.0.0.1' },
        payload: { events },
      });

    const startMs = Date.parse('1970-05-11T23:44:22Z');
    const accepted = await post([
      { type: 'page.view', data: { path: '/playback' } },
      { type: 'playback.select', data: { channel: 1, startMs } },
      { type: 'playback.seek', data: { targetMs: startMs + 10_000, local: true } },
      {
        type: 'playback.download',
        data: { channel: 1, startMs, keptPlaying: true },
      },
      { type: 'playback.stop', data: { reason: 'cancel' } },
      { type: 'playback.snapshot', data: { channel: 1, atMs: startMs } },
      { type: 'ui.click', data: { path: '/playback', label: 'Download segment CH 1' } },
      { type: 'page.leave' },
      { type: 'heartbeat' },
    ]);
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toEqual({ accepted: 9 });

    expect((await post([{ type: 'playback.bogus' }])).statusCode).toBe(400);

    const diagnostics = await app.inject({
      method: 'GET',
      url: '/api/system/diagnostics',
      cookies: { sid },
    });
    expect(diagnostics.statusCode).toBe(200);
    const body = diagnostics.json() as {
      clientEvents: Array<{
        type: string;
        actor?: string;
        data?: Record<string, string | number | boolean>;
      }>;
    };
    expect(body.clientEvents.map((event) => event.type)).toEqual([
      'page.view',
      'playback.select',
      'playback.seek',
      'playback.download',
      'playback.stop',
      'playback.snapshot',
      'ui.click',
      'page.leave',
    ]);
    expect(body.clientEvents[1]?.data).toEqual({ channel: 1, startMs });
    expect(body.clientEvents[3]?.data).toEqual({ channel: 1, startMs, keptPlaying: true });
    expect(body.clientEvents[0]?.actor).toBe('admin from 192.0.2.10');

    await app.close();
  });

  it('logs click-path events at debug, existing events at warn/info', async () => {
    const events = [
      { type: 'page.view', data: { path: '/playback' } },
      { type: 'page.leave' },
      { type: 'heartbeat' },
      { type: 'ui.click', data: { path: '/playback', label: 'Play' } },
      { type: 'playback.seek', data: { targetMs: 1_000, local: false } },
      { type: 'player.transport' },
      { type: 'network', message: 'offline' },
      { type: 'visibility', message: 'hidden' },
      { type: 'web.error', message: 'boom' },
    ];
    const postEvents = async (app: Awaited<ReturnType<typeof buildTestApp>>['app']) => {
      const { sid, csrfCookie, csrfToken } = await loginWithCsrf(app);
      const response = await app.inject({
        method: 'POST',
        url: '/api/client-events',
        cookies: { sid, _csrf: csrfCookie },
        headers: { 'x-csrf-token': csrfToken },
        payload: { events },
      });
      expect(response.statusCode).toBe(202);
    };

    // At debug, click-path types emit at level 20 while the pre-existing
    // routing (warn 40 / info 30) is unchanged. Pino numeric levels.
    const debugCapture = captureLogger();
    const debugApp = buildTestApp({
      loggerInstance: pino({ level: 'debug' }, debugCapture.destination),
      authenticate: async () => true,
    });
    await postEvents(debugApp.app);
    expect(clientEventLevels(debugCapture.output())).toEqual({
      'page.view': 20,
      'page.leave': 20,
      heartbeat: 20,
      'ui.click': 20,
      'playback.seek': 20,
      'player.transport': 30,
      network: 30,
      visibility: 30,
      'web.error': 40,
    });
    await debugApp.app.close();

    // At info, the debug click-path lines are suppressed entirely.
    const infoCapture = captureLogger();
    const infoApp = buildTestApp({
      loggerInstance: pino({ level: 'info' }, infoCapture.destination),
      authenticate: async () => true,
    });
    await postEvents(infoApp.app);
    expect(clientEventLevels(infoCapture.output())).toEqual({
      'player.transport': 30,
      network: 30,
      visibility: 30,
      'web.error': 40,
    });
    await infoApp.app.close();
  });

  it('counts invalid payloads toward the rate limit', async () => {
    const { app } = await setup();
    const { sid, csrfCookie, csrfToken } = await loginWithCsrf(app);

    for (let attempt = 0; attempt < 120; attempt += 1) {
      const invalid = await app.inject({
        method: 'POST',
        url: '/api/client-events',
        cookies: { sid, _csrf: csrfCookie },
        headers: { 'x-csrf-token': csrfToken },
        payload: { events: [{ type: 'bogus' }] },
      });
      expect(invalid.statusCode).toBe(400);
    }

    const limited = await app.inject({
      method: 'POST',
      url: '/api/client-events',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
      payload: { events: [{ type: 'player.transport' }] },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: 'rate_limited' });

    await app.close();
  });
});
