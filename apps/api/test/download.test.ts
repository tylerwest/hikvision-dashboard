import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BinaryResponse } from '../src/isapi/client.js';
import { IsapiSegmentDownloader, type SegmentDownloadClient } from '../src/jobs/download.js';

const PAYLOAD = Buffer.from('IMKH\x01\x01\x00\x00fake-segment');

class StubClient implements SegmentDownloadClient {
  readonly calls: Array<{ path: string; body: string }> = [];
  contentLength: number | undefined = PAYLOAD.length;

  async postBinary(path: string, body: string): Promise<BinaryResponse> {
    this.calls.push({ path, body });
    return {
      stream: Readable.from([PAYLOAD]),
      contentType: 'Opaque/data',
      ...(this.contentLength === undefined ? {} : { contentLength: this.contentLength }),
    };
  }
}

describe('IsapiSegmentDownloader', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hik-download-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('posts a downloadRequest, escapes the URI, and writes the stream', async () => {
    const client = new StubClient();
    const downloader = new IsapiSegmentDownloader({ client });
    const outputPath = join(dir, 'segment.imkh');
    const progress = vi.fn();

    const result = await downloader.download({
      playbackUri:
        'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700603T015329Z&endtime=19700603T022328Z&name=00000000020000000&size=816918136',
      outputPath,
      onProgress: progress,
    });

    expect(result.bytes).toBe(PAYLOAD.length);
    expect(await readFile(outputPath)).toEqual(PAYLOAD);
    expect(client.calls[0]?.path).toBe('/ISAPI/ContentMgmt/download');
    expect(client.calls[0]?.body).toContain('<downloadRequest>');
    expect(client.calls[0]?.body).toContain('&amp;endtime=19700603T022328Z');
    expect(client.calls[0]?.body).not.toContain('admin:');
    expect(progress).toHaveBeenCalledWith({ bytes: PAYLOAD.length, total: PAYLOAD.length });
  });

  it('reports the search size when the response has no content-length', async () => {
    const client = new StubClient();
    client.contentLength = undefined;
    const downloader = new IsapiSegmentDownloader({ client });
    const progress = vi.fn();

    await downloader.download({
      playbackUri: 'rtsp://192.0.2.10/Streaming/tracks/101/?name=x&size=816918136',
      outputPath: join(dir, 'segment.imkh'),
      expectedBytes: 816918136,
      onProgress: progress,
    });

    expect(progress).toHaveBeenCalledWith({ bytes: PAYLOAD.length, total: 816918136 });
  });

  it('removes the partial file when the stream fails', async () => {
    const stream = new Readable({
      read() {
        this.push(Buffer.from('partial'));
        this.destroy(new Error('connection reset'));
      },
    });
    const client: SegmentDownloadClient = {
      async postBinary() {
        return { stream, contentType: 'Opaque/data' };
      },
    };
    const downloader = new IsapiSegmentDownloader({ client });
    const outputPath = join(dir, 'broken.imkh');

    await expect(
      downloader.download({ playbackUri: 'rtsp://192.0.2.10/Streaming/tracks/101/', outputPath }),
    ).rejects.toThrow(/segment download failed/);
    await expect(stat(outputPath)).rejects.toThrow();
  });
});
