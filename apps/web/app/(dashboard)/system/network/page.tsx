'use client';

import Link from 'next/link';
import { Freshness } from '@/components/shell/freshness';
import { StatCard } from '@/components/system/stat-card';
import { WarningBanner } from '@/components/system/warning-banner';
import { useSystemNetwork, useWarnings } from '@/hooks/use-system';
import { useCanWrite, useUpnpWrite } from '@/hooks/use-writes';
import { queryFreshness } from '@/lib/query';
import { SLOW_MS } from '@/lib/refresh';

export default function SystemNetworkPage() {
  const network = useSystemNetwork();
  const warnings = useWarnings();
  const canWrite = useCanWrite();
  const upnp = useUpnpWrite();
  const data = network.data;
  const freshness = queryFreshness(network, { pollMs: SLOW_MS });
  // The firmware reports 0.0.0.0 when it has no DNS server.
  const primaryDns = data?.primaryDns && data.primaryDns !== '0.0.0.0' ? data.primaryDns : null;
  const secondaryDns =
    data?.secondaryDns && data.secondaryDns !== '0.0.0.0' ? data.secondaryDns : null;
  const dnsMissing = data !== undefined && !primaryDns && !secondaryDns;

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Network</h1>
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

      {network.isError ? (
        <section className="panel empty-panel" role="alert">
          <h2>Network information unavailable</h2>
          <p className="muted">The NVR did not report its network interface.</p>
          <button className="button" type="button" onClick={() => void network.refetch()}>
            Try again
          </button>
        </section>
      ) : (
        <>
          <div className="stat-grid">
            <StatCard
              label="IP address"
              value={data?.ipAddress ?? 'Unknown'}
              detail="Device LAN address"
            />
            <StatCard
              label="Subnet mask"
              value={data?.subnetMask ?? 'Unknown'}
              detail="IPv4 mask"
            />
            <StatCard label="Gateway" value={data?.gateway ?? 'Unknown'} detail="Default gateway" />
            <StatCard
              label="Primary DNS"
              value={primaryDns ?? 'Not configured'}
              detail={primaryDns ? 'Reported by device' : 'No DNS server reported'}
            />
            <StatCard
              label="Secondary DNS"
              value={secondaryDns ?? 'Not configured'}
              detail={secondaryDns ? 'Reported by device' : 'No DNS server reported'}
            />
            <StatCard
              label="Addressing"
              value={data?.addressingType ?? 'Unknown'}
              detail={data?.addressingType === 'dynamic' ? 'DHCP' : 'Configured on the device'}
            />
            <StatCard
              label="MAC address"
              value={data?.macAddress ?? 'Unknown'}
              detail="Device interface hardware address"
            />
          </div>

          {dnsMissing ? (
            <p className="muted small" data-testid="dns-missing">
              The device reports no DNS server, so host names such as pool.ntp.org cannot resolve.
              Set a DNS server on the device; this firmware only keeps it when addressing is static.
            </p>
          ) : null}

          <section
            className={`panel${data?.upnpEnabled ? ' panel-warning' : ''}`}
            aria-label="UPnP state"
          >
            <div className="panel-heading">
              <h2>UPnP</h2>
              <span className={`pill${data?.upnpEnabled ? ' pill-warning' : ''}`}>
                {data?.upnpEnabled === true
                  ? 'Enabled'
                  : data?.upnpEnabled === false
                    ? 'Disabled'
                    : 'Unknown'}
              </span>
            </div>
            {data?.upnpEnabled ? (
              <>
                <p className="warning-callout">
                  UPnP is enabled. Disable it unless this device must map its own ports.
                  Internet-facing port mapping is unnecessary on an isolated NVR network.
                </p>
                <p className="muted small">
                  The device advertises HTTP, admin, RTSP, and HTTPS ports through UPnP.
                </p>
              </>
            ) : (
              <p className="muted">
                UPnP is {data?.upnpEnabled === false ? 'disabled' : 'not reported by this firmware'}
                .
              </p>
            )}

            {canWrite && typeof data?.upnpEnabled === 'boolean' ? (
              <div className="editor-row">
                <button
                  className="button primary"
                  type="button"
                  disabled={upnp.isPending}
                  onClick={() => upnp.mutate(!data.upnpEnabled)}
                >
                  {upnp.isPending ? 'Saving…' : data.upnpEnabled ? 'Disable UPnP' : 'Enable UPnP'}
                </button>
                {upnp.isError ? (
                  <span className="form-error-inline" role="alert">
                    {upnp.error instanceof Error ? upnp.error.message : 'The change was not saved.'}
                  </span>
                ) : upnp.isSuccess ? (
                  <span className="muted small" role="status">
                    Saved and verified.
                  </span>
                ) : null}
              </div>
            ) : null}
          </section>
        </>
      )}
    </>
  );
}
