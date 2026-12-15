'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

const STORAGE_KEY = 'nvr.sidebar.collapsed';

interface ShellState {
  collapsed: boolean;
  toggle: () => void;
  expand: () => void;
}

const ShellContext = createContext<ShellState>({
  collapsed: false,
  toggle: () => {},
  expand: () => {},
});

export function useShell() {
  return useContext(ShellContext);
}

/**
 * Owns the sidebar width preference for the dashboard shell. The stored value is
 * applied after hydration so the server and client render the same markup.
 */
export function ShellFrame({ children }: { children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem(STORAGE_KEY) === 'true');
    } catch {
      // A blocked storage API leaves the rail expanded.
    }
  }, []);

  function toggle() {
    setCollapsed((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(STORAGE_KEY, String(next));
      } catch {
        // The preference still applies for this page view.
      }
      return next;
    });
  }

  function expand() {
    setCollapsed(false);
    try {
      window.localStorage.setItem(STORAGE_KEY, 'false');
    } catch {
      // The preference still applies for this page view.
    }
  }

  return (
    <ShellContext.Provider value={{ collapsed, toggle, expand }}>
      <div className={`shell${collapsed ? ' is-collapsed' : ''}`}>{children}</div>
    </ShellContext.Provider>
  );
}
