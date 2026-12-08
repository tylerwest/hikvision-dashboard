import { describe, expect, it } from 'vitest';
import { InMemorySessionStore } from '../src/auth/session-store.js';
import { buildTestApp, login, unavailableClient } from './helpers.js';

describe('auth guard', () => {
  it('keeps /healthz public', async () => {
    const { app } = buildTestApp();

    const response = await app.inject({ method: 'GET', url: '/healthz' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('ok');
    await app.close();
  });

  it('keeps POST /api/session public', async () => {
    const { app } = buildTestApp({ authenticate: async () => false });

    const { response } = await login(app);

    // It reaches the login handler rather than the guard.
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'invalid_credentials' });
    await app.close();
  });

  it('rejects anonymous /api requests with JSON 401', async () => {
    const { app } = buildTestApp({ client: unavailableClient });

    const response = await app.inject({ method: 'GET', url: '/api/health' });

    expect(response.statusCode).toBe(401);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json()).toEqual({ error: 'unauthenticated' });
    await app.close();
  });

  it('rejects an unknown session cookie', async () => {
    const { app } = buildTestApp();

    const response = await app.inject({
      method: 'GET',
      url: '/api/health',
      cookies: { sid: 'not-a-real-session' },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'unauthenticated' });
    await app.close();
  });

  it('allows an authenticated request and refreshes the cookie', async () => {
    const { app } = buildTestApp({ authenticate: async () => true });
    const { sid } = await login(app);

    const response = await app.inject({
      method: 'GET',
      url: '/api/health',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    const cookie = response.cookies.find((entry) => entry.name === 'sid');
    expect(cookie).toMatchObject({ value: sid, httpOnly: true, sameSite: 'Lax', path: '/' });
    await app.close();
  });

  it('rejects a session that exceeded the idle timeout', async () => {
    let now = 5_000;
    const sessions = new InMemorySessionStore({
      now: () => now,
      randomSid: () => 'sid-1',
      idleTtlMs: 1_000,
    });
    const { app } = buildTestApp({
      sessionStore: sessions,
      now: () => now,
      authenticate: async () => true,
    });

    const { sid } = await login(app);
    expect(sid).toBe('sid-1');

    now += 1_001;
    const response = await app.inject({
      method: 'GET',
      url: '/api/health',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('does not require a CSRF token to log in', async () => {
    const { app } = buildTestApp({ authenticate: async () => true });

    const { response } = await login(app);

    expect(response.statusCode).toBe(200);
    await app.close();
  });
});
