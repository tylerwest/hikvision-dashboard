/** Mirrors the scheduled-tasks contract for the background preview task. */

import { apiFetch } from './api';

export type ScheduledTaskState =
  'idle' | 'working' | 'live' | 'paused' | 'held' | 'retrying' | 'stalled';

export interface ScheduledTaskSegment {
  channel: number;
  segmentStart: string;
  segmentEnd: string;
}

export interface ScheduledTaskActivePass extends ScheduledTaskSegment {
  frames: number;
  expectedFrames: number;
  opening: boolean;
  complete: boolean;
  manifestBytes: number;
  startedAt: string;
  elapsedMs: number;
  bytesRead: number;
  lastDataAt: string | null;
  noDataForMs: number | null;
  lastFrameAt: string | null;
  sinceLastFrameMs: number | null;
}

export interface ScheduledTaskLastPass extends ScheduledTaskSegment {
  frames: number;
  complete: boolean;
  outcome: 'complete' | 'partial' | 'cancelled' | 'busy' | 'error' | 'no-frames';
  reason: string | null;
  endedAt: string;
  durationMs: number;
  bytesRead: number;
}

export interface ScheduledTasksDocument {
  name: string;
  state: ScheduledTaskState;
  active: ScheduledTaskActivePass | null;
  queue: ScheduledTaskSegment[];
  queueCount: number;
  lastPass: ScheduledTaskLastPass | null;
  diagnosis: {
    stalled: boolean;
    reason: 'download-opening' | 'download-silent' | 'no-frames' | null;
    detail: string | null;
  };
  liveView: { active: boolean; channels: number };
  playbackActive: boolean;
  /** True when the operator paused previews from this page. */
  held: boolean;
  retentionDays: number;
  storageBytes: number;
  intervalSeconds: number;
  updatedAt: string;
}

/** Pause or resume previews; returns the refreshed task state. */
export function setScheduledTaskPaused(
  paused: boolean,
  csrfToken: string,
): Promise<ScheduledTasksDocument> {
  return apiFetch<ScheduledTasksDocument>(`/api/scheduled-tasks/${paused ? 'pause' : 'resume'}`, {
    method: 'POST',
    csrfToken,
  });
}

export function scheduledTaskStateLabel(state: ScheduledTaskState): string {
  switch (state) {
    case 'working':
      return 'Working';
    case 'live':
      return 'Paused for live view';
    case 'paused':
      return 'Paused for playback';
    case 'held':
      return 'Paused';
    case 'retrying':
      return 'Waiting to retry';
    case 'stalled':
      return 'Stalled';
    default:
      return 'Idle';
  }
}
