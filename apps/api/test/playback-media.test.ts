import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  PlaybackMediaService,
  playbackArguments,
  type PlaybackDownloadClient,
} from '../src/jobs/playback-media.js';
import { PlaybackService } from '../src/lib/playback.js';
import { loginWithCsrf, TEST_CONFIG, buildTestApp } from './helpers.js';

const PLAYBACK_URI =
  'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700603T015329Z&endtime=19700603T022328Z&name=00000000020000000&size=816918136';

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

function fakeDownloads() {
  const streams: PassThrough[] = [];
  const calls: { path: string; body: string }[] = [];
  const client = {
    postBinary: vi.fn(async (path: string, body: string) => {
      calls.push({ path, body });
      const stream = new PassThrough();
      streams.push(stream);
      return { stream };
    }),
  };
  return { client: client as unknown as PlaybackDownloadClient & typeof client, streams, calls };
}

const openRequest = {
  channel: 1,
  start: '1970-06-03T01:53:39Z',
  end: '1970-06-03T02:23:28Z',
  segmentStart: '1970-06-03T01:53:29Z',
  playbackUri: PLAYBACK_URI,
};

describe('PlaybackMediaService', () => {
  it('remuxes the ISAPI download into fragmented MP4, seeking with an output offset', async () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const downloads = fakeDownloads();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      spawnImpl,
    });

    const opened = await service.open(openRequest);

    // The device download carries the segment name/size for the segment head.
    expect(downloads.calls).toHaveLength(1);
    expect(downloads.calls[0]?.path).toContain('/ISAPI/ContentMgmt/download');
    expect(downloads.calls[0]?.body).toContain('&amp;name=00000000020000000');
    expect(downloads.calls[0]?.body).toContain('starttime=19700603T015329Z');

    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const args = spawnImpl.mock.calls[0]?.[1] as string[];
    // IMKH arrives on stdin; the seek is an output-side offset so the pipe
    // does not need to be seekable.
    expect(args[args.indexOf('-f') + 1]).toBe('mpeg');
    expect(args[args.indexOf('-i') + 1]).toBe('pipe:0');
    expect(args.indexOf('-ss')).toBeGreaterThan(args.indexOf('-i'));
    expect(args[args.indexOf('-ss') + 1]).toBe('10.000');
    expect(playbackArguments(0)).toContain('frag_keyframe+empty_moov+default_base_moof');

    const chunks: Buffer[] = [];
    opened.stream.on('data', (chunk: Buffer) => chunks.push(chunk));

    // Download bytes reach ffmpeg's stdin.
    const fed: Buffer[] = [];
    child.stdin.on('data', (chunk: Buffer) => fed.push(chunk));
    downloads.streams[0]!.write(Buffer.from('imkh-chunk'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(Buffer.concat(fed)).toEqual(Buffer.from('imkh-chunk'));

    child.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from('mp4-frame'));

    opened.stop();
    expect(child.kill).toHaveBeenCalled();
  });

  it('plays a cached segment from disk without touching the device', async () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const downloads = fakeDownloads();
    const beforeOpen = vi.fn();
    const cachedFile = vi.fn(async () => '/data/thumbnails/1/123/segment.imkh');
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      segmentCache: { cachedFile },
      spawnImpl,
      beforeOpen,
    });

    const opened = await service.open(openRequest);

    expect(cachedFile).toHaveBeenCalledWith(
      {
        channel: 1,
        segmentStart: '1970-06-03T01:53:29Z',
      },
      { expectedBytes: 816918136 },
    );
    expect(downloads.calls).toHaveLength(0);
    expect(beforeOpen).not.toHaveBeenCalled();
    expect(service.usesDevice()).toBe(false);
    const args = spawnImpl.mock.calls[0]?.[1] as string[];
    expect(args[args.indexOf('-i') + 1]).toBe('/data/thumbnails/1/123/segment.imkh');
    // A local file can seek in place, so it must not read from byte 0.
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'));
    expect(args[args.indexOf('-ss') + 1]).toBe('10.000');

    child.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    opened.stop();
  });

  it('falls back to the device when a cached segment is rejected', async () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const downloads = fakeDownloads();
    const beforeOpen = vi.fn();
    const cachedFile = vi.fn(async () => null);
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      segmentCache: { cachedFile },
      spawnImpl,
      beforeOpen,
    });

    const opened = await service.open(openRequest);

    expect(cachedFile).toHaveBeenCalledWith(
      {
        channel: 1,
        segmentStart: '1970-06-03T01:53:29Z',
      },
      { expectedBytes: 816918136 },
    );
    expect(beforeOpen).toHaveBeenCalledTimes(1);
    expect(downloads.calls).toHaveLength(1);
    const args = spawnImpl.mock.calls[0]?.[1] as string[];
    expect(args[args.indexOf('-i') + 1]).toBe('pipe:0');
    expect(service.usesDevice()).toBe(true);
    opened.stop();
  });

  it('keeps previews running across a gap in cached playback', async () => {
    const clock = { now: 1_000_000 };
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const child = fakeChild();
    const beforeOpen = vi.fn();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: fakeDownloads().client,
      segmentCache: { cachedFile: async () => '/data/thumbnails/1/123/segment.imkh' },
      spawnImpl: vi.fn(() => child) as unknown as typeof spawn,
      beforeOpen,
    });

    const opened = await service.open(openRequest);
    child.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    clock.now += 5_000;
    child.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(beforeOpen).not.toHaveBeenCalled();
    opened.stop();
    now.mockRestore();
  });

  it('stops a pending preview pass before opening its stream', async () => {
    const order: string[] = [];
    const child = fakeChild();
    const spawnImpl = vi.fn(() => {
      order.push('spawn');
      return child;
    }) as unknown as typeof spawn;
    const downloads = fakeDownloads();
    const originalPost = downloads.client.postBinary;
    downloads.client.postBinary = vi.fn(async (path: string, body: string) => {
      order.push('download');
      return originalPost(path, body);
    });
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      spawnImpl,
      beforeOpen: () => order.push('beforeOpen'),
    });

    const opened = await service.open(openRequest);

    // The preview pass must release the device bandwidth first.
    expect(order).toEqual(['beforeOpen', 'download', 'spawn']);
    opened.stop();
  });

  it('carries the segment start and rejects one outside the recording', async () => {
    const playback = new PlaybackService({ config: TEST_CONFIG });

    const session = await playback.start({
      channel: 1,
      start: '1970-05-11T23:44:32Z',
      end: '1970-05-12T00:22:21Z',
      segmentStart: '1970-05-11T23:44:22Z',
    });
    expect(playback.requestFor(session.stream)).toMatchObject({
      start: '1970-05-11T23:44:32Z',
      segmentStart: '1970-05-11T23:44:22Z',
    });

    await expect(
      playback.start({
        channel: 1,
        start: '1970-05-11T23:44:22Z',
        end: '1970-05-12T00:22:21Z',
        segmentStart: '1970-05-11T23:44:42Z',
      }),
    ).rejects.toThrow(/segmentStart/);
  });

  it('cancels the previous session and the stream on shutdown', async () => {
    const first = fakeChild();
    const second = fakeChild();
    const children = [first, second];
    const spawnImpl = vi.fn(() => children.shift()!) as unknown as typeof spawn;
    const downloads = fakeDownloads();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      spawnImpl,
      exitTimeoutMs: 10,
    });

    const request = {
      channel: 1,
      start: '1970-06-03T01:53:29Z',
      end: '1970-06-03T02:23:28Z',
    };
    await service.open(request);
    await service.open(request);
    expect(first.kill).toHaveBeenCalled();
    // The replaced session's download is aborted too.
    expect(downloads.streams[0]?.destroyed).toBe(true);

    service.cancelAll();
    expect(second.kill).toHaveBeenCalled();
    await expect(service.open(request)).rejects.toThrow(/shutting down/);
  });

  it('reports streaming only while frames flow, but stays busy while paused', async () => {
    const clock = { now: 1_000_000 };
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const child = fakeChild();
    const beforeOpen = vi.fn();
    const downloads = fakeDownloads();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      beforeOpen,
      spawnImpl: vi.fn(() => child) as unknown as typeof spawn,
    });

    const opened = await service.open(openRequest);
    expect(service.isActive()).toBe(true);
    expect(service.isStreaming()).toBe(false);

    child.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.isStreaming()).toBe(true);

    // A paused player keeps the response open but delivers no frames. It is
    // no longer *streaming*, but its session is still busy and keeps preview
    // passes out until it stops.
    clock.now += 5_000;
    expect(service.isStreaming()).toBe(false);
    expect(service.isBusy()).toBe(true);

    // When playback resumes after that gap, any preview pass still running must
    // stop so the player's stream is not queued behind it.
    beforeOpen.mockClear();
    child.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.isStreaming()).toBe(true);
    expect(beforeOpen).toHaveBeenCalledTimes(1);

    opened.stop();
    now.mockRestore();
  });

  it('ends the stream when the download finishes', async () => {
    const child = fakeChild();
    const downloads = fakeDownloads();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      spawnImpl: vi.fn(() => child) as unknown as typeof spawn,
      exitTimeoutMs: 10,
    });

    const opened = await service.open(openRequest);
    const ended = new Promise<void>((resolve) => opened.stream.once('end', resolve));
    const closed = new Promise<void>((resolve) => opened.stream.once('close', resolve));
    opened.stream.resume();

    downloads.streams[0]!.end();
    child.emit('close', 0);
    await Promise.all([ended, closed]);
    expect(service.isBusy()).toBe(false);
  });

  it('fails the open when the download sends no data', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const child = fakeChild();
      const downloads = fakeDownloads();
      const service = new PlaybackMediaService({
        config: TEST_CONFIG,
        ffmpegPath: 'ffmpeg',
        downloadClient: downloads.client,
        spawnImpl: vi.fn(() => child) as unknown as typeof spawn,
        exitTimeoutMs: 10,
      });

      const opened = await service.open(openRequest);
      let streamError: Error | undefined;
      opened.stream.on('error', (error: Error) => {
        streamError = error;
      });

      await vi.advanceTimersByTimeAsync(15_000);
      expect(streamError?.message).toMatch(/no recorded data/);
      expect(child.kill).toHaveBeenCalled();
      expect(service.isBusy()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('frees the device when an open session stops sending bytes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const child = fakeChild();
      const onIdle = vi.fn();
      const downloads = fakeDownloads();
      const service = new PlaybackMediaService({
        config: TEST_CONFIG,
        ffmpegPath: 'ffmpeg',
        downloadClient: downloads.client,
        onIdle,
        spawnImpl: vi.fn(() => child) as unknown as typeof spawn,
      });

      const opened = await service.open(openRequest);
      child.stdout.write(Buffer.from('mp4-frame'));
      await new Promise((resolve) => setImmediate(resolve));
      expect(onIdle).not.toHaveBeenCalled();

      // The session is still registered, but it has gone quiet: idle is
      // reported (the scheduler re-checks), yet the open session keeps
      // holding the device, so no pass may start until it stops.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(service.isActive()).toBe(true);
      expect(onIdle).toHaveBeenCalledTimes(1);

      // Stopping the session is a second, final hand-off; no timer is left
      // behind to fire again.
      opened.stop();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(onIdle).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drains output until ffmpeg exits after stop instead of destroying the pipe at once', async () => {
    const child = fakeChild();
    const downloads = fakeDownloads();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      spawnImpl: vi.fn(() => child) as unknown as typeof spawn,
      exitTimeoutMs: 10,
    });
    const opened = await service.open(openRequest);
    child.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));

    opened.stop();
    expect(child.kill).toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    // The pipe stays alive so ffmpeg can flush and exit after stdin closes
    // rather than dying on EPIPE and leaving a partial fragment.
    expect(opened.stream.destroyed).toBe(false);

    const closed = new Promise<void>((resolve) => opened.stream.once('close', resolve));
    child.emit('close', null);
    await closed;
    expect(opened.stream.destroyed).toBe(true);
  });

  it('reports a remux failure honestly instead of ending as a finished recording', async () => {
    const child = fakeChild();
    const downloads = fakeDownloads();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      spawnImpl: vi.fn(() => child) as unknown as typeof spawn,
      exitTimeoutMs: 10,
    });

    const opened = await service.open(openRequest);
    let streamError: Error | undefined;
    opened.stream.on('error', (error: Error) => {
      streamError = error;
    });
    const closed = new Promise<void>((resolve) => opened.stream.once('close', resolve));
    opened.stream.resume();

    child.stderr.write('[mp4 @ 0] dimensions not set\n');
    child.emit('close', 1);
    await closed;
    expect(streamError?.message).toMatch(/remux failed/);
    expect(service.isBusy()).toBe(false);
  });

  it('fails a spawn error in a single attempt', async () => {
    const child = fakeChild();
    const downloads = fakeDownloads();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      spawnImpl,
      exitTimeoutMs: 10,
    });

    const opened = await service.open(openRequest);
    let streamError: Error | undefined;
    opened.stream.on('error', (error: Error) => {
      streamError = error;
    });
    const closed = new Promise<void>((resolve) => opened.stream.once('close', resolve));

    const enoent = Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' });
    child.emit('error', enoent);
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(streamError).toBe(enoent);
    expect(service.isBusy()).toBe(false);
  });

  it('retries a failed download request once', async () => {
    const child = fakeChild();
    const downloads = fakeDownloads();
    const failOnce = downloads.client.postBinary;
    let calls = 0;
    downloads.client.postBinary = vi.fn(async (path: string, body: string) => {
      calls += 1;
      if (calls === 1) throw new Error('socket hang up');
      return failOnce(path, body);
    });
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      spawnImpl: vi.fn(() => child) as unknown as typeof spawn,
      exitTimeoutMs: 10,
    });

    const opened = await service.open(openRequest);
    expect(downloads.client.postBinary).toHaveBeenCalledTimes(2);
    opened.stop();
  });

  it('waits for the replaced session to exit, escalating the kill, before spawning', async () => {
    const first = fakeChild();
    const second = fakeChild();
    const third = fakeChild();
    const children = [first, second, third];
    const spawnImpl = vi.fn(() => children.shift()!) as unknown as typeof spawn;
    const downloads = fakeDownloads();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      spawnImpl,
      exitTimeoutMs: 20,
    });

    await service.open(openRequest);
    // The first session never answers the stop; the successor must escalate
    // to SIGKILL and only then spawn.
    const successorPromise = service.open(openRequest);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(second.kill).not.toHaveBeenCalledWith('SIGKILL');
    const successor = await successorPromise;
    expect(first.kill).toHaveBeenCalledWith('SIGKILL');
    expect(spawnImpl).toHaveBeenCalledTimes(2);
    successor.stop();
    second.emit('close', null);
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('serves the session media route and rejects unknown sessions', async () => {
    const playback = new PlaybackService({
      config: TEST_CONFIG,
      now: () => 1_700_000_000_000,
    });
    const mediaStop = vi.fn();
    const stopActive = vi.fn(async () => undefined);
    const media = {
      open: vi.fn(async () => ({ stream: Readable.from([Buffer.from('mp4')]), stop: mediaStop })),
      cancelAll: vi.fn(),
      stopActive,
    };
    const built = buildTestApp({
      playbackService: playback,
      playbackMedia: media,
      authenticate: async () => true,
    });
    const { sid, csrfCookie, csrfToken } = await loginWithCsrf(built.app);

    const missing = await built.app.inject({
      method: 'GET',
      url: '/api/playback/pb_1_11317462/media',
      cookies: { sid },
    });
    expect(missing.statusCode).toBe(404);

    const session = await playback.start({
      channel: 1,
      start: '1970-05-11T23:44:22Z',
      end: '1970-05-12T00:22:21Z',
    });
    expect(session.mediaPath).toBe(`/api/playback/${session.stream}/media`);

    const response = await built.app.inject({
      method: 'GET',
      url: session.mediaPath,
      cookies: { sid },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('video/mp4');
    expect(response.body).toBe('mp4');
    expect(media.open).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 1, start: '1970-05-11T23:44:22Z' }),
    );

    // DELETE stops the media session, not just the session record.
    const deleted = await built.app.inject({
      method: 'DELETE',
      url: `/api/playback/${session.stream}`,
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
    });
    expect(deleted.statusCode).toBe(204);
    expect(stopActive).toHaveBeenCalledTimes(1);
    await built.app.close();
  });

  it('reports timeline coverage for the requested window', async () => {
    const coverage = vi.fn(async () => ({
      intervalSeconds: 10,
      active: null,
      segments: [
        {
          segmentStart: '1970-05-11T22:44:22Z',
          segmentEnd: '1970-05-11T23:22:21Z',
          state: 'complete' as const,
          frames: 2,
          thumbnailStart: '1970-05-11T22:44:22Z',
          thumbnailEnd: '1970-05-11T22:44:32Z',
          cachedBytes: 1024,
        },
      ],
    }));
    const built = buildTestApp({
      playbackThumbnails: {
        coverage,
        reconcile: async () => undefined,
        prune: async () => undefined,
        cancel: async () => undefined,
      } as never,
      thumbnailScheduler: { start: () => undefined, stop: () => undefined } as never,
      authenticate: async () => true,
    });
    const { sid } = await loginWithCsrf(built.app);

    const response = await built.app.inject({
      method: 'GET',
      url: '/api/playback/segments?channel=1&start=1970-05-11T00:00:00Z&end=1970-05-11T23:59:59Z',
      cookies: { sid },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.json()).toMatchObject({
      segments: [{ cachedBytes: 1024, state: 'complete' }],
    });
    expect(coverage).toHaveBeenCalledWith(
      1,
      Date.parse('1970-05-11T00:00:00Z'),
      Date.parse('1970-05-11T23:59:59Z'),
    );

    const invalid = await built.app.inject({
      method: 'GET',
      url: '/api/playback/segments?channel=1&start=nope&end=1970-05-11T23:59:59Z',
      cookies: { sid },
    });
    expect(invalid.statusCode).toBe(400);
    await built.app.close();
  });

  it('keeps a successor opening when the predecessor stops late', async () => {
    const first = fakeChild();
    const second = fakeChild();
    const children = [first, second];
    const spawnImpl = vi.fn(() => children.shift()!) as unknown as typeof spawn;
    const downloads = fakeDownloads();
    let releaseBeforeOpen!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseBeforeOpen = resolve;
    });
    let beforeOpenCalls = 0;
    const onIdle = vi.fn();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      downloadClient: downloads.client,
      spawnImpl,
      onIdle,
      exitTimeoutMs: 20,
      beforeOpen: async () => {
        beforeOpenCalls += 1;
        if (beforeOpenCalls === 2) await gate;
      },
    });

    const predecessor = await service.open(openRequest);
    const successorPromise = service.open(openRequest);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.isBusy()).toBe(true);

    // The predecessor's late stop must not clear the successor's opening
    // state or report idle while the successor is still preparing.
    predecessor.stop();
    expect(service.isBusy()).toBe(true);
    expect(onIdle).not.toHaveBeenCalled();

    releaseBeforeOpen();
    const successor = await successorPromise;
    expect(spawnImpl).toHaveBeenCalledTimes(2);
    expect(service.isBusy()).toBe(true);

    successor.stop();
    second.emit('close', null);
    await new Promise((resolve) => setImmediate(resolve));
  });
});
