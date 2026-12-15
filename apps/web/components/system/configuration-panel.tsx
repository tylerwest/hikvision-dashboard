'use client';

import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useSession } from '@/lib/query';
import { SLOW_MS } from '@/lib/refresh';
import { ApiError, apiFetch } from '@/lib/api';
import type { HealthDocument } from '@/lib/types';
import {
  fetchConfiguration,
  rebootDevice,
  saveBandwidth,
  saveConfiguration,
  saveThumbnailRetention,
  testConfiguration,
  type ConfigurationDocument,
} from '@/lib/config';
import { waitForConfigured } from '@/lib/setup';
import { formatThroughput } from '@/lib/system';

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
    staleTime: SLOW_MS,
    retry: 1,
  });
  const session = useSession();
  const [form, setForm] = useState<FormState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<'idle' | 'testing' | 'saving' | 'restarting'>('idle');
  const [retention, setRetention] = useState('1');
  const [confirmRetention, setConfirmRetention] = useState(false);
  const [retentionNotice, setRetentionNotice] = useState<string | null>(null);
  const [retentionError, setRetentionError] = useState<string | null>(null);
  const [retentionBusy, setRetentionBusy] = useState(false);
  const [bandwidthMax, setBandwidthMax] = useState('18');
  const [backgroundPercent, setBackgroundPercent] = useState('70');
  const [bandwidthNotice, setBandwidthNotice] = useState<string | null>(null);
  const [bandwidthError, setBandwidthError] = useState<string | null>(null);
  const [bandwidthBusy, setBandwidthBusy] = useState(false);
  const [confirmReboot, setConfirmReboot] = useState(false);
  const [rebootNotice, setRebootNotice] = useState<string | null>(null);
  const [rebootError, setRebootError] = useState<string | null>(null);
  const [rebootBusy, setRebootBusy] = useState(false);
  const rebootTriggerRef = useRef<HTMLButtonElement | null>(null);
  const rebootConfirmRef = useRef<HTMLButtonElement | null>(null);
  const rebootBusyRef = useRef(false);
  rebootBusyRef.current = rebootBusy;
  const prevConfirmRebootRef = useRef(false);
  const rebootPollTimerRef = useRef<number | undefined>(undefined);
  const rebootAttemptRef = useRef(0);

  // Reboot confirm: focus the confirm button on open, Escape cancels, and
  // closing returns focus to the trigger that opened it.
  useEffect(() => {
    const wasOpen = prevConfirmRebootRef.current;
    prevConfirmRebootRef.current = confirmReboot;
    if (confirmReboot) {
      rebootConfirmRef.current?.focus();
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape' && !rebootBusyRef.current) setConfirmReboot(false);
      };
      document.addEventListener('keydown', onKeyDown);
      return () => document.removeEventListener('keydown', onKeyDown);
    }
    if (wasOpen) rebootTriggerRef.current?.focus();
  }, [confirmReboot]);

  // Stop waiting for the device when this panel goes away.
  useEffect(() => {
    return () => {
      rebootAttemptRef.current += 1;
      if (rebootPollTimerRef.current !== undefined) {
        window.clearInterval(rebootPollTimerRef.current);
        rebootPollTimerRef.current = undefined;
      }
    };
  }, []);

  useEffect(() => {
    if (configuration.data) {
      setForm(formFrom(configuration.data));
      setRetention(String(configuration.data.config.thumbnails.retentionDays));
      setBandwidthMax(String(configuration.data.config.bandwidth?.maxMbPerSecond ?? 18));
      setBackgroundPercent(String(configuration.data.config.bandwidth?.backgroundPercent ?? 70));
    }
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

  const retentionDays = Number(retention);
  const retentionValid =
    Number.isInteger(retentionDays) && retentionDays >= 1 && retentionDays <= 30;

  const stepRetention = (delta: number) => {
    const next = Math.min(30, Math.max(1, (retentionValid ? retentionDays : 1) + delta));
    setRetention(String(next));
    setConfirmRetention(false);
    setRetentionNotice(null);
  };

  const saveRetention = async () => {
    if (!csrfToken) {
      setRetentionError('Your session has expired. Sign in again.');
      return;
    }
    setRetentionBusy(true);
    setRetentionError(null);
    setRetentionNotice(null);
    try {
      const saved = await saveThumbnailRetention(retentionDays, csrfToken);
      setRetention(String(saved.retentionDays));
      setConfirmRetention(false);
      setRetentionNotice(
        `Saved. Previews older than ${saved.retentionDays} day${
          saved.retentionDays === 1 ? '' : 's'
        } are deleted.`,
      );
      await configuration.refetch();
    } catch (caught) {
      setRetentionError(errorText(caught));
    } finally {
      setRetentionBusy(false);
    }
  };

  const bandwidthMaxValue = Number(bandwidthMax);
  const backgroundPercentValue = Number(backgroundPercent);
  const bandwidthValid =
    Number.isFinite(bandwidthMaxValue) &&
    bandwidthMaxValue >= 1 &&
    bandwidthMaxValue <= 100 &&
    Number.isInteger(bandwidthMaxValue * 2) &&
    Number.isInteger(backgroundPercentValue) &&
    backgroundPercentValue >= 1 &&
    backgroundPercentValue <= 100;
  const bandwidthValidationError =
    'Enter a total between 1 and 100 MB/s in half steps and previews between 1% and 100%.';
  const previewMbPerSecond = (bandwidthMaxValue * backgroundPercentValue) / 100;
  const previewHint = bandwidthValid
    ? `Previews use up to ${formatThroughput(previewMbPerSecond * 1_000_000)}.`
    : null;

  const saveBandwidthSettings = async () => {
    if (!csrfToken) {
      setBandwidthError('Your session has expired. Sign in again.');
      return;
    }
    if (!bandwidthValid) {
      setBandwidthError(bandwidthValidationError);
      return;
    }
    setBandwidthBusy(true);
    setBandwidthError(null);
    setBandwidthNotice(null);
    try {
      const saved = await saveBandwidth(bandwidthMaxValue, backgroundPercentValue, csrfToken);
      setBandwidthMax(String(saved.maxMbPerSecond));
      setBackgroundPercent(String(saved.backgroundPercent));
      setBandwidthNotice(
        `Saved. Previews use up to ${formatThroughput(
          (saved.maxMbPerSecond * saved.backgroundPercent * 1_000_000) / 100,
        )}.`,
      );
      await configuration.refetch();
    } catch (caught) {
      setBandwidthError(errorText(caught));
    } finally {
      setBandwidthBusy(false);
    }
  };

  const stopRebootPoll = () => {
    if (rebootPollTimerRef.current !== undefined) {
      window.clearInterval(rebootPollTimerRef.current);
      rebootPollTimerRef.current = undefined;
    }
  };

  // Unconfirmed restart: the request landed but the acknowledgement was
  // lost. Poll health every 5 s for up to 3 minutes until the device is
  // back, then settle to a neutral state.
  const startRebootPoll = (attempt: number) => {
    stopRebootPoll();
    const deadline = Date.now() + 3 * 60_000;
    rebootPollTimerRef.current = window.setInterval(() => {
      void (async () => {
        if (attempt !== rebootAttemptRef.current) return;
        const health = await apiFetch<HealthDocument>('/api/health').catch(() => null);
        const back = Boolean(health && health.device !== null && !health.degraded);
        if (attempt !== rebootAttemptRef.current) return;
        if (back) {
          stopRebootPoll();
          setRebootNotice('Device is back.');
          return;
        }
        if (Date.now() >= deadline) {
          stopRebootPoll();
          setRebootNotice('The device has not come back yet.');
        }
      })();
    }, 5_000);
  };

  const restartDevice = async () => {
    if (!csrfToken) {
      setRebootError('Your session has expired. Sign in again.');
      return;
    }
    const attempt = ++rebootAttemptRef.current;
    stopRebootPoll();
    setRebootBusy(true);
    setRebootError(null);
    setRebootNotice(null);
    try {
      const result = await rebootDevice(csrfToken);
      if (attempt !== rebootAttemptRef.current) return;
      setConfirmReboot(false);
      if (result.confirmed === false) {
        setRebootNotice('Restart requested — waiting for the device to come back.');
        startRebootPoll(attempt);
      } else {
        setRebootNotice('Device is restarting.');
      }
    } catch (caught) {
      if (attempt !== rebootAttemptRef.current) return;
      // Failure keeps the confirmation open so the operator can retry.
      setRebootError(errorText(caught));
    } finally {
      if (attempt === rebootAttemptRef.current) setRebootBusy(false);
    }
  };

  const deployment = configuration.data.deployment;
  const updated = configuration.data.config.updatedAt
    ? new Date(configuration.data.config.updatedAt).toLocaleString()
    : 'Not recorded';

  return (
    <div className="config-stack">
      <form className="editor-panel config-connection" onSubmit={onSubmit}>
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

      <section className="panel" aria-labelledby="previews-settings">
        <div className="panel-heading">
          <div>
            <h2 id="previews-settings">Timeline previews</h2>
            <p className="muted small">
              How long preview images are kept. The scheduler deletes older ones.
            </p>
          </div>
        </div>

        <div className="field">
          <span id="retention-label">Keep previews for</span>
          <div className="stepper" role="group" aria-labelledby="retention-label">
            <button
              className="button subtle"
              type="button"
              aria-label="One day less"
              onClick={() => stepRetention(-1)}
              disabled={retentionBusy || (retentionValid && retentionDays <= 1)}
            >
              −
            </button>
            <input
              type="number"
              min={1}
              max={30}
              step={1}
              inputMode="numeric"
              aria-label="Retention days"
              value={retention}
              onChange={(event) => {
                setRetention(event.target.value);
                setConfirmRetention(false);
                setRetentionNotice(null);
              }}
              disabled={retentionBusy}
            />
            <button
              className="button subtle"
              type="button"
              aria-label="One day more"
              onClick={() => stepRetention(1)}
              disabled={retentionBusy || (retentionValid && retentionDays >= 30)}
            >
              +
            </button>
            <span className="muted small">days</span>
          </div>
        </div>

        {retentionError ? (
          <p className="form-error" role="alert">
            {retentionError}
          </p>
        ) : retentionNotice ? (
          <p className="form-status" role="status">
            {retentionNotice}
          </p>
        ) : null}

        {confirmRetention ? (
          <div className="confirm-panel" role="alertdialog" aria-labelledby="retention-warning">
            <p id="retention-warning" className="small">
              Saving deletes previews older than {retentionDays} day
              {retentionDays === 1 ? '' : 's'} from the disk. They are not recovered; only new
              recordings get previews again.
            </p>
            <div className="setup-actions">
              <button
                className="button subtle"
                type="button"
                onClick={() => setConfirmRetention(false)}
                disabled={retentionBusy}
              >
                Cancel
              </button>
              <button
                className="button primary"
                type="button"
                onClick={() => void saveRetention()}
                disabled={retentionBusy}
              >
                {retentionBusy ? 'Saving…' : 'Delete old previews and save'}
              </button>
            </div>
          </div>
        ) : (
          <div className="setup-actions">
            <button
              className="button primary"
              type="button"
              disabled={!retentionValid || retentionBusy || !csrfToken}
              onClick={() => setConfirmRetention(true)}
            >
              Save retention
            </button>
          </div>
        )}
      </section>

      <section className="panel" aria-labelledby="bandwidth-settings">
        <div className="panel-heading">
          <div>
            <h2 id="bandwidth-settings">Bandwidth</h2>
            <p className="muted small">
              Preview downloads run in the background. Cap them so live view and playback keep
              headroom.
            </p>
          </div>
        </div>

        <div className="setup-grid">
          <label className="field field-narrow">
            <span>Total from NVR (MB/s)</span>
            <input
              type="number"
              min={1}
              max={100}
              step={0.5}
              inputMode="decimal"
              value={bandwidthMax}
              onChange={(event) => {
                setBandwidthMax(event.target.value);
                setBandwidthError(null);
                setBandwidthNotice(null);
              }}
              disabled={bandwidthBusy}
            />
          </label>
          <label className="field field-narrow">
            <span>Background previews (%)</span>
            <input
              type="number"
              min={1}
              max={100}
              step={1}
              inputMode="numeric"
              value={backgroundPercent}
              onChange={(event) => {
                setBackgroundPercent(event.target.value);
                setBandwidthError(null);
                setBandwidthNotice(null);
              }}
              disabled={bandwidthBusy}
            />
          </label>
        </div>

        {previewHint ? <p className="muted small">{previewHint}</p> : null}

        {bandwidthError ? (
          <p className="form-error" role="alert">
            {bandwidthError}
          </p>
        ) : bandwidthNotice ? (
          <p className="form-status" role="status">
            {bandwidthNotice}
          </p>
        ) : !bandwidthValid ? (
          <p className="form-error" role="alert">
            {bandwidthValidationError}
          </p>
        ) : null}

        <div className="setup-actions">
          <button
            className="button primary"
            type="button"
            disabled={!bandwidthValid || bandwidthBusy || !csrfToken}
            onClick={() => void saveBandwidthSettings()}
          >
            {bandwidthBusy ? 'Saving…' : 'Save bandwidth'}
          </button>
        </div>
      </section>

      <section className="panel danger-panel config-device" aria-labelledby="device-settings">
        <div className="panel-heading">
          <div>
            <h2 id="device-settings">Device</h2>
            <p className="muted small">Power actions for the NVR.</p>
          </div>
        </div>

        {rebootError ? (
          <p className="form-error" role="alert">
            {rebootError}
          </p>
        ) : rebootNotice ? (
          <p className="form-status" role="status">
            {rebootNotice}
          </p>
        ) : null}

        {confirmReboot ? (
          <div className="confirm-panel" role="alertdialog" aria-labelledby="reboot-warning">
            <p id="reboot-warning" className="small">
              Restart the device now?
            </p>
            <div className="setup-actions">
              <button
                className="button subtle"
                type="button"
                onClick={() => setConfirmReboot(false)}
                disabled={rebootBusy}
              >
                Cancel
              </button>
              <button
                ref={rebootConfirmRef}
                className="button danger"
                type="button"
                onClick={() => void restartDevice()}
                disabled={rebootBusy}
              >
                {rebootBusy ? 'Restarting…' : 'Restart device now'}
              </button>
            </div>
          </div>
        ) : (
          <>
            <p className="form-warning small">
              Restarting stops recording, live view, and playback until the device is back.
            </p>
            <div className="setup-actions">
              <button
                ref={rebootTriggerRef}
                className="button danger"
                type="button"
                disabled={rebootBusy || !csrfToken}
                onClick={() => setConfirmReboot(true)}
              >
                Restart device
              </button>
            </div>
          </>
        )}
      </section>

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
