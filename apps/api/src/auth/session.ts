import type { CookieSerializeOptions } from '@fastify/cookie';
import type { AppConfig } from '../config.js';
import type { DashboardSession } from './session-store.js';

export const SESSION_COOKIE_NAME = 'sid';
export const SESSION_COOKIE_MAX_AGE_SECONDS = 8 * 60 * 60;

export interface SessionUser {
  name: string;
}

/**
 * Cookie flags for the opaque session id. `Secure` follows `COOKIE_SECURE`
 * (default false) because the supported deployment is plain HTTP on a trusted
 * LAN; enabling it unconditionally would make login fail on any non-localhost
 * address.
 */
export function sessionCookieOptions(
  config: Pick<AppConfig, 'COOKIE_SECURE'>,
): CookieSerializeOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.COOKIE_SECURE,
    path: '/',
    maxAge: SESSION_COOKIE_MAX_AGE_SECONDS,
  };
}

export function publicUser(session: DashboardSession): SessionUser {
  return { name: session.userName };
}
