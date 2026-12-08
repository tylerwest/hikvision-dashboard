import { apiFetch } from '../api';

export interface WeekDayPlan {
  day: string;
  startTime: string;
  endTime: string;
  record: boolean;
  log: boolean;
  saveImg: boolean;
  recordingMode: string;
}

export interface RecordingPlan {
  trackId: string;
  hash: string;
  days: WeekDayPlan[];
}

export async function getRecordingPlan(channelId: number): Promise<RecordingPlan> {
  return apiFetch<RecordingPlan>(`/api/channels/${channelId}/plan`);
}

export async function saveRecordingPlan(
  channelId: number,
  days: WeekDayPlan[],
  csrfToken: string,
  expectedHash?: string,
): Promise<{ ok: true; plan: RecordingPlan }> {
  return apiFetch(`/api/channels/${channelId}/plan`, {
    method: 'PUT',
    body: JSON.stringify({ days, ...(expectedHash ? { expectedHash } : {}) }),
    csrfToken,
  });
}
