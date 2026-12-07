'use client';

import { useState } from 'react';
import { useNtpCheck, useNtpWrite } from '@/hooks/use-writes';
import type { SystemTime } from '@/lib/system';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'The request failed.';
}

/**
 * NTP configuration. Saving the server also switches the device to NTP mode,
 * so the clock is maintained without manual writes.
 */
export function NtpPanel({ time }: { time?: SystemTime }) {
  const configured = time?.ntpServers?.[0];
  const recommended = time?.recommendedNtp;
  const initialHost = configured?.hostName ?? recommended?.hostName ?? 'pool.ntp.org';
  const initialPort = String(configured?.portNo ?? recommended?.portNo ?? 123);

  const [host, setHost] = useState(initialHost);
  const [port, setPort] = useState(initialPort);
  const save = useNtpWrite();
  const check = useNtpCheck();

  const portNo = Number(port);
  const input = { hostName: host.trim(), portNo };
  const inputValid = Boolean(host.trim()) && Number.isInteger(portNo) && portNo > 0;

  return (
    <form
      className="editor-panel"
      onSubmit={(event) => {
        event.preventDefault();
        if (inputValid) save.mutate(input);
      }}
    >
      <div className="panel-heading">
        <div>
          <h2>NTP server</h2>
          <p className="muted small">
            A reachable NTP server keeps recording timestamps correct without manual clock writes.
            The device currently reports{' '}
            <strong>{time?.ntpConfigured ? 'a configured server' : 'no configured server'}</strong>
            {configured?.hostName ? ` (${configured.hostName}:${configured.portNo ?? 123})` : ''}.
          </p>
        </div>
      </div>

      <div className="editor-row">
        <label className="field inline-field">
          <span>NTP server</span>
          <input
            type="text"
            value={host}
            placeholder="pool.ntp.org"
            autoComplete="off"
            onChange={(event) => setHost(event.target.value)}
          />
        </label>
        <label className="field inline-field field-narrow">
          <span>Port</span>
          <input
            type="number"
            min={1}
            max={65535}
            value={port}
            onChange={(event) => setPort(event.target.value)}
          />
        </label>
        <button className="button subtle" type="submit" disabled={!inputValid || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save NTP server'}
        </button>
        <button
          className="button subtle"
          type="button"
          disabled={!inputValid || check.isPending}
          onClick={() => check.mutate(input)}
        >
          {check.isPending ? 'Testing…' : 'Test NTP server'}
        </button>
      </div>

      {save.isError ? (
        <p className="form-error" role="alert">
          {errorText(save.error)}
        </p>
      ) : save.isSuccess ? (
        <p className="form-status">NTP server saved and the device switched to NTP mode.</p>
      ) : null}

      {check.data ? (
        <p className="form-status">
          NTP server responded at {new Date(check.data.serverTime).toISOString()} (stratum{' '}
          {check.data.stratum}, offset {check.data.offsetMs} ms from this server).
        </p>
      ) : check.isError ? (
        <p className="form-error" role="alert">
          {errorText(check.error)}
        </p>
      ) : null}
    </form>
  );
}
