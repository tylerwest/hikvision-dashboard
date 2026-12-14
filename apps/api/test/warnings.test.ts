import { describe, expect, it } from 'vitest';
import { buildWarnings } from '../src/lib/warnings.js';
import type { HealthDocument } from '../src/lib/health.js';
import type { SystemNetwork, SystemTime } from '../src/lib/system.js';

const NOW = '2026-12-07T12:00:00.000Z';

function health(overrides: Partial<HealthDocument> = {}): HealthDocument {
  return {
    degraded: false,
    checkedAt: NOW,
    accountLock: null,
    device: { model: 'TEST-NVR', firmware: 'TEST-FIRMWARE', deviceType: 'NVR' },
    clock: { deviceTime: NOW, serverTime: NOW, skewSeconds: 0, ok: true },
    storage: {
      status: 'ok',
      capacityMb: 1000,
      freeMb: 500,
      usedMb: 500,
      workMode: 'quota',
      rolling: true,
      ok: true,
    },
    channels: [{ id: 1, name: 'Front Door', online: true }],
    media: { reachable: true, checkedAt: NOW },
    networkRxBytesPerSecond: null,
    warnings: [],
    ...overrides,
  };
}

describe('buildWarnings', () => {
  it('warns when the device clock is outside tolerance', () => {
    const warnings = buildWarnings({
      health: health({
        clock: { deviceTime: NOW, serverTime: NOW, skewSeconds: -305, ok: false },
      }),
      nowMs: Date.parse(NOW),
    });

    expect(warnings).toContainEqual({
      id: 'clock',
      severity: 'warn',
      message: 'The device clock is 5 minutes behind.',
      href: '/system/time',
    });
  });

  it('speaks in seconds below two minutes, ahead and behind', () => {
    const behind = buildWarnings({
      health: health({
        clock: { deviceTime: NOW, serverTime: NOW, skewSeconds: -90, ok: false },
      }),
      nowMs: Date.parse(NOW),
    });
    expect(behind).toContainEqual({
      id: 'clock',
      severity: 'warn',
      message: 'The device clock is 90 seconds behind.',
      href: '/system/time',
    });

    const ahead = buildWarnings({
      health: health({
        clock: { deviceTime: NOW, serverTime: NOW, skewSeconds: 600, ok: false },
      }),
      nowMs: Date.parse(NOW),
    });
    expect(ahead).toContainEqual({
      id: 'clock',
      severity: 'warn',
      message: 'The device clock is 10 minutes ahead.',
      href: '/system/time',
    });

    const oneSecond = buildWarnings({
      health: health({
        clock: { deviceTime: NOW, serverTime: NOW, skewSeconds: 1, ok: false },
      }),
      nowMs: Date.parse(NOW),
    });
    expect(oneSecond).toContainEqual({
      id: 'clock',
      severity: 'warn',
      message: 'The device clock is 1 second ahead.',
      href: '/system/time',
    });
  });

  it('names the device time when the calendar is obviously wrong', () => {
    const deviceTime = '1970-01-01T00:00:00.000Z';
    const warnings = buildWarnings({
      health: health({
        clock: { deviceTime, serverTime: NOW, skewSeconds: -1767225600, ok: false },
      }),
      nowMs: Date.parse(NOW),
    });

    expect(warnings).toContainEqual({
      id: 'clock',
      severity: 'warn',
      message: `The device clock is set to ${deviceTime}; set the date and time on the device.`,
      href: '/system/time',
    });
  });

  it('names the device time when the skew exceeds thirty days', () => {
    const warnings = buildWarnings({
      health: health({
        clock: {
          deviceTime: NOW,
          serverTime: NOW,
          skewSeconds: -(31 * 24 * 60 * 60),
          ok: false,
        },
      }),
      nowMs: Date.parse(NOW),
    });

    expect(warnings).toContainEqual({
      id: 'clock',
      severity: 'warn',
      message: `The device clock is set to ${NOW}; set the date and time on the device.`,
      href: '/system/time',
    });
  });

  it.each([
    {
      name: '-119s is still seconds',
      deviceTime: NOW,
      skewSeconds: -119,
      message: 'The device clock is 119 seconds behind.',
    },
    {
      name: '-120s switches to minutes',
      deviceTime: NOW,
      skewSeconds: -120,
      message: 'The device clock is 2 minutes behind.',
    },
    {
      name: '-121s rounds to 2 minutes',
      deviceTime: NOW,
      skewSeconds: -121,
      message: 'The device clock is 2 minutes behind.',
    },
    {
      name: '-86400s is 1 day',
      deviceTime: NOW,
      skewSeconds: -86400,
      message: 'The device clock is 1 day behind.',
    },
    {
      name: '-2592000s (30 days) stays in the days branch',
      deviceTime: NOW,
      skewSeconds: -2592000,
      message: 'The device clock is 30 days behind.',
    },
    {
      name: '-2592001s (past 30 days) names the device time',
      deviceTime: NOW,
      skewSeconds: -2592001,
      message: `The device clock is set to ${NOW}; set the date and time on the device.`,
    },
    {
      name: 'device year 2019 names the device time',
      deviceTime: '2019-12-07T12:00:00.000Z',
      skewSeconds: -305,
      message:
        'The device clock is set to 2019-12-07T12:00:00.000Z; set the date and time on the device.',
    },
    {
      name: 'device year 2020 uses the normal skew wording',
      deviceTime: '2020-12-07T12:00:00.000Z',
      skewSeconds: -305,
      message: 'The device clock is 5 minutes behind.',
    },
  ])('clock boundaries: $name', ({ deviceTime, skewSeconds, message }) => {
    const warnings = buildWarnings({
      health: health({ clock: { deviceTime, serverTime: NOW, skewSeconds, ok: false } }),
      nowMs: Date.parse(NOW),
    });

    expect(warnings).toContainEqual({
      id: 'clock',
      severity: 'warn',
      message,
      href: '/system/time',
    });
  });

  it('says the clock could not be read when the device time is unparseable', () => {
    for (const clock of [
      { deviceTime: 'not-a-time', serverTime: NOW, skewSeconds: -300, ok: false },
      { deviceTime: NOW, serverTime: NOW, skewSeconds: Number.NaN, ok: false },
    ]) {
      const warnings = buildWarnings({
        health: health({ clock }),
        nowMs: Date.parse(NOW),
      });

      expect(warnings).toContainEqual({
        id: 'clock',
        severity: 'warn',
        message:
          'The dashboard could not read the device clock; set the date and time on the device.',
        href: '/system/time',
      });
    }
  });

  it('warns when the media plane is unreachable', () => {
    const warnings = buildWarnings({
      health: health({ media: { reachable: false, checkedAt: NOW } }),
      nowMs: Date.parse(NOW),
    });

    expect(warnings).toContainEqual({
      id: 'media',
      severity: 'warn',
      message: 'Live and playback media is unreachable.',
      href: '/',
    });
  });

  it('does not warn when the clock and media are healthy', () => {
    const warnings = buildWarnings({ health: health(), nowMs: Date.parse(NOW) });

    expect(warnings.map((warning) => warning.id)).not.toContain('clock');
    expect(warnings.map((warning) => warning.id)).not.toContain('media');
  });

  it('keeps the existing NTP, storage, UPnP, and offline warnings', () => {
    const warnings = buildWarnings({
      health: health({
        storage: {
          status: 'error',
          capacityMb: 1000,
          freeMb: 0,
          usedMb: 1000,
          workMode: 'quota',
          rolling: false,
          ok: false,
        },
        channels: [
          { id: 1, name: 'Front Door', online: true },
          { id: 2, name: 'Back Door', online: false },
        ],
      }),
      network: { upnpEnabled: true } as unknown as SystemNetwork,
      time: { timeMode: 'NTP', ntpConfigured: false } as unknown as SystemTime,
      nowMs: Date.parse(NOW),
    });

    expect(warnings.map((warning) => warning.id)).toEqual(['ntp', 'storage', 'upnp', 'offline']);
  });
});
