import { randomUUID } from 'node:crypto';
import { ENDPOINTS } from './endpoints.js';
import { IsapiParseError } from './errors.js';
import { asArray, asRecord, child, numberValue, textValue, type XmlRecord } from './xml.js';

export const RECORDINGS_ENDPOINT = ENDPOINTS.recordSearch;
export const MAX_SEARCH_RESULTS = 2_000;
export const SEARCH_PAGE_SIZE = 40;

export interface RecordingDay {
  day: number;
  record: boolean;
  recordType?: string;
}

export interface RecordingItem {
  channel: number;
  trackId: number;
  start: string;
  end: string;
  codec: string;
  playbackUri: string;
  name: string | null;
  size: number | null;
  /** Archive metadata descriptor, used to label the event source. */
  metadata: string | null;
  /** True when the segment is known corrupt; absent when never checked. */
  corrupt?: boolean;
}

export interface RecordingDaysResult {
  days: number[];
  recordType: string;
}

export interface RecordingSearchResult {
  items: RecordingItem[];
  /** The device window after the ±1 day clock workaround. */
  window: { start: string; end: string };
}

export interface RecordingClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: string): Promise<T>;
}

export interface RecordingsServiceOptions {
  client: RecordingClient;
  ttlMs?: number;
  /** Max cached entries; constructor-only (not env-configurable). */
  cacheMaxEntries?: number;
  now?: () => number;
  /** Days added on each side of an explicit search window. */
  clockWindowDays?: number;
  /** Marks search items whose segment is known corrupt, when wired. */
  corruptChecker?: (segment: { channel: number; start: string }) => Promise<boolean>;
}

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_CACHE_MAX_ENTRIES = 64;

/**
 * Recording search with the device quirks encoded in one place:
 * `searchResultPostion` (sic), MORE/OK pagination, the 1970 clock, and the
 * ±1 day window the stock UI uses while the clock is wrong.
 */
export class RecordingsService {
  private readonly client: RecordingClient;
  private readonly ttlMs: number;
  private readonly cacheMaxEntries: number;
  private readonly now: () => number;
  private readonly clockWindowDays: number;
  private readonly corruptChecker: RecordingsServiceOptions['corruptChecker'];
  private readonly cache = new Map<string, { expiresAt: number; value: unknown }>();

  constructor(options: RecordingsServiceOptions) {
    this.client = options.client;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    const requested = options.cacheMaxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
    this.cacheMaxEntries = Number.isFinite(requested)
      ? Math.max(0, Math.floor(requested))
      : DEFAULT_CACHE_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
    this.clockWindowDays = options.clockWindowDays ?? 1;
    this.corruptChecker = options.corruptChecker;
  }

  async days(channel: number, year: number, month: number): Promise<RecordingDaysResult> {
    const key = `days:${channel}:${year}:${month}`;
    const cached = this.read<RecordingDaysResult>(key);
    if (cached) return cached;

    const document = await this.client.post<unknown>(
      `/ISAPI/ContentMgmt/record/tracks/${recordingTrackId(channel)}/dailyDistribution`,
      dailyDistributionBody(year, month),
    );
    const parsed = parseDailyDistribution(document);
    const value: RecordingDaysResult = {
      days: parsed.filter((day) => day.record).map((day) => day.day),
      recordType: parsed.find((day) => day.record)?.recordType ?? 'time',
    };
    this.write(key, value);
    return value;
  }

  async search(channel: number, start: string, end: string): Promise<RecordingSearchResult> {
    const key = `search:${channel}:${normalizeIso(start)}:${normalizeIso(end)}`;
    const cached = this.read<RecordingSearchResult>(key);
    if (cached) return cached;

    const window = expandSearchWindow(start, end, this.clockWindowDays);
    const items: RecordingItem[] = [];
    const seen = new Set<string>();
    let cursor = 0;

    while (items.length < MAX_SEARCH_RESULTS) {
      const document = await this.client.post<unknown>(
        RECORDINGS_ENDPOINT,
        searchBody({
          trackId: recordingTrackId(channel),
          start: window.start,
          end: window.end,
          cursor,
        }),
      );
      const page = parseSearchResult(document, channel);

      for (const item of page.items) {
        if (items.length >= MAX_SEARCH_RESULTS) break;
        if (seen.has(item.playbackUri)) continue;
        seen.add(item.playbackUri);
        items.push(item);
      }

      if (page.status !== 'MORE' || page.items.length === 0) break;
      cursor += SEARCH_PAGE_SIZE;
    }

    items.sort((left, right) => Date.parse(left.start) - Date.parse(right.start));
    if (this.corruptChecker) {
      const checker = this.corruptChecker;
      await Promise.all(
        items.map(async (item) => {
          try {
            item.corrupt = await checker({ channel: item.channel, start: item.start });
          } catch {
            return;
          }
        }),
      );
    }
    const value: RecordingSearchResult = { items, window };
    this.write(key, value);
    return value;
  }

  invalidate(): void {
    this.cache.clear();
  }

  private read<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.cache.delete(key);
      return null;
    }
    return entry.value as T;
  }

  private write(key: string, value: unknown): void {
    if (this.cacheMaxEntries <= 0) return;
    const now = this.now();
    // Rewriting a key does not grow the cache, so drop it before sizing.
    this.cache.delete(key);
    for (const [entryKey, entry] of this.cache) {
      if (entry.expiresAt <= now) this.cache.delete(entryKey);
    }
    while (this.cache.size >= this.cacheMaxEntries) {
      // Oldest write is evicted first (FIFO under a uniform TTL); Map order
      // breaks expiry ties towards the oldest entry.
      let earliestKey: string | undefined;
      let earliestExpiresAt = Number.POSITIVE_INFINITY;
      for (const [entryKey, entry] of this.cache) {
        if (entry.expiresAt < earliestExpiresAt) {
          earliestExpiresAt = entry.expiresAt;
          earliestKey = entryKey;
        }
      }
      const victim = earliestKey ?? this.cache.keys().next().value;
      if (victim === undefined) break;
      this.cache.delete(victim);
    }
    this.cache.set(key, { expiresAt: now + this.ttlMs, value });
  }
}

