import { randomUUID } from 'node:crypto';
import { ENDPOINTS } from './endpoints.js';
import { IsapiParseError } from './errors.js';
import { asArray, asRecord, child, textValue, type XmlRecord } from './xml.js';

export const LOG_SEARCH_ENDPOINT = ENDPOINTS.logSearch;
/** The firmware caps a single response below 64 entries; 50 keeps `hasMore` honest. */
export const LOG_PAGE_SIZE = 50;
export const LOG_MAX_PAGE_SIZE = 50;
/** Upper bound for one export so a click cannot page the device forever. */
export const LOG_EXPORT_MAX = 1_000;

/**
 * The log search is filtered by the same `metaId` prefix the stock UI sends.
 * This firmware spells Information with an `o`; the label does not.
 */
export const LOG_MAJORS = [
  { token: 'Alarm', label: 'Alarm' },
  { token: 'Exception', label: 'Exception' },
  { token: 'Operation', label: 'Operation' },
  { token: 'Infomation', label: 'Information' },
] as const;

export interface DeviceLogItem {
  /** Device wall-clock time, as returned by the device, labelled UTC. */
  time: string;
  /** `Alarm`, `Exception`, `Operation`, or `Infomation`. */
  major: string;
  /** Raw firmware token, for example `motionStart`. */
  minor: string;
  channel: number | null;
  userName: string | null;
  ipAddress: string | null;
}

export interface DeviceLogQuery {
  major?: string | null;
  minor?: string | null;
  /** Device wall-clock bounds, `YYYY-MM-DDTHH:MM:SS`. */
  start: string;
  end: string;
  offset?: number;
  limit?: number;
}

export interface DeviceLogPage {
  items: DeviceLogItem[];
  offset: number;
  limit: number;
  hasMore: boolean;
}

export interface LogClient {
  post<T>(path: string, body: string): Promise<T>;
}

const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?Z?$/;
const TOKEN = /^[A-Za-z0-9]+$/;
const META_PREFIX = 'log.std-cgi.com';

/** Build the `metaId` filter; a minor type is only meaningful under a major. */
export function logMetaId(major?: string | null, minor?: string | null): string {
  const parts = [META_PREFIX];
  if (major && TOKEN.test(major)) parts.push(major);
  if (major && minor && TOKEN.test(minor)) parts.push(minor);
  return parts.join('/');
}

