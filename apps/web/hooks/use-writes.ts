'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../lib/api';
import { queryKeys, useSession } from '../lib/query';
import { STATUS_MS } from '../lib/refresh';
import type { SessionDocument } from '../lib/types';
import {
  checkNtpServer,
  updateNtpServer,
  updateTimezone,
  updateUpnp,
  type NtpProbeResult,
  type NtpServerInput,
} from '../lib/write/system';
import { getAudit } from '../lib/write/audit';
import {
  getEditorDocument,
  saveEditorDocument,
  type EditorDocument,
  type EditorDocumentMap,
  type EditorKind,
} from '../lib/write/editors';
import {
  getRecordingPlan,
  saveRecordingPlan,
  type RecordingPlan,
  type WeekDayPlan,
} from '../lib/write/plans';
import { updateChannelName } from '../lib/write/channels';
import { updateStream, type StreamWriteInput } from '../lib/write/streams';

export const writeQueryKeys = {
  editor: (channel: number, kind: EditorKind) => ['editor', channel, kind] as const,
  recordingPlan: (channelId: number) => ['recording-plan', channelId] as const,
  audit: (limit: number, offset: number) => ['audit', limit, offset] as const,
};

/** Read the CSRF token from the cached session, fetching it when absent. */
async function csrfToken(queryClient: ReturnType<typeof useQueryClient>): Promise<string> {
  const cached = queryClient.getQueryData<SessionDocument>(queryKeys.session)?.csrfToken;
  if (cached) return cached;
  const session = await apiFetch<SessionDocument>('/api/session');
  queryClient.setQueryData(queryKeys.session, session);
  return session.csrfToken;
}

export function useEditorDocument<K extends EditorKind>(channel: number, kind: K) {
  return useQuery<EditorDocumentMap[K]>({
    queryKey: writeQueryKeys.editor(channel, kind),
    queryFn: () => getEditorDocument(channel, kind),
    staleTime: STATUS_MS,
    retry: 1,
  });
}

export function useSaveEditor(channel: number, kind: EditorKind) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (draft: Record<string, unknown>) =>
      saveEditorDocument(channel, kind, draft, await csrfToken(queryClient)),
    onSuccess: (document) => {
      queryClient.setQueryData<EditorDocument>(writeQueryKeys.editor(channel, kind), document);
    },
    onError: () => {
      // A 409 or verification failure means the cached document may be stale.
      // Re-read so the rolled-back draft matches the device.
      void queryClient.invalidateQueries({ queryKey: writeQueryKeys.editor(channel, kind) });
    },
  });
}

export function useRecordingPlanQuery(channelId: number, enabled = true) {
  return useQuery({
    queryKey: writeQueryKeys.recordingPlan(channelId),
    queryFn: () => getRecordingPlan(channelId),
    enabled,
    staleTime: STATUS_MS,
    retry: 1,
  });
}

export function useSaveRecordingPlan(channelId: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { days: WeekDayPlan[]; expectedHash?: string }) =>
      saveRecordingPlan(channelId, input.days, await csrfToken(queryClient), input.expectedHash),
    onSuccess: (result) => {
      queryClient.setQueryData<RecordingPlan>(writeQueryKeys.recordingPlan(channelId), result.plan);
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: writeQueryKeys.recordingPlan(channelId) });
    },
  });
}

export function useChannelNameWrite(channelId: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { name: string; expectedHash?: string }) =>
      updateChannelName(channelId, input.name, await csrfToken(queryClient), input.expectedHash),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
      void queryClient.invalidateQueries({ queryKey: queryKeys.health });
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
      void queryClient.invalidateQueries({ queryKey: queryKeys.health });
    },
  });
}

export function useStreamWrite(channelId: number, kind: 'main' | 'sub') {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: StreamWriteInput) =>
      updateStream(channelId, kind, input, await csrfToken(queryClient)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
      void queryClient.invalidateQueries({ queryKey: queryKeys.health });
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
      void queryClient.invalidateQueries({ queryKey: queryKeys.health });
    },
  });
}

export function useNtpWrite() {
  const queryClient = useQueryClient();
  const invalidate = () => invalidateTime(queryClient);
  return useMutation({
    mutationFn: async (input: NtpServerInput) =>
      updateNtpServer(input, await csrfToken(queryClient)),
    onSuccess: invalidate,
    onError: invalidate,
  });
}

export function useNtpCheck() {
  const queryClient = useQueryClient();
  return useMutation<NtpProbeResult & { ok: true }, Error, NtpServerInput>({
    mutationFn: async (input) => checkNtpServer(input, await csrfToken(queryClient)),
  });
}

export function useTimezoneWrite() {
  const queryClient = useQueryClient();
  const invalidate = () => invalidateTime(queryClient);
  return useMutation({
    mutationFn: async (timeZone: string) => updateTimezone(timeZone, await csrfToken(queryClient)),
    onSuccess: invalidate,
    onError: invalidate,
  });
}

export function useUpnpWrite() {
  const queryClient = useQueryClient();
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['system', 'network'] });
    void queryClient.invalidateQueries({ queryKey: ['system', 'warnings'] });
  };
  return useMutation({
    mutationFn: async (enabled: boolean) => updateUpnp(enabled, await csrfToken(queryClient)),
    onSuccess: invalidate,
    onError: invalidate,
  });
}

function invalidateTime(queryClient: ReturnType<typeof useQueryClient>): void {
  void queryClient.invalidateQueries({ queryKey: ['system', 'time'] });
  void queryClient.invalidateQueries({ queryKey: ['system', 'warnings'] });
  void queryClient.invalidateQueries({ queryKey: queryKeys.health });
}

export function useAuditPage(limit: number, offset: number, enabled = true) {
  return useQuery({
    queryKey: writeQueryKeys.audit(limit, offset),
    queryFn: () => getAudit(limit, offset),
    enabled,
    refetchInterval: STATUS_MS,
    staleTime: STATUS_MS,
    retry: 1,
    placeholderData: (previous) => previous,
  });
}

/** True once the operator's session has loaded; every signed-in operator can write. */
export function useCanWrite(): boolean {
  const session = useSession();
  return Boolean(session.data?.user);
}
