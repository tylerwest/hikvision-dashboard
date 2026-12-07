import cookie from '@fastify/cookie';
import csrfProtection from '@fastify/csrf-protection';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import type { BaseConfig } from '../config.js';

/** Name of the signed double-submit CSRF cookie. */
export const CSRF_COOKIE_NAME = '_csrf';

/**
 * Register the security building blocks before routes are declared.
 *
 * Plugin registration is queued by Fastify; the decorators are available by
 * the time requests are served. Tests exercise the full boot path with
 * `app.inject`, so this ordering is covered.
 */
export function registerSecurityPlugins(app: FastifyInstance, config: BaseConfig): void {
  app.register(cookie, { secret: config.SESSION_SECRET });

  app.register(csrfProtection, {
    cookieKey: CSRF_COOKIE_NAME,
    cookieOpts: {
      path: '/',
      sameSite: 'lax',
      httpOnly: true,
      secure: config.COOKIE_SECURE,
      signed: true,
    },
  });

  // Opt-in per route. Login has its own tighter limiter; later phases can add
  // route-level limits for search, snapshots, and writes.
  app.register(rateLimit, { global: false });

  app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    referrerPolicy: { policy: 'no-referrer' },
  });
}
