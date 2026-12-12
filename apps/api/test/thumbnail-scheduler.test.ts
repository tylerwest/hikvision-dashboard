import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RecordingItem } from '../src/isapi/recordings.js';
import {
  ThumbnailScheduler,
  type ThumbnailSchedulerOptions,
} from '../src/jobs/thumbnail-scheduler.js';
import type { Thumbnails } from '../src/jobs/thumbnail-index.js';
import { TEST_CONFIG, buildTestApp, login, loginWithCsrf } from './helpers.js';

const NOW = Date.parse('2026-12-09T12:00:00Z');

function segment(start: string, end: string, channel = 1): RecordingItem {
  return {
    channel,
    trackId: 1,
    start,
    end,
    codec: 'h264',
    playbackUri: `rtsp://192.0.2.10/Streaming/tracks/${channel}01/?starttime=${start}`,
    name: null,
    size: null,
  };
}

function stubThumbnails(overrides: Partial<Thumbnails> = {}): Thumbnails {
  return {
    index: vi.fn(async () => ({
      outcome: 'complete' as const,
      frames: 2,
      complete: true,
      reason: null,
    })),
    progress: vi.fn(async () => ({
      state: 'missing' as const,
      frames: [],
      complete: false,
      manifestEnd: null,
    })),
    queue: vi.fn(async () => ({
      active: null,
      lastPass: null,
      diagnosis: { stalled: false, reason: null, detail: null },
      intervalSeconds: 10,
      deviceBusy: false,
    })),
    nearest: vi.fn(async () => null),
    cancel: vi.fn(),
    prune: vi.fn(async () => undefined),
    reconcile: vi.fn(async () => undefined),
    stats: vi.fn(async () => ({ segments: 0, bytes: 0 })),
    ...overrides,
  };
}

