'use client';

import Link from 'next/link';
import { useConnectionState } from '@/hooks/use-connection';
import { useHealth, useSession } from '@/lib/query';
import { UserMenu } from './user-menu';

export function Header() {
  const health = useHealth();
  const session = useSession();
  const connection = useConnectionState();

  const device = health.data?.device ?? null;

  return (
    <header className="topbar">
      <div className="topbar-device">
        <span className={`status-dot ${connection.tone}`} aria-hidden="true" />
        <div>
          <div className="topbar-device-line">
            <span className="device-model">{device?.model ?? 'Unknown device'}</span>
            <span className={`connection-label ${connection.tone}`}>{connection.label}</span>
          </div>
          <p className="topbar-device-meta">
            {device?.firmware ? `Firmware ${device.firmware}` : 'Firmware unavailable'}
            {connection.clockLabel ? (
              <>
                {' · '}
                <Link href="/system/time">{connection.clockLabel}</Link>
              </>
            ) : null}
          </p>
        </div>
      </div>

      <div className="topbar-actions">
        <div className="user-summary">
          <span className="user-label">Signed in as</span>
          <span className="user-name">
            {session.data?.user.name ?? (session.isPending ? '…' : 'unknown')}
          </span>
        </div>
        <UserMenu />
      </div>
    </header>
  );
}
