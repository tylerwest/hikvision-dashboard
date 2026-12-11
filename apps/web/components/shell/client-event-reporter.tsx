'use client';

import { useEffect } from 'react';
import { installClientErrorReporting } from '@/lib/client-events';

/** Forwards page errors and connectivity changes to the API event log. */
export function ClientEventReporter() {
  useEffect(() => installClientErrorReporting(), []);
  return null;
}
