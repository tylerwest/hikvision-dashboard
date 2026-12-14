'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { MISSING_CONFIG_MESSAGE } from '@/components/shell/setup-gate';
import { ApiError } from '@/lib/api';
import {
  fetchSetupStatus,
  saveFirstRunConnection,
  testFirstRunConnection,
  waitForConfigured,
} from '@/lib/setup';

interface FormState {
  host: string;
  user: string;
  password: string;
  httpPort: string;
  rtspPort: string;
}

const INITIAL: FormState = {
  host: '',
  user: 'admin',
  password: '',
  httpPort: '80',
  rtspPort: '554',
};

function isValidPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 423) {
      const minutes = Math.max(1, Math.ceil((error.retryAfterSeconds ?? 60) / 60));
      return `The NVR account is locked. Wait ${minutes} minute${minutes === 1 ? '' : 's'}, then try again.`;
    }
    if (error.status === 429) return 'Too many attempts. Wait a minute and try again.';
    return error.message;
  }
  return 'The request failed. Check the container log.';
}

export function SetupWizard() {
  const router = useRouter();
  const [form, setForm] = useState<FormState>(INITIAL);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<'loading' | 'idle' | 'testing' | 'saving' | 'restarting'>(
    'loading',
  );
  const [blocked, setBlocked] = useState(false);

  useEffect(() => {
    let active = true;
    fetchSetupStatus()
      .then((status) => {
        if (!active) return;
        if (!status.required) {
          router.replace('/login');
          return;
        }
        if (!status.reason) {
          // A ready app mounts only the status route, so setup cannot save
          // here; block with the recovery steps instead of a form that 404s.
          setBlocked(true);
        } else if (status.reason === 'invalid_config') {
          setNotice(status.message ?? 'The saved configuration is invalid. Enter it again.');
        }
        setPhase('idle');
      })
      .catch(() => {
        if (active) {
          setError('The API is not reachable yet. Wait a moment and reload.');
          setPhase('idle');
        }
      });
    return () => {
      active = false;
    };
  }, [router]);

  const update = (field: keyof FormState, value: string) => {
    setForm((current) => ({ ...current, [field]: value }));
  };

  const input = {
    host: form.host.trim(),
    user: form.user.trim(),
    password: form.password,
    httpPort: Number(form.httpPort),
    rtspPort: Number(form.rtspPort),
  };
  const httpPortValid = isValidPort(input.httpPort);
  const rtspPortValid = isValidPort(input.rtspPort);
  const portsValid = httpPortValid && rtspPortValid;
  const valid = Boolean(input.host && input.user && input.password && portsValid);

  const onTest = async () => {
    if (!valid) return;
    setError(null);
    setNotice(null);
    setPhase('testing');
    try {
      await testFirstRunConnection(input);
      setNotice('Connection succeeded. Save to finish setup.');
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setPhase('idle');
    }
  };

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!valid) return;
    setError(null);
    setNotice(null);
    setPhase('saving');
    try {
      await saveFirstRunConnection({ ...input, password: input.password });
      setPhase('restarting');
      const ready = await waitForConfigured();
      if (!ready) {
        setError(
          'The API did not come back in time. Reload this page to check the saved settings.',
        );
        setPhase('idle');
        return;
      }
      window.location.assign('/login');
    } catch (caught) {
      setError(errorText(caught));
      setPhase('idle');
    }
  };

  const busy = phase !== 'idle';

  if (blocked) {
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
      <section className="login-card setup-card" aria-labelledby="setup-title">
        <img className="brand-mark" src="/icons/icon-192.png" alt="" width={42} height={42} />
        <p className="eyebrow">Hikvision Dashboard</p>
        <h1 id="setup-title">Connect the NVR</h1>
        <p className="muted login-intro">
          These settings can be changed later under System / Configuration.
        </p>

        <form className="login-form" onSubmit={onSubmit}>
          <label htmlFor="nvr-host">NVR address</label>
          <input
            id="nvr-host"
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="192.0.2.10"
            required
            value={form.host}
            onChange={(event) => update('host', event.target.value)}
            disabled={busy}
            autoFocus
          />

          <div className="setup-grid">
            <label className="field">
              <span>Username</span>
              <input
                type="text"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
                value={form.user}
                onChange={(event) => update('user', event.target.value)}
                disabled={busy}
              />
            </label>
            <label className="field">
              <span>Password</span>
              <input
                type="password"
                autoComplete="current-password"
                required
                value={form.password}
                onChange={(event) => update('password', event.target.value)}
                disabled={busy}
              />
            </label>
          </div>

          <div className="setup-grid">
            <label className="field field-narrow">
              <span>HTTP port</span>
              <input
                type="number"
                min={1}
                max={65535}
                step={1}
                required
                value={form.httpPort}
                onChange={(event) => update('httpPort', event.target.value)}
                disabled={busy}
                aria-invalid={!httpPortValid || undefined}
                aria-describedby={!portsValid ? 'nvr-ports-error' : undefined}
              />
            </label>
            <label className="field field-narrow">
              <span>RTSP port</span>
              <input
                type="number"
                min={1}
                max={65535}
                step={1}
                required
                value={form.rtspPort}
                onChange={(event) => update('rtspPort', event.target.value)}
                disabled={busy}
                aria-invalid={!rtspPortValid || undefined}
                aria-describedby={!portsValid ? 'nvr-ports-error' : undefined}
              />
            </label>
          </div>

          {!portsValid ? (
            <p className="form-error" role="alert" id="nvr-ports-error">
              Enter a port between 1 and 65535.
            </p>
          ) : null}

          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : notice ? (
            <p className="form-status" role="status">
              {notice}
            </p>
          ) : null}

          <p className="muted small">
            Saving checks the credentials once, then restarts the API. Sign in after it returns.
          </p>

          <div className="setup-actions">
            <button
              className="button subtle"
              type="button"
              disabled={!valid || busy}
              onClick={() => void onTest()}
            >
              {phase === 'testing' ? 'Testing…' : 'Test connection'}
            </button>
            <button className="button primary" type="submit" disabled={!valid || busy}>
              {phase === 'saving'
                ? 'Saving…'
                : phase === 'restarting'
                  ? 'Restarting…'
                  : 'Save and continue'}
            </button>
          </div>
        </form>
      </section>
    </main>
  );
}
