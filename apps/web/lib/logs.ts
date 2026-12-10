export interface DeviceLogItem {
  /** Device wall-clock time labelled UTC by the device. */
  time: string;
  major: string;
  minor: string;
  channel: number | null;
  userName: string | null;
  ipAddress: string | null;
}

export interface DeviceLogFilters {
  major: string;
  minor: string;
  /** Device wall-clock bounds, `YYYY-MM-DDTHH:MM:SS`. */
  start: string;
  end: string;
}

export interface DeviceLogPage {
  items: DeviceLogItem[];
  offset: number;
  limit: number;
  hasMore: boolean;
  major: string | null;
  minor: string | null;
  start: string;
  end: string;
}

export const LOG_PAGE_SIZE = 50;
export const LOG_EXPORT_MAX = 1_000;

/** Device tokens; the firmware spells Information with an `o`. */
export const LOG_MAJOR_OPTIONS = [
  { token: '', label: 'All major types' },
  { token: 'Alarm', label: 'Alarm' },
  { token: 'Exception', label: 'Exception' },
  { token: 'Operation', label: 'Operation' },
  { token: 'Infomation', label: 'Information' },
] as const;

export function majorLabel(token: string): string {
  return LOG_MAJOR_OPTIONS.find((entry) => entry.token === token)?.label ?? token;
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

/** `2026-12-10T00:01:57Z` -> `2026-12-10 00:01:57` without any zone conversion. */
export function logTimeLabel(time: string): string {
  return time.replace('T', ' ').replace(/Z$/, '');
}

/** Device wall clock from the health clock, ignoring the offset the device appends. */
export function wallClockFromDeviceTime(deviceTime: string | null | undefined): string | null {
  if (!deviceTime) return null;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/.exec(deviceTime);
  return match?.[1] ?? null;
}

export function localWallClock(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function startOfDay(wallClock: string): string {
  return `${wallClock.slice(0, 10)}T00:00:00`;
}

/** Shift a device wall clock without letting the browser convert zones. */
export function shiftWallClock(value: string, deltaMs: number): string {
  const ms = Date.parse(`${value}Z`);
  if (Number.isNaN(ms)) return value;
  return new Date(ms + deltaMs).toISOString().slice(0, 19);
}

export function logSearchParams(filters: DeviceLogFilters, offset: number): string {
  const params = new URLSearchParams({
    start: filters.start,
    end: filters.end,
    offset: String(offset),
  });
  if (filters.major) params.set('major', filters.major);
  if (filters.major && filters.minor) params.set('minor', filters.minor);
  return params.toString();
}

export function logExportUrl(filters: DeviceLogFilters): string {
  const params = new URLSearchParams({ start: filters.start, end: filters.end });
  if (filters.major) params.set('major', filters.major);
  if (filters.major && filters.minor) params.set('minor', filters.minor);
  return `/api/system/logs/export?${params.toString()}`;
}
