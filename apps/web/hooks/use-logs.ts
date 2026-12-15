'use client';

import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../lib/api';
import { logSearchParams, type DeviceLogFilters, type DeviceLogPage } from '../lib/logs';
import { METADATA_MS } from '../lib/refresh';

export function useDeviceLogs(filters: DeviceLogFilters | null, offset: number, revision: number) {
  return useQuery({
    queryKey: ['system', 'logs', filters, offset, revision] as const,
    queryFn: () =>
      apiFetch<DeviceLogPage>(
        `/api/system/logs?${logSearchParams(filters as DeviceLogFilters, offset)}`,
      ),
    enabled: filters !== null,
    placeholderData: (previous) => previous,
    retry: 1,
    staleTime: METADATA_MS,
  });
}
