import type { RecordingItem } from '../isapi/recordings.js';

export type EventSource = 'continuous' | 'motion' | 'alarm' | 'manual' | 'unknown';

export interface RecentEvent {
  id: string;
  channel: number;
  kind: 'recording';
  start: string;
  end: string;
  codec: string;
  playbackUri: string;
  source: EventSource;
}

/** Label the archive metadata honestly; never assume a motion feed. */
export function recordingSource(metadata: string | null | undefined): EventSource {
  const value = (metadata ?? '').toLowerCase();
  if (value.includes('motion')) return 'motion';
  if (value.includes('alarm')) return 'alarm';
  if (value.includes('manual')) return 'manual';
  if (value.includes('timing') || value.includes('continuous')) return 'continuous';
  return 'unknown';
}

export interface EventWindow {
  start: string;
  end: string;
  minutes: number;
}

/**
 * Polling policy documented to the user: delayed, never real-time. The web
 * Events view polls on this cadence (STATUS_MS in apps/web/lib/refresh.ts).
 */
export const EVENT_POLICY = {
  pollIntervalSeconds: 15,
  defaultWindowMinutes: 15,
  maxWindowMinutes: 60,
  maxItems: 200,
} as const;

export function eventWindow(
  nowMs: number,
  minutes: number = EVENT_POLICY.defaultWindowMinutes,
): EventWindow {
  const bounded = Math.min(Math.max(minutes, 1), EVENT_POLICY.maxWindowMinutes);
  return {
    start: new Date(nowMs - bounded * 60_000).toISOString(),
    end: new Date(nowMs).toISOString(),
    minutes: bounded,
  };
}

/**
 * Recordings are timestamped by the device clock, which can drift from the
 * server. A server-time window would then miss the archive, so prefer the
 * device clock whenever it parses.
 */
export function eventReferenceMs(
  serverNowMs: number,
  clock: { deviceTime?: string } | null | undefined,
): { nowMs: number; clockSource: 'device' | 'server' } {
  const deviceMs = clock?.deviceTime ? Date.parse(clock.deviceTime) : Number.NaN;
  if (Number.isNaN(deviceMs)) {
    return { nowMs: serverNowMs, clockSource: 'server' };
  }
  return { nowMs: deviceMs, clockSource: 'device' };
}

/**
 * Merge per-channel search results into one recent list. The device can return
 * the same segment twice when a track moves between searches, and pagination
 * can overlap, so the playback URI is the stable identity.
 */
export function mergeEvents(responses: RecordingItem[][]): RecentEvent[] {
  const seen = new Set<string>();
  const events: RecentEvent[] = [];
  for (const items of responses) {
    for (const item of items) {
      if (seen.has(item.playbackUri)) continue;
      seen.add(item.playbackUri);
      events.push({
        id: item.playbackUri,
        channel: item.channel,
        kind: 'recording',
        start: item.start,
        end: item.end,
        codec: item.codec,
        playbackUri: item.playbackUri,
        source: recordingSource(item.metadata),
      });
    }
  }
  events.sort((left, right) => Date.parse(right.start) - Date.parse(left.start));
  return events;
}
