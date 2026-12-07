'use client';

import { useEffect } from 'react';

/**
 * Registers the PWA service worker in production only. During development the
 * worker would cache Next.js hot-update assets and make the Playwright suite
 * nondeterministic, so registration is intentionally disabled there.
 */
export function PwaRegister() {
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') return;
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const timer = window.setTimeout(() => {
      void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
    }, 1_000);
    return () => window.clearTimeout(timer);
  }, []);

  return null;
}
