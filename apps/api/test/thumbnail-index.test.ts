import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ThumbnailIndexService,
  type ThumbnailSegment,
  type Thumbnails,
} from '../src/jobs/thumbnail-index.js';
import { TEST_CONFIG, buildTestApp, login } from './helpers.js';

const SEGMENT: ThumbnailSegment = {
  channel: 1,
  segmentStart: '1970-06-03T01:53:29Z',
  segmentEnd: '1970-06-03T01:53:49Z',
  playbackUri:
    'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700603T015329Z&endtime=19700603T020455Z&name=00000000020000000&size=816918136',
};

const JPEG = (marker: number) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.alloc(32, marker),
    Buffer.from([0xff, 0xd9]),
  ]);

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  child.stdin.on('finish', () => {
    setImmediate(() => child.emit('close', 0));
  });
  return child;
}

async function waitForSpawn(spawnImpl: ReturnType<typeof vi.fn>, count = 1): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (spawnImpl.mock.calls.length >= count) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('ffmpeg was not spawned');
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'thumbnails-'));
}

async function writeFrame(child: ReturnType<typeof fakeChild>, marker: number, pts: number) {
  child.stdout.write(JPEG(marker));
  child.stderr.write(`Parsed_showinfo_5 @ 0000] n:0 pts:${pts} pts_time:${pts / 25}\n`);
  await new Promise((resolve) => setImmediate(resolve));
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('ThumbnailIndexService', () => {
  it('indexes frames from the RTSP stream and serves the nearest earlier frame', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    const args = spawnImpl.mock.calls[0]?.[1] as string[];
    const source = args[args.indexOf('-i') + 1] ?? '';
    expect(source).toContain('/Streaming/tracks/101/?');
    expect(source).toContain('starttime=19700603T015329Z');
    expect(source).not.toContain('name=');
    expect(source).not.toContain('size=');
    expect(args).toContain('-rtsp_transport');

    await writeFrame(child, 1, 0);
    await writeFrame(child, 2, 250);
    child.emit('close', 0);

    await expect(running).resolves.toEqual({
      outcome: 'complete',
      frames: 2,
      complete: true,
      reason: null,
    });
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'complete',
      frames: [{ at: '1970-06-03T01:53:29Z' }, { at: '1970-06-03T01:53:39Z' }],
    });

    const hit = await service.nearest(SEGMENT, Date.parse('1970-06-03T01:53:44Z'));
    expect(hit?.at).toBe('1970-06-03T01:53:39Z');
    expect(hit?.jpeg[0]).toBe(0xff);
    expect(hit?.jpeg[1]).toBe(0xd8);

    await expect(service.nearest(SEGMENT, Date.parse('1970-06-03T01:54:10Z'))).resolves.toBeNull();
    await expect(service.nearest(SEGMENT, Date.parse('1970-06-03T01:00:00Z'))).resolves.toBeNull();
  });

  it('retries a pass whose recorded slot is still busy', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const busy = fakeChild();
    const retry = fakeChild();
    const spawnImpl = vi.fn(() =>
      spawnImpl.mock.calls.length === 1 ? busy : retry,
    ) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    busy.stderr.write('method DESCRIBE failed: 453 Not Enough Bandwidth\n');
    busy.emit('close', 1);

    await waitForSpawn(spawnImpl, 2);
    await writeFrame(retry, 1, 0);
    await writeFrame(retry, 2, 250);
    retry.emit('close', 0);

    await expect(running).resolves.toMatchObject({ outcome: 'complete', frames: 2 });
    expect(spawnImpl).toHaveBeenCalledTimes(2);
  });

  it('cancel escalates to SIGKILL and resolves only after ffmpeg exits', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    child.kill = vi.fn((signal?: string) => {
      if (signal === 'SIGKILL') queueMicrotask(() => child.emit('close', null));
    });
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      cancelExitTimeoutMs: 20,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);

    await service.cancel();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');

    await expect(running).resolves.toMatchObject({ outcome: 'cancelled' });
  });

  it('cancel during the slot-retry sleep does not spawn another attempt', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const busy = fakeChild();
    const spawnImpl = vi.fn(() => busy) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      cancelExitTimeoutMs: 20,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    busy.stderr.write('method DESCRIBE failed: 453 Not Enough Bandwidth\n');
    await new Promise((resolve) => setImmediate(resolve));
    busy.emit('close', 1);

    // The retry sleeps 1 s before respawning; cancel inside that window.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await service.cancel();

    await expect(running).resolves.toMatchObject({ outcome: 'cancelled' });
    // Give the retry timer its chance to (wrongly) respawn.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(spawnImpl).toHaveBeenCalledTimes(1);
  });

  it('cancel during the manifest read aborts before spawning', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const spawnImpl = vi.fn(() => fakeChild()) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      cancelExitTimeoutMs: 20,
    });

    // index() captures its generation, then awaits the manifest read; a
    // cancel landing in that window must win over the pass starting up.
    const running = service.index(SEGMENT);
    await service.cancel();

    await expect(running).resolves.toMatchObject({ outcome: 'cancelled' });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('keeps a pass that stopped early partial instead of complete', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const longSegment: ThumbnailSegment = { ...SEGMENT, segmentEnd: '1970-06-03T02:04:55Z' };
    const running = service.index(longSegment);
    await waitForSpawn(spawnImpl);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFrame(child, 1, 0);
    child.emit('close', 0);

    await expect(running).resolves.toMatchObject({ outcome: 'partial', complete: false });
    await expect(service.progress(longSegment)).resolves.toMatchObject({
      state: 'partial',
      complete: false,
    });
  });

  it('does not call a resumed pass stalled while it catches up to stored frames', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    let nowMs = Date.parse('2026-12-10T12:00:00Z');
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      now: () => nowMs,
    });

    // First pass stores one frame and stops far short of the end.
    const longSegment: ThumbnailSegment = { ...SEGMENT, segmentEnd: '1970-06-03T02:04:55Z' };
    const first = service.index(longSegment);
    await waitForSpawn(spawnImpl);
    await writeFrame(child, 1, 0);
    child.emit('close', 0);
    await expect(first).resolves.toMatchObject({ outcome: 'partial', frames: 1 });

    // A resumed pass re-reads the segment from the start. Stream bytes flow
    // for a while without a new frame being stored.
    const resumedChild = fakeChild();
    spawnImpl.mockImplementation(() => resumedChild);
    const resumed = service.index(longSegment);
    await waitForSpawn(spawnImpl, 2);
    nowMs += 60_000;
    resumedChild.stdout.write(Buffer.alloc(4096, 7));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const catchingUp = await service.queue();
    expect(catchingUp.active).not.toBeNull();
    expect(catchingUp.active?.bytesRead).toBeGreaterThan(0);
    expect(catchingUp.diagnosis).toEqual({ stalled: false, reason: null, detail: null });

    // Once a new frame lands it is plainly working, not stalled.
    await writeFrame(resumedChild, 2, 250);
    expect((await service.queue()).diagnosis.stalled).toBe(false);
    resumedChild.emit('close', 0);
    await expect(resumed).resolves.toMatchObject({ outcome: 'partial', frames: 2 });
  });

  it('skips a segment whose manifest is already complete', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const spawnImpl = vi.fn(() => fakeChild()) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });
    const path = join(dir, '1', String(Date.parse(SEGMENT.segmentStart)));
    await mkdir(path, { recursive: true });
    await writeFile(
      join(path, 'manifest.json'),
      JSON.stringify({
        version: 1,
        channel: 1,
        segmentStart: SEGMENT.segmentStart,
        segmentEnd: SEGMENT.segmentEnd,
        intervalSeconds: 10,
        complete: true,
        bytes: 10,
        updatedAt: SEGMENT.segmentStart,
        frames: [{ at: SEGMENT.segmentStart, bytes: 10 }],
      }),
    );

    await expect(service.index(SEGMENT)).resolves.toMatchObject({
      outcome: 'complete',
      complete: true,
      frames: 1,
    });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('extends a complete manifest whose end was clipped while recording', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });
    // The device reports a still-recording segment clipped at its current end.
    const clippedEnd = '1970-06-03T01:53:39Z';
    const path = join(dir, '1', String(Date.parse(SEGMENT.segmentStart)));
    await mkdir(path, { recursive: true });
    await writeFile(
      join(path, 'manifest.json'),
      JSON.stringify({
        version: 1,
        channel: 1,
        segmentStart: SEGMENT.segmentStart,
        segmentEnd: clippedEnd,
        intervalSeconds: 10,
        complete: true,
        bytes: 10,
        updatedAt: SEGMENT.segmentStart,
        frames: [{ at: SEGMENT.segmentStart, bytes: 10 }],
      }),
    );

    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'complete',
      manifestEnd: clippedEnd,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    await writeFrame(child, 2, 250);
    child.emit('close', 0);

    await expect(running).resolves.toMatchObject({ outcome: 'complete', frames: 2 });
    const hit = await service.nearest(SEGMENT, Date.parse(SEGMENT.segmentEnd));
    expect(hit?.at).toBe('1970-06-03T01:53:39Z');
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({ state: 'complete' });
  });

  it('reports the active pass and its progress', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl: vi.fn(() => child) as unknown as typeof spawn,
    });

    const running = service.index(SEGMENT);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFrame(child, 1, 0);
    let snapshot = await service.queue();
    for (let attempt = 0; attempt < 100 && snapshot.active?.frames !== 1; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      snapshot = await service.queue();
    }
    expect(snapshot.active).toMatchObject({
      channel: 1,
      segmentStart: SEGMENT.segmentStart,
      frames: 1,
      expectedFrames: 2,
      opening: false,
    });
    expect(snapshot.deviceBusy).toBe(false);

    child.emit('close', 0);
    await running;
    const after = await service.queue();
    expect(after.active).toBeNull();
    expect(after.lastPass).toMatchObject({ outcome: 'complete', channel: 1 });
  });

  it('does not open a stream while recorded playback holds the device', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const spawnImpl = vi.fn(() => fakeChild()) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      isDeviceBusy: () => true,
    });

    await expect(service.index(SEGMENT)).resolves.toMatchObject({ outcome: 'busy' });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('reports an error instead of a dead end when the device refuses the pass', async () => {
    // Unknown pre-output (no-frames) shapes now retry the open by default
    // inside the pass window, so the pass reports no-frames only after the
    // window expires instead of on the first refused attempt.
    const dir = await tempDir();
    dirs.push(dir);
    const children: ReturnType<typeof fakeChild>[] = [];
    const spawnImpl = vi.fn(() => {
      const child = fakeChild();
      children.push(child);
      return child;
    }) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      openRetryWindowMs: 100,
    });

    const running = service.index(SEGMENT);
    let settled = false;
    void running.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    const closedChildren = new Set<unknown>();
    const deadlineMs = Date.now() + 5_000;
    while (!settled && Date.now() < deadlineMs) {
      const child = children[children.length - 1];
      if (child && !closedChildren.has(child)) {
        closedChildren.add(child);
        child.stderr.write('Error opening input: device refused\n');
        await new Promise((resolve) => setImmediate(resolve));
        child.emit('close', 1);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const result = await running;
    expect(result.outcome).toBe('no-frames');
    expect(result.reason).toContain('device refused');
    expect(spawnImpl.mock.calls.length).toBeGreaterThan(1);
  });

  it('retries a timeout-killed no-frames open inside the pass, then indexes', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const hung = fakeChild();
    const good = fakeChild();
    const children = [hung, good];
    const spawnImpl = vi.fn(() => children.shift()!) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    // The silent-DESCRIBE shape: only the downstream pipe header error is
    // retained, with 401-like digits in the echoed RTSP URL.
    hung.stderr.write(
      "Opening 'rtsp://admin:***@192.0.2.10:554/Streaming/tracks/101/?starttime=20261211T104401Z&endtime=20261211T154401Z' for reading\n" +
        '[image2pipe @ 0x55f401abc2] dimensions not set\n' +
        'Error opening output file pipe:1.\nInvalid argument\n',
    );
    await new Promise((resolve) => setImmediate(resolve));
    hung.emit('close', 234);

    await waitForSpawn(spawnImpl, 2);
    await writeFrame(good, 1, 0);
    await writeFrame(good, 2, 250);
    good.emit('close', 0);

    await expect(running).resolves.toMatchObject({ outcome: 'complete', frames: 2 });
    expect(spawnImpl).toHaveBeenCalledTimes(2);
  });

  it('does not retry a no-frames pass the device rejected as unauthorized', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    child.stderr.write('Server returned 401 Unauthorized\n');
    await new Promise((resolve) => setImmediate(resolve));
    child.emit('close', 1);

    const result = await running;
    expect(result.outcome).toBe('no-frames');
    expect(result.reason).toContain('401');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(spawnImpl).toHaveBeenCalledTimes(1);
  });

  it('prunes the oldest segments to the byte cap', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const manifest = (segmentStart: string, bytes: number) => ({
      version: 1,
      channel: 1,
      segmentStart,
      segmentEnd: segmentStart,
      intervalSeconds: 10,
      complete: true,
      bytes,
      updatedAt: segmentStart,
      frames: [],
    });
    const write = async (segmentStart: string, bytes: number) => {
      const path = join(dir, '1', String(Date.parse(segmentStart)));
      await mkdir(path, { recursive: true });
      await writeFile(join(path, 'manifest.json'), JSON.stringify(manifest(segmentStart, bytes)));
    };
    await write('1970-06-03T01:00:00Z', 40);
    await write('1970-06-03T02:00:00Z', 40);

    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      cacheBytes: 50,
    });
    await service.prune();

    await expect(
      service.progress({ ...SEGMENT, segmentStart: '1970-06-03T01:00:00Z' }),
    ).resolves.toMatchObject({ state: 'missing' });
    await expect(
      service.progress({ ...SEGMENT, segmentStart: '1970-06-03T02:00:00Z' }),
    ).resolves.toMatchObject({ state: 'complete' });
  });

  it('drops previews older than the retention window on the device clock', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const write = async (segmentStart: string, segmentEnd: string) => {
      const path = join(dir, '1', String(Date.parse(segmentStart)));
      await mkdir(path, { recursive: true });
      await writeFile(
        join(path, 'manifest.json'),
        JSON.stringify({
          version: 1,
          channel: 1,
          segmentStart,
          segmentEnd,
          intervalSeconds: 10,
          complete: true,
          bytes: 10,
          updatedAt: segmentStart,
          frames: [],
        }),
      );
    };
    await write('2026-11-01T10:00:00Z', '2026-11-01T11:00:00Z');
    await write('2026-12-09T10:00:00Z', '2026-12-09T11:00:00Z');

    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      retentionDays: 5,
    });
    // Device clock agrees with the newest manifest, so age pruning applies.
    await service.prune(Date.parse('2026-12-09T12:00:00Z'));

    await expect(
      service.progress({ ...SEGMENT, segmentStart: '2026-11-01T10:00:00Z' }),
    ).resolves.toMatchObject({ state: 'missing' });
    await expect(
      service.progress({ ...SEGMENT, segmentStart: '2026-12-09T10:00:00Z' }),
    ).resolves.toMatchObject({ state: 'complete' });
  });

  it('keeps previews when the device clock is implausible', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const segmentStart = '2026-12-09T10:00:00Z';
    const path = join(dir, '1', String(Date.parse(segmentStart)));
    await mkdir(path, { recursive: true });
    await writeFile(
      join(path, 'manifest.json'),
      JSON.stringify({
        version: 1,
        channel: 1,
        segmentStart,
        segmentEnd: '2026-12-09T11:00:00Z',
        intervalSeconds: 10,
        complete: true,
        bytes: 10,
        updatedAt: segmentStart,
        frames: [],
      }),
    );

    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      retentionDays: 5,
    });
    // A 1970 device clock must not delete a valid modern cache.
    await service.prune(Date.parse('1970-01-01T00:00:00Z'));

    await expect(service.progress({ ...SEGMENT, segmentStart })).resolves.toMatchObject({
      state: 'complete',
    });
  });

  it('keeps valid manifests and drops crash residue across a restart', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const kept = join(dir, '1', String(Date.parse('1970-06-03T01:00:00Z')));
    await mkdir(kept, { recursive: true });
    await writeFile(
      join(kept, 'manifest.json'),
      JSON.stringify({
        version: 1,
        channel: 1,
        segmentStart: '1970-06-03T01:00:00Z',
        segmentEnd: '1970-06-03T02:00:00Z',
        intervalSeconds: 10,
        complete: true,
        bytes: 10,
        updatedAt: '1970-06-03T01:00:00Z',
        frames: [],
      }),
    );
    const residue = join(dir, '1', String(Date.parse('1970-06-03T03:00:00Z')));
    await mkdir(residue, { recursive: true });

    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      dir,
      cacheBytes: 0,
    });
    await service.reconcile();

    await expect(access(join(kept, 'manifest.json'))).resolves.toBeUndefined();
    await expect(access(residue)).rejects.toBeTruthy();
    await expect(service.stats()).resolves.toEqual({ segments: 1, bytes: 10 });
  });
});

