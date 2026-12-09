import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { BinaryResponse } from '../src/isapi/client.js';
import type { SegmentDownloadClient } from '../src/jobs/download.js';
import { PlaybackMediaService, ffmpegArguments } from '../src/jobs/playback-media.js';
import { PlaybackService } from '../src/lib/playback.js';
import { login } from './helpers.js';
import { TEST_CONFIG, buildTestApp } from './helpers.js';

const PLAYBACK_URI =
  'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700603T015329Z&endtime=19700603T022328Z&name=00000000020000000&size=816918136';

class StubDownloadClient implements SegmentDownloadClient {
  readonly calls: Array<{ path: string; body: string }> = [];
  readonly source = new PassThrough();
  failWith: Error | undefined;

  async postBinary(path: string, body: string): Promise<BinaryResponse> {
    this.calls.push({ path, body });
    if (this.failWith) throw this.failWith;
    return { stream: this.source, contentType: 'Opaque/data' };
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
  return child;
}

describe('PlaybackMediaService', () => {
  it('downloads the IMKH segment and remuxes it to fragmented MP4 on stdin', async () => {
    const client = new StubDownloadClient();
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      client,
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

    expect(client.calls[0]?.path).toBe('/ISAPI/ContentMgmt/download');
    // The device ignores starttime with name/size, so the download starts at
    // the segment start and ffmpeg trims the ten-second seek offset.
    expect(client.calls[0]?.body).toContain('starttime=19700603T015329Z');
    expect(client.calls[0]?.body).not.toContain(`${TEST_CONFIG.NVR_USER}:`);
    expect(spawnImpl).toHaveBeenCalledWith(
      'ffmpeg',
      ffmpegArguments(10),
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] }),
    );
    expect(ffmpegArguments()).toContain('frag_keyframe+empty_moov+default_base_moof');
    expect(ffmpegArguments()).not.toContain('-ss');
    const seekArgs = ffmpegArguments(10);
    const seekIndex = seekArgs.indexOf('-ss');
    expect(seekArgs.slice(seekIndex, seekIndex + 2)).toEqual(['-ss', '10']);
    expect(seekIndex).toBeGreaterThan(seekArgs.indexOf('pipe:0'));

    client.source.write(Buffer.from('imkh-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.stdin.read()).toEqual(Buffer.from('imkh-frame'));

    child.stdout.write(Buffer.from('mp4-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(opened.stream.read()).toEqual(Buffer.from('mp4-frame'));

    opened.stop();
    expect(child.kill).toHaveBeenCalled();
    expect(client.source.destroyed).toBe(true);
  });

  it('stops a pending preview pass before opening its download', async () => {
    const order: string[] = [];
    const client = new StubDownloadClient();
    const original = client.postBinary.bind(client);
    client.postBinary = async (path: string, body: string) => {
      order.push('download');
      return original(path, body);
    };
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      client,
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

    // The preview pass must release the single device slot first.
    expect(order).toEqual(['beforeOpen', 'download']);
    opened.stop();
  });

  it('carries the segment start and rejects one outside the recording', async () => {
    const fakeGo2Rtc = {
      registerStream: vi.fn(async () => undefined),
      deleteStream: vi.fn(async () => undefined),
      listStreams: vi.fn(async () => ({})),
    };
    const playback = new PlaybackService({ go2rtc: fakeGo2Rtc, config: TEST_CONFIG });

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

  it('cancels the previous session and the download on shutdown', async () => {
    const client = new StubDownloadClient();
    const first = fakeChild();
    const second = fakeChild();
    const children = [first, second];
    const spawnImpl = vi.fn(() => children.shift()!) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      client,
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

  it('tees the download to the thumbnail indexer without a second device read', async () => {
    const client = new StubDownloadClient();
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
    });
    const received: Buffer[] = [];
    const segments: unknown[] = [];
    service.setThumbnailSink((stream, segment) => {
      segments.push(segment);
      stream.on('data', (chunk: Buffer) => received.push(chunk));
    });

    const request = {
      channel: 1,
      start: '1970-06-03T01:53:39Z',
      end: '1970-06-03T02:23:28Z',
      segmentStart: '1970-06-03T01:53:29Z',
      playbackUri: PLAYBACK_URI,
    };
    expect(service.isActive()).toBe(false);
    const opened = await service.open(request);
    expect(service.isActive()).toBe(true);

    client.source.write(Buffer.from('imkh-frame'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(child.stdin.read()).toEqual(Buffer.from('imkh-frame'));
    expect(Buffer.concat(received)).toEqual(Buffer.from('imkh-frame'));
    expect(segments[0]).toEqual({
      channel: 1,
      segmentStart: '1970-06-03T01:53:29Z',
      segmentEnd: '1970-06-03T02:23:28Z',
      playbackUri: PLAYBACK_URI,
    });
    // One download feeds both the player and the index.
    expect(client.calls).toHaveLength(1);

    opened.stop();
    expect(service.isActive()).toBe(false);
  });

  it('only reports streaming while bytes flow, so a paused player frees the device', async () => {
    const clock = { now: 1_000_000 };
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const client = new StubDownloadClient();
    const child = fakeChild();
    const beforeOpen = vi.fn();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      client,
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

    client.source.write(Buffer.from('imkh-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.isStreaming()).toBe(true);

    // A paused player keeps the response open but sends no bytes: the device is
    // no longer busy as far as the preview indexer is concerned.
    clock.now += 5_000;
    expect(service.isStreaming()).toBe(false);

    // When playback resumes after that gap, any preview pass still running must
    // stop so the player's download is not queued behind it.
    beforeOpen.mockClear();
    client.source.write(Buffer.from('imkh-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.isStreaming()).toBe(true);
    expect(beforeOpen).toHaveBeenCalledTimes(1);

    opened.stop();
    now.mockRestore();
  });

  it('frees the device when an open session stops sending bytes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const client = new StubDownloadClient();
      const child = fakeChild();
      const onIdle = vi.fn();
      const service = new PlaybackMediaService({
        config: TEST_CONFIG,
        client,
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
      client.source.write(Buffer.from('imkh-frame'));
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

  it('keeps playing when the thumbnail sink fails', async () => {
    const client = new StubDownloadClient();
    const child = fakeChild();
    const service = new PlaybackMediaService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      spawnImpl: vi.fn(() => child) as unknown as typeof spawn,
    });
    service.setThumbnailSink(() => {
      throw new Error('indexer exploded');
    });

    const opened = await service.open({
      channel: 1,
      start: '1970-06-03T01:53:29Z',
      end: '1970-06-03T02:23:28Z',
    });
    client.source.write(Buffer.from('imkh-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.stdin.read()).toEqual(Buffer.from('imkh-frame'));
    opened.stop();
  });

  it('serves the session media route and rejects unknown sessions', async () => {
    const fakeGo2Rtc = {
      registerStream: vi.fn(async () => undefined),
      deleteStream: vi.fn(async () => undefined),
      listStreams: vi.fn(async () => ({})),
    };
    const playback = new PlaybackService({
      go2rtc: fakeGo2Rtc,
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
