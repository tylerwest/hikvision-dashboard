import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { PlaybackMediaService, ffmpegArguments } from '../src/jobs/playback-media.js';
import { PlaybackService } from '../src/lib/playback.js';
import { loginWithCsrf } from './helpers.js';
import { TEST_CONFIG, buildTestApp } from './helpers.js';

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

describe('PlaybackMediaService', () => {
  it('remuxes the recorded RTSP stream to fragmented MP4, seeking by starttime', async () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
    });

    const opened = await service.open({
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      segmentStart: '1970-06-03T01:53:29Z',
      playbackUri: PLAYBACK_URI,
    });

    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const args = spawnImpl.mock.calls[0]?.[1] as string[];
    const source = args[args.indexOf('-i') + 1] ?? '';
    // RTSP seeks to the requested start directly; the search name/size must
    // not reach the device (together they draw a 401 at OPTIONS).
    expect(source).toContain(`/Streaming/tracks/101/?`);
    expect(source).toContain('starttime=19700603T015339Z');
    expect(source).toContain('endtime=19700603T022328Z');
    expect(source).not.toContain('name=');
    expect(source).not.toContain('size=');
    expect(args).toContain('-rtsp_transport');
    expect(args).toContain('tcp');
    expect(ffmpegArguments(source)).toContain('frag_keyframe+empty_moov+default_base_moof');
    expect(ffmpegArguments(source)).not.toContain('-ss');
    expect(ffmpegArguments(source)).not.toContain('pipe:0');

    const chunks: Buffer[] = [];
    opened.stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from('mp4-frame'));

    opened.stop();
    expect(child.kill).toHaveBeenCalled();
  });

  it('stops a pending preview pass before opening its stream', async () => {
    const order: string[] = [];
    const child = fakeChild();
    const spawnImpl = vi.fn(() => {
      order.push('spawn');
      return child;
    }) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      beforeOpen: () => order.push('beforeOpen'),
    });

    const opened = await service.open({
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      segmentStart: '1970-06-03T01:53:29Z',
      playbackUri: PLAYBACK_URI,
    });

    // The preview pass must release the single recorded slot first.
    expect(order).toEqual(['beforeOpen', 'spawn']);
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
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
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

    service.cancelAll();
    expect(second.kill).toHaveBeenCalled();
    await expect(service.open(request)).rejects.toThrow(/shutting down/);
  });

  it('reports streaming only while frames flow, but stays busy while paused', async () => {
    const clock = { now: 1_000_000 };
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const child = fakeChild();
    const beforeOpen = vi.fn();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      beforeOpen,
      spawnImpl: vi.fn(() => child) as unknown as typeof spawn,
    });

    const opened = await service.open({
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      segmentStart: '1970-06-03T01:53:29Z',
      playbackUri: PLAYBACK_URI,
    });
    expect(service.isActive()).toBe(true);
    expect(service.isStreaming()).toBe(false);

    child.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.isStreaming()).toBe(true);

    // A paused player keeps the response open but delivers no frames. It is
    // no longer *streaming*, but its ffmpeg still holds the recorded slot on
    // the device, so the session must still report busy and keep preview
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

  it('frees the device when an open session stops sending bytes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const child = fakeChild();
      const onIdle = vi.fn();
      const service = new PlaybackMediaService({
        config: TEST_CONFIG,
        ffmpegPath: 'ffmpeg',
        onIdle,
        spawnImpl: vi.fn(() => child) as unknown as typeof spawn,
      });

      const opened = await service.open({
        channel: 1,
        start: '1970-06-03T01:53:39Z',
        end: '1970-06-03T02:23:28Z',
        segmentStart: '1970-06-03T01:53:29Z',
        playbackUri: PLAYBACK_URI,
      });
      child.stdout.write(Buffer.from('mp4-frame'));
      await new Promise((resolve) => setImmediate(resolve));
      expect(onIdle).not.toHaveBeenCalled();

      // The session is still registered, but it has gone quiet: idle is
      // reported (the scheduler re-checks), yet the open session keeps
      // holding the slot, so no pass may start until it stops.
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
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      exitTimeoutMs: 10,
    });
    const opened = await service.open({
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri: PLAYBACK_URI,
    });
    child.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));

    opened.stop();
    expect(child.kill).toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    // The pipe stays alive so ffmpeg can exit via SIGTERM (RTSP TEARDOWN)
    // rather than dying on EPIPE and leaving a zombie device session.
    expect(opened.stream.destroyed).toBe(false);

    const closed = new Promise<void>((resolve) => opened.stream.once('close', resolve));
    child.emit('close', null);
    await closed;
    expect(opened.stream.destroyed).toBe(true);
  });

  it('retries a 453 open inside the same response until the slot clears', async () => {
    const busy = fakeChild();
    const good = fakeChild();
    const children = [busy, good];
    const spawnImpl = vi.fn(() => children.shift()!) as unknown as typeof spawn;
    let busyDuringBeforeOpen = false;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      slotWaitMs: 5_000,
      slotRetryMs: 10,
      exitTimeoutMs: 10,
      beforeOpen: () => {
        busyDuringBeforeOpen = service.isBusy();
      },
    });
    const request = {
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri: PLAYBACK_URI,
    };

    const opened = await service.open(request);
    expect(busyDuringBeforeOpen).toBe(true);
    const chunks: Buffer[] = [];
    opened.stream.on('data', (chunk: Buffer) => chunks.push(chunk));

    busy.stderr.write('method DESCRIBE failed: 453 Not Enough Bandwidth\n');
    await new Promise((resolve) => setImmediate(resolve));
    busy.emit('close', 1);

    for (let attempt = 0; attempt < 200 && spawnImpl.mock.calls.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(spawnImpl).toHaveBeenCalledTimes(2);

    good.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from('mp4-frame'));
    expect(service.isBusy()).toBe(true);

    opened.stop();
  });

  it('retries a pre-frame timeout open the same way (hung DESCRIBE on a zombie slot)', async () => {
    const hung = fakeChild();
    const good = fakeChild();
    const children = [hung, good];
    const spawnImpl = vi.fn(() => children.shift()!) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      slotWaitMs: 5_000,
      slotRetryMs: 10,
      exitTimeoutMs: 10,
    });

    const opened = await service.open({
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri: PLAYBACK_URI,
    });
    const chunks: Buffer[] = [];
    opened.stream.on('data', (chunk: Buffer) => chunks.push(chunk));

    hung.stderr.write('[rtsp @ 0000] rtsp timeout\n');
    await new Promise((resolve) => setImmediate(resolve));
    hung.emit('close', 232);

    for (let attempt = 0; attempt < 200 && spawnImpl.mock.calls.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(spawnImpl).toHaveBeenCalledTimes(2);

    good.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from('mp4-frame'));

    opened.stop();
  });

  it('retries a timeout-killed open with no timeout wording until the device answers', async () => {
    // Live shape: a silent DESCRIBE surfaces only as the mp4 header errors
    // below (exit 234), with 401-like digits inside the echoed RTSP URL.
    // Neither the old hang patterns nor a bare-401 auth guess may stop the
    // retries; the third attempt answers inside the slot window.
    const timeoutKill = [
      "Opening 'rtsp://admin:***@192.0.2.10:554/Streaming/tracks/101/?starttime=20261211T104401Z&endtime=20261211T154401Z' for reading",
      '[mp4 @ 0x55f401abc2] dimensions not set',
      '[out#0/mp4 @ 0x55f402def0] Could not write header (incorrect codec parameters ?): Invalid argument',
      '',
    ].join('\n');
    const failA = fakeChild();
    const failB = fakeChild();
    const good = fakeChild();
    const children = [failA, failB, good];
    const spawnImpl = vi.fn(() => children.shift()!) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      slotWaitMs: 5_000,
      slotRetryMs: 10,
      exitTimeoutMs: 10,
    });

    const opened = await service.open({
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri: PLAYBACK_URI,
    });
    const chunks: Buffer[] = [];
    opened.stream.on('data', (chunk: Buffer) => chunks.push(chunk));

    const waitForSpawns = async (count: number) => {
      for (let attempt = 0; attempt < 200 && spawnImpl.mock.calls.length < count; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    failA.stderr.write(timeoutKill);
    await new Promise((resolve) => setImmediate(resolve));
    failA.emit('close', 234);
    await waitForSpawns(2);
    failB.stderr.write(timeoutKill);
    await new Promise((resolve) => setImmediate(resolve));
    failB.emit('close', 234);
    await waitForSpawns(3);
    expect(spawnImpl).toHaveBeenCalledTimes(3);

    good.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from('mp4-frame'));
    expect(service.isBusy()).toBe(true);

    opened.stop();
  });

  it('fails the stream honestly when the recorded slot never clears', async () => {
    const children: ReturnType<typeof fakeChild>[] = [];
    const spawnImpl = vi.fn(() => {
      const child = fakeChild();
      children.push(child);
      return child;
    }) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      slotWaitMs: 60,
      slotRetryMs: 10,
      exitTimeoutMs: 10,
    });

    const opened = await service.open({
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri: PLAYBACK_URI,
    });
    const chunks: Buffer[] = [];
    opened.stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    let closed = false;
    opened.stream.on('close', () => {
      closed = true;
    });

    const closedChildren = new Set<unknown>();
    const deadlineMs = Date.now() + 3_000;
    while (!closed && Date.now() < deadlineMs) {
      const child = children[children.length - 1];
      if (child && !closedChildren.has(child)) {
        closedChildren.add(child);
        child.stderr.write('method DESCRIBE failed: 453 Not Enough Bandwidth\n');
        await new Promise((resolve) => setImmediate(resolve));
        child.emit('close', 1);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(closed).toBe(true);
    expect(Buffer.concat(chunks)).toEqual(Buffer.alloc(0));
    expect(spawnImpl.mock.calls.length).toBeGreaterThan(1);
    expect(service.isBusy()).toBe(false);
  });

  it('waits for the replaced session to exit, escalating the kill, before spawning', async () => {
    const order: string[] = [];
    const first = fakeChild();
    first.kill = vi.fn((signal?: string) => {
      order.push(`kill1:${signal ?? 'SIGTERM'}`);
      if (signal === 'SIGKILL') queueMicrotask(() => first.emit('close', null));
    });
    const second = fakeChild();
    const children = [first, second];
    const spawnImpl = vi.fn(() => {
      order.push('spawn');
      return children.shift()!;
    }) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      exitTimeoutMs: 20,
    });
    const request = {
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri: PLAYBACK_URI,
    };

    await service.open(request);
    order.length = 0;
    const reopened = await service.open(request);

    expect(first.kill).toHaveBeenCalledWith('SIGKILL');
    expect(order.indexOf('spawn')).toBeGreaterThan(order.indexOf('kill1:SIGKILL'));
    reopened.stop();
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

  it('keeps a successor opening when the predecessor stops late', async () => {
    const first = fakeChild();
    const second = fakeChild();
    const children = [first, second];
    const spawnImpl = vi.fn(() => children.shift()!) as unknown as typeof spawn;
    let releaseBeforeOpen!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseBeforeOpen = resolve;
    });
    let beforeOpenCalls = 0;
    const onIdle = vi.fn();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      onIdle,
      exitTimeoutMs: 20,
      beforeOpen: async () => {
        beforeOpenCalls += 1;
        if (beforeOpenCalls === 2) await gate;
      },
    });
    const request = {
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri: PLAYBACK_URI,
    };

    const predecessor = await service.open(request);
    const successorPromise = service.open(request);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.isBusy()).toBe(true);

    // The predecessor's late stop must not clear the successor's opening
    // state or report idle while the successor is still acquiring the slot.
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

  it('fails fast on a 401 open instead of retrying for the slot window', async () => {
    const children: ReturnType<typeof fakeChild>[] = [];
    const spawnImpl = vi.fn(() => {
      const child = fakeChild();
      children.push(child);
      return child;
    }) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      slotWaitMs: 5_000,
      slotRetryMs: 10,
      exitTimeoutMs: 10,
    });

    const opened = await service.open({
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri: PLAYBACK_URI,
    });
    let streamError: Error | undefined;
    opened.stream.on('error', (error: Error) => {
      streamError = error;
    });
    const closed = new Promise<void>((resolve) => opened.stream.once('close', resolve));

    const child = children[0]!;
    // Even with timeout wording present, the auth verdict fails fast.
    child.stderr.write('Server returned 401 Unauthorized (authorization failed); timed out\n');
    await new Promise((resolve) => setImmediate(resolve));
    child.emit('close', 1);
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(streamError).toBeUndefined();
    expect(service.isBusy()).toBe(false);
  });

  it('fails a spawn error in a single attempt', async () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      slotWaitMs: 5_000,
      slotRetryMs: 10,
      exitTimeoutMs: 10,
    });

    const opened = await service.open({
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri: PLAYBACK_URI,
    });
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
});
