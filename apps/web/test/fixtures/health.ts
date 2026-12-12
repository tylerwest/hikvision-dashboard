/**
 * One health document for the mocked Playwright suites. The real API returns
 * this shape; keep new fields here so the shell is exercised against the same
 * contract the container serves.
 */
export interface HealthFixtureOptions {
  checkedAt?: string;
  skewSeconds?: number;
  channels?: Array<Record<string, unknown>>;
  degraded?: boolean;
  warnings?: string[];
  media?: { reachable: boolean; checkedAt: string } | null;
  accountLock?: { retryAfterSeconds: number } | null;
  networkRxBytesPerSecond?: number | null;
}

export function healthDocument(options: HealthFixtureOptions = {}) {
  const checkedAt = options.checkedAt ?? '2026-12-01T12:00:00.000Z';

  return {
    degraded: options.degraded ?? false,
    checkedAt,
    accountLock: options.accountLock ?? null,
    device: {
      model: 'TEST-NVR-MODEL',
      firmware: 'TEST-FIRMWARE',
      deviceType: 'IPC',
    },
    clock: {
      deviceTime: '1970-05-12T00:23:18-07:00',
      serverTime: checkedAt,
      skewSeconds: options.skewSeconds ?? -1_795_812_000,
      ok: false,
    },
    storage: { status: 'ok', capacityMb: 953869, freeMb: 0, usedMb: 953869, ok: false },
    channels: options.channels ?? [
      { id: 1, name: 'Front Door', online: true, main: 101, sub: 102 },
      { id: 2, name: 'Back Door', online: true, main: 201, sub: 202 },
      { id: 3, name: 'Camera 3', online: false },
      { id: 4, name: 'Camera 4', online: false },
    ],
    media: options.media ?? { reachable: true, checkedAt },
    networkRxBytesPerSecond:
      'networkRxBytesPerSecond' in options ? options.networkRxBytesPerSecond : 12_500_000,
    warnings: options.warnings ?? [],
  };
}
