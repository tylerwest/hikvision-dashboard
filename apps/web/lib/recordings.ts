/** Mirrors the recording and export contracts. */

export interface RecordingDaysDocument {
  days: number[];
  recordType: string;
}

export interface RecordingItem {
  channel: number;
  trackId: number;
  start: string;
  end: string;
  codec: string;
  /** Device playback URI. It never contains credentials. */
  playbackUri: string;
  name: string | null;
  size: number | null;
}

export interface RecordingsDocument {
  items: RecordingItem[];
  window?: { start: string; end: string };
  cursor: null;
}

export interface PlaybackSession {
  stream: string;
  channel: number;
  start: string;
  end: string;
  createdAt: string;
  /** Same-origin fragmented MP4 used when recorded RTSP is unavailable. */
  mediaPath?: string;
}

export type ExportStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

export interface ExportJob {
  id: string;
  channel: number;
  start: string;
  end: string;
  format: 'mp4';
  status: ExportStatus;
  progress: number;
  bytes: number | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export type ThumbnailState = 'missing' | 'indexing' | 'partial' | 'complete' | 'busy' | 'error';

export interface ThumbnailProgressDocument {
  state: ThumbnailState;
  frames: Array<{ at: string; bytes: number }>;
  complete: boolean;
}

/** Developer view of the preview render slot. */
export interface ThumbnailQueueEntry {
  channel: number;
  segmentStart: string;
  segmentEnd: string;
  priorityAt: string | null;
  frames: number;
  expectedFrames: number;
  deferredFrames: number;
  tee: boolean;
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

export type ThumbnailPassOutcome =
  'complete' | 'partial' | 'cancelled' | 'preempted' | 'error' | 'no-frames';

export interface ThumbnailLastPass {
  channel: number;
  segmentStart: string;
  segmentEnd: string;
  frames: number;
  complete: boolean;
  outcome: ThumbnailPassOutcome;
  reason: string | null;
  endedAt: string;
  durationMs: number;
  bytesRead: number;
}

export type ThumbnailStallReason =
  'download-opening' | 'download-silent' | 'no-frames' | 'tee-idle' | 'pending-orphaned';

export interface ThumbnailQueueDocument {
  active: ThumbnailQueueEntry | null;
  pending: {
    channel: number;
    segmentStart: string;
    segmentEnd: string;
    at: string | null;
    waitingMs: number;
  } | null;
  lastPass: ThumbnailLastPass | null;
  diagnosis: {
    stalled: boolean;
    reason: ThumbnailStallReason | null;
    detail: string | null;
  };
  intervalSeconds: number;
  deviceBusy: boolean;
}

/** Starts (or reports) the preview index for one recorded segment. */
export function thumbnailIndexUrl(item: RecordingItem, atMs?: number): string {
  const params = new URLSearchParams({
    channel: String(item.channel),
    segmentStart: item.start,
    segmentEnd: item.end,
    playbackUri: item.playbackUri,
  });
  if (atMs !== undefined) params.set('at', new Date(atMs).toISOString());
  return `/api/recordings/thumbnails?${params.toString()}`;
}

/** The indexed frame at or before `at`, or 404 when none is close enough. */
export function thumbnailUrl(item: RecordingItem, atMs: number): string {
  const params = new URLSearchParams({
    channel: String(item.channel),
    segmentStart: item.start,
    at: new Date(atMs).toISOString(),
  });
  return `/api/recordings/thumbnail?${params.toString()}`;
}

/** The recording whose span contains `atMs`, or the closest before it. */
export function recordingAt(recordings: RecordingItem[], atMs: number): RecordingItem | null {
  let best: RecordingItem | null = null;
  for (const item of recordings) {
    const start = Date.parse(item.start);
    const end = Date.parse(item.end);
    if (Number.isNaN(start) || Number.isNaN(end)) continue;
    if (atMs >= start && atMs <= end) return item;
    if (atMs > end && (!best || end > Date.parse(best.end))) best = item;
  }
  return best;
}

export function recordingDurationSeconds(item: RecordingItem): number {
  const start = Date.parse(item.start);
  const end = Date.parse(item.end);
  return Number.isNaN(start) || Number.isNaN(end) ? 0 : Math.max(0, (end - start) / 1_000);
}

export function recordingLabel(item: RecordingItem): string {
  const start = item.start.slice(11, 19);
  const end = item.end.slice(11, 19);
  return `CH ${item.channel} · ${start}–${end}`;
}

export function isTerminalExport(status: ExportStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'canceled';
}

export function exportFilename(job: ExportJob): string {
  const stamp = job.start.replace(/[:]/g, '').replace(/-/g, '');
  return `channel${job.channel}_${stamp}.mp4`;
}
