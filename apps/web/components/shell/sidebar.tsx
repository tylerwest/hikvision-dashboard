'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const NAV = [
  { label: 'Live', href: '/' },
  { label: 'Playback', href: '/playback' },
  { label: 'Channels', href: '/channels' },
  { label: 'Events', href: '/events' },
  { label: 'System', href: '/system' },
];

const SYSTEM_NAV = [
  { label: 'Configuration', href: '/system/configuration' },
  { label: 'Time', href: '/system/time' },
  { label: 'Network', href: '/system/network' },
  { label: 'Storage', href: '/system/storage' },
  { label: 'Users', href: '/system/users' },
  { label: 'Audit', href: '/system/audit' },
  { label: 'Device log', href: '/system/logs' },
  { label: 'Tasks', href: '/system/tasks' },
];

export function Sidebar() {
  const pathname = usePathname();

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <img className="brand-mark small" src="/icons/icon-64.png" alt="" width={32} height={32} />
        <div>
          <p className="sidebar-product">Hikvision Dashboard</p>
          <p className="sidebar-subtitle">NVR dashboard</p>
        </div>
      </div>

      <nav className="sidebar-nav" aria-label="Main navigation">
        {NAV.map((entry) => {
          const active = entry.href === '/' ? pathname === '/' : pathname.startsWith(entry.href);
          return (
            <Link
              key={entry.label}
              className={`nav-link${active ? ' nav-link-active' : ''}`}
              href={entry.href}
              {...(active ? { 'aria-current': 'page' as const } : {})}
            >
              <span>{entry.label}</span>
            </Link>
          );
        })}
      </nav>

      {pathname.startsWith('/system') ? (
        <nav className="sidebar-nav sidebar-subnav" aria-label="System pages">
          {SYSTEM_NAV.map((entry) => {
            const active = pathname === entry.href;
            return (
              <Link
                key={entry.label}
                className={`nav-link nav-link-sub${active ? ' nav-link-active' : ''}`}
                href={entry.href}
                {...(active ? { 'aria-current': 'page' as const } : {})}
              >
                <span>{entry.label}</span>
              </Link>
            );
          })}
        </nav>
      ) : null}
    </aside>
  );
}
