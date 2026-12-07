'use client';

import { formatUptime, type SystemInfo } from '@/lib/system';

export function DeviceCard({ info }: { info: SystemInfo | undefined }) {
  return (
    <section className="panel device-card" aria-label="Device identity">
      <div className="panel-heading">
        <div>
          <p className="stat-label">Device</p>
          <h2>{info?.model ?? 'Unknown model'}</h2>
        </div>
        <span className="pill">{info?.deviceType ?? 'unknown type'}</span>
      </div>

      <dl className="detail-grid">
        <div>
          <dt className="stat-label">Device name</dt>
          <dd className="detail-value">{info?.deviceName ?? 'Unknown'}</dd>
        </div>
        <div>
          <dt className="stat-label">Model</dt>
          <dd className="detail-value">{info?.model ?? 'Unknown'}</dd>
          <dd className="muted small">{info?.deviceType ?? 'Type unknown'}</dd>
        </div>
        <div>
          <dt className="stat-label">Serial</dt>
          <dd className="detail-value">{info?.serialNumber ?? 'Unknown'}</dd>
        </div>
        <div>
          <dt className="stat-label">MAC address</dt>
          <dd className="detail-value">{info?.macAddress ?? 'Unknown'}</dd>
        </div>
        <div>
          <dt className="stat-label">Address</dt>
          <dd className="detail-value">{info?.address ?? 'Unknown'}</dd>
        </div>
        <div>
          <dt className="stat-label">Firmware</dt>
          <dd className="detail-value">{info?.firmware ?? 'Unknown'}</dd>
          <dd className="muted small">{info?.firmwareReleasedDate ?? 'Release date unknown'}</dd>
        </div>
        <div>
          <dt className="stat-label">Encoder</dt>
          <dd className="detail-value">{info?.encoder ?? 'Unknown'}</dd>
          <dd className="muted small">{info?.encoderReleasedDate ?? 'Release date unknown'}</dd>
        </div>
        <div>
          <dt className="stat-label">Uptime</dt>
          <dd className="detail-value">{formatUptime(info?.uptimeSeconds)}</dd>
        </div>
      </dl>
    </section>
  );
}
