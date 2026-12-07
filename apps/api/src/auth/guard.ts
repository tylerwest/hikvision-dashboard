import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sessionCookieOptions, type SessionUser } from './session.js';
import { pathnameOf } from './path.js';
import type { DashboardSession, SessionStore } from './session-store.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Populated by the auth guard for authenticated `/api/*` requests. */
    session?: DashboardSession;
  }
}

export interface AuthGuardOptions {
  store: SessionStore;
  config: AppConfig;
}

/**
 * Protect every `/api/*` route except `POST /api/session`.
 *
 * `healthz` is outside `/api` and stays public. API failures always return
 * JSON 401; the browser app is responsible for redirecting to `/login`.
 */
export function registerAuthGuard(app: FastifyInstance, options: AuthGuardOptions): void {
  const { store, config } = options;

  app.addHook('onRequest', async (request, reply) => {
    const path = pathnameOf(request.raw.url);
    if (!path.startsWith('/api/')) return;
    if (request.method === 'POST' && path === '/api/session') return;
    // Public setup status so the login page and dashboard gate can decide where
    // to send the operator without a session.
    if (request.method === 'GET' && path === '/api/setup') return;

    const sid = request.cookies[SESSION_COOKIE_NAME];
    const session = sid ? await store.get(sid) : null;
    if (!sid || !session) {
      return reply.code(401).send({ error: 'unauthenticated' });
    }

    await store.touch(sid);
    request.session = session;

    // Sliding Max-Age: keep the cookie alive while the session is in use.
    reply.setCookie(SESSION_COOKIE_NAME, sid, sessionCookieOptions(config));
  });
}

export function requireSession(session: DashboardSession | undefined): DashboardSession {
  if (!session) {
    throw new Error('requireSession called without an authenticated request');
  }
  return session;
}

export type { SessionUser };
