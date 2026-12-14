'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useState, type FormEvent } from 'react';
import { MISSING_CONFIG_MESSAGE } from '@/components/shell/setup-gate';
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

function lockDurationText(totalSeconds: number): string {
  if (totalSeconds < 60) {
    return `${totalSeconds} second${totalSeconds === 1 ? '' : 's'}`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const minuteText = `${minutes} minute${minutes === 1 ? '' : 's'}`;
  return seconds ? `${minuteText} ${seconds} second${seconds === 1 ? '' : 's'}` : minuteText;
}

function LoginFormInner({ hasSessionCookie }: { hasSessionCookie: boolean }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const next = useMemo(() => safeNextPath(searchParams.get('next')), [searchParams]);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [lockEndsAt, setLockEndsAt] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pending, setPending] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [missingConfig, setMissingConfig] = useState(false);

  // A fresh container has no NVR settings yet. Send the operator to the
  // first-run wizard instead of accepting a password that cannot be checked.
  // Only genuine setup mode carries a `reason`; a ready app that lost its
  // config blocks in place below instead of detouring through /setup.
  useEffect(() => {
    let active = true;
    fetchSetupStatus()
      .then((status) => {
        if (!active) return;
        if (status.required && status.reason) router.replace('/setup');
        else if (status.required && !status.reason) setMissingConfig(true);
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

  // Client-side lock countdown only; never poll the API while locked. The
  // remaining time is re-derived from the absolute deadline on each tick, so
  // a throttled background tab cannot stay locked past the deadline.
  useEffect(() => {
    if (lockEndsAt === null) return;
    const tick = () => setNowMs(Date.now());
    tick();
    const timer = setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [lockEndsAt]);

  useEffect(() => {
    if (lockEndsAt !== null && nowMs >= lockEndsAt) setLockEndsAt(null);
  }, [lockEndsAt, nowMs]);

  const lockRemainingSeconds =
    lockEndsAt === null ? 0 : Math.max(0, Math.ceil((lockEndsAt - nowMs) / 1000));
  const locked = lockRemainingSeconds > 0;

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (locked) return;
    setError(null);
    setLockEndsAt(null);
    setPending(true);

    try {
      await login({ username, password });
      queryClient.clear();
      router.replace(next);
      router.refresh();
    } catch (caught) {
      setPassword('');
      if (caught instanceof ApiError && caught.status === 423) {
        const retryAfterSeconds =
          caught.retryAfterSeconds !== undefined && caught.retryAfterSeconds > 0
            ? Math.ceil(caught.retryAfterSeconds)
            : 60;
        setError(null);
        setLockEndsAt(Date.now() + retryAfterSeconds * 1000);
        setNowMs(Date.now());
      } else if (caught instanceof ApiError && caught.status === 401) {
        setError('Invalid username or password.');
      } else if (caught instanceof ApiError && caught.code === 'device_unreachable') {
        setError(
          caught.message && caught.message !== caught.code
            ? caught.message
            : 'The NVR did not complete the sign-in check. Check that the device is reachable, then try again.',
        );
      } else if (caught instanceof ApiError && caught.status === 429) {
        setError('Too many attempts. Wait a minute and try again.');
      } else if (caught instanceof ApiError) {
        setError(
          `The dashboard's API returned an unexpected error (HTTP ${caught.status}). Try again.`,
        );
      } else {
        // Fetch failures land here; none of them say anything about the
        // credentials supplied.
        setError("Could not reach the dashboard's API. Try again.");
      }
    } finally {
      setPending(false);
    }
  };

  if (missingConfig) {
    return (
      <main className="login-screen">
        <section className="login-card setup-card" role="alert">
          <p>{MISSING_CONFIG_MESSAGE}</p>
        </section>
      </main>
    );
  }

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

          {locked ? (
            <p className="form-error" role="alert">
              Device account locked. Wait{' '}
              <span aria-live="off">{lockDurationText(lockRemainingSeconds)}</span>, then sign in
              again; do not retry.
            </p>
          ) : error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}

          <button
            className="button primary login-submit"
            type="submit"
            disabled={pending || !hydrated || locked}
          >
            {!hydrated ? 'Loading…' : pending ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </section>
    </main>
  );
}
