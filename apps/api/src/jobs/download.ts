import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { Transform } from 'node:stream';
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
