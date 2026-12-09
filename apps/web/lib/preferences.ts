'use client';

import { useSyncExternalStore } from 'react';

/** Per-browser developer switches; none of these change the server. */
const DEVELOPER_TOOLS_KEY = 'hikvision-dashboard:developer-tools';
const listeners = new Set<() => void>();

function readDeveloperTools(): boolean {
  try {
    return window.localStorage.getItem(DEVELOPER_TOOLS_KEY) === '1';
  } catch {
    return false;
  }
}

export function setDeveloperTools(enabled: boolean): void {
  try {
    window.localStorage.setItem(DEVELOPER_TOOLS_KEY, enabled ? '1' : '0');
  } catch {
    // A browser with storage disabled simply keeps the tools off.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === DEVELOPER_TOOLS_KEY) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function useDeveloperTools(): boolean {
  return useSyncExternalStore(subscribe, readDeveloperTools, () => false);
}
