'use client';

import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../lib/api';
import type { PlaybackSegmentsDocument } from '../lib/playback-status';
import { FAST_MS } from '../lib/refresh';

export function usePlaybackSegments(
  channel: number,
  window: { start: string; end: string } | null,
) {
  return useQuery({
    queryKey: ['playback', 'segments', channel, window?.start ?? '', window?.end ?? ''] as const,
    queryFn: () =>
      apiFetch<PlaybackSegmentsDocument>(
        `/api/playback/segments?channel=${channel}&start=${encodeURIComponent(
          window!.start,
        )}&end=${encodeURIComponent(window!.end)}`,
      ),
    enabled: window !== null,
    staleTime: FAST_MS,
    refetchInterval: FAST_MS,
    retry: false,
  });
}
