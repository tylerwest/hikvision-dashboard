'use client';

import { useState } from 'react';
import { Freshness } from '@/components/shell/freshness';
import { DeviceCard } from '@/components/system/device-card';
import { StatCard } from '@/components/system/stat-card';
import { WarningBanner } from '@/components/system/warning-banner';
import { useSystemInfo, useWarnings } from '@/hooks/use-system';
import { apiFetch } from '@/lib/api';
import { queryFreshness, useHealth, useSession } from '@/lib/query';
import { formatFreeSpace, formatThroughput, formatUptime } from '@/lib/system';

export default function SystemPage() {
  const session = useSession();
  const health = useHealth();
  const info = useSystemInfo();
  const warnings = useWarnings();
  const data = info.data;
  const online = health.data?.channels.filter((channel) => channel.online).length ?? 0;
  const freshness = queryFreshness(info, { pollMs: 30_000 });
  const [diagnosticsBusy, setDiagnosticsBusy] = useState(false);
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null);

  async function downloadDiagnostics() {
    setDiagnosticsBusy(true);
    setDiagnosticsError(null);
    try {
      const csrfToken = session.data?.csrfToken;
      const diagnostics = await apiFetch<unknown>('/api/system/diagnostics', {
        method: 'POST',
        body: JSON.stringify({ deviceLogs: true }),
        ...(csrfToken ? { csrfToken } : {}),
      });
      const blob = new Blob([JSON.stringify(diagnostics, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `diagnostics-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch {
      setDiagnosticsError('Diagnostics download failed. Try again.');
    } finally {
      setDiagnosticsBusy(false);
    }
  }

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>System</h1>
        </div>
        <button
          className="button subtle"
          type="button"
          disabled={diagnosticsBusy}
          onClick={() => void downloadDiagnostics()}
        >
          {diagnosticsBusy ? 'Preparing…' : 'Download diagnostics'}
        </button>
      </div>
      {diagnosticsError ? (
        <p className="muted" role="alert">
          {diagnosticsError}
        </p>
      ) : null}

      <WarningBanner
        warnings={warnings.data}
        pending={warnings.isPending}
        error={warnings.isError}
      />

      <Freshness freshness={freshness} />

      {info.isError ? (
        <section className="panel empty-panel" role="alert">
          <h2>System information unavailable</h2>
          <p className="muted">
            The NVR did not answer. The shell stays usable and the page will retry when the device
            is reachable.
          </p>
          <button className="button" type="button" onClick={() => void info.refetch()}>
            Try again
          </button>
        </section>
      ) : (
        <>
          <DeviceCard info={data} />

          <div className="stat-grid">
            <StatCard
              label="CPU"
              value={data?.cpu?.utilization != null ? `${data.cpu.utilization}%` : 'Unknown'}
              detail={data?.cpu?.description ?? 'No CPU report'}
              tone={data?.cpu?.utilization != null && data.cpu.utilization >= 80 ? 'warning' : 'ok'}
            />
            <StatCard
              label="Memory available"
              value={
                data?.memory?.availableMb != null
                  ? `${data.memory.availableMb.toFixed(1)} MB`
                  : 'Unknown'
              }
              detail={
                data?.memory?.usageMb != null
                  ? `${data.memory.usageMb.toFixed(1)} MB in use`
                  : 'No memory report'
              }
              tone={
                data?.memory?.availableMb != null && data.memory.availableMb < 32 ? 'warning' : 'ok'
              }
            />
            <StatCard
              label="Uptime"
              value={formatUptime(data?.uptimeSeconds)}
              detail={data?.deviceName ?? 'Device reported by ISAPI'}
            />
            <StatCard
              label="Channels"
              value={`${online} / ${health.data?.channels.length ?? '—'} online`}
              detail={formatFreeSpace(health.data?.storage?.freeMb)}
              tone={online === 0 ? 'warning' : 'ok'}
            />
            <StatCard
              label="Download from NVR"
              value={formatThroughput(health.data?.networkRxBytesPerSecond)}
              detail={
                health.data?.networkRxBytesPerSecond != null
                  ? 'Everything received by this container'
                  : 'Unavailable'
              }
            />
          </div>
        </>
      )}
    </>
  );
}
