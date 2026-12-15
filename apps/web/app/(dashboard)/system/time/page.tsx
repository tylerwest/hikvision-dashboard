'use client';

import Link from 'next/link';
import { NtpPanel } from '@/components/editors/ntp-panel';
import { TimezonePanel } from '@/components/editors/timezone-panel';
import { Freshness } from '@/components/shell/freshness';
import { StatCard } from '@/components/system/stat-card';
import { WarningBanner } from '@/components/system/warning-banner';
import { useSystemTime, useTimezones, useWarnings } from '@/hooks/use-system';
import { useCanWrite } from '@/hooks/use-writes';
import { queryFreshness } from '@/lib/query';
import { STATUS_MS } from '@/lib/refresh';
import { formatDeviceLocal } from '@/lib/system';

export default function SystemTimePage() {
  const time = useSystemTime();
  const timezones = useTimezones();
  const warnings = useWarnings();
  const canWrite = useCanWrite();
  const data = time.data;
  const freshness = queryFreshness(time, { pollMs: STATUS_MS });
  const deviceLocal = formatDeviceLocal(data?.localTime);
  const offsetAt = deviceLocal.lastIndexOf(' (');
  const deviceTimeValue =
    offsetAt > 0 ? (
      <>
        {deviceLocal.slice(0, offsetAt)}
        <span className="nowrap">{deviceLocal.slice(offsetAt)}</span>
      </>
    ) : (
      deviceLocal
    );

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Time</h1>
        </div>
        <Link className="button subtle" href="/system">
          Back to system
        </Link>
      </div>

      <WarningBanner
        data={warnings.data}
        pending={warnings.isPending}
        error={warnings.isError}
        onRetry={() => void warnings.refetch()}
      />

      <Freshness freshness={freshness} />

      {time.isError ? (
        <section className="panel empty-panel" role="alert">
          <h2>Device time unavailable</h2>
          <p className="muted">The NVR did not report its clock.</p>
          <button className="button" type="button" onClick={() => void time.refetch()}>
            Try again
          </button>
        </section>
      ) : (
        <>
          <div className="stat-grid">
            <StatCard
              label="Device time"
              value={deviceTimeValue}
              detail="Device wall-clock with its UTC offset"
              tone={data?.ok ? 'ok' : 'warning'}
              wrap
            />
            <StatCard
              label="Time mode"
              value={data?.timeMode ?? 'Unknown'}
              detail={data?.timeZone ?? 'Time zone unknown'}
            />
            <StatCard
              label="NTP server"
              value={data?.ntpServers?.[0]?.hostName ?? 'Not configured'}
              detail={
                data?.ntpServers?.[0]?.portNo
                  ? `Port ${data.ntpServers[0].portNo}`
                  : data?.recommendedNtp
                    ? `Suggested: ${data.recommendedNtp.hostName}`
                    : 'No server saved on the device'
              }
              tone={data?.ntpConfigured ? 'ok' : 'warning'}
            />
          </div>

          {canWrite ? <TimezonePanel time={data} presets={timezones.data} /> : null}
          {canWrite ? <NtpPanel time={data} /> : null}
        </>
      )}
    </>
  );
}
