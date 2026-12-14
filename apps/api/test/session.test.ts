import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import pino, { type DestinationStream } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { DeviceUnreachableError } from '../src/auth/device-auth.js';
import { SESSION_COOKIE_MAX_AGE_SECONDS, sessionCookieOptions } from '../src/auth/session.js';
import { InMemorySessionStore, SESSION_IDLE_TTL_MS } from '../src/auth/session-store.js';
import { LoginRateLimiter } from '../src/auth/rate-limit.js';
import { IsapiLockedError } from '../src/isapi/errors.js';
import { registerSessionRoutes } from '../src/routes/session.js';
import { REDACT_PATHS } from '../src/lib/logger.js';
import { buildTestApp, login, loginWithCsrf, TEST_CONFIG } from './helpers.js';

const PASSWORD = 'test-password';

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

describe('POST /api/session', () => {
  it('creates a session and returns the public user on valid credentials', async () => {
    const { app } = buildTestApp({ authenticate: async () => true });

    const { response } = await login(app);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ user: { name: 'admin' } });

    const cookie = response.cookies.find((entry) => entry.name === 'sid');
    expect(cookie).toMatchObject({
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: SESSION_COOKIE_MAX_AGE_SECONDS,
    });
    expect(cookie?.secure).toBeFalsy();
    expect(response.body).not.toContain(PASSWORD);
    await app.close();
  });

  it('returns a generic 401 for invalid credentials', async () => {
    const { app } = buildTestApp({ authenticate: async () => false });

    const { response } = await login(app, { password: 'wrong-password' });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'invalid_credentials' });
    expect(response.cookies.find((entry) => entry.name === 'sid')).toBeUndefined();
    expect(response.body).not.toContain('wrong-password');
    await app.close();
  });

  it('returns 423 with a wait time when the device account is locked', async () => {
    const { app } = buildTestApp({
      authenticate: async () => {
        throw new IsapiLockedError(600);
      },
    });

    const { response } = await login(app);

    expect(response.statusCode).toBe(423);
    expect(response.json()).toEqual({ error: 'device_locked', retryAfterSeconds: 600 });
    expect(response.headers['retry-after']).toBe('600');
    expect(response.body).not.toContain('invalid_credentials');
    await app.close();
  });

  it('returns 502 device_unreachable (not 401) when the authenticator cannot reach the device', async () => {
    const sleep = vi.fn(async () => undefined);
    const { app } = buildTestApp({
      authenticate: async () => {
        throw new DeviceUnreachableError(new Error('connect ECONNREFUSED'));
      },
      loginFailureDelayMs: 275,
      sleep,
    });

    const { response } = await login(app);

    expect(response.statusCode).toBe(502);
    expect(response.statusCode).not.toBe(401);
    expect(response.json()).toEqual({
      error: 'device_unreachable',
      message:
        'The NVR did not complete the sign-in check. Check that the device is reachable, then try again.',
    });
    expect(response.headers['retry-after']).toBeUndefined();
    expect(response.body).not.toContain('invalid_credentials');
    expect(response.body).not.toContain(PASSWORD);
    // The failure delay is only for credential failures.
    expect(sleep).not.toHaveBeenCalled();
    await app.close();
  });

  it('does not consume the credential-failure budget for an unreachable attempt', async () => {
    const now = 1_000_000;
    // One credential failure is enough to exhaust the username budget.
    const limiter = new LoginRateLimiter({ now: () => now, userLimit: 1 });
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new DeviceUnreachableError())
      .mockResolvedValue(false);
    const { app } = buildTestApp({ authenticate, loginLimiter: limiter });

    const unreachable = await login(app);
    expect(unreachable.response.statusCode).toBe(502);
    expect(unreachable.response.json()).toMatchObject({ error: 'device_unreachable' });

    // Still allowed: the unreachable attempt recorded no credential failure.
    const wrongPassword = await login(app, { password: 'wrong-password' });
    expect(wrongPassword.response.statusCode).toBe(401);
    expect(wrongPassword.response.json()).toEqual({ error: 'invalid_credentials' });

    // That 401 did consume the (single) failure slot, so the next is limited.
    const limited = await login(app, { password: 'wrong-password' });
    expect(limited.response.statusCode).toBe(429);
    expect(authenticate).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it('remembers a device lock across attempts without contacting the device again', async () => {
    const authenticate = vi.fn(async () => {
      throw new IsapiLockedError(600);
    });
    const { app } = buildTestApp({ authenticate });

    const first = await login(app);
    expect(first.response.statusCode).toBe(423);
    expect(first.response.json()).toEqual({ error: 'device_locked', retryAfterSeconds: 600 });
    expect(first.response.headers['retry-after']).toBe('600');
    expect(authenticate).toHaveBeenCalledTimes(1);

    const second = await login(app);
    expect(second.response.statusCode).toBe(423);
    const body = second.response.json() as { error: string; retryAfterSeconds: number };
    expect(body.error).toBe('device_locked');
    expect(body.retryAfterSeconds).toBeGreaterThanOrEqual(599);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(600);
    expect(second.response.headers['retry-after']).toBe(String(body.retryAfterSeconds));
    expect(authenticate).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('releases the remembered lock once the injected clock passes the deadline', async () => {
    let now = 1_000_000;
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new IsapiLockedError(60))
      .mockResolvedValue(false);
    const app = Fastify({ logger: false });
    await app.register(cookie);
    registerSessionRoutes(app, {
      store: new InMemorySessionStore({ now: () => now }),
      config: TEST_CONFIG,
      authenticate,
      limiter: new LoginRateLimiter({ now: () => now }),
      failureDelayMs: 0,
      now: () => now,
    });

    const first = await login(app);
    expect(first.response.statusCode).toBe(423);
    expect(first.response.json()).toEqual({ error: 'device_locked', retryAfterSeconds: 60 });
    expect(authenticate).toHaveBeenCalledTimes(1);

    now += 30_000;
    const stillLocked = await login(app);
    expect(stillLocked.response.statusCode).toBe(423);
    expect(stillLocked.response.json()).toEqual({
      error: 'device_locked',
      retryAfterSeconds: 30,
    });
    expect(stillLocked.response.headers['retry-after']).toBe('30');
    expect(authenticate).toHaveBeenCalledTimes(1);

    now += 31_000;
    const afterExpiry = await login(app, { password: 'wrong-password' });
    expect(afterExpiry.response.statusCode).toBe(401);
    expect(authenticate).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it('does not reveal whether the username exists', async () => {
    const { app } = buildTestApp({ authenticate: async () => false });

    const unknownUser = await login(app, { username: 'nobody' });
    const wrongPassword = await login(app, { username: 'admin', password: 'wrong' });

    expect(unknownUser.response.statusCode).toBe(wrongPassword.response.statusCode);
    expect(unknownUser.response.body).toBe(wrongPassword.response.body);
    await app.close();
  });

  it('rejects malformed bodies without echoing them', async () => {
    const { app } = buildTestApp({ authenticate: async () => true });

    const response = await app.inject({
      method: 'POST',
      url: '/api/session',
      payload: { username: '', password: PASSWORD },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'invalid_request' });
    expect(response.body).not.toContain(PASSWORD);
    await app.close();
  });

  it('delays failed logins by the configured amount', async () => {
    const sleep = vi.fn(async () => undefined);
    const { app } = buildTestApp({
      authenticate: async () => false,
      loginFailureDelayMs: 275,
      sleep,
    });

    const { response } = await login(app);

    expect(response.statusCode).toBe(401);
    expect(sleep).toHaveBeenCalledWith(275);
    await app.close();
  });

  it('does not store or log the submitted password', async () => {
    const { output, destination } = captureLogger();
    const logger = pino(
      { level: 'debug', redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } },
      destination,
    );
    const { app, sessions } = buildTestApp({
      loggerInstance: logger,
      authenticate: async (_username, password) => password === PASSWORD,
    });

    const { response, sid } = await login(app);
    expect(response.statusCode).toBe(200);
    expect(sid).toBeTruthy();

    const session = sid ? await sessions.get(sid) : null;
    expect(session).not.toBeNull();
    expect(JSON.stringify(session)).not.toContain(PASSWORD);
    expect(Object.keys(session ?? {})).not.toContain('password');

    const logged = output();
    expect(logged).not.toContain(PASSWORD);
    expect(logged).not.toContain('test-password');
    expect(logged).toContain('login succeeded');
    await app.close();
  });
});

describe('GET /api/session', () => {
  it('returns the user and a CSRF token for a valid session', async () => {
    const { app } = buildTestApp({ authenticate: async () => true });
    const { sid } = await login(app);
    expect(sid).toBeTruthy();

    const response = await app.inject({
      method: 'GET',
      url: '/api/session',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { user: unknown; csrfToken: string; expiresAt: string };
    expect(body.user).toEqual({ name: 'admin' });
    expect(body.csrfToken.length).toBeGreaterThan(20);
    expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false);
    expect(response.body).not.toContain(PASSWORD);

    const csrfCookie = response.cookies.find((entry) => entry.name === '_csrf');
    expect(csrfCookie).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/' });
    expect(csrfCookie?.secure).toBeFalsy();
    await app.close();
  });

  it('reports the earlier idle deadline, not the absolute lifetime', async () => {
    const now = 1_000_000;
    const store = new InMemorySessionStore({ now: () => now });
    const { app } = buildTestApp({ authenticate: async () => true, sessionStore: store });
    const { sid } = await login(app);

    const response = await app.inject({
      method: 'GET',
      url: '/api/session',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    expect((response.json() as { expiresAt: string }).expiresAt).toBe(
      new Date(now + SESSION_IDLE_TTL_MS).toISOString(),
    );
    await app.close();
  });

  it('rejects anonymous requests', async () => {
    const { app } = buildTestApp();

    const response = await app.inject({ method: 'GET', url: '/api/session' });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'unauthenticated' });
    await app.close();
  });
});

describe('DELETE /api/session', () => {
  it('destroys the session and clears the cookies', async () => {
    const { app } = buildTestApp({ authenticate: async () => true });
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'DELETE',
      url: '/api/session',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
    });

    expect(response.statusCode).toBe(204);
    expect(response.cookies.find((entry) => entry.name === 'sid')).toMatchObject({
      value: '',
      maxAge: 0,
    });
    expect(response.cookies.find((entry) => entry.name === '_csrf')).toMatchObject({
      value: '',
      maxAge: 0,
    });

    const after = await app.inject({
      method: 'GET',
      url: '/api/session',
      cookies: { sid: ticket.sid },
    });
    expect(after.statusCode).toBe(401);
    await app.close();
  });

  it('rejects a missing CSRF token with 403', async () => {
    const { app } = buildTestApp({ authenticate: async () => true });
    const { sid } = await login(app);

    const response = await app.inject({
      method: 'DELETE',
      url: '/api/session',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: 'csrf_invalid' });
    await app.close();
  });

  it('rejects a mismatched CSRF token with 403', async () => {
    const { app } = buildTestApp({ authenticate: async () => true });
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'DELETE',
      url: '/api/session',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': 'not-the-token' },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: 'csrf_invalid' });
    await app.close();
  });
});

