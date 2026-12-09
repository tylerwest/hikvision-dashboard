'use client';

import { Freshness } from '@/components/shell/freshness';
import { DeveloperSettings } from '@/components/system/developer-settings';
import { DeviceCard } from '@/components/system/device-card';
import { StatCard } from '@/components/system/stat-card';
import { WarningBanner } from '@/components/system/warning-banner';
import { useSystemInfo, useWarnings } from '@/hooks/use-system';
import { queryFreshness, useHealth } from '@/lib/query';
import { formatFreeSpace, formatUptime } from '@/lib/system';

export default function SystemPage() {
  const health = useHealth();
  const info = useSystemInfo();
  const warnings = useWarnings();
  const data = info.data;
  const online = health.data?.channels.filter((channel) => channel.online).length ?? 0;
  const freshness = queryFreshness(info, { pollMs: 30_000 });

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>System</h1>
        </div>
      </div>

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
          </div>
        </>
      )}

      <DeveloperSettings />
    </>
  );
}
