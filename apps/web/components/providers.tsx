'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { AuthRedirect } from './auth-redirect';
import { ClientEventReporter } from './shell/client-event-reporter';
import { ToastProvider } from './shell/toast-provider';

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            refetchOnWindowFocus: false,
          },
        },
      }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <AuthRedirect />
        <ClientEventReporter />
        {children}
      </ToastProvider>
    </QueryClientProvider>
  );
}
