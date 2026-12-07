import { describe, expect, it } from 'vitest';
import {
  TIMEZONE_PRESETS,
  canonicalTimezone,
  isAcceptedTimezone,
  timezoneOffsets,
} from '../src/lib/timezones.js';

describe('time zone presets', () => {
  it('uses the IANA zone list', () => {
    const edmonton = TIMEZONE_PRESETS.find((preset) => preset.id === 'America/Edmonton');
    expect(edmonton).toMatchObject({
      group: 'North America',
      label: 'America/Edmonton',
      token: 'CST+6:00:00',
    });
    expect(TIMEZONE_PRESETS.length).toBeGreaterThan(300);
    expect(TIMEZONE_PRESETS.some((preset) => preset.id === 'UTC')).toBe(true);
  });

  it('keeps America/Edmonton on UTC-6 year-round', () => {
    const edmonton = TIMEZONE_PRESETS.find((preset) => preset.id === 'America/Edmonton');
    expect(edmonton?.token).not.toContain('DST');
    expect(timezoneOffsets(edmonton!.token)).toEqual([-360]);
  });

  it('keeps the US Mountain zone on daylight saving and Phoenix fixed', () => {
    const denver = TIMEZONE_PRESETS.find((preset) => preset.id === 'America/Denver');
    const phoenix = TIMEZONE_PRESETS.find((preset) => preset.id === 'America/Phoenix');
    expect(denver?.token).toContain('MDT');
    expect(timezoneOffsets(denver!.token).sort((a, b) => a - b)).toEqual([-420, -360]);
    expect(timezoneOffsets(phoenix!.token)).toEqual([-420]);
  });

  it('accepts only generated firmware tokens', () => {
    expect(isAcceptedTimezone('CST+6:00:00')).toBe(true);
    expect(isAcceptedTimezone('America/Edmonton')).toBe(false);
  });

  it('normalizes the firmware read-back form', () => {
    expect(canonicalTimezone('MST+7:00:00MDT06:00:00,M3.2.0/02:00:00,M11.1.0/02:00:00')).toBe(
      canonicalTimezone('MST+7:00:00MDT+6:00:00,M3.2.0/02:00:00,M11.1.0/02:00:00'),
    );
  });
});
