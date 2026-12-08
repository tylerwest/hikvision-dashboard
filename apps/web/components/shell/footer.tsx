'use client';

import { useHealth } from '@/lib/query';

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? '0.1.0';

export function Footer() {
  const health = useHealth();
  const firmware = health.data?.device?.firmware ?? 'firmware unavailable';

  return (
    <footer className="footer">
      <span>Hikvision Dashboard {APP_VERSION}</span>
      <span className="footer-separator" aria-hidden="true">
        ·
      </span>
      <span>{firmware}</span>
    </footer>
  );
}
