'use client';

import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useSession } from '@/lib/query';
import { ApiError } from '@/lib/api';
import {
  fetchConfiguration,
  saveConfiguration,
  testConfiguration,
  type ConfigurationDocument,
} from '@/lib/config';
import { waitForConfigured } from '@/lib/setup';

interface FormState {
  host: string;
  user: string;
  password: string;
  httpPort: string;
  rtspPort: string;
}

function formFrom(data: ConfigurationDocument): FormState {
  return {
    host: data.config.nvr.host,
    user: data.config.nvr.user,
    password: '',
    httpPort: String(data.config.nvr.httpPort),
    rtspPort: String(data.config.nvr.rtspPort),
  };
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

export function ConfigurationPanel() {
  const configuration = useQuery({
    queryKey: ['configuration'],
    queryFn: fetchConfiguration,
    staleTime: 30_000,
    retry: 1,
  });
  const session = useSession();
  const [form, setForm] = useState<FormState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<'idle' | 'testing' | 'saving' | 'restarting'>('idle');

  useEffect(() => {
    if (configuration.data) setForm(formFrom(configuration.data));
  }, [configuration.data]);

  const update = (field: keyof FormState, value: string) => {
    setForm((current) => (current ? { ...current, [field]: value } : current));
  };

  if (configuration.isError) {
    return (
      <section className="panel empty-panel" role="alert">
        <h2>Configuration unavailable</h2>
        <p className="muted">The API did not return the stored configuration.</p>
        <button className="button" type="button" onClick={() => void configuration.refetch()}>
          Try again
        </button>
      </section>
    );
  }

  if (!form || !configuration.data) {
    return (
      <section className="panel empty-panel" aria-busy="true">
        <p className="muted">Loading configuration…</p>
      </section>
    );
  }

  const input = {
    host: form.host.trim(),
    user: form.user.trim(),
    password: form.password,
    httpPort: Number(form.httpPort),
    rtspPort: Number(form.rtspPort),
  };
  const portsValid =
    Number.isInteger(input.httpPort) &&
    input.httpPort > 0 &&
    input.httpPort <= 65535 &&
    Number.isInteger(input.rtspPort) &&
    input.rtspPort > 0 &&
    input.rtspPort <= 65535;
  const valid = Boolean(input.host && input.user && portsValid);
  const csrfToken = session.data?.csrfToken;
  const busy = phase !== 'idle';

  const apply = async (mode: 'test' | 'save') => {
    if (!csrfToken) {
      setError('Your session has expired. Sign in again.');
      return;
    }
    setError(null);
    setNotice(null);
    setPhase(mode === 'test' ? 'testing' : 'saving');
    try {
      if (mode === 'test') {
        await testConfiguration(input, csrfToken);
        setNotice('Connection succeeded.');
        setPhase('idle');
        return;
      }
      await saveConfiguration(input, csrfToken);
      setPhase('restarting');
      const ready = await waitForConfigured();
      if (!ready) {
        setError('The API did not come back in time. Reload this page to check the settings.');
        setPhase('idle');
        return;
      }
      window.location.assign('/login');
    } catch (caught) {
      setError(errorText(caught));
      setPhase('idle');
    }
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (valid && !busy) void apply('save');
  };

  const deployment = configuration.data.deployment;
  const updated = configuration.data.config.updatedAt
    ? new Date(configuration.data.config.updatedAt).toLocaleString()
    : 'Not recorded';

  return (
    <div className="config-stack">
      <form className="editor-panel" onSubmit={onSubmit}>
        <div className="panel-heading">
          <div>
            <h2>NVR connection</h2>
            <p className="muted small">
              Saved on the mapped volume at <code>{deployment.configPath}</code>. Changing these
              settings restarts the API and signs you out.
            </p>
          </div>
        </div>

        <div className="setup-grid">
          <label className="field">
            <span>NVR address</span>
            <input
              type="text"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              required
              value={form.host}
              onChange={(event) => update('host', event.target.value)}
              disabled={busy}
            />
          </label>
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
              autoComplete="new-password"
              value={form.password}
              placeholder="Leave blank to keep the saved password"
              onChange={(event) => update('password', event.target.value)}
              disabled={busy}
            />
          </label>
          <label className="field field-narrow">
            <span>HTTP port</span>
            <input
              type="number"
              min={1}
              max={65535}
              required
              value={form.httpPort}
              onChange={(event) => update('httpPort', event.target.value)}
              disabled={busy}
            />
          </label>
          <label className="field field-narrow">
            <span>RTSP port</span>
            <input
              type="number"
              min={1}
              max={65535}
              required
              value={form.rtspPort}
              onChange={(event) => update('rtspPort', event.target.value)}
              disabled={busy}
            />
          </label>
        </div>

        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : notice ? (
          <p className="form-status" role="status">
            {notice}
          </p>
        ) : null}

        <div className="setup-actions">
          <button
            className="button subtle"
            type="button"
            disabled={!valid || busy || !csrfToken}
            onClick={() => void apply('test')}
          >
            {phase === 'testing' ? 'Testing…' : 'Test connection'}
          </button>
          <button className="button primary" type="submit" disabled={!valid || busy || !csrfToken}>
            {phase === 'saving'
              ? 'Saving…'
              : phase === 'restarting'
                ? 'Restarting…'
                : 'Save changes'}
          </button>
        </div>
      </form>

      <section className="panel config-facts">
        <div className="panel-heading">
          <div>
            <h2>Deployment</h2>
            <p className="muted small">Read-only image settings. Last saved {updated}.</p>
          </div>
        </div>
        <dl className="config-list">
          <div>
            <dt>API port</dt>
            <dd>{deployment.apiPort}</dd>
          </div>
          <div>
            <dt>Media service</dt>
            <dd>{deployment.go2rtcUrl}</dd>
          </div>
          <div>
            <dt>Exports</dt>
            <dd>{deployment.exportDir}</dd>
          </div>
          <div>
            <dt>Audit log</dt>
            <dd>{deployment.auditLogPath}</dd>
          </div>
          <div>
            <dt>Runtime</dt>
            <dd>{deployment.nodeEnv}</dd>
          </div>
        </dl>
      </section>
    </div>
  );
}
