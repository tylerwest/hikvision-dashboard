import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BinaryResponse } from '../src/isapi/client.js';
import type { SegmentDownloadClient } from '../src/jobs/download.js';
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

class StubDownloadClient implements SegmentDownloadClient {
  readonly calls: Array<{ path: string; body: string }> = [];
  readonly sources: PassThrough[] = [];
  fail = false;

  async postBinary(path: string, body: string): Promise<BinaryResponse> {
    if (this.fail) throw new Error('device refused');
    this.calls.push({ path, body });
    // A fresh stream per request, so a preempted pass and its replacement do
    // not share one pipe.
    const source = new PassThrough();
    this.sources.push(source);
    return { stream: source, contentType: 'Opaque/data' };
  }
}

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
  // Real ffmpeg exits when stdin closes; the pass now ends its stdin when the
  // download stream is destroyed, so emulate that here.
  child.stdin.on('finish', () => {
    setImmediate(() => child.emit('close', 0));
  });
  return child;
}

async function waitForSpawn(spawnImpl: ReturnType<typeof vi.fn>, count = 1): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (spawnImpl.mock.calls.length >= count) {
      // The listeners attach after the manifest directory is created.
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

async function waitForComplete(service: ThumbnailIndexService, segment: ThumbnailSegment) {
  let last = 'unknown';
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const progress = await service.progress(segment);
    last = `${progress.state} frames=${progress.frames.map((f) => f.at).join(',')}`;
    if (progress.state === 'complete') return progress;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`index did not complete (last: ${last})`);
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('ThumbnailIndexService', () => {
  it('indexes frames from the download stream and serves the nearest earlier frame', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const client = new StubDownloadClient();
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const started = await service.ensure(SEGMENT);
    expect(started.state).toBe('indexing');
    expect(client.calls[0]?.path).toBe('/ISAPI/ContentMgmt/download');
    expect(client.calls[0]?.body).toContain('starttime=19700603T015329Z');
    await waitForSpawn(spawnImpl);

    // Let each stream deliver its data before the close event, as a real
    // ffmpeg exit does. A synchronous close would race the PassThrough reads.
    child.stdout.write(JPEG(1));
    child.stderr.write('Parsed_showinfo_5 @ 0000] n:0 pts:0 pts_time:0 duration\n');
    await new Promise((resolve) => setImmediate(resolve));
    child.stdout.write(JPEG(2));
    child.stderr.write('Parsed_showinfo_5 @ 0000] n:1 pts:250 pts_time:10 duration\n');
    await new Promise((resolve) => setImmediate(resolve));
    child.emit('close', 0);

    await waitForComplete(service, SEGMENT);

    const progress = await service.progress(SEGMENT);
    expect(progress.state).toBe('complete');
    expect(progress.frames.map((frame) => frame.at)).toEqual([
      '1970-06-03T01:53:29Z',
      '1970-06-03T01:53:39Z',
    ]);

    const hit = await service.nearest(SEGMENT, Date.parse('1970-06-03T01:53:44Z'));
    expect(hit?.at).toBe('1970-06-03T01:53:39Z');
    expect(hit?.jpeg[0]).toBe(0xff);
    expect(hit?.jpeg[1]).toBe(0xd8);

    // More than one interval away is a miss, never a neighbouring frame.
    await expect(service.nearest(SEGMENT, Date.parse('1970-06-03T01:54:10Z'))).resolves.toBeNull();
    // Before the first frame is a miss too.
    await expect(service.nearest(SEGMENT, Date.parse('1970-06-03T01:00:00Z'))).resolves.toBeNull();
  });

  it('keeps a tee that stopped early partial instead of complete', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const client = new StubDownloadClient();
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    // The active playback segment is much longer than the bytes read before
    // the player stops.
    const longSegment: ThumbnailSegment = { ...SEGMENT, segmentEnd: '1970-06-03T02:04:55Z' };
    await service.ensure(longSegment);
    await waitForSpawn(spawnImpl);
    child.stdout.write(JPEG(1));
    child.stderr.write('pts_time:0\n');
    await new Promise((resolve) => setImmediate(resolve));
    child.emit('close', 0);
    let progress = await service.progress(longSegment);
    // Wait for the pass to finalize: a frame can be on disk while the pass is
    // still marked active.
    for (let attempt = 0; attempt < 100 && progress.state === 'indexing'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      progress = await service.progress(longSegment);
    }
    expect(progress.state).toBe('partial');
    expect(progress.complete).toBe(false);
    expect(progress.frames).toHaveLength(1);
  });

  it('generates the frame nearest the hovered position first', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const client = new StubDownloadClient();
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    // The pointer sits at +10 s, the second frame of the segment.
    await service.ensure(SEGMENT, Date.parse('1970-06-03T01:53:39Z'));
    await waitForSpawn(spawnImpl);

    for (const [marker, pts] of [
      [1, 0],
      [2, 250],
      [3, 500],
    ] as const) {
      child.stdout.write(JPEG(marker));
      child.stderr.write(`Parsed_showinfo_5 @ 0000] n:0 pts:${pts} pts_time:${pts / 25}\n`);
      await new Promise((resolve) => setImmediate(resolve));
    }

    // While the pass runs, the +0 s frame is held back so the hovered frame is
    // the first one written.
    let early: string[] = [];
    for (let attempt = 0; attempt < 50; attempt += 1) {
      early = (await service.progress(SEGMENT)).frames.map((frame) => frame.at);
      if (early.length === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(early).toEqual(['1970-06-03T01:53:39Z', '1970-06-03T01:53:49Z']);

    child.emit('close', 0);
    const progress = await waitForComplete(service, SEGMENT);
    // The held prefix is written when the pass ends, so an earlier hover is
    // never stranded until the segment is read again.
    expect(progress.frames.map((frame) => frame.at)).toEqual([
      '1970-06-03T01:53:29Z',
      '1970-06-03T01:53:39Z',
      '1970-06-03T01:53:49Z',
    ]);
  });

  it('preempts the previous standalone pass when the pointer moves', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const client = new StubDownloadClient();
    const first = fakeChild();
    const second = fakeChild();
    const children = [first, second];
    let spawned = 0;
    const spawnImpl = vi.fn(() => children[spawned++]) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    await service.ensure(SEGMENT);
    await waitForSpawn(spawnImpl);

    const other: ThumbnailSegment = {
      ...SEGMENT,
      segmentStart: '1970-06-03T01:54:59Z',
      segmentEnd: '1970-06-03T02:04:59Z',
    };
    await service.ensure(other, Date.parse('1970-06-03T01:57:00Z'));

    expect(first.kill).toHaveBeenCalled();
    expect(client.calls).toHaveLength(2);
    expect(client.calls[1]?.body).toContain('starttime=19700603T015459Z');
    await waitForSpawn(spawnImpl, 2);
  });

  it('lets a playback tee take the device from a standalone pass', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const client = new StubDownloadClient();
    const first = fakeChild();
    const second = fakeChild();
    const children = [first, second];
    let spawned = 0;
    const spawnImpl = vi.fn(() => children[spawned++]) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    await service.ensure(SEGMENT);
    await waitForSpawn(spawnImpl);

    service.consume(new PassThrough(), SEGMENT);
    expect(first.kill).toHaveBeenCalled();
    await waitForSpawn(spawnImpl, 2);
    expect(service.isIndexing(SEGMENT)).toBe(true);
  });

  it('preempts an idle playback tee for another segment without stopping playback', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const client = new StubDownloadClient();
    const first = fakeChild();
    const second = fakeChild();
    const children = [first, second];
    let spawned = 0;
    const spawnImpl = vi.fn(() => children[spawned++]) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      isDeviceBusy: () => false,
    });

    const playback = new PassThrough();
    service.consume(playback, SEGMENT);
    await waitForSpawn(spawnImpl);

    const other: ThumbnailSegment = {
      channel: 1,
      segmentStart: '1970-06-03T02:00:00Z',
      segmentEnd: '1970-06-03T02:30:00Z',
      playbackUri: SEGMENT.playbackUri,
    };
    const progress = await service.ensure(other);
    expect(progress.state).toBe('indexing');
    expect(first.kill).toHaveBeenCalled();
    expect(playback.destroyed).toBe(false);
    await waitForSpawn(spawnImpl, 2);
    // The tee did not call the client; only the preview's own download did.
    expect(client.calls).toHaveLength(1);
  });

  it('never destroys the playback tee when preempted before its child starts', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: new StubDownloadClient(),
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl: vi.fn(() => fakeChild()) as unknown as typeof spawn,
      isDeviceBusy: () => false,
    });

    const playback = new PassThrough();
    service.consume(playback, SEGMENT);
    // Preempt while the tee pass is still creating its directory and reading
    // the manifest, so its own cleanup runs instead of the spawn path.
    await service.ensure({
      channel: 1,
      segmentStart: '1970-06-03T02:00:00Z',
      segmentEnd: '1970-06-03T02:30:00Z',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(playback.destroyed).toBe(false);
  });

  it('reports the active pass and its priority time for developer tools', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: new StubDownloadClient(),
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl: vi.fn(() => fakeChild()) as unknown as typeof spawn,
    });

    await service.ensure(SEGMENT, Date.parse('1970-06-03T01:53:39Z'));
    const snapshot = await service.queue();
    expect(snapshot.active).toMatchObject({
      channel: 1,
      segmentStart: SEGMENT.segmentStart,
      priorityAt: '1970-06-03T01:53:39Z',
      frames: 0,
      tee: false,
    });
    expect(snapshot.pending).toBeNull();

    service.cancel();
    const after = await service.queue();
    expect(after).toMatchObject({ active: null, pending: null });
    expect(after.lastPass).toMatchObject({ outcome: 'cancelled', channel: 1 });
  });

  it('measures time since the last stored frame on the wall clock', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    let clock = Date.parse('2026-12-09T12:00:00Z');
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: new StubDownloadClient(),
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      now: () => clock,
    });

    await service.ensure(SEGMENT);
    await waitForSpawn(spawnImpl);
    child.stdout.write(JPEG(1));
    child.stderr.write('pts_time:0\n');
    await new Promise((resolve) => setImmediate(resolve));

    // The frame's source time is 1970 while the wall clock is 2026; the queue
    // must not report a 56-year gap as "time since the last frame".
    clock += 5_000;
    const snapshot = await service.queue();
    expect(snapshot.active?.lastFrameAt).toBe('2026-12-09T12:00:00Z');
    expect(snapshot.active?.sinceLastFrameMs).toBe(5_000);
    expect(snapshot.diagnosis.reason).not.toBe('no-frames');
  });

  it('does not flag a held priority prefix as a stalled pass', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const client = new StubDownloadClient();
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    let clock = Date.parse('2026-12-09T12:00:00Z');
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      now: () => clock,
    });

    await service.ensure(SEGMENT, Date.parse('1970-06-03T01:53:39Z'));
    await waitForSpawn(spawnImpl);
    client.sources[0]?.write(Buffer.alloc(4_096));
    // This frame sits before the hovered slot, so it is held, not written.
    child.stdout.write(JPEG(1));
    child.stderr.write('pts_time:0\n');
    await new Promise((resolve) => setImmediate(resolve));

    clock += 60_000;
    // Keep the download live so only the frame-gap rule could fire.
    client.sources[0]?.write(Buffer.alloc(4_096));
    await new Promise((resolve) => setImmediate(resolve));
    const snapshot = await service.queue();
    expect(snapshot.active?.frames).toBe(0);
    expect(snapshot.active?.deferredFrames).toBe(1);
    expect(snapshot.diagnosis).toMatchObject({ stalled: false });
  });

  it('ends a tee pass when the playback stream is destroyed', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: new StubDownloadClient(),
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const teeSegment: ThumbnailSegment = { ...SEGMENT, segmentEnd: '1970-06-03T02:04:55Z' };
    const tee = new PassThrough();
    service.consume(tee, teeSegment);
    await waitForSpawn(spawnImpl);
    child.stdout.write(JPEG(1));
    child.stderr.write('pts_time:0\n');
    await new Promise((resolve) => setImmediate(resolve));

    // Closing a tab destroys the tee without ending it; ffmpeg must still exit
    // instead of holding the device slot forever.
    tee.destroy();
    let snapshot = await service.queue();
    for (let attempt = 0; attempt < 100 && snapshot.active !== null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      snapshot = await service.queue();
    }
    expect(snapshot.active).toBeNull();
    expect(snapshot.lastPass).toMatchObject({ outcome: 'partial', channel: 1 });
  });

  it('flags a request orphaned behind playback and starts it when the device frees', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const client = new StubDownloadClient();
    let busy = true;
    let clock = Date.parse('1970-06-03T02:00:00Z');
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl: vi.fn(() => fakeChild()) as unknown as typeof spawn,
      isDeviceBusy: () => busy,
      now: () => clock,
    });

    const other: ThumbnailSegment = {
      channel: 1,
      segmentStart: '1970-06-03T02:00:00Z',
      segmentEnd: '1970-06-03T02:30:00Z',
    };
    await expect(service.ensure(other)).resolves.toMatchObject({ state: 'busy' });
    expect(client.calls).toHaveLength(0);

    // Playback stopped, but no pass ended to trigger the queue.
    busy = false;
    clock += 20_000;
    const snapshot = await service.queue();
    expect(snapshot.diagnosis).toMatchObject({ stalled: true, reason: 'pending-orphaned' });
    expect(snapshot.pending).toMatchObject({ waitingMs: 20_000 });

    service.pump();
    for (let attempt = 0; attempt < 100 && client.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(client.calls).toHaveLength(1);
    await expect(service.queue()).resolves.toMatchObject({ pending: null });
  });

  it('queues a preview while playback is actively streaming', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const client = new StubDownloadClient();
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl: vi.fn(() => fakeChild()) as unknown as typeof spawn,
      isDeviceBusy: () => true,
    });

    const other: ThumbnailSegment = {
      channel: 1,
      segmentStart: '1970-06-03T02:00:00Z',
      segmentEnd: '1970-06-03T02:30:00Z',
    };
    const progress = await service.ensure(other);
    expect(progress.state).toBe('busy');
    expect(client.calls).toHaveLength(0);
  });

  it('does not open a download while another device read is active', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const client = new StubDownloadClient();
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      isDeviceBusy: () => true,
    });

    const progress = await service.ensure(SEGMENT);
    expect(progress.state).toBe('busy');
    expect(client.calls).toHaveLength(0);
  });

  it('reports an error instead of a dead end when the device refuses the pass', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const client = new StubDownloadClient();
    client.fail = true;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
    });

    await expect(service.ensure(SEGMENT)).resolves.toMatchObject({ state: 'error' });
  });

  it('prunes the oldest segments to the byte cap', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const manifest = (channel: number, segmentStart: string, bytes: number) => ({
      version: 1,
      channel,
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
      await writeFile(
        join(path, 'manifest.json'),
        JSON.stringify(manifest(1, segmentStart, bytes)),
      );
    };
    await write('1970-06-03T01:00:00Z', 40);
    await write('1970-06-03T02:00:00Z', 40);

    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: new StubDownloadClient(),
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
      client: new StubDownloadClient(),
      ffmpegPath: 'ffmpeg',
      dir,
      cacheBytes: 0,
    });
    await service.reconcile();

    await expect(access(join(kept, 'manifest.json'))).resolves.toBeUndefined();
    await expect(access(residue)).rejects.toBeTruthy();
  });
});

