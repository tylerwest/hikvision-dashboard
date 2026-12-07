import { spawn } from 'node:child_process';
import type { AppConfig } from '../config.js';
import { ENDPOINTS } from '../isapi/endpoints.js';
import { devicePlaybackUriFor, redactRtsp, type PlaybackSourceInput } from '../lib/playback.js';
import { segmentDownloadBody, type SegmentDownloadClient } from './download.js';

export interface PlaybackSnapshotLogger {
  warn: (fields: object | string, message?: string) => void;
}

export interface PlaybackSnapshotServiceOptions {
  config: AppConfig;
  client: SegmentDownloadClient;
  ffmpegPath: string;
  /** Kill ffmpeg and the download if no frame arrives in time. */
  timeoutMs?: number;
  /** Guard against a misconfigured ffmpeg writing an endless stream. */
  maxBytes?: number;
  logger?: PlaybackSnapshotLogger;
  /** Test seam; defaults to `child_process.spawn`. */
  spawnImpl?: typeof spawn;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Extracts a JPEG at a recorded timestamp through the IMKH download path.
 *
 * Recorded-playback RTSP returns 401 on this firmware, so the frame cannot be
 * pulled straight from the playback URI. The download starts at the requested
 * timestamp, ffmpeg reads the first frame from the IMKH stream on stdin, and the
 * whole download is torn down as soon as that frame exists. No temp file is
 * written and no credentials leave the API process.
 */
export class PlaybackSnapshotService {
  private readonly config: AppConfig;
  private readonly client: SegmentDownloadClient;
  private readonly ffmpegPath: string;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly logger: PlaybackSnapshotServiceOptions['logger'];
  private readonly spawnImpl: typeof spawn;

  constructor(options: PlaybackSnapshotServiceOptions) {
    this.config = options.config;
    this.client = options.client;
    this.ffmpegPath = options.ffmpegPath;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.logger = options.logger;
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  async capture(request: PlaybackSourceInput): Promise<Buffer> {
    const playbackUri = devicePlaybackUriFor(this.config, request);
    const response = await this.client.postBinary(
      ENDPOINTS.recordDownload,
      segmentDownloadBody(playbackUri),
    );

    return new Promise<Buffer>((resolve, reject) => {
      const child = this.spawnImpl(this.ffmpegPath, ffmpegArguments(), {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let stderr = '';
      let settled = false;

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        response.stream.destroy();
        child.stdin?.destroy();
        child.kill();
        if (error) reject(error);
        else resolve(Buffer.concat(chunks));
      };

      const timer = setTimeout(() => {
        finish(new Error('playback snapshot timed out'));
      }, this.timeoutMs);
      timer.unref?.();

      response.stream.on('error', (error) => {
        finish(new Error(`playback download failed: ${redactRtsp(error.message)}`));
      });
      response.stream.pipe(child.stdin!);
      // ffmpeg exits after the first frame, so the download pipe will break.
      // That is the expected end of the capture, not a failure.
      child.stdin?.on('error', () => undefined);

      child.stdout?.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > this.maxBytes) {
          finish(new Error('playback snapshot produced too much data'));
          return;
        }
        chunks.push(chunk);
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderr = `${stderr}${chunk}`.slice(-2_000);
      });

      child.on('error', (error) => {
        finish(new Error(`ffmpeg could not start (${this.ffmpegPath}): ${error.message}`));
      });

      child.on('close', (code) => {
        const frame = Buffer.concat(chunks);
        if (code === 0 && frame.length >= 2 && frame[0] === 0xff && frame[1] === 0xd8) {
          finish();
          return;
        }
        const tail = redactRtsp(stderr.trim().split(/\r?\n/).slice(-2).join(' '));
        this.logger?.warn(`playback snapshot ffmpeg exited ${code ?? 'unknown'}: ${tail}`);
        finish(new Error(`ffmpeg snapshot failed: ${tail || `exit ${code ?? 'unknown'}`}`));
      });
    });
  }
}

/** The IMKH container is demuxed as MPEG; one frame is enough for a JPEG. */
export function ffmpegArguments(): string[] {
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    '-f',
    'mpeg',
    '-i',
    'pipe:0',
    '-frames:v',
    '1',
    '-f',
    'image2pipe',
    '-vcodec',
    'mjpeg',
    'pipe:1',
  ];
}

/** Narrow type used by routes/tests; keeps the child-process detail private. */
export interface PlaybackSnapshot {
  capture(request: PlaybackSourceInput): Promise<Buffer>;
}