function scheduler(
  thumbnails: Thumbnails,
  options: Partial<ThumbnailSchedulerOptions> = {},
): ThumbnailScheduler {
  return new ThumbnailScheduler({
    config: TEST_CONFIG,
    thumbnails,
    channels: { list: async () => [{ id: 1 }] },
    recordings: {
      search: async () => ({
        items: [
          segment('2026-12-09T10:00:00Z', '2026-12-09T10:10:00Z'),
          segment('2026-12-09T10:20:00Z', '2026-12-09T10:30:00Z'),
          segment('2026-12-09T11:59:00Z', '2026-12-09T12:00:00Z'),
        ],
      }),
    },
    recordedBusy: () => false,
    deviceTime: async () => '2026-12-09T12:00:00Z',
    now: () => NOW,
    pollMs: 60_000,
    ...options,
  });
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const schedulers: ThumbnailScheduler[] = [];
afterEach(() => {
  for (const item of schedulers.splice(0)) item.stop();
});

describe('ThumbnailScheduler', () => {
  it('starts paused when startPaused is set and resumes on demand', async () => {
    const thumbnails = stubThumbnails();
    const task = scheduler(thumbnails, { startPaused: true });
    schedulers.push(task);

    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).not.toHaveBeenCalled();
    await expect(task.snapshot()).resolves.toMatchObject({ state: 'held', held: true });

    task.resume();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length >= 1, 'passes after resume');
    await expect(task.snapshot()).resolves.toMatchObject({ held: false });
  });

  it('queues finalized segments newest first and skips the newest live segment', async () => {
    const thumbnails = stubThumbnails();
    const task = scheduler(thumbnails);
    schedulers.push(task);

    await task.tick();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length === 2,
      'both finalized segments',
    );

    const calls = vi.mocked(thumbnails.index).mock.calls.map(([item]) => item.segmentStart);
    expect(calls).toEqual(['2026-12-09T10:20:00Z', '2026-12-09T10:00:00Z']);
    await expect(task.snapshot()).resolves.toMatchObject({ queueCount: 0, state: 'idle' });
  });

  it('finalizes on the device wall clock, not the ISO offset', async () => {
    const thumbnails = stubThumbnails();
    const task = scheduler(thumbnails, {
      // The NVR clock sits in a non-UTC zone; its newest segment ends at 22:12.
      deviceTime: async () => '2026-12-09T22:12:26-06:00',
      recordings: {
        search: async () => ({
          items: [
            segment('2026-12-09T21:25:32Z', '2026-12-09T22:04:49Z'),
            segment('2026-12-09T22:04:49Z', '2026-12-09T22:12:48Z'),
          ],
        }),
      },
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'the closed segment');
    await new Promise((resolve) => setTimeout(resolve, 30));

    const calls = vi.mocked(thumbnails.index).mock.calls.map(([item]) => item.segmentStart);
    expect(calls).toEqual(['2026-12-09T21:25:32Z']);
  });

  it('treats an absent live probe as not active (back-compat)', async () => {
    const thumbnails = stubThumbnails();
    const task = scheduler(thumbnails);
    schedulers.push(task);

    await task.tick();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length === 2,
      'passes with no live gating',
    );
    const snapshot = await task.snapshot();
    expect(snapshot).not.toHaveProperty('liveView');
    expect(snapshot.state).not.toBe('live');
    expect(snapshot.recordedActive).toBe(false);
  });

  it('pauses while the recorded slot is busy and resumes on kick', async () => {
    const thumbnails = stubThumbnails();
    let busy = true;
    const task = scheduler(thumbnails, { recordedBusy: () => busy });
    schedulers.push(task);

    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).not.toHaveBeenCalled();
    await expect(task.snapshot()).resolves.toMatchObject({ state: 'paused', recordedActive: true });

    expect((await task.snapshot()).queueCount).toBe(2);
    busy = false;
    task.kick();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length >= 1,
      'resume after playback',
    );
  });

  it('blocks pass starts while live consumers are active and retries when they leave', async () => {
    const thumbnails = stubThumbnails();
    let live = true;
    const task = scheduler(thumbnails, {
      liveActive: async () => live,
      liveRetryMs: 25,
    });
    schedulers.push(task);

    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(thumbnails.index).not.toHaveBeenCalled();
    expect((await task.snapshot()).queueCount).toBe(2);

    live = false;
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length >= 1,
      'pass after live consumers leave',
    );
  });

  it('reports paused while live consumers are active', async () => {
    const thumbnails = stubThumbnails();
    const task = scheduler(thumbnails, { liveActive: async () => true });
    schedulers.push(task);

    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(thumbnails.index).not.toHaveBeenCalled();
    await expect(task.snapshot()).resolves.toMatchObject({
      state: 'paused',
      recordedActive: true,
    });
  });

  it('does not start a pass on kick while live consumers are active', async () => {
    const thumbnails = stubThumbnails();
    let live = true;
    const task = scheduler(thumbnails, { liveActive: async () => live, liveRetryMs: 25 });
    schedulers.push(task);

    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 40));
    task.kick();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(thumbnails.index).not.toHaveBeenCalled();

    live = false;
    task.kick();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length >= 1,
      'pass on kick after live consumers leave',
    );
  });

  it('retries only the live probe (no discovery) while consumers are active, then starts when they leave', async () => {
    const thumbnails = stubThumbnails();
    let live = true;
    const channelsList = vi.fn(async () => [{ id: 1 }]);
    const search = vi.fn(async () => ({
      items: [
        segment('2026-12-09T10:00:00Z', '2026-12-09T10:10:00Z'),
        segment('2026-12-09T10:20:00Z', '2026-12-09T10:30:00Z'),
      ],
    }));
    const liveActive = vi.fn(async () => live);
    const task = scheduler(thumbnails, {
      channels: { list: channelsList },
      recordings: { search },
      liveActive,
      liveRetryMs: 20,
      pollMs: 60_000,
    });
    schedulers.push(task);

    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(thumbnails.index).not.toHaveBeenCalled();
    // The live retry re-probes only: discovery ran for the initial tick alone.
    expect(channelsList).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledTimes(1);
    expect(liveActive.mock.calls.length).toBeGreaterThan(2);

    // No kick: the live-retry timer alone starts the pass once viewers leave.
    live = false;
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length >= 1,
      'pass started by the live-retry timer alone',
    );
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('does not start a pass when paused while the live probe is in flight', async () => {
    const thumbnails = stubThumbnails();
    let resolveProbe!: (active: boolean) => void;
    const probe = new Promise<boolean>((resolve) => {
      resolveProbe = resolve;
    });
    let probeCalls = 0;
    const liveActive = vi.fn(() => {
      probeCalls += 1;
      return probeCalls === 1 ? probe : Promise.resolve(false);
    });
    const task = scheduler(thumbnails, { liveActive, liveRetryMs: 25 });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => probeCalls === 1, 'live probe in flight');
    task.pause();
    resolveProbe(false);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(thumbnails.index).not.toHaveBeenCalled();
    expect(probeCalls).toBe(1);
  });

  it('re-runs a pump kicked while a live probe is in flight', async () => {
    const thumbnails = stubThumbnails();
    let busy = true;
    let resolveProbe!: (active: boolean) => void;
    const probe = new Promise<boolean>((resolve) => {
      resolveProbe = resolve;
    });
    let probeCalls = 0;
    const liveActive = vi.fn(() => {
      probeCalls += 1;
      return probeCalls === 1 ? probe : Promise.resolve(false);
    });
    const task = scheduler(thumbnails, {
      recordedBusy: () => busy,
      liveActive,
      liveRetryMs: 60_000,
    });
    schedulers.push(task);

    await task.tick();
    expect(probeCalls).toBe(0);

    busy = false;
    task.kick();
    await waitFor(() => probeCalls === 1, 'live probe in flight');
    task.kick();
    resolveProbe(true);

    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length >= 1,
      'pass from the coalesced pump re-run',
    );
    expect(probeCalls).toBeGreaterThanOrEqual(2);
  });

  it('fails open when the live probe throws', async () => {
    const thumbnails = stubThumbnails();
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const task = scheduler(thumbnails, {
      liveActive: async () => {
        throw new Error('probe down');
      },
      logger,
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length >= 1,
      'pass despite probe failure',
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ reason: 'probe down' }));
  });

  it('backs off after a failed pass instead of spinning', async () => {
    const thumbnails = stubThumbnails({
      index: vi.fn(async () => ({
        outcome: 'error' as const,
        frames: 0,
        complete: false,
        reason: 'device refused',
      })),
    });
    const task = scheduler(thumbnails);
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'the failed pass');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).toHaveBeenCalledTimes(1);
    await expect(task.snapshot()).resolves.toMatchObject({ state: 'retrying' });
  });

  it('does nothing when the device clock is unavailable', async () => {
    const thumbnails = stubThumbnails();
    const task = scheduler(thumbnails, { deviceTime: async () => null });
    schedulers.push(task);

    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).not.toHaveBeenCalled();
    expect(thumbnails.prune).toHaveBeenCalledWith(null);
  });

  it('stops rendering while paused by the operator and continues after resume', async () => {
    const thumbnails = stubThumbnails();
    const task = scheduler(thumbnails);
    schedulers.push(task);

    task.pause();
    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).not.toHaveBeenCalled();
    await expect(task.snapshot()).resolves.toMatchObject({ state: 'held', held: true });

    task.resume();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length === 2,
      'the queue after resume',
    );
    await expect(task.snapshot()).resolves.toMatchObject({ held: false });
  });
});

