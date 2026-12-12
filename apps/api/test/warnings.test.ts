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
      message: 'The device clock is off by 305 seconds.',
      href: '/system/time',
    });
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
