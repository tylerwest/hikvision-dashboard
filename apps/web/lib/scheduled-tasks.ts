/** Mirrors the scheduled-tasks contract for the background preview task. */

export type ScheduledTaskState = 'idle' | 'working' | 'live' | 'paused' | 'retrying' | 'stalled';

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
  retentionDays: number;
  storageBytes: number;
  intervalSeconds: number;
  updatedAt: string;
}

export function scheduledTaskStateLabel(state: ScheduledTaskState): string {
  switch (state) {
    case 'working':
      return 'Working';
    case 'live':
      return 'Paused for live view';
    case 'paused':
      return 'Paused for playback';
    case 'retrying':
      return 'Waiting to retry';
    case 'stalled':
      return 'Stalled';
    default:
      return 'Idle';
  }
}