describe('thumbnail routes', () => {
  function stubThumbnails(overrides: Partial<Thumbnails> = {}): Thumbnails {
    return {
      ensure: vi.fn(async () => ({ state: 'indexing' as const, frames: [], complete: false })),
      progress: vi.fn(async () => ({ state: 'missing' as const, frames: [], complete: false })),
      queue: vi.fn(async () => ({ active: null, pending: null, intervalSeconds: 10 })),
      nearest: vi.fn(async () => null),
      consume: vi.fn(),
      isIndexing: vi.fn(() => false),
      cancel: vi.fn(),
      prune: vi.fn(async () => undefined),
      reconcile: vi.fn(async () => undefined),
      ...overrides,
    };
  }

  it('starts an index for a segment and reports progress', async () => {
    const thumbnails = stubThumbnails();
    const built = buildTestApp({ playbackThumbnails: thumbnails, authenticate: async () => true });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');

    const response = await built.app.inject({
      method: 'GET',
      url: `/api/recordings/thumbnails?channel=1&segmentStart=${encodeURIComponent(
        SEGMENT.segmentStart,
      )}&segmentEnd=${encodeURIComponent(SEGMENT.segmentEnd)}&playbackUri=${encodeURIComponent(
        SEGMENT.playbackUri!,
      )}&at=${encodeURIComponent('1970-06-03T01:53:39Z')}`,
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ state: 'indexing', frames: [], complete: false });
    expect(thumbnails.ensure).toHaveBeenCalledWith(
      {
        channel: 1,
        segmentStart: SEGMENT.segmentStart,
        segmentEnd: SEGMENT.segmentEnd,
        playbackUri: SEGMENT.playbackUri,
      },
      Date.parse('1970-06-03T01:53:39Z'),
    );
    await built.app.close();
  });

  it('serves the developer render queue snapshot', async () => {
    const snapshot = {
      active: {
        channel: 1,
        segmentStart: SEGMENT.segmentStart,
        segmentEnd: SEGMENT.segmentEnd,
        priorityAt: '1970-06-03T01:54:00Z',
        frames: 7,
        tee: true,
      },
      pending: null,
      intervalSeconds: 10,
    };
    const thumbnails = stubThumbnails({ queue: vi.fn(async () => snapshot) });
    const built = buildTestApp({ playbackThumbnails: thumbnails, authenticate: async () => true });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');

    const response = await built.app.inject({
      method: 'GET',
      url: '/api/recordings/thumbnails/queue',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(snapshot);
    expect(response.headers['cache-control']).toContain('no-store');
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
