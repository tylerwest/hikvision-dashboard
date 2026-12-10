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
    liveStreams: async () => [],
    playbackBusy: () => false,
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

  it('pauses for live view and resumes when the last viewer leaves', async () => {
    let live = true;
    const thumbnails = stubThumbnails();
    const task = scheduler(thumbnails, {
      liveStreams: async () => (live ? ['ch1_main', 'ch1_sub'] : []),
    });
    schedulers.push(task);

    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).not.toHaveBeenCalled();
    await expect(task.snapshot()).resolves.toMatchObject({
      state: 'live',
      queueCount: 2,
      liveView: { active: true, channels: 2 },
    });

    live = false;
    task.kick();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length >= 1,
      'resume after live view',
    );
  });

  it('pauses for an announced live viewer before go2rtc connects', async () => {
    let viewers = 1;
    const thumbnails = stubThumbnails();
    const task = scheduler(thumbnails, { liveViewers: () => viewers });
    schedulers.push(task);

    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).not.toHaveBeenCalled();
    await expect(task.snapshot()).resolves.toMatchObject({
      state: 'live',
      liveView: { active: true, channels: 1 },
    });

    viewers = 0;
    task.kick();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length >= 1,
      'resume after the announced viewer',
    );
  });

  it('cancels the active pass when live view starts', async () => {
    let live = false;
    let release: (() => void) | undefined;
    const thumbnails = stubThumbnails({
      index: vi.fn(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({ outcome: 'cancelled', frames: 0, complete: false, reason: null });
          }),
      ),
    });
    const task = scheduler(thumbnails, {
      liveStreams: async () => (live ? ['ch1_main'] : []),
    });
    schedulers.push(task);

    await task.tick();
    await waitFor(() => release !== undefined, 'the active pass');
    live = true;
    task.kick();
    await waitFor(() => vi.mocked(thumbnails.cancel).mock.calls.length > 0, 'live cancellation');
    await expect(task.snapshot()).resolves.toMatchObject({
      state: 'live',
      liveView: { active: true, channels: 1 },
    });

    release?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.cancel).toHaveBeenCalledTimes(1);
  });

  it('pauses while recorded playback holds the device', async () => {
    const thumbnails = stubThumbnails();
    let busy = true;
    const task = scheduler(thumbnails, { playbackBusy: () => busy });
    schedulers.push(task);

    await task.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(thumbnails.index).not.toHaveBeenCalled();
    await expect(task.snapshot()).resolves.toMatchObject({ state: 'paused', playbackActive: true });

    expect((await task.snapshot()).queueCount).toBe(2);
    busy = false;
    task.kick();
    await waitFor(
      () => vi.mocked(thumbnails.index).mock.calls.length >= 1,
      'resume after playback',
    );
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
      state: 'live' as const,
      active: null,
      queue: [
        { channel: 1, segmentStart: '2026-12-09T10:00:00Z', segmentEnd: '2026-12-09T10:10:00Z' },
      ],
      queueCount: 1,
      lastPass: null,
      diagnosis: { stalled: false, reason: null, detail: null },
      liveView: { active: true, channels: 1 },
      playbackActive: false,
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