describe('thumbnail routes', () => {
  function stubThumbnails(overrides: Partial<Thumbnails> = {}): Thumbnails {
    return {
      index: vi.fn(async () => ({
        outcome: 'complete' as const,
        frames: 1,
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

  it('does not expose a route that starts an index pass', async () => {
    const thumbnails = stubThumbnails();
    const built = buildTestApp({ playbackThumbnails: thumbnails, authenticate: async () => true });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');

    const response = await built.app.inject({
      method: 'GET',
      url: `/api/recordings/thumbnails?channel=1&segmentStart=${encodeURIComponent(
        SEGMENT.segmentStart,
      )}&segmentEnd=${encodeURIComponent(SEGMENT.segmentEnd)}`,
      cookies: { sid },
    });

    expect(response.statusCode).toBe(404);
    expect(thumbnails.index).not.toHaveBeenCalled();
    await built.app.close();
  });

  it('serves the indexed frame with its own time', async () => {
    const jpeg = JPEG(9);
    const thumbnails = stubThumbnails({
      nearest: vi.fn(async () => ({ jpeg, at: '1970-06-03T01:53:39Z' })),
    });
    const built = buildTestApp({ playbackThumbnails: thumbnails, authenticate: async () => true });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');

    const response = await built.app.inject({
      method: 'GET',
      url: `/api/recordings/thumbnail?channel=1&segmentStart=${encodeURIComponent(
        SEGMENT.segmentStart,
      )}&at=${encodeURIComponent('1970-06-03T01:53:44Z')}`,
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('image/jpeg');
    expect(response.headers['x-thumbnail-time']).toBe('1970-06-03T01:53:39Z');
    expect(response.rawPayload.equals(jpeg)).toBe(true);
    await built.app.close();
  });

  it('returns 404 when no frame is close enough', async () => {
    const built = buildTestApp({
      playbackThumbnails: stubThumbnails(),
      authenticate: async () => true,
    });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');

    const response = await built.app.inject({
      method: 'GET',
      url: `/api/recordings/thumbnail?channel=1&segmentStart=${encodeURIComponent(
        SEGMENT.segmentStart,
      )}&at=${encodeURIComponent('1970-06-03T01:53:44Z')}`,
      cookies: { sid },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'thumbnail_unavailable' });
    await built.app.close();
  });
});
