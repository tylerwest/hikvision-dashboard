import { describe, expect, it, vi } from 'vitest';
import { ENDPOINTS } from '../src/isapi/endpoints.js';
import { IsapiLockedError } from '../src/isapi/errors.js';
import { HealthService, type HealthClient } from '../src/lib/health.js';

class StubClient implements HealthClient {
  calls: string[] = [];

  constructor(
    private readonly documents: Record<string, unknown>,
    readonly failing: Set<string> = new Set(),
  ) {}

  async get<T>(path: string): Promise<T> {
    this.calls.push(path);
    if (this.failing.has(path)) throw new Error(`device unavailable: ${path}`);
    if (!(path in this.documents)) throw new Error(`unexpected path: ${path}`);
    return this.documents[path] as T;
  }
}

function documents(): Record<string, unknown> {
  return {
    [ENDPOINTS.deviceInfo]: {
      DeviceInfo: {
        model: 'TEST-NVR-MODEL',
        firmwareVersion: 'TEST-FIRMWARE',
        firmwareReleasedDate: 'build YYYYMMDD',
        deviceType: 'IPC',
      },
    },
    [ENDPOINTS.channelsStatus]: {
      InputProxyChannelStatusList: {
        InputProxyChannelStatus: [
          {
            id: '1',
            online: 'true',
            streamingProxyChannelIdList: { streamingProxyChannelId: ['101', '102'] },
          },
          {
            id: '2',
            online: 'true',
            streamingProxyChannelIdList: { streamingProxyChannelId: ['201', '202'] },
          },
          { id: '3', online: 'false', streamingProxyChannelIdList: {} },
          { id: '4', online: 'false', streamingProxyChannelIdList: {} },
        ],
      },
    },
    [ENDPOINTS.channels]: {
      InputProxyChannelList: {
        InputProxyChannel: [
          { id: '1', name: 'Front Door' },
          { id: '2', name: 'Back Door' },
        ],
      },
    },
    [ENDPOINTS.storage]: {
      storage: {
        hddList: {
          hdd: { id: '1', status: 'ok', capacity: '953869', freeSpace: '0' },
        },
      },
    },
    [ENDPOINTS.time]: {
      Time: { localTime: '1970-05-12T00:23:18-07:00', timeMode: 'NTP' },
    },
    [ENDPOINTS.status]: {
      DeviceStatus: {
        currentDeviceTime: '2026-11-09T07:00:00-07:00',
        deviceUpTime: '7200',
        MemoryList: { Memory: { memoryUsage: '156.7', memoryAvailable: '13.1' } },
      },
    },
  };
}

