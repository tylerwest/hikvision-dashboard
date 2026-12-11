import { describe, expect, it } from 'vitest';
import { buildTestApp, loginWithCsrf } from './helpers.js';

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
