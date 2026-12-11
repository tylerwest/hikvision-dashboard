'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Freshness } from '@/components/shell/freshness';
import { LiveGrid } from '@/components/live/live-grid';
import { queryFreshness, useChannels, useHealth, useStreams } from '@/lib/query';
import { formatStorage, formatStorageDetailed } from '@/lib/system';
import type { HealthDocument } from '@/lib/types';

interface Toast {
  id: number;
  message: string;
  tone: 'error' | 'info';
}

export default function DashboardPage() {
  return (
    <Suspense fallback={null}>
      <DashboardPageInner />
    </Suspense>
  );
}

function DashboardPageInner() {
  const health = useHealth();
  const channels = useChannels();
  const streams = useStreams();
  const searchParams = useSearchParams();
  const focusValue = Number(searchParams.get('channel'));
  const initialFocusId = Number.isInteger(focusValue) && focusValue > 0 ? focusValue : null;
  const [toast, setToast] = useState<Toast | null>(null);

  const showToast = useCallback((message: string, tone: 'error' | 'info') => {
    setToast({ id: Date.now(), message, tone });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 6_000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const data = health.data;
  const online = data?.channels.filter((channel) => channel.online).length ?? 0;
  const total = data?.channels.length ?? 0;
  const loading = channels.isPending || streams.isPending;
  // A failed refresh while cached data exists must not replace the grid: an
  // NVR reboot briefly fails the channel read, and the existing tiles (or their
  // reconnect loop) keep working. Only a first load with no data is fatal.
  const failed = (channels.isError || streams.isError) && (!channels.data || !streams.data);

  // The device going down and coming back is a normal event on this NVR. Bump a
  // key on recovery so tiles that exhausted their reconnect budget attach again
  // without an operator click.
  const [recoveryKey, setRecoveryKey] = useState(0);
  const wasDegraded = useRef(false);
  useEffect(() => {
    if (!data) return;
    if (wasDegraded.current && !data.degraded) setRecoveryKey((value) => value + 1);
    wasDegraded.current = data.degraded;
  }, [data]);

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Live</h1>
          <p className="muted">Live video from the NVR. Click a tile to open it fullscreen.</p>
        </div>
      </div>

      <HealthStrip
        data={data}
        pending={health.isPending}
        online={online}
        total={total}
        freshness={queryFreshness(health, {
          timestamp: data?.checkedAt,
          pollMs: 30_000,
        })}
      />

      {failed ? (
        <section className="panel empty-panel" role="alert">
          <h2>Live channels unavailable</h2>
          <p className="muted">
            The dashboard API did not answer. Video will attach as soon as the API and media plane
            are reachable.
          </p>
          <button
            type="button"
            className="button"
            onClick={() => {
              void channels.refetch();
              void streams.refetch();
            }}
          >
            Try again
          </button>
        </section>
      ) : loading ? (
        <section className="panel live-loading" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p>Loading live channels…</p>
        </section>
      ) : channels.data && streams.data ? (
        <LiveGrid
          channels={channels.data}
          media={streams.data}
          initialFocusId={initialFocusId}
          recoveryKey={recoveryKey}
          onToast={showToast}
        />
      ) : null}

      {toast ? (
        <div className={`toast toast-${toast.tone}`} role="status" aria-live="polite">
          <span>{toast.message}</span>
          <button
            type="button"
            className="toast-dismiss"
            onClick={() => setToast(null)}
            aria-label="Dismiss notification"
          >
            Dismiss
          </button>
        </div>
      ) : null}
    </>
  );
}

function HealthStrip({
  data,
  pending,
  online,
  total,
  freshness,
}: {
  data: HealthDocument | undefined;
  pending: boolean;
  online: number;
  total: number;
  freshness: ReturnType<typeof queryFreshness>;
}) {
  const storageWarning = data?.storage ? !data.storage.ok : false;
  // A flapping device is the operator's problem to see, not to infer. Surface a
  // recent restart next to the firmware instead of only in a log.
  const restartDetail = recentRestart(data?.uptimeSeconds);
  const detail = [data?.device?.firmware ?? 'Firmware unavailable', restartDetail]
    .filter(Boolean)
    .join(' · ');

  return (
    <section className="health-strip" aria-label="Device health">
      <div className="health-item">
        <span className="stat-label">Device</span>
        <span className="health-value">
          {data?.device?.model ?? (pending ? 'Loading…' : 'Unknown')}
        </span>
        <span className="health-detail">{detail}</span>
      </div>
      <div className={`health-item${storageWarning ? ' health-warning' : ''}`}>
        <span className="stat-label">Storage</span>
        <span className="health-value">
          {data?.storage ? `${formatStorage(data.storage.usedMb)} used` : 'Unavailable'}
        </span>
        <span className="health-detail">
          {data?.storage
            ? `of ${formatStorageDetailed(data.storage.capacityMb)} · ${data.storage.status}`
            : 'No disk reported'}
        </span>
      </div>
      <div className="health-item">
        <span className="stat-label">Memory</span>
        <span className="health-value">
          {data?.memoryAvailableMb != null
            ? `${Math.round(data.memoryAvailableMb)} MB free`
            : 'Unavailable'}
        </span>
        <span className="health-detail">
          {data?.memoryAvailableMb != null ? 'Available on device' : 'No memory report'}
        </span>
      </div>
      <div className="health-item">
        <span className="stat-label">Channels</span>
        <span className="health-value">
          {online} / {total || '—'} online
        </span>
        <span className="health-detail">{total > 0 ? `${total} configured` : 'No channels'}</span>
      </div>
      <div
        className={`health-item${data?.media && !data.media.reachable ? ' health-warning' : ''}`}
      >
        <span className="stat-label">Media</span>
        <span className="health-value">
          {data?.media ? (data.media.reachable ? 'Online' : 'Offline') : 'Unknown'}
        </span>
        <span className="health-detail">
          {data?.media
            ? data.media.reachable
              ? 'Live and playback ready'
              : 'Media service offline'
            : 'No media report'}
        </span>
      </div>
      <div className="health-item health-freshness">
        <Freshness freshness={freshness} />
      </div>
    </section>
  );
}

/** "restarted 3 min ago" while the device is freshly booted, else nothing. */
function recentRestart(uptimeSeconds: number | null | undefined): string | null {
  if (uptimeSeconds == null || uptimeSeconds < 0 || uptimeSeconds >= 15 * 60) return null;
  if (uptimeSeconds < 120) return `restarted ${Math.max(1, Math.round(uptimeSeconds))} s ago`;
  return `restarted ${Math.round(uptimeSeconds / 60)} min ago`;
}
