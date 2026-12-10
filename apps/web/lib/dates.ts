/** UTC helpers for device dates. Playback timestamps are UTC on the wire. */

export function parseIso(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  return Date.parse(value);
}

export function dayWindow(
  year: number,
  month: number,
  day: number,
): {
  startMs: number;
  endMs: number;
  start: string;
  end: string;
} {
  const startMs = Date.UTC(year, month - 1, day, 0, 0, 0);
  const endMs = Date.UTC(year, month - 1, day, 23, 59, 59);
  return {
    startMs,
    endMs,
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
  };
}

export function monthLabel(year: number, month: number): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, 1)));
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function firstWeekday(year: number, month: number): number {
  return new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
}

export function shiftMonth(
  year: number,
  month: number,
  delta: number,
): { year: number; month: number } {
  const date = new Date(Date.UTC(year, month - 1 + delta, 1));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1 };
}

export function formatClock(value: string | number): string {
  const ms = typeof value === 'number' ? value : parseIso(value);
  if (Number.isNaN(ms)) return '--:--:--';
  return new Date(ms).toISOString().slice(11, 19);
}

export function formatDate(value: string | number): string {
  const ms = typeof value === 'number' ? value : parseIso(value);
  if (Number.isNaN(ms)) return 'unknown date';
  return new Date(ms).toISOString().slice(0, 10);
}

/** Short weekday and date, e.g. `Wed, Dec 9`, in device (UTC) time. */
export function formatDay(value: string | number): string {
  const ms = typeof value === 'number' ? value : parseIso(value);
  if (Number.isNaN(ms)) return 'unknown day';
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(ms));
}

export function durationLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0 s';
  const whole = Math.round(seconds);
  const hours = Math.floor(whole / 3_600);
  const minutes = Math.floor((whole % 3_600) / 60);
  const secs = whole % 60;
  if (hours > 0) return `${hours} h ${minutes} min`;
  if (minutes > 0) return `${minutes} min ${secs} s`;
  return `${secs} s`;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