describe('login rate limiting', () => {
  it('allows five attempts per IP per minute and then returns 429', async () => {
    let now = 1_000_000;
    const limiter = new LoginRateLimiter({ now: () => now });
    const { app } = buildTestApp({
      authenticate: async () => false,
      loginLimiter: limiter,
    });

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const { response } = await login(app);
      expect(response.statusCode).toBe(401);
    }

    const blocked = await login(app);
    expect(blocked.response.statusCode).toBe(429);
    expect(blocked.response.json()).toEqual({ error: 'rate_limited' });
    expect(Number(blocked.response.headers['retry-after'])).toBeGreaterThan(0);

    now += 61_000;
    const allowedAgain = await login(app);
    expect(allowedAgain.response.statusCode).toBe(401);
    await app.close();
  });

  it('rate-limits failures per username across IP buckets', () => {
    let now = 2_000_000;
    const limiter = new LoginRateLimiter({ now: () => now });

    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(limiter.check(`10.0.0.${attempt}`, 'admin')).toEqual({ allowed: true });
      limiter.recordFailure('admin');
    }

    const decision = limiter.check('192.0.2.99', 'admin');
    expect(decision).toMatchObject({ allowed: false, scope: 'username' });

    // Other usernames are unaffected.
    expect(limiter.check('192.0.2.99', 'someone-else')).toEqual({ allowed: true });

    limiter.reset('admin');
    expect(limiter.check('192.0.2.99', 'admin')).toEqual({ allowed: true });

    now += 15 * 60_000 + 1;
    expect(limiter.check('192.0.2.99', 'admin')).toEqual({ allowed: true });
  });
});

describe('session cookie options', () => {
  it('uses HttpOnly, SameSite=Lax, and no Secure by default', () => {
    expect(sessionCookieOptions({ COOKIE_SECURE: false })).toMatchObject({
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: false,
      maxAge: SESSION_COOKIE_MAX_AGE_SECONDS,
    });
  });

  it('uses Secure only when COOKIE_SECURE is enabled', () => {
    expect(sessionCookieOptions({ COOKIE_SECURE: true }).secure).toBe(true);
    expect(TEST_CONFIG.COOKIE_SECURE).toBe(false);
  });
});
