'use client';

import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { fetchSetupStatus } from '@/lib/setup';

/**
 * Redirect a signed-in browser to the wizard if the stored configuration
 * disappears or becomes invalid. An unreachable API must not cause a loop, so
 * only an explicit `required: true` response redirects.
 */
export function SetupGate({ children }: { children: ReactNode }) {
  const router = useRouter();
  const status = useQuery({
    queryKey: ['setup'],
    queryFn: fetchSetupStatus,
    staleTime: 30_000,
    retry: false,
  });

  useEffect(() => {
    if (status.data?.required) router.replace('/setup');
  }, [router, status.data?.required]);

  if (status.data?.required) return null;
  return <>{children}</>;
}
