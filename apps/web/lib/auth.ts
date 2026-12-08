import type { QueryClient } from '@tanstack/react-query';
import { ApiError, apiFetch } from './api';
import { queryKeys } from './query';
import type { SessionDocument, SessionUser } from './types';

export { useSession } from './query';

export interface LoginCredentials {
  username: string;
  password: string;
}

/** Validate credentials against the API; the device call happens server-side. */
export async function login(credentials: LoginCredentials): Promise<{ user: SessionUser }> {
  return apiFetch<{ user: SessionUser }>('/api/session', {
    method: 'POST',
    body: JSON.stringify(credentials),
    allowUnauthorized: true,
  });
}

/**
 * Destroy the server session, then clear all client-side copies of it. The
 * submitted password was never stored in the browser and is not touched here.
 */
export async function logout(queryClient: QueryClient): Promise<void> {
  let csrfToken = queryClient.getQueryData<SessionDocument>(queryKeys.session)?.csrfToken;

  if (!csrfToken) {
    try {
      const session = await apiFetch<SessionDocument>('/api/session', {
        allowUnauthorized: true,
      });
      csrfToken = session.csrfToken;
    } catch {
      // The session may already be gone; still clear local state below.
    }
  }

  try {
    await apiFetch<void>('/api/session', {
      method: 'DELETE',
      ...(csrfToken ? { csrfToken } : {}),
      allowUnauthorized: true,
    });
  } catch (error) {
    // A cached token can be stale (for example after a second login in another
    // tab). Fetch a fresh one and retry once before giving up.
    if (!(error instanceof ApiError) || error.status !== 403) throw error;
    const fresh = await apiFetch<SessionDocument>('/api/session', { allowUnauthorized: true });
    await apiFetch<void>('/api/session', {
      method: 'DELETE',
      csrfToken: fresh.csrfToken,
      allowUnauthorized: true,
    });
  } finally {
    clearClientState(queryClient);
  }
}

export function clearClientState(queryClient: QueryClient): void {
  queryClient.clear();
  if (typeof window === 'undefined') return;

  for (const storage of [window.localStorage, window.sessionStorage]) {
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith('hikvision-dashboard.')) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  }
}

/**
 * Only allow same-origin, absolute paths in `?next=`. This prevents an open
 * redirect through the login page.
 */
export function safeNextPath(value: string | null | undefined): string {
  if (!value) return '/';
  if (!value.startsWith('/')) return '/';
  if (value.startsWith('//') || value.startsWith('/\\')) return '/';
  if (value.startsWith('/login')) return '/';
  for (const character of value) {
    if (character.charCodeAt(0) < 0x20) return '/';
  }
  return value;
}
