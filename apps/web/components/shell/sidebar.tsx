'use client';

import { Bell, CirclePlay, LayoutGrid, Settings, Video, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useShell } from './shell-frame';

const NAV: { label: string; href: string; icon: LucideIcon }[] = [
  { label: 'Live', href: '/', icon: Video },
  { label: 'Playback', href: '/playback', icon: CirclePlay },
  { label: 'Channels', href: '/channels', icon: LayoutGrid },
  { label: 'Events', href: '/events', icon: Bell },
  { label: 'System', href: '/system', icon: Settings },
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
  const { collapsed, toggle, expand } = useShell();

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
          const Icon = entry.icon;
          return (
            <Link
              key={entry.label}
              className={`nav-link${active ? ' nav-link-active' : ''}`}
              href={entry.href}
              aria-label={entry.label}
              title={entry.label}
              {...(active ? { 'aria-current': 'page' as const } : {})}
              onClick={collapsed ? expand : undefined}
            >
              <Icon className="nav-icon" size={20} aria-hidden="true" />
              <span className="nav-label">{entry.label}</span>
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
              </Link>
            );
          })}
        </nav>
      ) : null}
    </aside>
  );
}