/** Accept a datetime-local value and emit the `Z`-labelled wall clock the device expects. */
export function wallClock(value: string): string {
  const match = WALL_CLOCK.exec(value);
  if (!match) throw new Error(`invalid wall clock: ${value}`);
  const [, year = '', month = '', day = '', hour = '', minute = '', second = '00'] = match;
  return `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
}

/** Turn a device `...Z` stamp back into a datetime-local value without converting zones. */
export function wallClockFromIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/.exec(value);
  return match?.[1]?.replace(/Z$/, '') ?? null;
}

export interface LogSearchBodyInput {
  major?: string | null;
  minor?: string | null;
  start: string;
  end: string;
  offset: number;
  limit: number;
  searchId?: string;
}

/** Build the `CMSearchDescription`; the firmware ignores the correctly spelled cursor. */
export function logSearchBody(input: LogSearchBodyInput): string {
  const searchId = input.searchId ?? `{${randomUUID().toUpperCase()}}`;
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<CMSearchDescription>' +
    `<searchID>${searchId}</searchID>` +
    `<metaId>${logMetaId(input.major, input.minor)}</metaId>` +
    '<timeSpanList><timeSpan>' +
    `<startTime>${wallClock(input.start)}</startTime>` +
    `<endTime>${wallClock(input.end)}</endTime>` +
    '</timeSpan></timeSpanList>' +
    `<maxResults>${input.limit}</maxResults>` +
    `<searchResultPostion>${input.offset}</searchResultPostion>` +
    '</CMSearchDescription>'
  );
}

export interface ParsedLogPage {
  items: DeviceLogItem[];
  hasMore: boolean;
}

export function parseLogSearch(document: unknown, limit: number): ParsedLogPage {
  const root = asRecord(document);
  if (Object.keys(root)[0] === 'ResponseStatus') {
    throw new IsapiParseError(LOG_SEARCH_ENDPOINT, new Error('device returned an error'));
  }
  const result = asRecord(root.CMSearchResult ?? document);
  const matches = asArray<XmlRecord>(asRecord(result.matchList).searchMatchItem);

  const items: DeviceLogItem[] = [];
  for (const match of matches) {
    const descriptor = asRecord(child(match, 'logDescriptor'));
    const time = textValue(child(descriptor, 'StartDateTime'));
    if (!time) continue;
    const meta = parseMetaId(textValue(child(descriptor, 'metaId')) ?? '');
    items.push({
      time,
      major: meta.major ?? 'Unknown',
      minor: meta.minor ?? '',
      channel: meta.channel,
      userName: textOrNull(child(descriptor, 'userName')),
      ipAddress: textOrNull(child(descriptor, 'ipAddress')),
    });
  }

  // The firmware reports MORE on the last page too, so page size is the signal.
  return { items, hasMore: items.length >= limit };
}

/** Empty device fields are absent, not empty strings. */
function textOrNull(value: unknown): string | null {
  const text = textValue(value)?.trim();
  return text ? text : null;
}

/** `log.hikvision.com/Alarm/motionStart/1` -> Alarm / motionStart / channel 1. */
export function parseMetaId(metaId: string): {
  major: string | null;
  minor: string | null;
  channel: number | null;
} {
  const parts = metaId.split('/').filter(Boolean).slice(1);
  const last = parts[parts.length - 1];
  const channel = last !== undefined && /^\d+$/.test(last) ? Number(parts.pop()) : null;
  return {
    major: parts[0] ?? null,
    minor: parts[1] ?? null,
    channel,
  };
}

export function majorLabel(token: string): string {
  return LOG_MAJORS.find((entry) => entry.token === token)?.label ?? token;
}

const ACRONYMS = new Set(['ipc', 'hdd', 'ntp', 'ptz', 'vca', 'sadp', 'dhcp', 'ip', 'mac']);

/** `runStatusInfo` -> `Run status info`; keeps known acronyms upper-case. */
export function minorLabel(token: string): string {
  if (!token) return '';
  const words = token
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(' ');
  const [first, ...rest] = words;
  if (!first) return '';
  const head = ACRONYMS.has(first)
    ? first.toUpperCase()
    : first.charAt(0).toUpperCase() + first.slice(1);
  return [head, ...rest].join(' ');
}

export class DeviceLogService {
  private readonly client: LogClient;

  constructor(options: { client: LogClient }) {
    this.client = options.client;
  }

  async search(query: DeviceLogQuery): Promise<DeviceLogPage> {
    const limit = clampLimit(query.limit);
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    const total = await this.total(query);
    if (offset >= total) return { items: [], offset, limit, hasMore: false };
    const count = Math.min(limit, total - offset);
    const items = await this.readAscending(query, total - offset - count, count);
    return { items: items.reverse(), offset, limit, hasMore: offset + count < total };
  }

  /** Read the newest `max` rows for an export, most recent first. */
  async readAll(
    query: Omit<DeviceLogQuery, 'offset' | 'limit'>,
    max = LOG_EXPORT_MAX,
  ): Promise<{ items: DeviceLogItem[]; truncated: boolean }> {
    const total = await this.total(query);
    const count = Math.min(Math.max(0, Math.floor(max)), total);
    const items = await this.readAscending(query, total - count, count);
    return { items: items.reverse(), truncated: total > count };
  }

  private async fetchPage(
    query: Omit<DeviceLogQuery, 'offset' | 'limit'>,
    offset: number,
    limit: number,
  ): Promise<DeviceLogItem[]> {
    const document = await this.client.post<unknown>(
      LOG_SEARCH_ENDPOINT,
      logSearchBody({ ...query, offset, limit }),
    );
    return parseLogSearch(document, limit).items;
  }

  /** Read a contiguous oldest-first segment starting at `offset`. */
  private async readAscending(
    query: Omit<DeviceLogQuery, 'offset' | 'limit'>,
    offset: number,
    count: number,
  ): Promise<DeviceLogItem[]> {
    const items: DeviceLogItem[] = [];
    for (let fetched = 0; fetched < count;) {
      const limit = Math.min(LOG_PAGE_SIZE, count - fetched);
      const page = await this.fetchPage(query, offset + fetched, limit);
      items.push(...page);
      if (page.length < limit) break;
      fetched += limit;
    }
    return items;
  }

  /**
   * Count entries by probing offsets. The device returns oldest first and
   * never reports a total, so the first empty offset is the count: double
   * towards it, then binary-search the gap. This seeks the newest page in
   * O(log n) requests instead of fetching the whole range.
   */
  private async total(query: Omit<DeviceLogQuery, 'offset' | 'limit'>): Promise<number> {
    const first = await this.fetchPage(query, 0, LOG_PAGE_SIZE);
    if (first.length < LOG_PAGE_SIZE) return first.length;
    let known = 0;
    let probe = LOG_PAGE_SIZE;
    while ((await this.fetchPage(query, probe, LOG_PAGE_SIZE)).length > 0) {
      known = probe;
      probe *= 2;
    }
    while (probe - known > 1) {
      const mid = known + Math.floor((probe - known) / 2);
      if ((await this.fetchPage(query, mid, LOG_PAGE_SIZE)).length > 0) known = mid;
      else probe = mid;
    }
    return probe;
  }
}

export function clampLimit(value: number | undefined): number {
  if (!Number.isFinite(value ?? NaN)) return LOG_PAGE_SIZE;
  return Math.min(LOG_MAX_PAGE_SIZE, Math.max(1, Math.floor(value as number)));
}
