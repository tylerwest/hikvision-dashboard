'use client';

import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../lib/api';
import type { PlaybackSegmentsDocument } from '../lib/playback-status';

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
    staleTime: 0,
    refetchInterval: 2_000,
    retry: false,
  });
}
