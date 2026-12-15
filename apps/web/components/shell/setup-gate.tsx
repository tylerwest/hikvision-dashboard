'use client';

import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { fetchSetupStatus } from '@/lib/setup';
import { SLOW_MS } from '@/lib/refresh';

/** Actionable copy for a ready app whose saved configuration is gone: the
 * setup wizard is not mounted there, so the operator must fix the file on
 * `/data` and restart (setup mode then mounts the wizard again). */
export const MISSING_CONFIG_MESSAGE =
  'The saved NVR configuration is missing or invalid. Fix or delete /data/config.json, then restart the container.';

/**
 * Block the dashboard when the stored configuration disappears or becomes
 * invalid. A response with a `reason` comes from setup mode, where the
 * wizard can save, so redirect there. A response without one comes from a
 * ready app mounting only the status route: /setup would 404 on save/test,
 * so stay here with a blocking panel instead. An unreachable API must not
 * cause a loop, so only an explicit `required: true` response acts.
 */
export function SetupGate({ children }: { children: ReactNode }) {
  const router = useRouter();
  const status = useQuery({
    queryKey: ['setup'],
    queryFn: fetchSetupStatus,
    staleTime: SLOW_MS,
    retry: false,
  });

  useEffect(() => {
    if (status.data?.required && status.data.reason) router.replace('/setup');
  }, [router, status.data?.required, status.data?.reason]);

  if (status.data?.required && !status.data.reason) {
    return (
      <main className="login-screen">
        <section className="login-card setup-card" role="alert">
          <p>{MISSING_CONFIG_MESSAGE}</p>
        </section>
      </main>
    );
  }
  if (status.data?.required) return null;
  return <>{children}</>;
}
