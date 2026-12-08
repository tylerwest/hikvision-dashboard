import type { FastifyInstance } from 'fastify';
import type { BaseConfig } from '../config.js';
import { pathnameOf } from './path.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOGIN_PATH = '/api/session';
const SETUP_PATHS = new Set(['/api/setup', '/api/setup/test']);

/**
 * Require a CSRF token on authenticated mutations.
 *
 * The token is issued by `GET /api/session` and sent back in the
 * `x-csrf-token` header. `POST /api/session` is exempt because a user cannot
 * have a token before logging in; it is protected by origin isolation,
 * `SameSite=Lax`, and rate limiting instead.
 */
export function registerCsrfProtection(app: FastifyInstance, _config: BaseConfig): void {
  app.addHook('preHandler', (request, reply, done) => {
    const path = pathnameOf(request.raw.url);
    if (!path.startsWith('/api/') || !MUTATING_METHODS.has(request.method)) {
      return done();
    }
    if (request.method === 'POST' && path === LOGIN_PATH) {
      return done();
    }
    // First-run setup has no session yet; it is protected by being available
    // only while unconfigured and by its own rate limit.
    if (SETUP_PATHS.has(path)) {
      return done();
    }

    app.csrfProtection(request, reply, done);
  });
}
