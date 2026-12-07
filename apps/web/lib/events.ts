export interface RecentEvent {
  id: string;
  channel: number;
  kind: 'recording';
  start: string;
  end: string;
  codec: string;
  playbackUri: string;
  source: 'continuous' | 'motion' | 'alarm' | 'manual' | 'unknown';
}

export interface EventsDocument {
  polledAt: string;
  pollIntervalSeconds: number;
  latencySeconds: number;
  realtime: boolean;
  /** The device clock is preferred because recordings use it, even when it is wrong. */
  clockSource?: 'device' | 'server';
  window: { start: string; end: string; minutes: number } | null;
  items: RecentEvent[];
  failedChannels: number[];
}

/** Documented product behaviour: these events are polled, never pushed. */
export const EVENTS_POLL_MS = 45_000;

/** Windows offered by the Events page; the middle value is the default. */
export const EVENT_WINDOWS = [5, 15, 60] as const;
export const EVENT_DEFAULT_WINDOW = 15;
export const EVENTS_PAGE_SIZE = 10;

export function sourceLabel(source: RecentEvent['source']): string {
  switch (source) {
    case 'continuous':
      return 'Continuous';
    case 'motion':
      return 'Motion';
    case 'alarm':
      return 'Alarm';
    case 'manual':
      return 'Manual';
    default:
      return 'Recording';
  }
}

export function eventClock(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return value.slice(11, 19);
  return new Date(ms).toISOString().slice(11, 19);
}

/** Rows are keyed by playback URI so a repeated poll cannot duplicate one. */
export function mergeEventPages(previous: RecentEvent[], incoming: RecentEvent[]): RecentEvent[] {
  const seen = new Set(incoming.map((event) => event.playbackUri));
  return [...incoming, ...previous.filter((event) => !seen.has(event.playbackUri))];
}
