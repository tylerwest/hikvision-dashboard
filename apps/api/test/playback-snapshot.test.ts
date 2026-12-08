import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { BinaryResponse } from '../src/isapi/client.js';
import type { SegmentDownloadClient } from '../src/jobs/download.js';
import { PlaybackSnapshotService, ffmpegArguments } from '../src/jobs/playback-snapshot.js';
import { login } from './helpers.js';
import { TEST_CONFIG, buildTestApp } from './helpers.js';

const PLAYBACK_URI =
  'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700603T015329Z&endtime=19700603T022328Z&name=00000000020000000&size=816918136';

const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
  Buffer.alloc(200, 0),
  Buffer.from([0xff, 0xd9]),
]);

class StubDownloadClient implements SegmentDownloadClient {
  readonly calls: Array<{ path: string; body: string }> = [];
  readonly source = new PassThrough();

  async postBinary(path: string, body: string): Promise<BinaryResponse> {
    this.calls.push({ path, body });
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

describe('PlaybackSnapshotService', () => {
  it('extracts one JPEG from the IMKH download at the requested time', async () => {
    const client = new StubDownloadClient();
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new PlaybackSnapshotService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
    });

    const capture = service.capture({
      channel: 1,
      start: '1970-06-03T01:53:29Z',
      end: '1970-06-03T01:53:34Z',
      playbackUri: PLAYBACK_URI,
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(client.calls[0]?.path).toBe('/ISAPI/ContentMgmt/download');
    expect(client.calls[0]?.body).toContain('starttime=19700603T015329Z');
    expect(client.calls[0]?.body).toContain('name=00000000020000000');
    expect(client.calls[0]?.body).not.toContain(`${TEST_CONFIG.NVR_USER}:`);
    expect(spawnImpl).toHaveBeenCalledWith(
      'ffmpeg',
      ffmpegArguments(),
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] }),
    );

    client.source.write(Buffer.from('imkh-frame'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.stdin.read()).toEqual(Buffer.from('imkh-frame'));

    child.stdout.write(JPEG);
    child.emit('close', 0);

    await expect(capture).resolves.toEqual(JPEG);
    expect(child.kill).toHaveBeenCalled();
    expect(client.source.destroyed).toBe(true);
  });

  it('rejects when ffmpeg exits without a JPEG frame', async () => {
    const client = new StubDownloadClient();
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const service = new PlaybackSnapshotService({
      config: TEST_CONFIG,
      client,
      ffmpegPath: 'ffmpeg',
      spawnImpl,
    });

    const capture = service.capture({
      channel: 1,
      start: '1970-06-03T01:53:29Z',
      end: '1970-06-03T01:53:34Z',
    });
    await new Promise((resolve) => setImmediate(resolve));
    child.stderr.write('Invalid data found when processing input\n');
    child.emit('close', 1);

    await expect(capture).rejects.toThrow(/snapshot failed/);
  });

  it('uses the download fallback when the snapshot route receives a playbackUri', async () => {
    const capture = vi.fn(async () => JPEG);
    const frameExtractor = { extract: vi.fn(async () => JPEG) };
    const built = buildTestApp({
      playbackSnapshot: { capture },
      frameExtractor,
      authenticate: async () => true,
    });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');

    const response = await built.app.inject({
      method: 'GET',
      url: `/api/recordings/snapshot?channel=1&at=1970-06-03T01:53:29Z&playbackUri=${encodeURIComponent(
        PLAYBACK_URI,
      )}`,
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/jpeg');
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 1, playbackUri: PLAYBACK_URI }),
    );
    expect(frameExtractor.extract).not.toHaveBeenCalled();
    await built.app.close();
  });
});
