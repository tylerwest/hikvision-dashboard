'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useState, type FormEvent } from 'react';
import { ApiError, apiFetch } from '@/lib/api';
import { login, safeNextPath } from '@/lib/auth';
import { fetchSetupStatus } from '@/lib/setup';
import type { SessionDocument } from '@/lib/types';

export function LoginForm({ hasSessionCookie }: { hasSessionCookie: boolean }) {
  return (
    <Suspense fallback={<LoginFallback />}>
      <LoginFormInner hasSessionCookie={hasSessionCookie} />
    </Suspense>
  );
}

function LoginFallback() {
  return (
    <main className="login-screen">
      <section className="login-card" aria-busy="true">
        <p className="muted">Loading sign-in…</p>
      </section>
    </main>
  );
}

function LoginFormInner({ hasSessionCookie }: { hasSessionCookie: boolean }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const next = useMemo(() => safeNextPath(searchParams.get('next')), [searchParams]);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [hydrated, setHydrated] = useState(false);

  // A fresh container has no NVR settings yet. Send the operator to the
  // first-run wizard instead of accepting a password that cannot be checked.
  useEffect(() => {
    let active = true;
    fetchSetupStatus()
      .then((status) => {
        if (active && status.required) router.replace('/setup');
      })
      .catch(() => {
        // The API is starting or restarting; the form stays usable.
      });
    return () => {
      active = false;
    };
  }, [router]);

  // Only probe `/api/session` when a `sid` cookie is present so anonymous
  // visitors do not trigger a guaranteed 401 console error.
  useEffect(() => {
    setHydrated(true);
    if (!hasSessionCookie) return;
    let active = true;

    apiFetch<SessionDocument>('/api/session', { allowUnauthorized: true })
      .then(() => {
        if (active) router.replace(next);
      })
      .catch(() => {
        // Stale session cookies stay on the form.
      });

    return () => {
      active = false;
    };
  }, [hasSessionCookie, next, router]);

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setPending(true);

    try {
      await login({ username, password });
      queryClient.clear();
      router.replace(next);
      router.refresh();
    } catch (caught) {
      setPassword('');
      if (caught instanceof ApiError && caught.status === 423) {
        const minutes = Math.max(1, Math.ceil((caught.retryAfterSeconds ?? 60) / 60));
        setError(
          `Device account locked. Wait ${minutes} minute${minutes === 1 ? '' : 's'}, then sign in again; do not retry.`,
        );
      } else {
        setError(
          caught instanceof ApiError && caught.status === 429
            ? 'Too many attempts. Wait a minute and try again.'
            : 'Invalid username or password.',
        );
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <main className="login-screen">
      <section className="login-card" aria-labelledby="login-title">
        <img className="brand-mark" src="/icons/icon-192.png" alt="" width={42} height={42} />
        <p className="eyebrow">Hikvision Dashboard</p>
        <h1 id="login-title">Sign in to the dashboard</h1>
        <p className="muted login-intro">
          The NVR password is verified by the server and is never stored in the browser.
        </p>

        <form className="login-form" method="post" action="/login" onSubmit={onSubmit}>
          <label htmlFor="username">Username</label>
          <input
            id="username"
            type="text"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            required
            maxLength={128}
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            disabled={pending || !hydrated}
            autoFocus
          />

          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            maxLength={512}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={pending || !hydrated}
          />

          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}

          <button
            className="button primary login-submit"
            type="submit"
            disabled={pending || !hydrated}
          >
            {!hydrated ? 'Loading…' : pending ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </section>
    </main>
  );
}
