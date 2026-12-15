'use client';

import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../lib/api';
import type { RecordingDaysDocument, RecordingsDocument } from '../lib/recordings';
import { STATUS_MS } from '../lib/refresh';

export const recordingQueryKeys = {
  days: (channel: number, year: number, month: number) =>
    ['recordings', 'days', channel, year, month] as const,
  search: (channel: number, start: string, end: string) =>
    ['recordings', 'search', channel, start, end] as const,
};

export function useRecordingDays(channel: number, year: number, month: number) {
  return useQuery({
    queryKey: recordingQueryKeys.days(channel, year, month),
    queryFn: () =>
      apiFetch<RecordingDaysDocument>(
        `/api/recordings/days?channel=${channel}&year=${year}&month=${month}`,
      ),
    refetchInterval: STATUS_MS,
    staleTime: STATUS_MS,
    retry: 1,
  });
}

export function useRecordings(channel: number, window: { start: string; end: string } | null) {
  return useQuery({
    queryKey: recordingQueryKeys.search(channel, window?.start ?? '', window?.end ?? ''),
    queryFn: () =>
      apiFetch<RecordingsDocument>(
        `/api/recordings?channel=${channel}&start=${encodeURIComponent(
          window!.start,
        )}&end=${encodeURIComponent(window!.end)}`,
      ),
    enabled: window !== null,
    staleTime: STATUS_MS,
    retry: 1,
  });
}
