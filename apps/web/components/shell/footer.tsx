'use client';

import { useHealth } from '@/lib/query';
import { useSystemThroughput } from '@/hooks/use-system';
import { formatThroughput } from '@/lib/system';

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? '0.0.0';

export function Footer() {
  const health = useHealth();
  const firmware = health.data?.device?.firmware ?? 'firmware unavailable';
  const throughput = useSystemThroughput();
  const sampledAtMs = throughput.data ? Date.parse(throughput.data.sampledAt) : Number.NaN;
  const fresh =
    throughput.data != null &&
    Number.isFinite(sampledAtMs) &&
    Math.abs(Date.now() - sampledAtMs) < 10_000 &&
    throughput.data.networkRxBytesPerSecond != null;
  const value = fresh ? formatThroughput(throughput.data?.networkRxBytesPerSecond) : '—';

  return (
    <footer className="footer">
      <span>Hikvision Dashboard {APP_VERSION}</span>
      <span className="footer-separator" aria-hidden="true">
        ·
      </span>
      <span>{firmware}</span>
      <span className="footer-throughput" aria-label={`NVR download ${value}`}>
        NVR download {value}
      </span>
    </footer>
  );
}
