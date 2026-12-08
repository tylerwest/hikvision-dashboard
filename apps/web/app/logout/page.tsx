'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { logout } from '@/lib/auth';

export default function LogoutPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    logout(queryClient)
      .catch(() => {
        // Clearing local state in `logout` is what matters; the API may
        // already have expired the session.
      })
      .finally(() => {
        router.replace('/login');
        router.refresh();
      });
  }, [queryClient, router]);

  return (
    <main className="login-screen">
      <section className="login-card" aria-busy="true">
        <p className="muted">Signing out…</p>
      </section>
    </main>
  );
}