describe('HealthService', () => {
  it('normalizes device, clock, storage, channels, and media', async () => {
    const client = new StubClient(documents());
    const service = new HealthService(client, {
      now: () => Date.parse('2026-11-09T14:00:00Z'),
      mediaCheck: async () => true,
    });

    const health = await service.get();

    expect(client.calls).toHaveLength(6);
    expect(health.degraded).toBe(false);
    expect(health.accountLock).toBeNull();
    expect(health.uptimeSeconds).toBe(7200);
    expect(health.memoryAvailableMb).toBe(13.1);
    expect(health.device).toEqual({
      model: 'TEST-NVR-MODEL',
      firmware: 'TEST-FIRMWARE build YYYYMMDD',
      deviceType: 'IPC',
    });
    expect(health.clock).toMatchObject({
      deviceTime: '1970-05-12T00:23:18-07:00',
      serverTime: '2026-11-09T14:00:00.000Z',
      ok: false,
    });
    expect(health.clock?.skewSeconds).toBeLessThan(-120);
    expect(health.storage).toEqual({
      status: 'ok',
      capacityMb: 953869,
      freeMb: 0,
      usedMb: 953869,
      workMode: null,
      rolling: false,
      ok: false,
    });
    expect(health.channels).toEqual([
      { id: 1, name: 'Front Door', online: true, main: 101, sub: 102 },
      { id: 2, name: 'Back Door', online: true, main: 201, sub: 202 },
      { id: 3, name: 'Camera 3', online: false },
      { id: 4, name: 'Camera 4', online: false },
    ]);
    expect(health.media).toEqual({
      reachable: true,
      checkedAt: '2026-11-09T14:00:00.000Z',
    });
    expect(health.warnings).toEqual([]);
  });

  it('reports the inbound byte rate between builds, null on the first', async () => {
    const client = new StubClient(documents());
    let now = 1_000_000;
    const rx = [1_000_000_000, 1_125_000_000];
    let index = 0;
    const service = new HealthService(client, {
      now: () => now,
      ttlMs: 10_000,
      readRxBytes: () => rx[Math.min(index++, rx.length - 1)] ?? null,
    });

    expect((await service.get()).networkRxBytesPerSecond).toBeNull();
    expect(index).toBe(1);
    // A cached get() within the TTL does not resample.
    expect((await service.get()).networkRxBytesPerSecond).toBeNull();
    expect(index).toBe(1);
    now += 10_000;
    expect((await service.get()).networkRxBytesPerSecond).toBe(12_500_000);
    expect(index).toBe(2);
  });

  it('samples throughput without building health or contacting the device', () => {
    const client = new StubClient(documents());
    let now = 1_000_000;
    const rx = [1_000_000_000, 1_125_000_000];
    let index = 0;
    const service = new HealthService(client, {
      now: () => now,
      readRxBytes: () => rx[Math.min(index++, rx.length - 1)] ?? null,
    });

    expect(service.sampleThroughput()).toBeNull();
    expect(client.calls).toEqual([]);

    now += 10_000;
    expect(service.sampleThroughput()).toBe(12_500_000);
    expect(client.calls).toEqual([]);
  });

  it('caches the document for 10 seconds and coalesces concurrent calls', async () => {
    const client = new StubClient(documents());
    let now = 1_000_000;
    const service = new HealthService(client, { now: () => now, ttlMs: 10_000 });

    const [first, concurrent] = await Promise.all([service.get(), service.get()]);
    expect(first).toBe(concurrent);
    expect(client.calls).toHaveLength(6);

    now += 5_000;
    await service.get();
    expect(client.calls).toHaveLength(6);

    now += 6_000;
    await service.get();
    expect(client.calls).toHaveLength(12);
  });

  it('returns a degraded 200 document when the device is unreachable', async () => {
    const client = new StubClient(documents(), new Set(Object.values(ENDPOINTS)));
    const service = new HealthService(client, { mediaCheck: async () => false });

    const health = await service.get();

    expect(health.degraded).toBe(true);
    expect(health.device).toBeNull();
    expect(health.clock).toBeNull();
    expect(health.storage).toBeNull();
    expect(health.channels).toEqual([]);
    expect(health.media?.reachable).toBe(false);
    expect(health.warnings).toHaveLength(6);
  });

  it('signals device recovery once so live streams can be rebuilt', async () => {
    const client = new StubClient(documents(), new Set(Object.values(ENDPOINTS)));
    let now = 0;
    let recovered = 0;
    const service = new HealthService(client, {
      now: () => now,
      onRecovered: () => {
        recovered += 1;
      },
    });

    await service.get();
    expect(recovered).toBe(0);

    client.failing.clear();
    now += 11_000;
    expect((await service.get()).degraded).toBe(false);
    expect(recovered).toBe(1);

    // A healthy build that follows another healthy one is not a recovery.
    now += 11_000;
    await service.get();
    expect(recovered).toBe(1);
  });

  it('signals recovery when uptime drops between healthy builds (reboot between polls)', async () => {
    const docs = documents();
    const client = new StubClient(docs);
    let now = 0;
    let recovered = 0;
    const service = new HealthService(client, {
      now: () => now,
      onRecovered: () => {
        recovered += 1;
      },
    });

    await service.get();
    expect(recovered).toBe(0);

    // The device rebooted while nobody polled: uptime resets to near zero
    // with no degraded build in between.
    now += 11_000;
    const status = docs[ENDPOINTS.status] as { DeviceStatus: { deviceUpTime: string } };
    status.DeviceStatus.deviceUpTime = '60';
    const after = await service.get();
    expect(after.uptimeSeconds).toBe(60);
    expect(recovered).toBe(1);

    // Steady again from the new boot: no repeated signal.
    now += 11_000;
    await service.get();
    expect(recovered).toBe(1);
  });

  it('signals a device reboot when uptime drops, not when it rises', async () => {
    const docs = documents();
    const client = new StubClient(docs);
    let now = 0;
    const reboots: Array<{ before: number; after: number }> = [];
    const service = new HealthService(client, {
      now: () => now,
      onReboot: (uptime) => {
        reboots.push(uptime);
      },
    });
    const status = docs[ENDPOINTS.status] as { DeviceStatus: { deviceUpTime: string } };

    // The first sample has no previous uptime, so it cannot be a reboot.
    await service.get();
    expect(reboots).toEqual([]);

    // Rising uptime is a steady device.
    now += 11_000;
    status.DeviceStatus.deviceUpTime = '7211';
    await service.get();
    expect(reboots).toEqual([]);

    // A drop means the NVR rebooted between polls.
    now += 11_000;
    status.DeviceStatus.deviceUpTime = '60';
    await service.get();
    expect(reboots).toEqual([{ before: 7211, after: 60 }]);

    // Steady from the new boot: no repeated signal.
    now += 11_000;
    status.DeviceStatus.deviceUpTime = '71';
    await service.get();
    expect(reboots).toHaveLength(1);
  });

  it('keeps polling when the reboot callback throws and does not re-detect the drop', async () => {
    const docs = documents();
    const client = new StubClient(docs);
    let now = 0;
    const logger = { info: vi.fn(), warn: vi.fn() };
    const onReboot = vi.fn(() => {
      throw new Error('audit store unavailable');
    });
    const service = new HealthService(client, { now: () => now, logger, onReboot });
    const status = docs[ENDPOINTS.status] as { DeviceStatus: { deviceUpTime: string } };

    await service.get();
    now += 11_000;
    status.DeviceStatus.deviceUpTime = '60';
    await expect(service.get()).resolves.toMatchObject({ uptimeSeconds: 60 });
    expect(onReboot).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'health reboot callback failed',
    );

    now += 11_000;
    status.DeviceStatus.deviceUpTime = '71';
    await expect(service.get()).resolves.toMatchObject({ uptimeSeconds: 71 });
    expect(onReboot).toHaveBeenCalledTimes(1);
  });

  it('reports a locked device account separately from an offline device', async () => {
    const lockedClient: HealthClient = {
      async get<T>(): Promise<T> {
        throw new IsapiLockedError(900);
      },
    };
    const health = await new HealthService(lockedClient).get();

    expect(health.degraded).toBe(true);
    expect(health.accountLock).toEqual({ retryAfterSeconds: 900 });
    expect(health.device).toBeNull();
  });

  it('tolerates a single endpoint failure without degrading the device', async () => {
    const client = new StubClient(documents(), new Set([ENDPOINTS.storage]));
    const service = new HealthService(client);

    const health = await service.get();

    expect(health.degraded).toBe(false);
    expect(health.device?.model).toBe('TEST-NVR-MODEL');
    expect(health.storage).toBeNull();
    expect(health.warnings).toEqual(['storage']);
  });

  it('reports media reachability independently of the NVR document', async () => {
    const client = new StubClient(documents());
    const service = new HealthService(client, { mediaCheck: async () => false });

    const health = await service.get();

    expect(health.degraded).toBe(false);
    expect(health.device?.model).toBe('TEST-NVR-MODEL');
    expect(health.media).toMatchObject({ reachable: false });
    expect(health.warnings).toEqual([]);
  });

  it('treats a throwing media probe as unreachable', async () => {
    const service = new HealthService(new StubClient(documents()), {
      mediaCheck: async () => {
        throw new Error('go2rtc down');
      },
    });

    expect((await service.get()).media?.reachable).toBe(false);
  });

  it('logs degraded and recovered transitions once, with failure detail', async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const client = new StubClient(documents(), new Set(Object.values(ENDPOINTS)));
    let now = 0;
    const service = new HealthService(client, { now: () => now, logger });

    await service.get();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'device.degraded',
        failures: expect.arrayContaining([
          expect.objectContaining({ name: 'deviceInfo', consecutive: 1 }),
        ]),
      }),
      'device.degraded',
    );

    // Still degraded on the next build: no duplicate transition line.
    now += 11_000;
    await service.get();
    expect(logger.warn.mock.calls.filter((call) => call[1] === 'device.degraded')).toHaveLength(1);

    client.failing.clear();
    now += 11_000;
    await service.get();
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'device.recovered', rebooted: false }),
      'device.recovered',
    );
    expect(service.transitions().map((entry) => entry.event)).toEqual([
      'device.degraded',
      'device.recovered',
    ]);
    expect(service.failureCountsSnapshot()).toEqual({});
  });

  it('logs channel flips and producerless media streams', async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const docs = documents();
    const client = new StubClient(docs);
    let now = 0;
    let streams = [{ name: 'ch1_sub', producers: 1, consumers: 1 }];
    const service = new HealthService(client, {
      now: () => now,
      logger,
      mediaCheck: async () => ({ reachable: true, streams }),
    });

    await service.get();

    now += 11_000;
    const statusList = docs[ENDPOINTS.channelsStatus] as {
      InputProxyChannelStatusList: { InputProxyChannelStatus: Array<{ online: string }> };
    };
    const first = statusList.InputProxyChannelStatusList.InputProxyChannelStatus[0];
    if (first) first.online = 'false';
    streams = [{ name: 'ch1_sub', producers: 0, consumers: 1 }];
    await service.get();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'channel.offline', channel: 1 }),
      'channel.offline',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'media.producerless', stream: 'ch1_sub' }),
      'media.producerless',
    );

    now += 11_000;
    if (first) first.online = 'true';
    streams = [{ name: 'ch1_sub', producers: 1, consumers: 1 }];
    await service.get();
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'channel.online', channel: 1 }),
      'channel.online',
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'media.producer_restored', stream: 'ch1_sub' }),
      'media.producer_restored',
    );
  });

  it('logs device.locked when the account locks', async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const lockedClient: HealthClient = {
      async get<T>(): Promise<T> {
        throw new IsapiLockedError(900);
      },
    };
    await new HealthService(lockedClient, { logger }).get();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'device.locked', retryAfterSeconds: 900 }),
      'device.locked',
    );
  });
});
