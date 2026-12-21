import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SegmentDownloadClient } from '../src/jobs/download.js';
import {
  ThumbnailIndexService,
  type ThumbnailSegment,
  type Thumbnails,
} from '../src/jobs/thumbnail-index.js';
import { ENDPOINTS } from '../src/isapi/endpoints.js';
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
  return child;
}

/**
 * Fake `ContentMgmt/download` client: each call returns a fresh held-open
 * stream, recorded so tests can push bytes or assert teardown.
 */
function fakeDownloadClient() {
  const streams: PassThrough[] = [];
  const postBinary = vi.fn(async (_path: string, _body: string) => {
    const stream = new PassThrough();
    streams.push(stream);
    return { stream, contentType: 'video/mpeg' };
  });
  return {
    client: { postBinary } as unknown as SegmentDownloadClient,
    postBinary,
    streams,
  };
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

/** A valid full-segment body: the IMKH magic prefix plus enough payload. */
const CACHE_BODY = Buffer.concat([Buffer.from('IMKH'), Buffer.alloc(64, 1)]);

/** Deliver a complete segment body and end the download, as the device does. */
async function finishDownload(stream: PassThrough, body = CACHE_BODY) {
  stream.write(body);
  await new Promise((resolve) => setTimeout(resolve, 20));
  stream.end();
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function readManifestFile(dir: string, segment: ThumbnailSegment) {
  const path = join(dir, String(segment.channel), String(Date.parse(segment.segmentStart)));
  return JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'));
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('ThumbnailIndexService', () => {
  it('indexes frames from the IMKH download and serves the nearest earlier frame', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);

    // The download request targets the segment via the device playback URI:
    // segment start, with the search `name`/`size` kept for the download.
    expect(download.postBinary).toHaveBeenCalledTimes(1);
    expect(download.postBinary.mock.calls[0]?.[0]).toBe(ENDPOINTS.recordDownload);
    const body = download.postBinary.mock.calls[0]?.[1] ?? '';
    expect(body).toContain('starttime=19700603T015329Z');
    expect(body).toContain('name=00000000020000000');
    expect(body).toContain('size=816918136');

    // ffmpeg reads the download from stdin: pipe input, no RTSP URL, and no
    // `-nostdin` (which would break the pipe).
    const args = spawnImpl.mock.calls[0]?.[1] as string[];
    expect(args[args.indexOf('-i') + 1]).toBe('pipe:0');
    expect(args).toContain('-f');
    expect(args[args.indexOf('-f') + 1]).toBe('mpeg');
    expect(args.join(' ')).not.toContain('rtsp://');
    expect(args).not.toContain('-nostdin');
    expect(args).not.toContain('-rtsp_transport');
    expect(args).not.toContain('-analyzeduration');
    expect(args).not.toContain('-probesize');
    const spawnOptions = spawnImpl.mock.calls[0]?.[2] as { stdio: string[] };
    expect(spawnOptions.stdio[0]).toBe('pipe');

    // Download bytes land on ffmpeg stdin.
    const stdinBytes: Buffer[] = [];
    child.stdin.on('data', (chunk: Buffer) => stdinBytes.push(chunk));
    download.streams[0]?.write(Buffer.from('IMKH-bytes'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(Buffer.concat(stdinBytes).toString()).toBe('IMKH-bytes');

    await writeFrame(child, 1, 0);
    await writeFrame(child, 2, 250);
    download.streams[0]?.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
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

  it('paces the download at the configured byte rate', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    child.stdin.on('finish', () => child.emit('close', 0));
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const rate = vi.fn(() => 1000);
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      downloadBytesPerSecond: rate,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);

    const stdinBytes: Buffer[] = [];
    child.stdin.on('data', (chunk: Buffer) => stdinBytes.push(chunk));
    const received = () => Buffer.concat(stdinBytes).length;
    const waitForBytes = async (target: number) => {
      for (let attempt = 0; attempt < 200 && received() < target; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    // A 1000-byte first chunk at 1000 B/s holds the second chunk for
    // ~1 s, so asserting at 200 ms leaves ~800 ms of slack rather than
    // racing a 100 ms gap. The later 100-byte chunks follow ~100 ms
    // apart, keeping the added pacing time near 1.1 s. Each chunk is
    // written only after the previous one lands, so the source stream
    // keeps the chunk boundaries pacing relies on.
    download.streams[0]?.write(Buffer.concat([Buffer.from('IMKH'), Buffer.alloc(996, 1)]));
    await waitForBytes(1000);
    expect(received()).toBe(1000);

    download.streams[0]?.write(Buffer.alloc(100, 2));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(received()).toBe(1000);
    await waitForBytes(1100);

    download.streams[0]?.write(Buffer.alloc(100, 3));
    await waitForBytes(1200);
    expect(Buffer.concat(stdinBytes)).toEqual(
      Buffer.concat([
        Buffer.concat([Buffer.from('IMKH'), Buffer.alloc(996, 1)]),
        Buffer.alloc(100, 2),
        Buffer.alloc(100, 3),
      ]),
    );
    expect(rate).toHaveBeenCalledTimes(1);

    await writeFrame(child, 1, 0);
    await writeFrame(child, 2, 250);
    download.streams[0]?.end();

    await expect(running).resolves.toEqual({
      outcome: 'complete',
      frames: 2,
      complete: true,
      reason: null,
    });
    expect((await service.queue()).lastPass).toMatchObject({
      outcome: 'complete',
      bytesRead: 1200,
    });
  });

  it('cancel escalates to SIGKILL and resolves only after ffmpeg exits', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    child.kill = vi.fn((signal?: string) => {
      if (signal === 'SIGKILL') queueMicrotask(() => child.emit('close', null));
    });
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      cancelExitTimeoutMs: 20,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    download.streams[0]?.write(Buffer.from('imkh-bytes'));

    await service.cancel();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    // The download stream is destroyed and ffmpeg stdin ended.
    expect(download.streams[0]?.destroyed).toBe(true);
    expect(child.stdin.writableEnded).toBe(true);

    await expect(running).resolves.toMatchObject({ outcome: 'cancelled' });
  });

  it('cancel while the download is still opening discards the late response', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const stream = new PassThrough();
    let resolveDownload!: (response: { stream: PassThrough; contentType: string }) => void;
    const postBinary = vi.fn(
      () =>
        new Promise<{ stream: PassThrough; contentType: string }>((resolve) => {
          resolveDownload = resolve;
        }),
    );
    const client = { postBinary } as unknown as SegmentDownloadClient;
    const spawnImpl = vi.fn(() => fakeChild()) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      cancelExitTimeoutMs: 20,
    });

    const running = service.index(SEGMENT);
    for (let attempt = 0; attempt < 100 && postBinary.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(postBinary).toHaveBeenCalledTimes(1);

    await service.cancel();
    // The download answers after the cancel: its stream must be destroyed
    // and ffmpeg never spawned.
    resolveDownload({ stream, contentType: 'video/mpeg' });

    await expect(running).resolves.toMatchObject({ outcome: 'cancelled' });
    expect(stream.destroyed).toBe(true);
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('cancel during the manifest read aborts before spawning', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const spawnImpl = vi.fn(() => fakeChild()) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: fakeDownloadClient().client,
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

  it('drops a pass that stopped early without a cached segment', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: fakeDownloadClient().client,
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
    // The partial frame is not retained without the cached segment: previews
    // and their cache are removed together.
    await expect(service.progress(longSegment)).resolves.toMatchObject({
      state: 'missing',
      frames: [],
      complete: false,
      cachedBytes: 0,
    });
    await expect(
      access(join(dir, '1', String(Date.parse(longSegment.segmentStart)))),
    ).rejects.toBeTruthy();
  });

  it('does not call a resumed pass stalled while it catches up to stored frames', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    let nowMs = Date.parse('2026-12-10T12:00:00Z');
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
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
    await finishDownload(download.streams[0]!);
    child.emit('close', 0);
    await expect(first).resolves.toMatchObject({ outcome: 'partial', frames: 1 });

    // A resumed pass re-downloads the segment from its start (existing
    // frames are skipped on store). Download bytes flow for a while
    // without a new frame being stored.
    const resumedChild = fakeChild();
    spawnImpl.mockImplementation(() => resumedChild);
    const resumed = service.index(longSegment);
    await waitForSpawn(spawnImpl, 2);
    expect(download.postBinary).toHaveBeenCalledTimes(2);
    expect(download.postBinary.mock.calls[1]?.[1]).toContain('starttime=19700603T015329Z');
    nowMs += 60_000;
    download.streams[1]?.write(Buffer.concat([Buffer.from('IMKH'), Buffer.alloc(4096, 7)]));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const catchingUp = await service.queue();
    expect(catchingUp.active).not.toBeNull();
    expect(catchingUp.active?.bytesRead).toBeGreaterThan(0);
    expect(catchingUp.diagnosis).toEqual({ stalled: false, reason: null, detail: null });

    // Once a new frame lands it is plainly working, not stalled.
    await writeFrame(resumedChild, 2, 250);
    expect((await service.queue()).diagnosis.stalled).toBe(false);
    await finishDownload(download.streams[1]!);
    resumedChild.emit('close', 0);
    await expect(resumed).resolves.toMatchObject({ outcome: 'partial', frames: 2 });
  });

  it('skips a segment whose manifest is already complete', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const spawnImpl = vi.fn(() => fakeChild()) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: fakeDownloadClient().client,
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
    await writeFile(join(path, 'segment.imkh'), CACHE_BODY);

    await expect(service.index(SEGMENT)).resolves.toMatchObject({
      outcome: 'complete',
      complete: true,
      frames: 1,
    });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('re-indexes a complete manifest whose playback cache is missing', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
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

    // A complete manifest without its cached segment is reported partial, so
    // the timeline never treats its previews as a finished, playable segment.
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'partial',
      complete: false,
      cachedBytes: 0,
    });

    // A complete manifest without its cached segment is re-downloaded so the
    // previews and the playback cache are restored together.
    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    await writeFrame(child, 2, 250);
    await finishDownload(download.streams[0]!);
    child.emit('close', 0);

    await expect(running).resolves.toMatchObject({ outcome: 'complete', frames: 2 });
    await expect(service.cachedFile(SEGMENT)).resolves.toBeTruthy();
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'complete',
      cachedBytes: CACHE_BODY.length,
    });
  });

  it('re-indexes a complete manifest whose cached copy ended short', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });
    const segment: ThumbnailSegment = { ...SEGMENT, size: 1024 };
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
    await writeFile(join(path, 'segment.imkh'), Buffer.alloc(100, 1));

    // A short cache is not a cached copy: report it missing so the scheduler
    // asks for a fresh download.
    await expect(service.progress(segment)).resolves.toMatchObject({ cachedBytes: 0 });

    const running = service.index(segment);
    await waitForSpawn(spawnImpl);
    await writeFrame(child, 2, 250);
    await finishDownload(
      download.streams[0]!,
      Buffer.concat([Buffer.from('IMKH'), Buffer.alloc(1020, 1)]),
    );
    child.emit('close', 0);

    await expect(running).resolves.toMatchObject({ outcome: 'complete', complete: true });
    await expect(service.cachedFile(segment, { expectedBytes: 1024 })).resolves.toBeTruthy();
  });

  it('extends a complete manifest whose end was clipped while recording', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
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
      state: 'partial',
      complete: false,
      manifestEnd: clippedEnd,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    await writeFrame(child, 2, 250);
    await finishDownload(download.streams[0]!);
    child.emit('close', 0);

    await expect(running).resolves.toMatchObject({ outcome: 'complete', frames: 2 });
    const hit = await service.nearest(SEGMENT, Date.parse(SEGMENT.segmentEnd));
    expect(hit?.at).toBe('1970-06-03T01:53:39Z');
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({ state: 'complete' });
  });

  it('keeps frames pending until the playback cache is published', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });
    const path = join(dir, '1', String(Date.parse(SEGMENT.segmentStart)));

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    await writeFrame(child, 1, 0);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // While the cache is still downloading, the frame is only a pending
    // manifest: a scan never sees a readable preview set without its segment.
    await expect(access(join(path, 'manifest.json'))).rejects.toBeTruthy();
    await expect(access(join(path, 'manifest.json.tmp'))).resolves.toBeUndefined();

    await finishDownload(download.streams[0]!);
    child.emit('close', 0);
    await expect(running).resolves.toMatchObject({ outcome: 'complete' });
    await expect(access(join(path, 'manifest.json'))).resolves.toBeUndefined();
    await expect(access(join(path, 'segment.imkh'))).resolves.toBeUndefined();
  });

  it('keeps a just-finished segment inside the retention window when the cap is tiny', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      // A cap far below the segment size: the retention window must protect
      // the fresh segment when the scheduler prunes with the device clock.
      cacheBytes: 1,
      retentionDays: 1,
    });
    const endMs = Date.now();
    const segment: ThumbnailSegment = {
      channel: 1,
      segmentStart: new Date(endMs - 20_000).toISOString(),
      segmentEnd: new Date(endMs).toISOString(),
    };

    const running = service.index(segment);
    await waitForSpawn(spawnImpl);
    await writeFrame(child, 1, 0);
    await writeFrame(child, 2, 250);
    await finishDownload(download.streams[0]!);
    child.emit('close', 0);

    await expect(running).resolves.toMatchObject({ outcome: 'complete', complete: true });
    await service.prune(Date.parse(segment.segmentEnd));
    await expect(service.progress(segment)).resolves.toMatchObject({
      state: 'complete',
      complete: true,
    });
    await expect(
      access(join(dir, '1', String(Date.parse(segment.segmentStart)), 'segment.imkh')),
    ).resolves.toBeUndefined();
  });

  it('never prunes the cache without a device clock, even from the server clock', async () => {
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
      await writeFile(join(path, 'segment.imkh'), Buffer.alloc(100));
      return path;
    };
    // A non-UTC NVR timestamps segments in its local wall clock (16:00Z here),
    // while the server clock (`now`) is six hours ahead (22:00Z). Pruning
    // without the device clock must not treat 16:00 as six hours expired.
    const older = await write('2026-12-20T16:00:00Z', '2026-12-20T16:40:00Z');
    const newer = await write('2026-12-20T20:00:00Z', '2026-12-20T20:40:00Z');
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: fakeDownloadClient().client,
      ffmpegPath: 'ffmpeg',
      dir,
      cacheBytes: 1,
      retentionDays: 1,
      now: () => Date.parse('2026-12-21T00:00:00Z'),
    });

    await service.prune(null);
    await service.prune();

    await expect(access(older)).resolves.toBeUndefined();
    await expect(access(newer)).resolves.toBeUndefined();
  });

  it('reports the active pass and its progress', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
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

    await finishDownload(download.streams[0]!);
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
      client: fakeDownloadClient().client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      isDeviceBusy: () => true,
    });

    await expect(service.index(SEGMENT)).resolves.toMatchObject({ outcome: 'busy' });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('reports no-frames when the device refuses the download', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const spawnImpl = vi.fn(() => fakeChild()) as unknown as typeof spawn;
    const client = {
      postBinary: vi.fn(async () => {
        throw new Error('device refused rtsp://admin:s3cret@192.0.2.10:554/Streaming/tracks/101/');
      }),
    } as unknown as SegmentDownloadClient;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const result = await service.index(SEGMENT);
    expect(result.outcome).toBe('no-frames');
    expect(result.frames).toBe(0);
    expect(result.reason).toContain('device refused');
    expect(result.reason).not.toContain('s3cret');
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('reports no-frames without retrying when the download yields no frames', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    download.streams[0]?.write(Buffer.from('not-imkh'));
    child.stderr.write('Invalid data found when processing input\n');
    await new Promise((resolve) => setImmediate(resolve));
    child.emit('close', 1);

    const result = await running;
    expect(result.outcome).toBe('no-frames');
    expect(result.frames).toBe(0);
    expect(result.reason).toContain('Invalid data');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(download.postBinary).toHaveBeenCalledTimes(1);
  });

  it('marks a zero-frame IMKH pass corrupt when demux goes invalid on a large body', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const warn = vi.fn((_fields: object | string, _message?: string) => undefined);
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      logger: {
        warn,
        debug: vi.fn((_fields: object | string, _message?: string) => undefined),
      },
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    download.streams[0]?.write(Buffer.concat([Buffer.from('IMKH'), Buffer.alloc(70_000, 1)]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    child.stderr.write('Invalid data found when processing input\n');
    await new Promise((resolve) => setImmediate(resolve));
    download.streams[0]?.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    child.emit('close', 1);

    await expect(running).resolves.toMatchObject({
      outcome: 'partial',
      frames: 0,
      complete: false,
    });
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'corrupt',
      corrupt: true,
      frames: [],
      complete: false,
    });
    await expect(service.isCorruptSegment(SEGMENT)).resolves.toBe(true);
    await expect(
      service.isCorruptSegment({ channel: 1, start: SEGMENT.segmentStart }),
    ).resolves.toBe(true);
    const manifest = await readManifestFile(dir, SEGMENT);
    expect(manifest).toMatchObject({ corrupt: true, complete: false, frames: [] });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'thumbnail segment corrupt',
        channel: 1,
        start: SEGMENT.segmentStart,
      }),
    );
  });

  it('marks a pass corrupt when frames precede a demux failure, preserving them', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    download.streams[0]?.write(Buffer.from('IMKH-bytes'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFrame(child, 1, 0);
    child.stderr.write('[mpeg @ 0000] Error during demuxing\n');
    await new Promise((resolve) => setImmediate(resolve));
    download.streams[0]?.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    child.emit('close', 1);

    await expect(running).resolves.toMatchObject({
      outcome: 'partial',
      frames: 1,
      complete: false,
    });
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'corrupt',
      corrupt: true,
      complete: false,
      frames: [{ at: SEGMENT.segmentStart }],
    });
    const manifest = await readManifestFile(dir, SEGMENT);
    expect(manifest).toMatchObject({ corrupt: true, complete: false });
    expect(manifest.frames).toHaveLength(1);
    const hit = await service.nearest(SEGMENT, Date.parse(SEGMENT.segmentStart));
    expect(hit?.at).toBe(SEGMENT.segmentStart);
  });

  it('does not mark a non-IMKH invalid body corrupt even when it is large', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    download.streams[0]?.write(Buffer.alloc(70_000, 0x58));
    await new Promise((resolve) => setTimeout(resolve, 50));
    child.stderr.write('Invalid data found when processing input\n');
    await new Promise((resolve) => setImmediate(resolve));
    child.emit('close', 1);

    await expect(running).resolves.toMatchObject({ outcome: 'no-frames', frames: 0 });
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'missing',
      corrupt: false,
    });
    await expect(
      service.isCorruptSegment({ channel: 1, start: SEGMENT.segmentStart }),
    ).resolves.toBe(false);
    const path = join(dir, '1', String(Date.parse(SEGMENT.segmentStart)), 'manifest.json');
    await expect(access(path)).rejects.toBeTruthy();
  });

  it('does not mark a segment corrupt when the download itself fails', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    child.stdin.on('finish', () => child.emit('close', 0));
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const longSegment: ThumbnailSegment = { ...SEGMENT, segmentEnd: '1970-06-03T02:04:55Z' };
    const running = service.index(longSegment);
    await waitForSpawn(spawnImpl);
    download.streams[0]?.write(Buffer.from('IMKH-bytes'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFrame(child, 1, 0);
    child.stderr.write('Invalid data found when processing input\n');
    await new Promise((resolve) => setImmediate(resolve));
    download.streams[0]?.destroy(new Error('device dropped'));

    await expect(running).resolves.toMatchObject({
      outcome: 'partial',
      frames: 1,
      complete: false,
    });
    // A failed download leaves no cache, so its partial frame is removed too.
    await expect(service.progress(longSegment)).resolves.toMatchObject({
      state: 'missing',
      frames: [],
      corrupt: false,
    });
    await expect(
      access(join(dir, '1', String(Date.parse(longSegment.segmentStart)))),
    ).rejects.toBeTruthy();
    await expect(service.isCorruptSegment(longSegment)).resolves.toBe(false);
  });

  it('detects corruption on the paced download path', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      downloadBytesPerSecond: () => 10_000_000,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    download.streams[0]?.write(Buffer.concat([Buffer.from('IMKH'), Buffer.alloc(70_000, 2)]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    child.stderr.write('Error during demuxing\n');
    await new Promise((resolve) => setImmediate(resolve));
    download.streams[0]?.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    child.emit('close', 1);

    await expect(running).resolves.toMatchObject({
      outcome: 'partial',
      frames: 0,
      complete: false,
    });
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'corrupt',
      corrupt: true,
    });
  });

  it('does not mark a complete-coverage pass corrupt for a demux blip when ffmpeg exits 0', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    download.streams[0]?.write(Buffer.from('IMKH-bytes'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFrame(child, 1, 0);
    await writeFrame(child, 2, 250);
    child.stderr.write('[mpeg @ 0000] Error during demuxing\n');
    await new Promise((resolve) => setImmediate(resolve));
    download.streams[0]?.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    child.emit('close', 0);

    await expect(running).resolves.toEqual({
      outcome: 'complete',
      frames: 2,
      complete: true,
      reason: null,
    });
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'complete',
      corrupt: false,
      complete: true,
    });
    const manifest = await readManifestFile(dir, SEGMENT);
    expect(manifest).toMatchObject({ complete: true });
    expect(manifest.corrupt).toBeUndefined();
    expect(manifest).not.toHaveProperty('corrupt');
    await expect(
      service.isCorruptSegment({ channel: 1, start: SEGMENT.segmentStart }),
    ).resolves.toBe(false);
  });

  it('keeps an early demux-invalid signal latched after more than 20KB of later stderr', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    child.stderr.write('Invalid data found when processing input\n');
    await new Promise((resolve) => setImmediate(resolve));
    download.streams[0]?.write(Buffer.concat([Buffer.from('IMKH'), Buffer.alloc(70_000, 1)]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    child.stderr.write('x'.repeat(25_000));
    await new Promise((resolve) => setImmediate(resolve));
    download.streams[0]?.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    child.emit('close', 1);

    await expect(running).resolves.toMatchObject({
      outcome: 'partial',
      frames: 0,
      complete: false,
    });
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'corrupt',
      corrupt: true,
      frames: [],
      complete: false,
    });
    const manifest = await readManifestFile(dir, SEGMENT);
    expect(manifest).toMatchObject({ corrupt: true, complete: false, frames: [] });
  });

  it('heals a corrupt manifest on a clean complete pass that exits 0', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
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
        complete: false,
        corrupt: true,
        bytes: 0,
        updatedAt: SEGMENT.segmentStart,
        frames: [],
      }),
    );

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    download.streams[0]?.write(Buffer.from('IMKH-bytes'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFrame(child, 1, 0);
    await writeFrame(child, 2, 250);
    download.streams[0]?.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    child.emit('close', 0);

    await expect(running).resolves.toEqual({
      outcome: 'complete',
      frames: 2,
      complete: true,
      reason: null,
    });
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'complete',
      corrupt: false,
      complete: true,
    });
    const manifest = await readManifestFile(dir, SEGMENT);
    expect(manifest).toMatchObject({ complete: true });
    expect(manifest.corrupt).toBeUndefined();
    expect(manifest).not.toHaveProperty('corrupt');
    await expect(
      service.isCorruptSegment({ channel: 1, start: SEGMENT.segmentStart }),
    ).resolves.toBe(false);
  });

  it('a late download from a cancelled pass cannot disturb the restarted pass', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const firstStream = new PassThrough();
    const laterStreams: PassThrough[] = [];
    let resolveFirst!: (response: { stream: PassThrough; contentType: string }) => void;
    const postBinary = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ stream: PassThrough; contentType: string }>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementation(async () => {
        const stream = new PassThrough();
        laterStreams.push(stream);
        return { stream, contentType: 'video/mpeg' };
      });
    const client = { postBinary } as unknown as SegmentDownloadClient;
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      cancelExitTimeoutMs: 20,
    });

    const first = service.index(SEGMENT);
    for (let attempt = 0; attempt < 100 && postBinary.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(postBinary).toHaveBeenCalledTimes(1);

    // Cancel while the first download is still opening, then restart the
    // same segment: the second pass owns the segment from here on.
    await service.cancel();
    const restarted = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    laterStreams[0]?.write(Buffer.from('IMKH-bytes'));
    await writeFrame(child, 1, 0);
    let snapshot = await service.queue();
    for (
      let attempt = 0;
      attempt < 100 && (snapshot.active?.frames !== 1 || (snapshot.active?.bytesRead ?? 0) === 0);
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      snapshot = await service.queue();
    }
    expect(snapshot.active).toMatchObject({ frames: 1, opening: false });
    const bytesRead = snapshot.active?.bytesRead;

    // The first download finally answers: it belongs to a cancelled pass.
    resolveFirst({ stream: firstStream, contentType: 'video/mpeg' });
    await expect(first).resolves.toMatchObject({ outcome: 'cancelled' });
    expect(firstStream.destroyed).toBe(true);

    // The restarted pass is untouched: still active, same counters, and the
    // cancelled pass recorded nothing over it.
    const afterLate = await service.queue();
    expect(afterLate.active).not.toBeNull();
    expect(afterLate.active?.bytesRead).toBe(bytesRead);
    expect(afterLate.lastPass).toBeNull();

    await writeFrame(child, 2, 250);
    laterStreams[0]?.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    child.emit('close', 0);
    await expect(restarted).resolves.toEqual({
      outcome: 'complete',
      frames: 2,
      complete: true,
      reason: null,
    });
    expect((await service.queue()).lastPass).toMatchObject({ outcome: 'complete', frames: 2 });
  });

  it('a superseded pass finishing after its successor cannot overwrite the successor result', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const firstStream = new PassThrough();
    const restartedStream = new PassThrough();
    let resolveFirst!: (response: { stream: PassThrough; contentType: string }) => void;
    const postBinary = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ stream: PassThrough; contentType: string }>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementation(async () => {
        return { stream: restartedStream, contentType: 'video/mpeg' };
      });
    const client = { postBinary } as unknown as SegmentDownloadClient;
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      cancelExitTimeoutMs: 20,
    });

    const first = service.index(SEGMENT);
    for (let attempt = 0; attempt < 100 && postBinary.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(postBinary).toHaveBeenCalledTimes(1);

    // Cancel while the first download is still opening, restart the same
    // segment, and let the second pass finish completely first.
    await service.cancel();
    const restarted = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    await writeFrame(child, 1, 0);
    await writeFrame(child, 2, 250);
    await finishDownload(restartedStream);
    child.emit('close', 0);
    await expect(restarted).resolves.toEqual({
      outcome: 'complete',
      frames: 2,
      complete: true,
      reason: null,
    });
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'complete',
      complete: true,
    });

    // Only now does the first download answer. It belongs to a superseded
    // pass: the successor's complete manifest and lastPass must survive.
    resolveFirst({ stream: firstStream, contentType: 'video/mpeg' });
    await expect(first).resolves.toMatchObject({ outcome: 'cancelled', complete: false });
    expect(firstStream.destroyed).toBe(true);

    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'complete',
      complete: true,
      frames: [{ at: '1970-06-03T01:53:29Z' }, { at: '1970-06-03T01:53:39Z' }],
    });
    expect((await service.queue()).lastPass).toMatchObject({
      outcome: 'complete',
      frames: 2,
      complete: true,
    });
  });

  it('queued frame writes from a superseded pass cannot overwrite its successor', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const firstChild = fakeChild();
    firstChild.kill = vi.fn((signal?: string) => {
      if (signal === 'SIGKILL') queueMicrotask(() => firstChild.emit('close', null));
    });
    const secondChild = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi
      .fn()
      .mockImplementationOnce(() => firstChild)
      .mockImplementationOnce(() => secondChild) as unknown as typeof spawn;
    // The delay is service-wide, so the restarted pass simply waits its own
    // frame writes out. `cancelExitTimeoutMs` is tiny, so `cancel()` returns
    // (bounded queue wait) while the first pass's delayed writes are still
    // held in flight — the same cancel-then-restart sequencing as the
    // superseded-pass test above.
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      cancelExitTimeoutMs: 10,
      frameWriteDelayMs: 150,
    });

    const first = service.index(SEGMENT);
    await waitForSpawn(spawnImpl, 1);
    await writeFrame(firstChild, 1, 0);
    await writeFrame(firstChild, 2, 250);
    await writeFrame(firstChild, 3, 500);

    // Cancel returns after its bounded waits, with all three frame writes
    // still queued behind the 150 ms delay each.
    await service.cancel();

    const restarted = service.index(SEGMENT);
    await waitForSpawn(spawnImpl, 2);
    await writeFrame(secondChild, 11, 0);
    await writeFrame(secondChild, 12, 250);
    await finishDownload(download.streams[1]!);
    secondChild.emit('close', 0);
    await expect(restarted).resolves.toEqual({
      outcome: 'complete',
      frames: 2,
      complete: true,
      reason: null,
    });
    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'complete',
      complete: true,
      frames: [{ at: '1970-06-03T01:53:29Z' }, { at: '1970-06-03T01:53:39Z' }],
    });

    // Only now do the first pass's queued writes get to run — after its
    // successor has already finished. The watermark guard must discard
    // every one of them instead of clobbering the successor's manifest.
    await expect(first).resolves.toMatchObject({ outcome: 'cancelled', complete: false });

    await expect(service.progress(SEGMENT)).resolves.toMatchObject({
      state: 'complete',
      complete: true,
      frames: [{ at: '1970-06-03T01:53:29Z' }, { at: '1970-06-03T01:53:39Z' }],
    });
    expect((await service.queue()).lastPass).toMatchObject({
      outcome: 'complete',
      frames: 2,
      complete: true,
    });
    const firstHit = await service.nearest(SEGMENT, Date.parse(SEGMENT.segmentStart));
    expect(firstHit?.jpeg.equals(JPEG(11))).toBe(true);
  });

  it('ends a pass whose download never answers within the opening watchdog', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const postBinary = vi.fn(
      (_path: string, _body: string, signal?: AbortSignal) =>
        new Promise<{ stream: PassThrough; contentType: string }>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
    );
    const client = { postBinary } as unknown as SegmentDownloadClient;
    const spawnImpl = vi.fn(() => fakeChild()) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      stallWatchdogMs: 30,
    });

    const result = await service.index(SEGMENT);
    expect(result).toMatchObject({ outcome: 'no-frames', frames: 0, complete: false });
    expect(result.reason).toContain('download opening timed out');
    expect(postBinary.mock.calls[0]?.[2]).toBeInstanceOf(AbortSignal);
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('destroys the download stream when ffmpeg cannot spawn', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => {
      throw new Error('spawn ffmpeg ENOENT');
    }) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const result = await service.index(SEGMENT);
    expect(result).toMatchObject({ outcome: 'error', frames: 0, complete: false });
    expect(result.reason).toContain('spawn ffmpeg ENOENT');
    expect(download.streams[0]?.destroyed).toBe(true);
  });

  it('escalates to SIGKILL when ffmpeg ignores stdin end after a stall', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    child.kill = vi.fn((signal?: string) => {
      if (signal === 'SIGKILL') queueMicrotask(() => child.emit('close', null));
    });
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: fakeDownloadClient().client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      stallWatchdogMs: 20,
      cancelExitTimeoutMs: 20,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    // No download bytes and ffmpeg never closes on stdin end: the watchdog
    // must escalate SIGTERM then SIGKILL instead of hanging the slot.
    await expect(running).resolves.toMatchObject({ outcome: 'no-frames', frames: 0 });
    expect(child.kill).toHaveBeenCalledWith();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('ends a pass whose download stays open but silent', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    child.stdin.on('finish', () => child.emit('close', 0));
    const download = fakeDownloadClient();
    const warn = vi.fn((_fields: object | string, _message?: string) => undefined);
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      stallWatchdogMs: 30,
      logger: {
        warn,
        debug: vi.fn((_fields: object | string, _message?: string) => undefined),
      },
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    // The download never sends a byte and never ends; the watchdog must
    // end the pass instead of leaving the slot occupied forever.
    await expect(running).resolves.toMatchObject({ outcome: 'no-frames', frames: 0 });
    expect(download.streams[0]?.destroyed).toBe(true);
    expect(child.stdin.writableEnded).toBe(true);
    const reasons = warn.mock.calls.map((call) =>
      String((call[0] as { reason?: string }).reason ?? ''),
    );
    expect(reasons.some((reason) => reason.includes('stalled'))).toBe(true);
  });

  it('completes when the download ends and ffmpeg finishes', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    child.stdin.on('finish', () => child.emit('close', 0));
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    download.streams[0]?.write(Buffer.from('IMKH-bytes'));
    await writeFrame(child, 1, 0);
    await writeFrame(child, 2, 250);

    // Normal end: the download finishes, stdin is ended for ffmpeg, and
    // ffmpeg's close completes the pass without any cancel.
    download.streams[0]?.end();
    await expect(running).resolves.toEqual({
      outcome: 'complete',
      frames: 2,
      complete: true,
      reason: null,
    });
    expect(child.stdin.writableEnded).toBe(true);
  });

  it('warns and stays partial when the download breaks mid-stream after frames', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    child.stdin.on('finish', () => child.emit('close', 0));
    const download = fakeDownloadClient();
    const warn = vi.fn((_fields: object | string, _message?: string) => undefined);
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
      logger: {
        warn,
        debug: vi.fn((_fields: object | string, _message?: string) => undefined),
      },
    });

    const longSegment: ThumbnailSegment = { ...SEGMENT, segmentEnd: '1970-06-03T02:04:55Z' };
    const running = service.index(longSegment);
    await waitForSpawn(spawnImpl);
    await writeFrame(child, 1, 0);
    download.streams[0]?.destroy(
      new Error('device dropped rtsp://admin:s3cret@192.0.2.10:554/Streaming/tracks/101/'),
    );

    await expect(running).resolves.toMatchObject({
      outcome: 'partial',
      frames: 1,
      complete: false,
    });
    const reasons = warn.mock.calls.map((call) =>
      String((call[0] as { reason?: string }).reason ?? ''),
    );
    expect(reasons.some((reason) => reason.includes('device dropped'))).toBe(true);
    expect(reasons.join(' ')).not.toContain('s3cret');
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
      await writeFile(join(path, 'segment.imkh'), Buffer.alloc(10));
    };
    await write('1970-06-03T01:00:00Z', 40);
    await write('1970-06-03T02:00:00Z', 40);

    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: fakeDownloadClient().client,
      ffmpegPath: 'ffmpeg',
      dir,
      cacheBytes: 60,
      // No retention window: the byte cap applies on a trusted device clock.
      retentionDays: 0,
    });
    await service.prune(Date.parse('1970-06-03T02:10:00Z'));

    await expect(
      service.progress({ ...SEGMENT, segmentStart: '1970-06-03T01:00:00Z' }),
    ).resolves.toMatchObject({ state: 'missing' });
    await expect(
      service.progress({ ...SEGMENT, segmentStart: '1970-06-03T02:00:00Z' }),
    ).resolves.toMatchObject({ state: 'complete' });
  });

  it('evicts the oldest whole segment to the byte cap, keeping previews with cache', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const write = async (segmentStart: string) => {
      const path = join(dir, '1', String(Date.parse(segmentStart)));
      await mkdir(path, { recursive: true });
      await writeFile(
        join(path, 'manifest.json'),
        JSON.stringify({
          version: 1,
          channel: 1,
          segmentStart,
          segmentEnd: segmentStart,
          intervalSeconds: 10,
          complete: true,
          bytes: 10,
          updatedAt: segmentStart,
          frames: [],
        }),
      );
      await writeFile(join(path, 'segment.imkh'), Buffer.alloc(100));
      return path;
    };
    const older = await write('1970-06-03T01:00:00Z');
    const newer = await write('1970-06-03T02:00:00Z');

    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: fakeDownloadClient().client,
      ffmpegPath: 'ffmpeg',
      dir,
      cacheBytes: 150,
      retentionDays: 0,
    });
    await service.prune(Date.parse('1970-06-03T02:10:00Z'));

    // The cap evicts a whole segment, never just its playback cache: an
    // evicted segment has neither previews nor a cached copy left behind.
    await expect(access(older)).rejects.toBeTruthy();
    await expect(access(join(newer, 'segment.imkh'))).resolves.toBeUndefined();
    await expect(access(join(newer, 'manifest.json'))).resolves.toBeUndefined();
    await expect(
      service.cachedFile({ channel: 1, segmentStart: '1970-06-03T02:00:00Z' }),
    ).resolves.toBeTruthy();
    await expect(service.stats()).resolves.toMatchObject({ segments: 1, cachedBytes: 100 });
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
      await writeFile(join(path, 'segment.imkh'), Buffer.alloc(10));
    };
    await write('2026-11-01T10:00:00Z', '2026-11-01T11:00:00Z');
    await write('2026-12-09T10:00:00Z', '2026-12-09T11:00:00Z');

    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: fakeDownloadClient().client,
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

  it('never evicts a segment inside the retention window to satisfy the byte cap', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const write = async (segmentStart: string, bytes: number) => {
      const path = join(dir, '1', String(Date.parse(segmentStart)));
      await mkdir(path, { recursive: true });
      await writeFile(
        join(path, 'manifest.json'),
        JSON.stringify({
          version: 1,
          channel: 1,
          segmentStart,
          segmentEnd: segmentStart,
          intervalSeconds: 10,
          complete: true,
          bytes,
          updatedAt: segmentStart,
          frames: [],
        }),
      );
      await writeFile(join(path, 'segment.imkh'), Buffer.alloc(bytes));
      return path;
    };
    // Two segments inside a one-day window on a trusted device clock; together
    // they are far larger than the configured 1-byte cap.
    const first = await write('2026-12-09T08:00:00Z', 100);
    const second = await write('2026-12-09T09:00:00Z', 100);

    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: fakeDownloadClient().client,
      ffmpegPath: 'ffmpeg',
      dir,
      cacheBytes: 1,
      retentionDays: 1,
    });
    await service.prune(Date.parse('2026-12-09T12:00:00Z'));

    await expect(access(join(first, 'segment.imkh'))).resolves.toBeUndefined();
    await expect(access(join(second, 'segment.imkh'))).resolves.toBeUndefined();
    await expect(service.stats()).resolves.toMatchObject({ segments: 2, cachedBytes: 200 });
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
    await writeFile(join(path, 'segment.imkh'), Buffer.alloc(10));

    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: fakeDownloadClient().client,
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
      client: fakeDownloadClient().client,
      ffmpegPath: 'ffmpeg',
      dir,
      cacheBytes: 0,
    });
    await service.reconcile();

    await expect(access(join(kept, 'manifest.json'))).resolves.toBeUndefined();
    await expect(access(residue)).rejects.toBeTruthy();
    await expect(service.stats()).resolves.toEqual({ segments: 1, bytes: 10, cachedBytes: 0 });
  });

  it('caches the full segment download and reports it in coverage', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });
    const segment: ThumbnailSegment = { ...SEGMENT, size: 70 };

    const running = service.index(segment);
    await waitForSpawn(spawnImpl);
    const body = Buffer.concat([Buffer.from('IMKH'), Buffer.alloc(66, 7)]);
    download.streams[0]!.write(body);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFrame(child, 1, 0);
    download.streams[0]!.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    child.emit('close', 0);
    await expect(running).resolves.toMatchObject({ outcome: 'complete', complete: true });

    const cached = await service.cachedFile({
      channel: segment.channel,
      segmentStart: segment.segmentStart,
    });
    expect(cached).toBeTruthy();
    expect(await readFile(cached!)).toEqual(body);
    await expect(service.stats()).resolves.toEqual({
      segments: 1,
      bytes: expect.any(Number),
      cachedBytes: body.length,
    });

    const coverage = await service.coverage(
      segment.channel,
      Date.parse(segment.segmentStart) - 1,
      Date.parse(segment.segmentStart) + 1,
    );
    expect(coverage.active).toBeNull();
    expect(coverage.segments).toHaveLength(1);
    expect(coverage.segments[0]).toMatchObject({
      segmentStart: segment.segmentStart,
      state: 'complete',
      cachedBytes: body.length,
      thumbnailStart: '1970-06-03T01:53:29Z',
      thumbnailEnd: '1970-06-03T01:53:29Z',
    });

    // The cache shares the preview lifetime: pruning the segment drops both.
    await service.prune(Date.parse('1970-06-10T00:00:00Z'));
    await expect(
      service.cachedFile({ channel: segment.channel, segmentStart: segment.segmentStart }),
    ).resolves.toBeNull();
  });

  it('rejects a cached file shorter than the device-reported segment size', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: fakeDownloadClient().client,
      ffmpegPath: 'ffmpeg',
      dir,
    });
    const segment = { channel: 1, segmentStart: '1970-06-03T02:00:00Z' };
    const cachePath = join(dir, '1', String(Date.parse(segment.segmentStart)), 'segment.imkh');
    await mkdir(join(dir, '1', String(Date.parse(segment.segmentStart))), { recursive: true });
    await writeFile(cachePath, Buffer.alloc(10, 1));

    await expect(service.cachedFile(segment, { expectedBytes: 1024 })).resolves.toBeNull();
    await expect(access(cachePath)).rejects.toBeTruthy();
  });

  it('does not publish a clean download that ended short of the segment size', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });
    const segment: ThumbnailSegment = { ...SEGMENT, size: 1024 };

    const running = service.index(segment);
    await waitForSpawn(spawnImpl);
    download.streams[0]!.write(Buffer.concat([Buffer.from('IMKH'), Buffer.alloc(60, 1)]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFrame(child, 1, 0);
    download.streams[0]!.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    child.emit('close', 0);
    // No cache means the pass is not complete, so the scheduler retries it
    // instead of leaving previews without their cached segment.
    await expect(running).resolves.toMatchObject({ outcome: 'partial', complete: false });

    await expect(service.cachedFile(segment)).resolves.toBeNull();
    await expect(service.stats()).resolves.toMatchObject({ cachedBytes: 0 });
    await expect(service.progress(segment)).resolves.toMatchObject({ complete: false });
  });

  it('does not publish a partial download as a playback cache', async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const child = fakeChild();
    const download = fakeDownloadClient();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new ThumbnailIndexService({
      config: TEST_CONFIG,
      client: download.client,
      ffmpegPath: 'ffmpeg',
      dir,
      spawnImpl,
    });

    const running = service.index(SEGMENT);
    await waitForSpawn(spawnImpl);
    download.streams[0]!.write(Buffer.concat([Buffer.from('IMKH'), Buffer.alloc(60, 1)]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    child.emit('close', 0);
    await service.cancel();
    await running;

    await expect(
      service.cachedFile({ channel: SEGMENT.channel, segmentStart: SEGMENT.segmentStart }),
    ).resolves.toBeNull();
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
