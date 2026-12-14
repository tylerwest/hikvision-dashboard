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
/**
 * Mirrors EVENT_POLICY.maxItems in apps/api/src/lib/events.ts (200):
 * mergeEventPages caps its result at this so merged rows never exceed
 * what a single API poll can return.
 */
export const EVENTS_MAX_ITEMS = 200;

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

type EventWindow = { start: string; end: string };

/**
 * Keep rows whose recording interval overlaps the window, so a segment that
 * began before the window but is still recording stays visible. A row with an
 * unparseable end is kept when its start is in range; a row with an
 * unparseable start is kept (mergeEventPages bounds those separately). A null
 * window means the poll was incomplete, so nothing is kept.
 */
export function pruneEventsToWindow(
  items: RecentEvent[],
  window: EventWindow | null | undefined,
): RecentEvent[] {
  if (window === null) return [];
  if (!window) return items;
  const windowStartMs = Date.parse(window.start);
  const windowEndMs = Date.parse(window.end);
  if (Number.isNaN(windowStartMs) || Number.isNaN(windowEndMs)) return [];
  return items.filter((event) => {
    const startMs = Date.parse(event.start);
    if (Number.isNaN(startMs)) return true;
    const endMs = Date.parse(event.end);
    if (Number.isNaN(endMs)) return startMs >= windowStartMs && startMs <= windowEndMs;
    return startMs <= windowEndMs && endMs >= windowStartMs;
  });
}

/**
 * Rows are keyed by playback URI so a repeated poll cannot duplicate one.
 * The merged list is pruned to the current window and kept newest first,
 * so stale rows from an earlier window do not stay visible or accumulate.
 * Unparseable rows from earlier polls are dropped, and the result is capped
 * at EVENTS_MAX_ITEMS so page growth is bounded.
 */
export function mergeEventPages(
  previous: RecentEvent[],
  incoming: RecentEvent[],
  window?: EventWindow | null,
): RecentEvent[] {
  const seen = new Set(incoming.map((event) => event.playbackUri));
  const merged = [...incoming, ...previous.filter((event) => !seen.has(event.playbackUri))];
  const sorted = pruneEventsToWindow(merged, window).sort((a, b) => {
    const aMs = Date.parse(a.start);
    const bMs = Date.parse(b.start);
    // Malformed starts sort last so "newest first" holds for parseable rows.
    if (Number.isNaN(aMs) && Number.isNaN(bMs)) return 0;
    if (Number.isNaN(aMs)) return 1;
    if (Number.isNaN(bMs)) return -1;
    return bMs - aMs;
  });
  return sorted
    .filter((event) => !Number.isNaN(Date.parse(event.start)) || seen.has(event.playbackUri))
    .slice(0, EVENTS_MAX_ITEMS);
}

function uniqueChannels(failedChannels: number[]): number[] {
  return [...new Set(failedChannels)].sort((a, b) => a - b);
}

function channelList(channels: number[]): string {
  return channels.join(', ').replace(/, ([^,]*)$/, ' and $1');
}

/** Short plain-language notice naming channels that could not be searched. */
export function couldNotSearchMessage(failedChannels: number[]): string {
  const channels = uniqueChannels(failedChannels);
  if (channels.length === 0) return '';
  if (channels.length > 3) return `Could not search ${channels.length} channels.`;
  return `Could not search CH ${channelList(channels)}.`;
}

/** Empty-pane sentence when the archive could not be read for some channels. */
export function archiveCouldNotBeReadMessage(failedChannels: number[]): string {
  const channels = uniqueChannels(failedChannels);
  if (channels.length === 0) return 'The archive could not be read.';
  if (channels.length > 3) return `The archive could not be read for ${channels.length} channels.`;
  return `The archive could not be read for CH ${channelList(channels)}.`;
}
