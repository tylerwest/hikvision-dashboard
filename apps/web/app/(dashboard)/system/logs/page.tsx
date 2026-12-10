'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { useDeviceLogs } from '@/hooks/use-logs';
import {
  LOG_EXPORT_MAX,
  LOG_MAJOR_OPTIONS,
  LOG_PAGE_SIZE,
  logExportUrl,
  logTimeLabel,
  localWallClock,
  majorLabel,
  minorLabel,
  shiftWallClock,
  startOfDay,
  wallClockFromDeviceTime,
  type DeviceLogFilters,
} from '@/lib/logs';
import { useHealth } from '@/lib/query';

export default function DeviceLogPage() {
  const health = useHealth();
  const [filters, setFilters] = useState<DeviceLogFilters | null>(null);
  const [draft, setDraft] = useState<DeviceLogFilters | null>(null);
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [knownMinors, setKnownMinors] = useState<Record<string, string[]>>({});

  // The device stamps logs with its own wall clock, so the first range starts
  // from the device time rather than this browser's (the clock can be wrong).
  useEffect(() => {
    if (draft || filters) return;
    if (health.isPending && !health.isError) return;
    const deviceNow = wallClockFromDeviceTime(health.data?.clock?.deviceTime);
    const end = deviceNow ?? localWallClock();
    // Start on the last hour: the log is a troubleshooting tool, so the newest
    // entries should be on screen without paging from midnight.
    const next: DeviceLogFilters = {
      major: '',
      minor: '',
      start: shiftWallClock(end, -60 * 60_000),
      end,
    };
    setDraft(next);
    setFilters(next);
  }, [draft, filters, health.data, health.isError, health.isPending]);

  const logs = useDeviceLogs(filters, offset, revision);

  // A major type's minor types come from the entries the device returned.
  useEffect(() => {
    const data = logs.data;
    const key = filters?.major;
    if (!data || !key) return;
    setKnownMinors((previous) => {
      const current = previous[key] ?? [];
      const merged = [
        ...new Set([...current, ...data.items.map((item) => item.minor).filter(Boolean)]),
      ].sort();
      if (merged.length === current.length) return previous;
      return { ...previous, [key]: merged };
    });
  }, [logs.data, filters?.major]);

  if (!draft || !filters) {
    return (
      <>
        <div className="page-heading">
          <div>
            <h1>Device log</h1>
            <p className="muted">Recorded by the NVR. Times are the device clock.</p>
          </div>
          <Link className="button subtle" href="/system">
            Back to system
          </Link>
        </div>
        <section className="panel live-loading" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p>Reading the device clock…</p>
        </section>
      </>
    );
  }

  const minorOptions = draft.minor
    ? [...new Set([...(knownMinors[draft.major] ?? []), draft.minor])].sort()
    : (knownMinors[draft.major] ?? []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setOffset(0);
    setRevision((current) => current + 1);
    setFilters(draft);
  };

  const update = (patch: Partial<DeviceLogFilters>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  };

  // Presets answer "what just happened" without typing two timestamps. They
  // search immediately, using the device clock so a wrong clock stays honest.
  const applyRange = (minutes: number | null) => {
    if (!draft) return;
    const end = wallClockFromDeviceTime(health.data?.clock?.deviceTime) ?? localWallClock();
    const start = minutes === null ? startOfDay(end) : shiftWallClock(end, -minutes * 60_000);
    const next = { ...draft, start, end };
    setDraft(next);
    setFilters(next);
    setOffset(0);
    setRevision((current) => current + 1);
  };

  // The API echoes the offset it served; label the rows that are on screen, not
  // the page the user just asked for.
  const page = Math.floor((logs.data?.offset ?? offset) / LOG_PAGE_SIZE) + 1;
  const items = logs.data?.items ?? [];

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Device log</h1>
          <p className="muted">Recorded by the NVR. Times are the device clock.</p>
        </div>
        <Link className="button subtle" href="/system">
          Back to system
        </Link>
      </div>

      <section className="panel">
        <form className="editor-panel" onSubmit={submit}>
          <div className="editor-row">
            <label className="field inline-field">
              <span>Major type</span>
              <select
                value={draft.major}
                onChange={(event) => update({ major: event.target.value, minor: '' })}
              >
                {LOG_MAJOR_OPTIONS.map((option) => (
                  <option key={option.token || 'all'} value={option.token}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field inline-field">
              <span>Minor type</span>
              <select
                value={draft.minor}
                disabled={!draft.major}
                onChange={(event) => update({ minor: event.target.value })}
              >
                <option value="">{draft.major ? 'All minor types' : 'Choose a major type'}</option>
                {minorOptions.map((token) => (
                  <option key={token} value={token}>
                    {minorLabel(token)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field inline-field">
              <span>Start time</span>
              <input
                type="datetime-local"
                step="1"
                value={draft.start}
                onChange={(event) => update({ start: event.target.value })}
                required
              />
            </label>
            <label className="field inline-field">
              <span>End time</span>
              <input
                type="datetime-local"
                step="1"
                value={draft.end}
                onChange={(event) => update({ end: event.target.value })}
                required
              />
            </label>
          </div>
          <div className="editor-row">
            <button className="button subtle" type="button" onClick={() => applyRange(60)}>
              Last hour
            </button>
            <button className="button subtle" type="button" onClick={() => applyRange(24 * 60)}>
              Last 24 hours
            </button>
            <button className="button subtle" type="button" onClick={() => applyRange(null)}>
              Today
            </button>
          </div>
          <div className="editor-row">
            <button className="button" type="submit">
              Search
            </button>
            <a
              className="button subtle"
              href={logExportUrl(filters)}
              download
              title={`Exports up to ${LOG_EXPORT_MAX.toLocaleString()} entries as CSV`}
            >
              Export CSV
            </a>
          </div>
        </form>
      </section>

      {logs.isError ? (
        <section className="panel empty-panel" role="alert">
          <h2>Log unavailable</h2>
          <p className="muted">The device did not answer the log search.</p>
          <button className="button" type="button" onClick={() => void logs.refetch()}>
            Try again
          </button>
        </section>
      ) : logs.isPending ? (
        <section className="panel live-loading" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p>Reading the log…</p>
        </section>
      ) : items.length === 0 ? (
        <section className="panel empty-panel">
          <h2>No entries</h2>
          <p className="muted">The device recorded nothing for this range and filter.</p>
        </section>
      ) : (
        <>
          <section className="panel">
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Major type</th>
                    <th scope="col">Minor type</th>
                    <th scope="col">Channel</th>
                    <th scope="col">User</th>
                    <th scope="col">IP address</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item, index) => (
                    <tr key={`${item.time}-${item.major}-${item.minor}-${index}`}>
                      <td>{logTimeLabel(item.time)}</td>
                      <td>
                        <span
                          className={`pill audit-result ${item.major === 'Exception' ? 'audit-failure' : ''}`}
                        >
                          {majorLabel(item.major)}
                        </span>
                      </td>
                      <td>{minorLabel(item.minor)}</td>
                      <td>{item.channel ?? '—'}</td>
                      <td>{item.userName ?? '—'}</td>
                      <td>{item.ipAddress ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <div className="audit-pager">
            <span className="muted small">
              Page {page}
              {logs.isFetching ? ' · reading…' : ''}
            </span>
            <div className="editor-row">
              <button
                className="button subtle"
                type="button"
                onClick={() => setOffset((current) => Math.max(0, current - LOG_PAGE_SIZE))}
                disabled={offset === 0 || logs.isFetching}
              >
                Previous
              </button>
              <button
                className="button subtle"
                type="button"
                onClick={() => setOffset((current) => current + LOG_PAGE_SIZE)}
                disabled={!logs.data?.hasMore || logs.isFetching}
              >
                Next
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
