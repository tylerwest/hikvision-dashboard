import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { BinaryResponse } from '../isapi/client.js';
import { ENDPOINTS } from '../isapi/endpoints.js';
import { redactRtsp } from '../lib/playback.js';

export interface SegmentDownloadClient {
  postBinary(path: string, body: string, signal?: AbortSignal): Promise<BinaryResponse>;
}

export interface SegmentDownloadOptions {
  playbackUri: string;
  outputPath: string;
  /** Expected size from the search `size` query parameter, when known. */
  expectedBytes?: number;
  signal?: AbortSignal;
  onProgress?: (progress: { bytes: number; total: number | null }) => void;
}

export interface SegmentDownloader {
  download(options: SegmentDownloadOptions): Promise<{ bytes: number }>;
}

export interface PacedReadableOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onChunk?: (bytes: number) => void;
}

/**
 * Cap a stream's delivery rate at `bytesPerSecond`. The first chunk is
 * yielded immediately; pacing is anchored when that first chunk arrives,
 * so device lag before the first byte earns no burst credit. Before each
 * later chunk the reader waits until
 * `start + (bytesYieldedSoFar / rate) * 1000`, so bursts are smoothed
 * after the first chunk rather than delayed. A non-positive or
 * non-finite rate returns `source` unchanged. Destroying the returned
 * stream destroys `source` and interrupts a pacing sleep promptly;
 * source errors propagate.
 */
export function pacedReadable(
  source: Readable,
  bytesPerSecond: number,
  options: PacedReadableOptions = {},
): Readable {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return source;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        // A destroy raced against this sleep lets the generator exit at
        // once; the timer must not then hold the process open.
        timer.unref?.();
      }));
  let ended = false;
  let destroyed = false;
  let resolveDestroy!: () => void;
  const destroyPromise = new Promise<void>((resolve) => {
    resolveDestroy = resolve;
  });
  const destroySource = () => {
    if (!ended && !source.destroyed) source.destroy();
  };

  async function* generate(): AsyncGenerator<Buffer> {
    let start = 0;
    let yielded = 0;
    let first = true;
    try {
      for await (const chunk of source) {
        const buffer = Buffer.isBuffer(chunk)
          ? chunk
          : typeof chunk === 'string'
            ? Buffer.from(chunk)
            : Buffer.from(chunk as Uint8Array);
        if (first) {
          start = now();
        } else {
          const waitMs = start + (yielded / bytesPerSecond) * 1000 - now();
          if (waitMs > 0) {
            await Promise.race([sleep(waitMs), destroyPromise]);
            if (destroyed) return;
          }
        }
        first = false;
        options.onChunk?.(buffer.length);
        yielded += buffer.length;
        yield buffer;
      }
      ended = true;
    } finally {
      destroySource();
    }
  }

  const paced = Readable.from(generate());
  // A generator suspended in `await` (on the source or a pacing sleep)
  // cannot run its `finally` until that await settles — and `close` waits
  // for it — so override `destroy` to tear the source down immediately
  // and resolve the sleep race above. The `ended` guard keeps a normal
  // completion from destroying a finished source.
  const destroyPaced = paced.destroy.bind(paced);
  paced.destroy = ((error?: Error) => {
    destroyed = true;
    resolveDestroy();
    destroySource();
    return destroyPaced(error);
  }) as typeof paced.destroy;
  paced.on('close', () => {
    destroyed = true;
    resolveDestroy();
    destroySource();
  });
  return paced;
}

/**
 * Downloads a recorded segment through `ContentMgmt/download`, which returns the
 * device's `IMKH` container. This is the export transport; it does not consume
 * the recorded RTSP slot. ffmpeg can demux `IMKH` as MPEG.
 */
export class IsapiSegmentDownloader implements SegmentDownloader {
  private readonly client: SegmentDownloadClient;

  constructor(options: { client: SegmentDownloadClient }) {
    this.client = options.client;
  }

  async download(options: SegmentDownloadOptions): Promise<{ bytes: number }> {
    const response = await this.client.postBinary(
      ENDPOINTS.recordDownload,
      segmentDownloadBody(options.playbackUri),
      options.signal,
    );
    const total = response.contentLength ?? options.expectedBytes ?? null;
    let bytes = 0;

    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        options.onProgress?.({ bytes, total });
        callback(null, chunk);
      },
    });

    try {
      await pipeline(
        response.stream,
        counter,
        createWriteStream(options.outputPath),
        options.signal ? { signal: options.signal } : {},
      );
    } catch (error) {
      await unlink(options.outputPath).catch(() => undefined);
      throw new Error(
        `segment download failed: ${redactRtsp(error instanceof Error ? error.message : String(error))}`,
        { cause: error },
      );
    }

    return { bytes };
  }
}

/** The ISAPI `downloadRequest` body for a credential-free playback URI. */
export function segmentDownloadBody(playbackUri: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    `<downloadRequest><playbackURI>${escapeXml(playbackUri)}</playbackURI></downloadRequest>`
  );
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