export function recordingTrackId(channel: number): number {
  return channel * 100 + 1;
}

export function channelForTrack(trackId: number): number {
  const channel = Math.floor(trackId / 100);
  return Number.isInteger(channel) && channel > 0 ? channel : 1;
}

export function dailyDistributionBody(year: number, month: number): string {
  const monthText = String(month).padStart(2, '0');
  return (
    '<?xml version="1.0" encoding="UTF-8" ?>' +
    `<trackDailyParam><year>${year}</year>` +
    `<monthOfYear>${monthText}</monthOfYear></trackDailyParam>`
  );
}

export interface SearchBodyInput {
  trackId: number;
  start: string;
  end: string;
  cursor: number;
  maxResults?: number;
  searchId?: string;
}

/** Build the `CMSearchDescription` with the protocol's misspelled cursor field. */
export function searchBody(input: SearchBodyInput): string {
  const searchId = input.searchId ?? `{${randomUUID()}}`;
  const maxResults = input.maxResults ?? SEARCH_PAGE_SIZE;
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<CMSearchDescription>' +
    `<searchID>${searchId}</searchID>` +
    `<trackList><trackID>${input.trackId}</trackID></trackList>` +
    '<timeSpanList><timeSpan>' +
    `<startTime>${input.start}</startTime>` +
    `<endTime>${input.end}</endTime>` +
    '</timeSpan></timeSpanList>' +
    `<maxResults>${maxResults}</maxResults>` +
    `<searchResultPostion>${input.cursor}</searchResultPostion>` +
    '<metadataList><metadataDescriptor>//recordType.meta.std-cgi.com</metadataDescriptor></metadataList>' +
    '</CMSearchDescription>'
  );
}

export function parseDailyDistribution(document: unknown): RecordingDay[] {
  const root = asRecord(document);
  const rootName = Object.keys(root)[0];
  if (rootName === 'ResponseStatus') {
    throw new IsapiParseError('/dailyDistribution', new Error('device returned an error'));
  }
  const distribution = asRecord(root.trackDailyDistribution ?? document);
  const days = asArray<XmlRecord>(asRecord(distribution.dayList).day);

  return days
    .map((entry): RecordingDay | null => {
      const day = numberValue(child(entry, 'id')) ?? numberValue(child(entry, 'dayOfMonth'));
      if (day === undefined) return null;
      return {
        day,
        record: textValue(child(entry, 'record'))?.toLowerCase() === 'true',
        recordType: textValue(child(entry, 'recordType')),
      };
    })
    .filter((entry): entry is RecordingDay => entry !== null);
}

export interface ParsedSearchPage {
  status: 'OK' | 'MORE' | 'NO MATCH';
  items: RecordingItem[];
  numOfMatches?: number;
}

export function parseSearchResult(document: unknown, channel: number): ParsedSearchPage {
  const root = asRecord(document);
  if (Object.keys(root)[0] === 'ResponseStatus') {
    throw new IsapiParseError(ENDPOINTS.recordSearch, new Error('device returned an error'));
  }
  const result = asRecord(root.CMSearchResult ?? document);
  const statusText = textValue(child(result, 'responseStatusStrg'))?.toUpperCase();
  const status = statusText === 'MORE' ? 'MORE' : statusText === 'NO MATCH' ? 'NO MATCH' : 'OK';
  const matches = asArray<XmlRecord>(asRecord(result.matchList).searchMatchItem);

  const items: RecordingItem[] = [];
  for (const match of matches) {
    const descriptor = asRecord(child(match, 'mediaSegmentDescriptor'));
    const timeSpan = asRecord(child(match, 'timeSpan'));
    const playbackUri = textValue(child(descriptor, 'playbackURI'));
    const start = textValue(child(timeSpan, 'startTime'));
    const end = textValue(child(timeSpan, 'endTime'));
    if (!playbackUri || !start || !end) continue;

    const parsed = safeUrl(playbackUri);
    const trackId = numberValue(child(match, 'trackID'));
    const metadataRoot = asRecord(child(match, 'metadataMatches'));
    items.push({
      channel: trackId === undefined ? channel : channelForTrack(trackId),
      trackId: trackId ?? recordingTrackId(channel),
      start: normalizeIso(start),
      end: normalizeIso(end),
      codec: textValue(child(descriptor, 'codecType')) ?? 'unknown',
      playbackUri,
      name: parsed?.searchParams.get('name') ?? null,
      size: numberValue(parsed?.searchParams.get('size') ?? undefined) ?? null,
      metadata: textValue(child(metadataRoot, 'metadataDescriptor')) ?? null,
    });
  }

  return {
    status,
    items,
    numOfMatches: numberValue(child(result, 'numOfMatches')),
  };
}

/** Device times are UTC without milliseconds; keep the contract stable. */
export function normalizeIso(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return value;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function expandSearchWindow(
  start: string,
  end: string,
  days: number,
): { start: string; end: string } {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs || days <= 0) {
    return { start: normalizeIso(start), end: normalizeIso(end) };
  }
  const offset = days * 86_400_000;
  const extended = {
    start: new Date(startMs - offset).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    end: new Date(endMs + offset).toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
  return extended;
}

/** `yyyyMMddThhmmssZ`, the format the device expects in playback URLs. */
export function deviceTime(value: string | number): string {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`invalid time: ${value}`);
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

function safeUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
