import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { PlaybackMediaService, ffmpegArguments } from '../src/jobs/playback-media.js';
import { PlaybackService } from '../src/lib/playback.js';
import { login } from './helpers.js';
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

  it('only reports streaming while frames flow, so a paused player frees the device', async () => {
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

    // A paused player keeps the response open but delivers no frames: the
    // device is no longer busy as far as the preview indexer is concerned.
    clock.now += 5_000;
    expect(service.isStreaming()).toBe(false);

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

      // The session is still registered, but it has gone quiet: a preview that
      // queued behind it must be able to start without waiting for a tab close.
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

  it('serves the session media route and rejects unknown sessions', async () => {
    const playback = new PlaybackService({
      config: TEST_CONFIG,
      now: () => 1_700_000_000_000,
    });
    const mediaStop = vi.fn();
    const media = {
      open: vi.fn(async () => ({ stream: Readable.from([Buffer.from('mp4')]), stop: mediaStop })),
      cancelAll: vi.fn(),
    };
    const built = buildTestApp({
      playbackService: playback,
      playbackMedia: media,
      authenticate: async () => true,
    });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');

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
    await built.app.close();
  });
});
