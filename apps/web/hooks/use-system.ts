'use client';

import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../lib/api';
import { FAST_MS, LIVE_MS, SLOW_MS, STATUS_MS } from '../lib/refresh';
import type {
  SystemInfo,
  SystemNetwork,
  SystemStorage,
  SystemThroughput,
  SystemTime,
  SystemUser,
  TimezonePreset,
  WarningsResponse,
} from '../lib/system';

export const systemQueryKeys = {
  throughput: ['system', 'throughput'] as const,
  info: ['system', 'info'] as const,
  time: ['system', 'time'] as const,
  network: ['system', 'network'] as const,
  storage: ['system', 'storage'] as const,
  users: ['system', 'users'] as const,
  warnings: ['system', 'warnings'] as const,
};

export function useSystemThroughput() {
  return useQuery({
    queryKey: systemQueryKeys.throughput,
    queryFn: () => apiFetch<SystemThroughput>('/api/system/throughput'),
    refetchInterval: FAST_MS,
    staleTime: FAST_MS,
    retry: 1,
    refetchOnWindowFocus: true,
    placeholderData: (previous) => previous,
  });
}

export function useSystemInfo() {
  return useQuery({
    queryKey: systemQueryKeys.info,
    queryFn: () => apiFetch<SystemInfo>('/api/system/info'),
    refetchInterval: STATUS_MS,
    staleTime: STATUS_MS,
    retry: 1,
    placeholderData: (previous) => previous,
  });
}

export function useSystemTime() {
  return useQuery({
    queryKey: systemQueryKeys.time,
    queryFn: () => apiFetch<SystemTime>('/api/system/time'),
    refetchInterval: STATUS_MS,
    staleTime: STATUS_MS,
    retry: 1,
    placeholderData: (previous) => previous,
  });
}

export function useTimezones() {
  return useQuery({
    queryKey: ['system', 'timezones'] as const,
    queryFn: () => apiFetch<TimezonePreset[]>('/api/system/timezones'),
    staleTime: Infinity,
    retry: 1,
  });
}

export function useSystemNetwork() {
  return useQuery({
    queryKey: systemQueryKeys.network,
    queryFn: () => apiFetch<SystemNetwork>('/api/system/network'),
    refetchInterval: SLOW_MS,
    staleTime: SLOW_MS,
    retry: 1,
    placeholderData: (previous) => previous,
  });
}

export function useSystemStorage() {
  return useQuery({
    queryKey: systemQueryKeys.storage,
    queryFn: () => apiFetch<SystemStorage>('/api/system/storage'),
    refetchInterval: SLOW_MS,
    staleTime: SLOW_MS,
    retry: 1,
    placeholderData: (previous) => previous,
  });
}

export function useSystemUsers(enabled = true) {
  return useQuery({
    queryKey: systemQueryKeys.users,
    queryFn: () => apiFetch<SystemUser[]>('/api/system/users'),
    enabled,
    refetchInterval: SLOW_MS,
    staleTime: SLOW_MS,
    retry: false,
    placeholderData: (previous) => previous,
  });
}

export function useWarnings() {
  return useQuery({
    queryKey: systemQueryKeys.warnings,
    queryFn: () => apiFetch<WarningsResponse>('/api/warnings'),
    refetchInterval: LIVE_MS,
    staleTime: LIVE_MS,
    retry: 1,
    placeholderData: (previous) => previous,
  });
}
