import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { requireSession } from '../auth/guard.js';
import type { LoginRateLimiter } from '../auth/rate-limit.js';
import {
  publicUser,
  SESSION_COOKIE_MAX_AGE_SECONDS,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from '../auth/session.js';
import { DeviceUnreachableError } from '../auth/device-auth.js';
import { sessionExpiresAt, type SessionStore } from '../auth/session-store.js';
import { IsapiLockedError } from '../isapi/errors.js';
import { CSRF_COOKIE_NAME } from '../plugins/security.js';

const loginBodySchema = z.object({
  username: z.string().min(1).max(128),
  password: z.string().min(1).max(512),
});

export interface SessionRouteDependencies {
  store: SessionStore;
  config: AppConfig;
  authenticate: (username: string, password: string) => Promise<boolean>;
  limiter: LoginRateLimiter;
  /** Artificial delay after a failed login; slows brute force. */
  failureDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Injectable clock for the remembered device-lock deadline (tests). */
  now?: () => number;
}

export function registerSessionRoutes(
  app: FastifyInstance,
  dependencies: SessionRouteDependencies,
): void {
  const { store, config, authenticate, limiter } = dependencies;
  const failureDelayMs = dependencies.failureDelayMs ?? 300;
  const sleep = dependencies.sleep ?? defaultSleep;
  const now = dependencies.now ?? Date.now;
  // The device lock gate lives on each one-shot IsapiClient, so a lock seen
  // on one login attempt would be forgotten on the next. Remember the
  // deadline here (per process) and refuse to contact the device until it
  // passes, so retrying cannot extend the lockout.
  let lockedUntil = 0;

  app.post('/api/session', async (request, reply) => {
    noStore(reply);

    const body = loginBodySchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }

    const { username, password } = body.data;
    const ip = request.ip;

    const lockRemaining = lockedRemainingSeconds(lockedUntil, now());
    if (lockRemaining !== null) {
      request.log.warn({ ip, retryAfterSeconds: lockRemaining }, 'device account locked');
      return reply
        .header('Retry-After', String(lockRemaining))
        .code(423)
        .send({ error: 'device_locked', retryAfterSeconds: lockRemaining });
    }

    const decision = limiter.check(ip, username);
    limiter.recordAttempt(ip);
    if (!decision.allowed) {
      request.log.warn({ ip, scope: decision.scope }, 'login rate limited');
      return reply
        .header('Retry-After', String(decision.retryAfterSeconds))
        .code(429)
        .send({ error: 'rate_limited' });
    }

    let valid: boolean;
    try {
      valid = await authenticate(username, password);
    } catch (error) {
      if (error instanceof IsapiLockedError) {
        lockedUntil = now() + error.retryAfterSeconds * 1_000;
        request.log.warn(
          { ip, retryAfterSeconds: error.retryAfterSeconds },
          'device account locked',
        );
        return reply
          .header('Retry-After', String(error.retryAfterSeconds))
          .code(423)
          .send({ error: 'device_locked', retryAfterSeconds: error.retryAfterSeconds });
      }
      if (error instanceof DeviceUnreachableError) {
        // The device never judged the credentials: do not record a
        // credential failure (the IP attempt is still counted) and do not
        // apply the failure delay.
        request.log.warn({ ip }, 'device unreachable');
        return reply.code(502).send({
          error: 'device_unreachable',
          message:
            'The NVR did not complete the sign-in check. Check that the device is reachable, then try again.',
        });
      }
      // Keep the response generic even if an unexpected error escapes.
      // Log name/code only — never credentials or headers.
      request.log.error(
        {
          name: error instanceof Error ? error.name : 'unknown',
          code:
            typeof error === 'object' && error !== null && 'code' in error
              ? String((error as { code: unknown }).code)
              : 'unknown',
        },
        'login check failed',
      );
      valid = false;
    }

    if (!valid) {
      limiter.recordFailure(username);
      request.log.warn({ ip }, 'login failed');
      if (failureDelayMs > 0) await sleep(failureDelayMs);
      return reply.code(401).send({ error: 'invalid_credentials' });
    }

    limiter.reset(username);
    const session = await store.create({
      userName: username,
      userAgent: request.headers['user-agent'],
    });
    reply.setCookie(SESSION_COOKIE_NAME, session.sid, sessionCookieOptions(config));
    request.log.info({ ip }, 'login succeeded');
    return reply.send({ user: publicUser(session) });
  });

  app.get('/api/session', async (request, reply) => {
    noStore(reply);
    const session = requireSession(request.session);
    const csrfToken = reply.generateCsrf();
    return reply.send({
      user: publicUser(session),
      csrfToken,
      expiresAt: new Date(sessionExpiresAt(session)).toISOString(),
    });
  });

  app.delete('/api/session', async (request: FastifyRequest, reply: FastifyReply) => {
    noStore(reply);
    const session = requireSession(request.session);
    await store.destroy(session.sid);
    reply.clearCookie(SESSION_COOKIE_NAME, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: config.COOKIE_SECURE,
      maxAge: SESSION_COOKIE_MAX_AGE_SECONDS,
    });
    reply.clearCookie(CSRF_COOKIE_NAME, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: config.COOKIE_SECURE,
    });
    request.log.info('logout');
    return reply.code(204).send();
  });
}

/** Whole seconds of lock remaining, or null when the deadline has passed. */
function lockedRemainingSeconds(lockedUntil: number, currentMs: number): number | null {
  if (lockedUntil <= currentMs) return null;
  return Math.max(1, Math.ceil((lockedUntil - currentMs) / 1_000));
}

function noStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store');
  reply.header('Pragma', 'no-cache');
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
