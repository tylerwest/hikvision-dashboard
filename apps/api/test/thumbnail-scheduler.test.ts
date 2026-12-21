import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RecordingItem } from '../src/isapi/recordings.js';
import {
  ThumbnailScheduler,
  type ThumbnailSchedulerOptions,
} from '../src/jobs/thumbnail-scheduler.js';
import type { ThumbnailSegment, Thumbnails } from '../src/jobs/thumbnail-index.js';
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
    metadata: null,
  };
}

function fakeFrames(count: number): Array<{ at: string; bytes: number }> {
  return Array.from({ length: count }, () => ({ at: '2026-12-09T09:40:00Z', bytes: 1 }));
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
      corrupt: false,
      cachedBytes: 0,
      manifestEnd: null,
    })),
    isCorruptSegment: vi.fn(async () => false),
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
    stats: vi.fn(async () => ({ segments: 0, bytes: 0, cachedBytes: 0 })),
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

/** A manually settled index() result, for passes held in flight by a test. */
function deferredResult(): {
  promise: Promise<Awaited<ReturnType<Thumbnails['index']>>>;
  resolve: (result: Awaited<ReturnType<Thumbnails['index']>>) => void;
} {
  let resolve!: (result: Awaited<ReturnType<Thumbnails['index']>>) => void;
  const promise = new Promise<Awaited<ReturnType<Thumbnails['index']>>>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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
  it('pauses discovery on demand and resumes it', async () => {
    const thumbnails = stubThumbnails();
    const task = scheduler(thumbnails);
    schedulers.push(task);
    task.pause();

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

  it('excludes corrupt segments from discovery', async () => {
    const corruptStart = '2026-12-09T10:20:00Z';
    const goodStart = '2026-12-09T10:00:00Z';
    const thumbnails = stubThumbnails({
      progress: vi.fn(async (item: ThumbnailSegment) =>
        item.segmentStart === corruptStart
          ? {
              state: 'corrupt' as const,
              frames: fakeFrames(1),
              complete: false,
              corrupt: true,
              cachedBytes: 0,
              manifestEnd: item.segmentEnd,
            }
          : {
              state: 'missing' as const,
              frames: [],
              complete: false,
              corrupt: false,
              cachedBytes: 0,
              manifestEnd: null,
            },
      ),
    });
    const task = scheduler(thumbnails);
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'the good segment');
    await new Promise((resolve) => setTimeout(resolve, 30));

    const calls = vi.mocked(thumbnails.index).mock.calls.map(([item]) => item.segmentStart);
    expect(calls).toEqual([goodStart]);
    await expect(task.snapshot()).resolves.toMatchObject({ queueCount: 0, state: 'idle' });
  });

  it('re-discovers a complete segment whose cached copy is missing', async () => {
    const start = '2026-12-09T10:20:00Z';
    const thumbnails = stubThumbnails({
      progress: vi.fn(async (item: ThumbnailSegment) =>
        item.segmentStart === start
          ? {
              state: 'complete' as const,
              frames: fakeFrames(2),
              complete: true,
              corrupt: false,
              cachedBytes: 0,
              manifestEnd: item.segmentEnd,
            }
          : {
              state: 'missing' as const,
              frames: [],
              complete: false,
              corrupt: false,
              cachedBytes: 0,
              manifestEnd: null,
            },
      ),
    });
    const task = scheduler(thumbnails, {
      recordings: {
        search: async () => ({ items: [segment(start, '2026-12-09T10:30:00Z')] }),
      },
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'cache backfill pass');
    const starts = vi.mocked(thumbnails.index).mock.calls.map(([item]) => item.segmentStart);
    expect(starts).toEqual([start]);
  });

  it('skips a complete segment that has its cached copy', async () => {
    const start = '2026-12-09T10:20:00Z';
    const thumbnails = stubThumbnails({
      progress: vi.fn(async (item: ThumbnailSegment) => ({
        state: 'complete' as const,
        frames: fakeFrames(2),
        complete: true,
        corrupt: false,
        cachedBytes: 64,
        manifestEnd: item.segmentEnd,
      })),
    });
    const task = scheduler(thumbnails, {
      recordings: {
        search: async () => ({ items: [segment(start, '2026-12-09T10:30:00Z')] }),
      },
    });
    schedulers.push(task);

    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).not.toHaveBeenCalled();
  });

  it('does not re-queue the segment whose pass is running when discovery ticks again', async () => {
    const start = '2026-12-09T10:20:00Z';
    const pending = deferredResult();
    const thumbnails = stubThumbnails({
      index: vi.fn(() => pending.promise),
    });
    const task = scheduler(thumbnails, {
      recordings: {
        search: async () => ({ items: [segment(start, '2026-12-09T10:30:00Z')] }),
      },
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'pass in flight');

    await task.tick();
    await expect(task.snapshot()).resolves.toMatchObject({ queueCount: 0 });

    pending.resolve({ outcome: 'complete', frames: 2, complete: true, reason: null });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).toHaveBeenCalledTimes(1);
    await expect(task.snapshot()).resolves.toMatchObject({ queueCount: 0 });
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
    expect(thumbnails.prune).toHaveBeenCalledWith(Date.parse('2026-12-09T22:12:26Z'));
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

  it('rotates a no-frames head segment and skips it on rediscovery within the failure window', async () => {
    const badStart = '2026-12-09T09:40:00Z';
    let nowMs = NOW;
    const succeeded = new Set<string>();
    const thumbnails = stubThumbnails({
      index: vi.fn(async (item: ThumbnailSegment) => {
        if (item.segmentStart === badStart) {
          return {
            outcome: 'no-frames' as const,
            frames: 0,
            complete: false,
            reason: 'thumbnail pass produced no frames',
          };
        }
        succeeded.add(item.segmentStart);
        return { outcome: 'complete' as const, frames: 2, complete: true, reason: null };
      }),
      progress: vi.fn(async (item: ThumbnailSegment) =>
        succeeded.has(item.segmentStart)
          ? {
              state: 'complete' as const,
              frames: fakeFrames(2),
              complete: true,
              corrupt: false,
              cachedBytes: 64,
              manifestEnd: item.segmentEnd,
            }
          : {
              state: 'missing' as const,
              frames: [],
              complete: false,
              corrupt: false,
              cachedBytes: 0,
              manifestEnd: null,
            },
      ),
    });
    const search = vi.fn(async () => ({
      items: [
        segment('2026-12-09T09:00:00Z', '2026-12-09T09:10:00Z'),
        segment('2026-12-09T09:20:00Z', '2026-12-09T09:30:00Z'),
        segment('2026-12-09T09:40:00Z', '2026-12-09T09:50:00Z'),
      ],
    }));
    const task = scheduler(thumbnails, { now: () => nowMs, recordings: { search } });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'the failed pass');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).toHaveBeenCalledTimes(1);
    // Rotated behind the good segments; the global pause reads as retrying.
    const queued = await task.snapshot();
    expect(queued.queue.map((item) => item.segmentStart)).toEqual([
      '2026-12-09T09:20:00Z',
      '2026-12-09T09:00:00Z',
      badStart,
    ]);
    expect(queued.state).toBe('retrying');

    // Past the global pause, still inside the failure window: goods run, bad does not.
    nowMs += 61_000;
    task.kick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 3, 'the good passes');
    const calls = vi.mocked(thumbnails.index).mock.calls.map(([item]) => item.segmentStart);
    expect(calls).toEqual([badStart, '2026-12-09T09:20:00Z', '2026-12-09T09:00:00Z']);

    // Rediscovery inside the window excludes bad (goods are complete by progress).
    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).toHaveBeenCalledTimes(3);
    expect((await task.snapshot()).queueCount).toBe(0);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('retries a failed segment once after its failure window and re-marks on a repeated failure', async () => {
    const start = '2026-12-09T09:40:00Z';
    let nowMs = NOW;
    const thumbnails = stubThumbnails({
      index: vi.fn(async () => ({
        outcome: 'no-frames' as const,
        frames: 0,
        complete: false,
        reason: 'thumbnail pass produced no frames',
      })),
    });
    const task = scheduler(thumbnails, {
      now: () => nowMs,
      failureRetryMs: 120_000,
      recordings: {
        search: async () => ({ items: [segment(start, '2026-12-09T09:50:00Z')] }),
      },
    });
    schedulers.push(task);
    const starts = () => vi.mocked(thumbnails.index).mock.calls.map(([item]) => item.segmentStart);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'first failure');
    await new Promise((resolve) => setTimeout(resolve, 30));

    nowMs += 61_000; // Past the global pause, still inside the failure window.
    task.kick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).toHaveBeenCalledTimes(1);

    nowMs += 60_000; // Failure window expired: one retry.
    task.kick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 2, 'retry after window');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(starts()).toEqual([start, start]);

    // The repeated failure re-marks from its own time (retry + 120s).
    nowMs += 61_000; // Past the new global pause, inside the re-marked window.
    task.kick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).toHaveBeenCalledTimes(2);

    nowMs += 60_000; // Re-marked window expired: one more retry.
    task.kick();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length === 3,
      'retry after re-marked window',
    );
    expect(starts()).toEqual([start, start, start]);
  });

  it('clears failure memory when a previously failed segment later completes', async () => {
    let nowMs = NOW;
    let attempts = 0;
    let succeeded = false;
    const thumbnails = stubThumbnails({
      index: vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            outcome: 'no-frames' as const,
            frames: 0,
            complete: false,
            reason: 'thumbnail pass produced no frames',
          };
        }
        succeeded = true;
        return { outcome: 'complete' as const, frames: 2, complete: true, reason: null };
      }),
      progress: vi.fn(async (item: ThumbnailSegment) =>
        succeeded
          ? {
              state: 'complete' as const,
              frames: fakeFrames(2),
              complete: true,
              corrupt: false,
              cachedBytes: 64,
              manifestEnd: item.segmentEnd,
            }
          : {
              state: 'missing' as const,
              frames: [],
              complete: false,
              corrupt: false,
              cachedBytes: 0,
              manifestEnd: null,
            },
      ),
    });
    const task = scheduler(thumbnails, {
      now: () => nowMs,
      failureRetryMs: 120_000,
      recordings: {
        search: async () => ({
          items: [segment('2026-12-09T09:40:00Z', '2026-12-09T09:50:00Z')],
        }),
      },
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'first failure');

    nowMs += 121_000; // Failure window expired: the retry may run and complete.
    task.kick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 2, 'successful retry');
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Complete by progress and no longer failure-barred: rediscovery drops it.
    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).toHaveBeenCalledTimes(2);
    await expect(task.snapshot()).resolves.toMatchObject({ queueCount: 0, state: 'idle' });
  });

  it('does not mark failure memory for a cancelled pass', async () => {
    const newestStart = '2026-12-09T09:40:00Z';
    let nowMs = NOW;
    let cancelledOnce = false;
    const thumbnails = stubThumbnails({
      index: vi.fn(async (item: ThumbnailSegment) => {
        if (item.segmentStart === newestStart && !cancelledOnce) {
          cancelledOnce = true;
          return { outcome: 'cancelled' as const, frames: 0, complete: false, reason: null };
        }
        return { outcome: 'complete' as const, frames: 2, complete: true, reason: null };
      }),
    });
    const task = scheduler(thumbnails, {
      now: () => nowMs,
      recordings: {
        search: async () => ({
          items: [
            segment('2026-12-09T09:20:00Z', '2026-12-09T09:30:00Z'),
            segment('2026-12-09T09:40:00Z', '2026-12-09T09:50:00Z'),
          ],
        }),
      },
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'the cancelled pass');
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Past the short cancelled pause: the same segment runs again at once,
    // ahead of the older one — no failure window bars it.
    nowMs += 6_000;
    task.kick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 3, 'passes after cancel');
    const calls = vi.mocked(thumbnails.index).mock.calls.map(([item]) => item.segmentStart);
    expect(calls).toEqual([newestStart, newestStart, '2026-12-09T09:20:00Z']);
  });

  it('rotates and bars a partial pass that wrote no new frames', async () => {
    const stuckStart = '2026-12-09T09:40:00Z';
    const goodStart = '2026-12-09T09:20:00Z';
    let nowMs = NOW;
    const succeeded = new Set<string>();
    const thumbnails = stubThumbnails({
      index: vi.fn(async (item: ThumbnailSegment) => {
        if (item.segmentStart === stuckStart) {
          // Total manifest count equals the pre-pass baseline: zero new frames.
          return { outcome: 'partial' as const, frames: 2, complete: false, reason: null };
        }
        succeeded.add(item.segmentStart);
        return { outcome: 'complete' as const, frames: 2, complete: true, reason: null };
      }),
      progress: vi.fn(async (item: ThumbnailSegment) => {
        if (succeeded.has(item.segmentStart)) {
          return {
            state: 'complete' as const,
            frames: fakeFrames(2),
            complete: true,
            corrupt: false,
            cachedBytes: 64,
            manifestEnd: item.segmentEnd,
          };
        }
        if (item.segmentStart === stuckStart) {
          return {
            state: 'partial' as const,
            frames: fakeFrames(2),
            complete: false,
            corrupt: false,
            cachedBytes: 0,
            manifestEnd: item.segmentEnd,
          };
        }
        return {
          state: 'missing' as const,
          frames: [],
          complete: false,
          corrupt: false,
          cachedBytes: 0,
          manifestEnd: null,
        };
      }),
    });
    const task = scheduler(thumbnails, {
      now: () => nowMs,
      recordings: {
        search: async () => ({
          items: [
            segment(goodStart, '2026-12-09T09:30:00Z'),
            segment(stuckStart, '2026-12-09T09:50:00Z'),
          ],
        }),
      },
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'the stuck partial');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).toHaveBeenCalledTimes(1);
    const queued = await task.snapshot();
    expect(queued.queue.map((item) => item.segmentStart)).toEqual([goodStart, stuckStart]);
    expect(queued.state).toBe('retrying');

    nowMs += 61_000; // Past the global pause, still inside the failure window.
    task.kick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 2, 'the good pass');
    const calls = vi.mocked(thumbnails.index).mock.calls.map(([item]) => item.segmentStart);
    expect(calls).toEqual([stuckStart, goodStart]);

    // Rediscovery inside the window still excludes the stuck segment.
    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).toHaveBeenCalledTimes(2);
  });

  it('does not bar a partial pass that wrote new frames', async () => {
    const advancingStart = '2026-12-09T09:40:00Z';
    const goodStart = '2026-12-09T09:20:00Z';
    const succeeded = new Set<string>();
    const thumbnails = stubThumbnails({
      index: vi.fn(async (item: ThumbnailSegment) => {
        if (item.segmentStart === advancingStart) {
          // Total (5) exceeds the pre-pass baseline (2): the pass advanced.
          return { outcome: 'partial' as const, frames: 5, complete: false, reason: null };
        }
        succeeded.add(item.segmentStart);
        return { outcome: 'complete' as const, frames: 2, complete: true, reason: null };
      }),
      progress: vi.fn(async (item: ThumbnailSegment) => {
        if (succeeded.has(item.segmentStart)) {
          return {
            state: 'complete' as const,
            frames: fakeFrames(2),
            complete: true,
            corrupt: false,
            cachedBytes: 64,
            manifestEnd: item.segmentEnd,
          };
        }
        if (item.segmentStart === advancingStart) {
          return {
            state: 'partial' as const,
            frames: fakeFrames(2),
            complete: false,
            corrupt: false,
            cachedBytes: 0,
            manifestEnd: item.segmentEnd,
          };
        }
        return {
          state: 'missing' as const,
          frames: [],
          complete: false,
          corrupt: false,
          cachedBytes: 0,
          manifestEnd: null,
        };
      }),
    });
    const task = scheduler(thumbnails, {
      recordings: {
        search: async () => ({
          items: [
            segment(goodStart, '2026-12-09T09:30:00Z'),
            segment(advancingStart, '2026-12-09T09:50:00Z'),
          ],
        }),
      },
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length === 2,
      'advancing partial then good pass',
    );
    const starts = () => vi.mocked(thumbnails.index).mock.calls.map(([item]) => item.segmentStart);
    expect(starts()).toEqual([advancingStart, goodStart]);

    // Not barred: rediscovery at the same time re-offers it and it runs again.
    await task.tick();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length === 3,
      'advancing segment on rediscovery',
    );
    expect(starts()).toEqual([advancingStart, goodStart, advancingStart]);
  });

  it('starts the next pass immediately after a complete pass when live is inactive', async () => {
    const thumbnails = stubThumbnails();
    const task = scheduler(thumbnails, { liveActive: async () => false });
    schedulers.push(task);

    await task.tick();
    // The scheduler clock never advances and no kick is issued: the second
    // pass starts back to back after the first completes.
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length === 2,
      'both passes back to back',
    );

    const calls = vi.mocked(thumbnails.index).mock.calls.map(([item]) => item.segmentStart);
    expect(calls).toEqual(['2026-12-09T10:20:00Z', '2026-12-09T10:00:00Z']);
    await expect(task.snapshot()).resolves.toMatchObject({ queueCount: 0, state: 'idle' });
  });

  it('cancels a running pass when a live viewer arrives mid-pass', async () => {
    const start = '2026-12-09T09:40:00Z';
    let nowMs = NOW;
    let live = false;
    let attempts = 0;
    const pending = deferredResult();
    const thumbnails = stubThumbnails({
      index: vi.fn(() => {
        attempts += 1;
        if (attempts === 1) return pending.promise;
        return Promise.resolve({
          outcome: 'complete' as const,
          frames: 2,
          complete: true,
          reason: null,
        });
      }),
    });
    const cancel = vi.mocked(thumbnails.cancel);
    const task = scheduler(thumbnails, {
      now: () => nowMs,
      liveActive: async () => live,
      liveRetryMs: 10,
      liveWatchMs: 10,
      recordings: {
        search: async () => ({ items: [segment(start, '2026-12-09T09:50:00Z')] }),
      },
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'pass in flight');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(cancel).not.toHaveBeenCalled();

    live = true;
    await waitFor(() => cancel.mock.calls.length >= 1, 'the mid-pass cancel');
    pending.resolve({ outcome: 'cancelled', frames: 0, complete: false, reason: null });
    await new Promise((resolve) => setTimeout(resolve, 30));

    // The cancelled outcome requeued the segment at the front, marked no
    // failure, and the watcher did not cancel again after the pass settled.
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(thumbnails.index).toHaveBeenCalledTimes(1);
    const queued = await task.snapshot();
    expect(queued.queue.map((item) => item.segmentStart)).toEqual([start]);

    // Past the 5s cancelled pause the same segment may run again at once (a
    // failure mark would bar it for the failure window); the live gate
    // still holds it while the viewer is here, then it runs when they leave.
    nowMs += 6_000;
    task.kick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).toHaveBeenCalledTimes(1);
    live = false;
    task.kick();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length === 2,
      'rerun after the cancelled pass',
    );
    const starts = vi.mocked(thumbnails.index).mock.calls.map(([item]) => item.segmentStart);
    expect(starts).toEqual([start, start]);
  });

  it('does not cancel a running pass while no live viewer arrives', async () => {
    const start = '2026-12-09T09:40:00Z';
    const pending = deferredResult();
    const thumbnails = stubThumbnails({
      index: vi.fn(() => pending.promise),
    });
    const task = scheduler(thumbnails, {
      liveActive: async () => false,
      liveWatchMs: 10,
      recordings: {
        search: async () => ({ items: [segment(start, '2026-12-09T09:50:00Z')] }),
      },
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'pass in flight');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(thumbnails.cancel).not.toHaveBeenCalled();

    pending.resolve({ outcome: 'complete', frames: 2, complete: true, reason: null });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.cancel).not.toHaveBeenCalled();
    await expect(task.snapshot()).resolves.toMatchObject({ queueCount: 0, state: 'idle' });
  });

  it('fails open in the live watcher when the probe throws', async () => {
    const start = '2026-12-09T09:40:00Z';
    const pending = deferredResult();
    const thumbnails = stubThumbnails({
      index: vi.fn(() => pending.promise),
    });
    const task = scheduler(thumbnails, {
      liveActive: async () => {
        throw new Error('probe down');
      },
      liveWatchMs: 10,
      recordings: {
        search: async () => ({ items: [segment(start, '2026-12-09T09:50:00Z')] }),
      },
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'pass in flight');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(thumbnails.cancel).not.toHaveBeenCalled();

    pending.resolve({ outcome: 'complete', frames: 2, complete: true, reason: null });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.cancel).not.toHaveBeenCalled();
  });

  it('stops the live watcher on stop so no cancel follows', async () => {
    const start = '2026-12-09T09:40:00Z';
    let live = false;
    const pending = deferredResult();
    const thumbnails = stubThumbnails({
      index: vi.fn(() => pending.promise),
    });
    const cancel = vi.mocked(thumbnails.cancel);
    const task = scheduler(thumbnails, {
      liveActive: async () => live,
      liveWatchMs: 10,
      recordings: {
        search: async () => ({ items: [segment(start, '2026-12-09T09:50:00Z')] }),
      },
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => vi.mocked(thumbnails.index).mock.calls.length === 1, 'pass in flight');

    task.stop();
    // stop() itself cancels the in-flight pass exactly once.
    expect(cancel).toHaveBeenCalledTimes(1);
    cancel.mockClear();

    live = true;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(cancel).not.toHaveBeenCalled();

    pending.resolve({ outcome: 'complete', frames: 2, complete: true, reason: null });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(cancel).not.toHaveBeenCalled();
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
