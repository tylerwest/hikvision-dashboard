import { GENERATED_TIMEZONE_PRESETS } from './timezone-data.js';

export interface TimezonePreset {
  id: string;
  group: string;
  label: string;
  token: string;
}

/**
 * IANA time-zone identifiers with the POSIX token this firmware stores.
 * Derived from IANA tzdb 2026f; the preset table is maintained directly.
 *
 * Firmware tokens use the ISAPI/POSIX form
 * `STD+H:MM:SS[DST+H:MM:SS,start,end]`. The number after the sign is the time
 * added to local time to reach UTC, so `CST+6:00:00` is UTC-6. The reference
 * device accepts and reads back these tokens; they are validated on save.
 */
export const TIMEZONE_PRESETS: TimezonePreset[] = GENERATED_TIMEZONE_PRESETS;

const TOKEN_PATTERN = /([A-Za-z]+)([+-])(\d{1,2}):(\d{2}):(\d{2})/g;

export function isAcceptedTimezone(token: string): boolean {
  return TIMEZONE_PRESETS.some((preset) => preset.token === token);
}

/**
 * The firmware drops the `+` before a DST offset on read-back
 * (`MDT+6:00:00` becomes `MDT06:00:00`), so compare a normalized form. The
 * DST rule suffix is ignored; the offsets and names carry the zone.
 */
export function canonicalTimezone(token: string): string {
  const parts = [...token.matchAll(/([A-Za-z]+)([+-]?)(\d{1,2}):(\d{2}):(\d{2})/g)].map((match) => {
    const [, name = '', sign = '', hour = '0', minute = '00', second = '00'] = match;
    return (
      `${name.toUpperCase()}${sign === '-' ? '-' : '+'}` +
      `${hour.padStart(2, '0')}:${minute}:${second}`
    );
  });
  return parts.length > 0 ? parts.join('|') : token.trim().toUpperCase();
}

/** UTC offsets in minutes that a token can produce (standard and DST). */
export function timezoneOffsets(token: string): number[] {
  const offsets: number[] = [];
  for (const match of token.matchAll(TOKEN_PATTERN)) {
    const sign = match[2] === '-' ? -1 : 1;
    const minutes = sign * (Number(match[3]) * 60 + Number(match[4]));
    // The token stores "minutes added to local time to reach UTC".
    offsets.push(-minutes);
  }
  return [...new Set(offsets)];
}
