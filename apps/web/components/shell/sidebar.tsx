'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useShell } from './shell-frame';

const NAV = [
  { label: 'Live', short: 'LI', href: '/' },
  { label: 'Playback', short: 'PB', href: '/playback' },
  { label: 'Channels', short: 'CH', href: '/channels' },
  { label: 'Events', short: 'EV', href: '/events' },
  { label: 'System', short: 'SY', href: '/system' },
];

const SYSTEM_NAV = [
  { label: 'Configuration', short: 'CF', href: '/system/configuration' },
  { label: 'Time', short: 'TM', href: '/system/time' },
  { label: 'Network', short: 'NW', href: '/system/network' },
  { label: 'Storage', short: 'ST', href: '/system/storage' },
  { label: 'Users', short: 'US', href: '/system/users' },
  { label: 'Audit', short: 'AU', href: '/system/audit' },
  { label: 'Device log', short: 'DL', href: '/system/logs' },
  { label: 'Tasks', short: 'TK', href: '/system/tasks' },
];

export function Sidebar() {
  const pathname = usePathname();
  const { collapsed, toggle } = useShell();

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <img className="brand-mark small" src="/icons/icon-64.png" alt="" width={32} height={32} />
        <div className="sidebar-brand-text">
          <p className="sidebar-product">Hikvision Dashboard</p>
          <p className="sidebar-subtitle">NVR dashboard</p>
        </div>
        <button
          className="sidebar-toggle"
          type="button"
          aria-expanded={!collapsed}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          onClick={toggle}
        >
          <span aria-hidden="true">{collapsed ? '»' : '«'}</span>
        </button>
      </div>

      <nav className="sidebar-nav" aria-label="Main navigation">
        {NAV.map((entry) => {
          const active = entry.href === '/' ? pathname === '/' : pathname.startsWith(entry.href);
          return (
            <Link
              key={entry.label}
              className={`nav-link${active ? ' nav-link-active' : ''}`}
              href={entry.href}
              aria-label={entry.label}
              title={entry.label}
              {...(active ? { 'aria-current': 'page' as const } : {})}
            >
              <span className="nav-label">{entry.label}</span>
              <span className="nav-short" aria-hidden="true">
                {entry.short}
              </span>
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
                aria-label={entry.label}
                title={entry.label}
                {...(active ? { 'aria-current': 'page' as const } : {})}
              >
                <span className="nav-label">{entry.label}</span>
                <span className="nav-short" aria-hidden="true">
                  {entry.short}
                </span>
              </Link>
            );
          })}
        </nav>
      ) : null}
    </aside>
  );
}
