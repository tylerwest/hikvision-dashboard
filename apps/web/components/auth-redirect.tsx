'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { AUTH_UNAUTHORIZED_EVENT } from '@/lib/api';

/**
 * Any API request that returns 401 (an expired or destroyed session) sends the
 * browser to the login page and remembers the current path.
 */
export function AuthRedirect() {
  const router = useRouter();
  const queryClient = useQueryClient();

  useEffect(() => {
    let redirecting = false;

    const onUnauthorized = () => {
      if (redirecting) return;
      if (window.location.pathname.startsWith('/login')) return;

      redirecting = true;
      queryClient.clear();
      const next = `${window.location.pathname}${window.location.search}`;
      router.replace(`/login?next=${encodeURIComponent(next)}`);
    };

    window.addEventListener(AUTH_UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(AUTH_UNAUTHORIZED_EVENT, onUnauthorized);
  }, [queryClient, router]);

  return null;
}
