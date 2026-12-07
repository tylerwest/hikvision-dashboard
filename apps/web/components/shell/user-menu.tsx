'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { logout, useSession } from '@/lib/auth';

export function UserMenu() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const session = useSession();
  const [pending, setPending] = useState(false);

  const name = session.data?.user.name ?? 'account';
  const initial = name.slice(0, 1).toUpperCase();

  const onLogout = async () => {
    if (pending) return;
    setPending(true);
    try {
      await logout(queryClient);
    } catch {
      // A 401 or network error still means the local session is unusable.
    } finally {
      router.replace('/login');
      router.refresh();
    }
  };

  return (
    <details className="user-menu">
      <summary className="user-menu-trigger" aria-label="Account menu">
        <span className="avatar" aria-hidden="true">
          {initial}
        </span>
        <span className="user-menu-caret" aria-hidden="true">
          ▾
        </span>
      </summary>
      <div className="user-menu-panel" role="menu">
        <p className="user-menu-heading">{name}</p>
        <button
          className="button subtle user-menu-logout"
          type="button"
          role="menuitem"
          onClick={onLogout}
          disabled={pending}
        >
          {pending ? 'Signing out…' : 'Log out'}
        </button>
      </div>
    </details>
  );
}
