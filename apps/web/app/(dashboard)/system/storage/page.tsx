'use client';

import Link from 'next/link';
import { Freshness } from '@/components/shell/freshness';
import { StatCard } from '@/components/system/stat-card';
import { WarningBanner } from '@/components/system/warning-banner';
import { useSystemStorage, useWarnings } from '@/hooks/use-system';
import { queryFreshness } from '@/lib/query';
import { SLOW_MS } from '@/lib/refresh';
import { formatStorageDetailed } from '@/lib/system';
import type { SystemHdd } from '@/lib/system';

export default function SystemStoragePage() {
  const storage = useSystemStorage();
  const warnings = useWarnings();
  const data = storage.data;
  const freshness = queryFreshness(storage, { pollMs: SLOW_MS });

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Storage</h1>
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

      {storage.isError ? (
        <section className="panel empty-panel" role="alert">
          <h2>Storage information unavailable</h2>
          <p className="muted">The NVR did not report its disk list.</p>
          <button className="button" type="button" onClick={() => void storage.refetch()}>
            Try again
          </button>
        </section>
      ) : (
        <>
          <div className="stat-grid">
            <StatCard
              label="Total capacity"
              value={formatStorageDetailed(data?.capacityMb)}
              detail={`${data?.hdd.length ?? 0} disk(s) reported`}
            />
            <StatCard
              label="Used"
              value={formatStorageDetailed(data?.usedMb)}
              detail={
                data?.rolling
                  ? 'Old recordings are overwritten automatically when the disk fills'
                  : data?.freeKnown
                    ? 'Capacity minus reported free space'
                    : 'Capacity minus the reported 0 MB free space'
              }
              tone={data?.rolling || data?.freeKnown ? 'neutral' : 'warning'}
            />
            <StatCard
              label="Free space"
              value={formatStorageDetailed(data?.freeMb)}
              detail={
                data?.rolling
                  ? 'The disk runs close to full; the oldest footage is replaced'
                  : data?.freeKnown
                    ? 'Reported by the device'
                    : 'Reported 0 MB; the disk may be full or the firmware may not report it'
              }
              tone={data?.rolling || data?.freeKnown ? 'ok' : 'warning'}
            />
            <StatCard
              label="Work mode"
              value={data?.workMode ?? 'Unknown'}
              detail={
                data?.rolling ? 'Rolling: overwrite oldest footage' : 'Storage allocation mode'
              }
            />
            <StatCard
              label="Disk health"
              value={data?.ok ? 'Healthy' : 'Needs attention'}
              detail={
                data?.hdd.length
                  ? `${data.hdd.map((disk) => disk.status ?? 'unknown').join(', ')}${
                      !data.freeKnown && !data.rolling ? ' · free space flagged' : ''
                    }`
                  : 'No disk'
              }
              tone={data?.ok ? 'ok' : 'warning'}
            />
          </div>

          <section className="panel" aria-label="Disk list">
            <div className="panel-heading">
              <h2>Disks</h2>
              <span className="muted small">Read-only</span>
            </div>
            {data && data.hdd.length > 0 ? (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">ID</th>
                      <th scope="col">Name</th>
                      <th scope="col">Type</th>
                      <th scope="col">Status</th>
                      <th scope="col">Property</th>
                      <th scope="col">Capacity</th>
                      <th scope="col">Used</th>
                      <th scope="col">Free</th>
                      <th scope="col">SMART</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.hdd.map((disk, index) => (
                      <tr key={`${disk.id ?? 'disk'}-${index}`}>
                        <td>{disk.id ?? '—'}</td>
                        <td>{disk.name ?? '—'}</td>
                        <td>{disk.type ?? '—'}</td>
                        <td>
                          <span
                            className={`channel-state ${disk.status === 'ok' ? 'online' : 'offline'}`}
                          >
                            {disk.status ?? 'unknown'}
                          </span>
                        </td>
                        <td>{disk.property ?? '—'}</td>
                        <td>{formatStorageDetailed(disk.capacityMb)}</td>
                        <td>{formatStorageDetailed(usedMbFor(disk))}</td>
                        <td>{formatStorageDetailed(disk.freeMb)}</td>
                        <td className="muted small">{smartLabel(disk.smart)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="muted">The device did not report any disks.</p>
            )}
          </section>
        </>
      )}
    </>
  );
}

function usedMbFor(disk: SystemHdd): number | null {
  if (disk.capacityMb === null || disk.freeMb === null) return null;
  return Math.max(disk.capacityMb - disk.freeMb, 0);
}

function smartLabel(smart: NonNullable<SystemHdd['smart']> | null | undefined): string {
  if (!smart) return 'No SMART report';
  const parts = [
    smart.overallEvaluation ?? smart.selfEvaluation,
    smart.temperatureC !== null ? `${smart.temperatureC} °C` : null,
    smart.powerOnDays !== null ? `${smart.powerOnDays} days on` : null,
    smart.selfTestStatus ? `self-test ${smart.selfTestStatus.replaceAll('_', ' ')}` : null,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(' · ') : 'No SMART report';
}
