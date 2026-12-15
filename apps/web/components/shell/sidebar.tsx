'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { useShell } from './shell-frame';

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      className="nav-icon"
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const NAV: { label: string; href: string; icon: ReactNode }[] = [
  {
    label: 'Live',
    href: '/',
    icon: (
      <Icon>
        <rect x="3" y="5" width="13" height="14" rx="2" />
        <path d="m16 10 5-3v10l-5-3" />
      </Icon>
    ),
  },
  {
    label: 'Playback',
    href: '/playback',
    icon: (
      <Icon>
        <circle cx="12" cy="12" r="9" />
        <path d="m10 8 6 4-6 4V8Z" />
      </Icon>
    ),
  },
  {
    label: 'Channels',
    href: '/channels',
    icon: (
      <Icon>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M3 10h18M9 10v10" />
      </Icon>
    ),
  },
  {
    label: 'Events',
    href: '/events',
    icon: (
      <Icon>
        <path d="M6 8a6 6 0 0 1 12 0c0 7 3 7 3 9H3c0-2 3-2 3-9Z" />
        <path d="M10 21h4" />
      </Icon>
    ),
  },
  {
    label: 'System',
    href: '/system',
    icon: (
      <Icon>
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
      </Icon>
    ),
  },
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
              {entry.icon}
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
