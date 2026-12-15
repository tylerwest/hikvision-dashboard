'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from './api';
import type { EventsDocument } from './events';
import { setScheduledTaskPaused, type ScheduledTasksDocument } from './scheduled-tasks';
import { LIVE_MS, METADATA_MS, STATUS_MS } from './refresh';
import type { LiveChannel, StreamsDocument } from './streams';
import type { HealthDocument, SessionDocument } from './types';

export interface QueryFreshness {
  /** Effective timestamp to display: the document's own stamp when present. */
  checkedAt: number | null;
  stale: boolean;
  reason: string | null;
}

/** A document stamped slightly in the future is clock drift, not staleness. */
const FUTURE_SKEW_ALLOWANCE_MS = 5_000;

/**
 * Derive "checked at" and staleness from an existing query. This consumes the
 * query's own timestamps and adds no timer or poll: a view is stale when its
 * last refresh failed or its data is older than two poll intervals.
 */
export function queryFreshness(
  query: { dataUpdatedAt: number; isError: boolean; isPlaceholderData?: boolean },
  options: { timestamp?: string | null; pollMs: number; now?: number },
): QueryFreshness {
  const documentMs = options.timestamp ? Date.parse(options.timestamp) : Number.NaN;
  const checkedAt = Number.isFinite(documentMs)
    ? documentMs
    : query.dataUpdatedAt > 0
      ? query.dataUpdatedAt
      : null;
  const now = options.now ?? Date.now();
  const futureSkewMs = checkedAt === null ? 0 : checkedAt - now;
  const ageMs = checkedAt === null ? null : Math.max(0, now - checkedAt);

  if (query.isError) {
    return {
      checkedAt,
      stale: true,
      reason: 'The last refresh failed; showing the last known state.',
    };
  }
  if (futureSkewMs > FUTURE_SKEW_ALLOWANCE_MS) {
    return {
      checkedAt,
      stale: true,
      reason: 'The device clock is ahead of this browser, so the time on screen is unreliable.',
    };
  }
  if (ageMs !== null && ageMs > options.pollMs * 2) {
    return {
      checkedAt,
      stale: true,
      reason: 'This view has not refreshed recently.',
    };
  }
  return { checkedAt, stale: false, reason: null };
}

export const queryKeys = {
  health: ['health'] as const,
  session: ['session'] as const,
  channels: ['channels'] as const,
  streams: ['streams'] as const,
  events: ['events'] as const,
  scheduledTasks: ['scheduled-tasks'] as const,
};

export function useHealth() {
  return useQuery({
    queryKey: queryKeys.health,
    queryFn: () => apiFetch<HealthDocument>('/api/health'),
    refetchInterval: LIVE_MS,
    staleTime: LIVE_MS,
    retry: 1,
    placeholderData: (previous) => previous,
  });
}

export function useChannels() {
  return useQuery({
    queryKey: queryKeys.channels,
    queryFn: () => apiFetch<LiveChannel[]>('/api/channels'),
    refetchInterval: STATUS_MS,
    staleTime: STATUS_MS,
    retry: 1,
    placeholderData: (previous) => previous,
  });
}

export function useStreams() {
  return useQuery({
    queryKey: queryKeys.streams,
    queryFn: () => apiFetch<StreamsDocument>('/api/streams'),
    refetchInterval: METADATA_MS,
    staleTime: METADATA_MS,
    retry: 1,
    placeholderData: (previous) => previous,
  });
}

export function useSession() {
  return useQuery({
    queryKey: queryKeys.session,
    queryFn: () => apiFetch<SessionDocument>('/api/session'),
    // A cache TTL, not a poll: sessions are re-read through invalidation after
    // a write, so five minutes only bounds how long a stale copy can be reused.
    staleTime: 5 * 60_000,
    retry: false,
  });
}

export function useEvents(minutes: number) {
  return useQuery({
    queryKey: [...queryKeys.events, minutes] as const,
    queryFn: () => apiFetch<EventsDocument>(`/api/events?minutes=${minutes}`),
    refetchInterval: STATUS_MS,
    staleTime: STATUS_MS,
    retry: 1,
    placeholderData: (previous) => previous,
  });
}

/** Polls the background preview task while the Scheduled tasks page is open. */
export function useScheduledTasks() {
  return useQuery({
    queryKey: queryKeys.scheduledTasks,
    queryFn: () => apiFetch<ScheduledTasksDocument>('/api/scheduled-tasks'),
    refetchInterval: STATUS_MS,
    staleTime: STATUS_MS,
    retry: 1,
    placeholderData: (previous) => previous,
  });
}

/** Pause or resume the preview task; the response seeds the polled state. */
export function useScheduledTaskControl(csrfToken: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (paused: boolean) => {
      if (!csrfToken) throw new Error('The session is still loading.');
      return setScheduledTaskPaused(paused, csrfToken);
    },
    onSuccess: (document) => {
      queryClient.setQueryData(queryKeys.scheduledTasks, document);
    },
  });
}
