'use client';

import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { installClientErrorReporting, reportClientEvent } from '@/lib/client-events';

/** Forwards page errors and connectivity changes to the API event log. */
export function ClientEventReporter() {
  const pathname = usePathname();
  useEffect(() => installClientErrorReporting(), []);
  useEffect(() => {
    if (pathname) reportClientEvent({ type: 'page.view', data: { path: pathname } });
  }, [pathname]);
  return null;
}