describe('scheduled task route', () => {
  it('serves the current queue snapshot without caching', async () => {
    const snapshot = {
      name: 'Timeline previews',
      state: 'working' as const,
      active: null,
      queue: [
        { channel: 1, segmentStart: '2026-12-09T10:00:00Z', segmentEnd: '2026-12-09T10:10:00Z' },
      ],
      queueCount: 1,
      lastPass: null,
      diagnosis: { stalled: false, reason: null, detail: null },
      recordedActive: false,
      held: false,
      retentionDays: 5,
      storageBytes: 0,
      intervalSeconds: 10,
      updatedAt: '2026-12-09T12:00:00Z',
    };
    const built = buildTestApp({
      thumbnailScheduler: {
        snapshot: async () => snapshot,
        start: () => undefined,
        stop: () => undefined,
        kick: () => undefined,
      } as unknown as ThumbnailScheduler,
      authenticate: async () => true,
    });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');

    const response = await built.app.inject({
      method: 'GET',
      url: '/api/scheduled-tasks',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(snapshot);
    expect(response.headers['cache-control']).toContain('no-store');
    await built.app.close();
  });

  it('pauses and resumes the task from the operator controls', async () => {
    const pause = vi.fn();
    const resume = vi.fn();
    const built = buildTestApp({
      thumbnailScheduler: {
        snapshot: async () => ({ name: 'Timeline previews', state: 'held' as const }),
        start: () => undefined,
        stop: () => undefined,
        kick: () => undefined,
        pause,
        resume,
      } as unknown as ThumbnailScheduler,
      authenticate: async () => true,
    });
    const { sid, csrfCookie, csrfToken } = await loginWithCsrf(built.app);

    const paused = await built.app.inject({
      method: 'POST',
      url: '/api/scheduled-tasks/pause',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
    });
    const resumed = await built.app.inject({
      method: 'POST',
      url: '/api/scheduled-tasks/resume',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
    });

    expect(paused.statusCode).toBe(200);
    expect(resumed.statusCode).toBe(200);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(1);
    await built.app.close();
  });
});
