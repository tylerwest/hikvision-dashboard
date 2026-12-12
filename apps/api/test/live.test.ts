import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import type { ChannelInfo, ChannelService } from '../src/lib/channels.js';
import type { Go2RtcClient } from '../src/lib/go2rtc.js';
import { LiveStreamsService } from '../src/lib/live.js';

const CONFIG = {
  NVR_HOST: '192.0.2.10',
  NVR_USER: 'admin',
  NVR_PASS: 'not-a-real-password',
  NVR_RTSP_PORT: 554,
} as AppConfig;

const CHANNEL = {
  id: 1,
  name: 'Front',
  online: true,
  sourceIp: '192.0.2.6',
  streamIds: [101, 102],
  streams: { main: 'ch1_main', sub: 'ch1_sub' },
  streamParams: {},
  snapshotUrl: '/ISAPI/Streaming/channels/101/picture',
} as unknown as ChannelInfo;

function buildService(sync: () => Promise<unknown>, channelsList: ChannelInfo[] = [CHANNEL]) {
  const channels = {
    list: vi.fn().mockResolvedValue(channelsList),
  } as unknown as ChannelService;
  const go2rtc = {
    syncStreams: vi.fn(sync),
    restartStreams: vi.fn(() => Promise.resolve({ added: [], removed: [], existing: [] })),
  } as unknown as Go2RtcClient;
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const service = new LiveStreamsService({
    channels,
    go2rtc,
    config: CONFIG,
    logger,
    intervalMs: 300_000,
    retryBaseMs: 2_000,
    retryMaxMs: 60_000,
    reconnectAttempts: 3,
    reconnectRetryDelayMs: 1,
  });
  return { service, go2rtc, logger, channels };
}

describe('LiveStreamsService reconnect after a device reboot', () => {
  it('rebuilds the managed sources instead of reusing a dead producer', async () => {
    const { service, go2rtc, logger } = buildService(() => Promise.resolve({}));

    await service.reconnect('device recovered');

    expect(go2rtc.restartStreams).toHaveBeenCalledWith({
      ch1_main: expect.stringContaining('/Streaming/Channels/101'),
      ch1_sub: expect.stringContaining('/Streaming/Channels/102'),
    });
    expect(logger.info).toHaveBeenLastCalledWith(
      { reason: 'device recovered', added: 0, removed: 0 },
      'live streams rebuilt',
    );
  });

  it('retries while no channel reports online, then rebuilds once they do', async () => {
    const { service, go2rtc, channels } = buildService(() => Promise.resolve({}), []);
    vi.mocked(channels.list)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValue([CHANNEL]);

    await service.reconnect('device recovered');

    expect(go2rtc.restartStreams).toHaveBeenCalledTimes(1);
  });

  it('gives up loudly when no channel ever reports online', async () => {
    const { service, go2rtc, logger } = buildService(() => Promise.resolve({}), []);

    await service.reconnect();

    expect(go2rtc.restartStreams).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenLastCalledWith(
      { reason: 'device recovered' },
      'live stream rebuild skipped: no online channels yet',
    );
  });

  it('serializes a rebuild behind an in-flight periodic sync', async () => {
    let releaseSync!: (value: unknown) => void;
    const pending = new Promise<unknown>((resolve) => {
      releaseSync = resolve;
    });
    const { service, go2rtc } = buildService(() => pending);

    const syncing = service.sync();
    const reconnecting = service.reconnect('device recovered');
    // Let both calls reach their first await.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(go2rtc.restartStreams).not.toHaveBeenCalled();

    releaseSync({});
    await syncing;
    await reconnecting;
    expect(go2rtc.restartStreams).toHaveBeenCalledTimes(1);
  });

  it('swallows a rebuild failure so the health request still answers', async () => {
    const { service, go2rtc, logger } = buildService(() => Promise.resolve({}));
    vi.mocked(go2rtc.restartStreams).mockRejectedValueOnce(new Error('go2rtc down'));

    await expect(service.reconnect()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenLastCalledWith(
      { reason: 'go2rtc down' },
      'live stream rebuild failed',
    );
  });
});

describe('LiveStreamsService retry loop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('syncs immediately, then on the steady interval after success', async () => {
    const { service, go2rtc } = buildService(() => Promise.resolve({}));

    service.startPeriodic();
    await vi.advanceTimersByTimeAsync(0);
    expect(go2rtc.syncStreams).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(299_999);
    expect(go2rtc.syncStreams).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(go2rtc.syncStreams).toHaveBeenCalledTimes(2);

    service.stopPeriodic();
  });

  it('retries failures with exponential backoff and caps the delay', async () => {
    const sync = vi.fn().mockRejectedValue(new Error('go2rtc down'));
    const { service, logger } = buildService(sync);

    service.startPeriodic();
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenLastCalledWith(
      { reason: 'go2rtc down', retryInMs: 2_000 },
      'go2rtc sync failed; retrying',
    );

    await vi.advanceTimersByTimeAsync(1_999);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(sync).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenLastCalledWith(
      { reason: 'go2rtc down', retryInMs: 8_000 },
      'go2rtc sync failed; retrying',
    );

    // Further failures grow but never exceed the 60 s cap.
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(logger.warn).toHaveBeenLastCalledWith(
      { reason: 'go2rtc down', retryInMs: 60_000 },
      'go2rtc sync failed; retrying',
    );

    service.stopPeriodic();
  });

  it('retries quickly when the device returns no channels, instead of waiting a full interval', async () => {
    const { service, go2rtc } = buildService(() => Promise.resolve({}), []);

    service.startPeriodic();
    await vi.advanceTimersByTimeAsync(0);
    expect(go2rtc.syncStreams).toHaveBeenCalledTimes(1);

    // The cold-device retry is 2 s, not the 300 s steady interval.
    await vi.advanceTimersByTimeAsync(1_999);
    expect(go2rtc.syncStreams).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(go2rtc.syncStreams).toHaveBeenCalledTimes(2);

    service.stopPeriodic();
  });

  it('stops scheduling once stopPeriodic is called', async () => {
    const { service, go2rtc } = buildService(() => Promise.resolve({}));

    service.startPeriodic();
    await vi.advanceTimersByTimeAsync(0);
    expect(go2rtc.syncStreams).toHaveBeenCalledTimes(1);

    service.stopPeriodic();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(go2rtc.syncStreams).toHaveBeenCalledTimes(1);
  });
});
