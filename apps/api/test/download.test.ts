import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BinaryResponse } from '../src/isapi/client.js';
import {
  IsapiSegmentDownloader,
  pacedReadable,
  type SegmentDownloadClient,
} from '../src/jobs/download.js';

const PAYLOAD = Buffer.from('IMKH\x01\x01\x00\x00fake-segment');

class StubClient implements SegmentDownloadClient {
  readonly calls: Array<{ path: string; body: string; signal?: AbortSignal }> = [];
  contentLength: number | undefined = PAYLOAD.length;

  async postBinary(path: string, body: string, signal?: AbortSignal): Promise<BinaryResponse> {
    this.calls.push({ path, body, signal });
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

  it('forwards the caller signal to postBinary so an abort during headers frees the request', async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const client: SegmentDownloadClient = {
      postBinary: (_path, _body, signal) =>
        new Promise<BinaryResponse>((_resolve, reject) => {
          seen.push(signal);
          signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
    };
    const downloader = new IsapiSegmentDownloader({ client });
    const controller = new AbortController();

    const pending = downloader.download({
      playbackUri: 'rtsp://192.0.2.10/Streaming/tracks/101/',
      outputPath: join(dir, 'segment.imkh'),
      signal: controller.signal,
    });
    for (let attempt = 0; attempt < 100 && seen.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    controller.abort();

    await expect(pending).rejects.toThrow(/aborted/);
    expect(seen[0]).toBe(controller.signal);
  });

  it('aborts the pipeline when the caller signal fires mid-stream', async () => {
    const stream = new PassThrough();
    const client: SegmentDownloadClient = {
      async postBinary() {
        return { stream, contentType: 'Opaque/data' };
      },
    };
    const downloader = new IsapiSegmentDownloader({ client });
    const outputPath = join(dir, 'aborted.imkh');
    const controller = new AbortController();

    const pending = downloader.download({
      playbackUri: 'rtsp://192.0.2.10/Streaming/tracks/101/',
      outputPath,
      signal: controller.signal,
    });
    stream.write(Buffer.from('partial'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();

    await expect(pending).rejects.toThrow(/segment download failed/);
    await expect(stat(outputPath)).rejects.toThrow();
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

async function collect(stream: Readable): Promise<Buffer[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return chunks;
}

describe('pacedReadable', () => {
  it('delays later chunks to the rate without a trailing sleep', async () => {
    const chunks = [Buffer.alloc(1000, 1), Buffer.alloc(1000, 2), Buffer.alloc(1000, 3)];
    let nowMs = 0;
    const sleeps: number[] = [];
    const onChunk = vi.fn();

    const received = await collect(
      pacedReadable(Readable.from(chunks), 1000, {
        now: () => nowMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          nowMs += ms;
        },
        onChunk,
      }),
    );

    expect(Buffer.concat(received)).toEqual(Buffer.concat(chunks));
    expect(sleeps).toEqual([1000, 1000]);
    expect(onChunk.mock.calls.map((call) => call[0])).toEqual([1000, 1000, 1000]);
  });

  it('anchors pacing at the first chunk, not when the generator starts', async () => {
    let nowMs = 0;
    const sleeps: number[] = [];
    async function* lagged() {
      // Device lag before the first byte: the fake clock reaches t=5000
      // while the source is still producing its first chunk.
      nowMs = 5000;
      yield Buffer.alloc(1000, 1);
      yield Buffer.alloc(1000, 2);
    }

    const received = await collect(
      pacedReadable(Readable.from(lagged()), 1000, {
        now: () => nowMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          nowMs += ms;
        },
      }),
    );

    expect(Buffer.concat(received).length).toBe(2000);
    // No credit for the pre-first-byte lag: the second chunk still waits
    // the full 1000 ms its predecessor's bytes require at 1000 B/s.
    expect(sleeps).toEqual([1000]);
  });

  it('returns the source unchanged for a non-positive or non-finite rate', () => {
    const source = Readable.from([Buffer.from('x')]);
    expect(pacedReadable(source, 0)).toBe(source);
    expect(pacedReadable(source, -1)).toBe(source);
    expect(pacedReadable(source, Number.NaN)).toBe(source);
    expect(pacedReadable(source, Number.POSITIVE_INFINITY)).toBe(source);
  });

  it('propagates a source error', async () => {
    async function* failing() {
      yield Buffer.from('part');
      throw new Error('source blew up');
    }
    await expect(collect(pacedReadable(Readable.from(failing()), 1000))).rejects.toThrow(
      /source blew up/,
    );
  });

  it('destroys the source when the paced stream is destroyed', async () => {
    const source = new PassThrough();
    const paced = pacedReadable(source, 1000);
    const seen: Buffer[] = [];
    paced.on('data', (chunk: Buffer) => seen.push(chunk));

    source.write(Buffer.from('first'));
    for (let attempt = 0; attempt < 100 && seen.length === 0; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(Buffer.concat(seen).toString()).toBe('first');

    paced.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(source.destroyed).toBe(true);
  });

  it('closes promptly when destroyed during a pacing sleep', async () => {
    const source = new PassThrough();
    const seen: Buffer[] = [];
    const sleeps: number[] = [];
    let releaseSleep: (() => void) | undefined;
    const paced = pacedReadable(source, 1000, {
      now: () => 0,
      sleep: (ms) => {
        sleeps.push(ms);
        // Never resolves on its own; only the test can release it.
        return new Promise<void>((resolve) => {
          releaseSleep = resolve;
        });
      },
    });
    paced.on('data', (chunk: Buffer) => seen.push(chunk));
    let closed = false;
    paced.on('close', () => {
      closed = true;
    });

    try {
      source.write(Buffer.alloc(1000, 1));
      for (let attempt = 0; attempt < 200 && Buffer.concat(seen).length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(Buffer.concat(seen).length).toBe(1000);

      source.write(Buffer.alloc(1000, 2));
      for (let attempt = 0; attempt < 200 && sleeps.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(sleeps).toEqual([1000]);

      paced.destroy();
      // Close must arrive via the destroy race, while the sleep is still
      // pending — releasing it below is only test cleanup.
      for (let attempt = 0; attempt < 200 && !closed; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(closed).toBe(true);
      expect(source.destroyed).toBe(true);
      expect(Buffer.concat(seen).length).toBe(1000);
    } finally {
      releaseSleep?.();
    }
  });
});
