import { randomUUID } from 'node:crypto';
import { mkdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppConfig } from '../config.js';
import {
  devicePlaybackUriFor,
  playbackSourceFor,
  redactRtsp,
  validatePlaybackUri,
} from '../lib/playback.js';
import type { SegmentDownloader } from './download.js';
import { ExportCanceledError, ExportSlotBusyError, type ExportRunner } from './ffmpeg.js';
import { reconcileExportDir } from './export-files.js';

export type ExportStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

export interface ExportRequest {
  channel: number;
  start: string;
  end: string;
  format?: 'mp4';
  /** Device playback URI from the search result; required for the IMKH fallback. */
  playbackUri?: string;
}

export interface ExportJobView {
  id: string;
  channel: number;
  start: string;
  end: string;
  format: 'mp4';
  status: ExportStatus;
  progress: number;
  bytes: number | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

interface ExportJobRecord extends ExportJobView {
  filePath: string;
  durationSeconds: number;
  playbackUri?: string;
}

export class ExportRequestError extends Error {
  constructor(
    readonly code:
      'invalid_request' | 'too_long' | 'too_large' | 'overlap' | 'not_found' | 'not_ready',
    message: string,
  ) {
    super(message);
    this.name = 'ExportRequestError';
  }
}

export interface ExportQueueLogger {
  debug?: (fields: object, message?: string) => void;
  info?: (fields: object, message?: string) => void;
  warn?: (fields: object, message?: string) => void;
}

export interface ExportQueueOptions {
  config: AppConfig;
  runner: ExportRunner;
  /** Fallback when the RTSP export fails. */
  downloader?: SegmentDownloader;
  /**
   * Called before a job runs to yield the recorded slot; awaited before spawn.
   * Throwing `ExportCanceledError` (or aborting via the signal) cancels the
   * job instead of running it; any other error is logged and the job runs.
   */
  beforeRun?: (signal: AbortSignal) => void | Promise<void>;
  /** Called when the queue goes idle, so a paused preview pass can resume. */
  onIdle?: () => void;
  logger?: ExportQueueLogger;
  now?: () => number;
  maxDurationSeconds?: number;
  maxBytes?: number;
  ttlMs?: number;
  cleanupIntervalMs?: number;
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024 * 1024;

/**
 * In-memory export queue. One ffmpeg process at a time because this NVR cannot
 * sustain concurrent exports, with a hard duration ceiling, overlapping-request
 * rejection, a size cap, and TTL cleanup.
 */
export class ExportQueue {
  private readonly config: AppConfig;
  private readonly runner: ExportRunner;
  private readonly downloader: SegmentDownloader | undefined;
  private readonly beforeRun: ((signal: AbortSignal) => void | Promise<void>) | undefined;
  private readonly onIdle: (() => void) | undefined;
  private readonly logger: ExportQueueLogger | undefined;
  private readonly now: () => number;
  private readonly maxDurationSeconds: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly jobs = new Map<string, ExportJobRecord>();
  private readonly ready: Promise<void>;
  private cleanupTimer: NodeJS.Timeout | undefined;
  private current: ExportJobRecord | undefined;
  private controller: AbortController | undefined;
  /** Settle promise for the running job; `cancelCurrent` awaits it. */
  private activeRun: Promise<void> | undefined;
  private shutdown = false;

  constructor(options: ExportQueueOptions) {
    this.config = options.config;
    this.runner = options.runner;
    this.downloader = options.downloader;
    this.beforeRun = options.beforeRun;
    this.onIdle = options.onIdle;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.maxDurationSeconds = options.maxDurationSeconds ?? 60 * 60;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.ttlMs = options.ttlMs ?? 60 * 60_000;

    // Sweep files from a previous process before the first job runs. Without
    // this, a restart orphans every finished MP4 on /data.
    this.ready = reconcileExportDir(this.config.EXPORT_DIR, {
      ttlMs: this.ttlMs,
      now: this.now,
    })
      .then(({ removed }) => {
        if (removed > 0) {
          this.logger?.info?.({ removed }, 'removed stale export files');
        }
      })
      .catch((error: unknown) => {
        this.logger?.warn?.(
          { reason: error instanceof Error ? error.message : String(error) },
          'export directory reconcile failed',
        );
      });

    const cleanupIntervalMs = options.cleanupIntervalMs ?? 60_000;
    this.cleanupTimer = setInterval(() => this.cleanup(), cleanupIntervalMs);
    this.cleanupTimer.unref?.();
  }

  create(request: ExportRequest): ExportJobView {
    if (this.shutdown) {
      throw new ExportRequestError('not_ready', 'the export queue is shutting down');
    }
    const startMs = Date.parse(request.start);
    const endMs = Date.parse(request.end);
    if (!request.channel || !Number.isInteger(request.channel) || request.channel < 1) {
      throw new ExportRequestError('invalid_request', 'channel is required');
    }
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
      throw new ExportRequestError('invalid_request', 'start and end must be a valid interval');
    }
    if (request.format && request.format !== 'mp4') {
      throw new ExportRequestError('invalid_request', 'only mp4 exports are supported');
    }

    const durationSeconds = (endMs - startMs) / 1_000;
    if (durationSeconds > this.maxDurationSeconds) {
      throw new ExportRequestError(
        'too_long',
        `exports are limited to ${Math.round(this.maxDurationSeconds / 60)} minutes`,
      );
    }

    let playbackUri: string | undefined;
    if (request.playbackUri) {
      try {
        playbackUri = validatePlaybackUri(this.config, request.playbackUri);
      } catch (error) {
        throw new ExportRequestError(
          'invalid_request',
          error instanceof Error ? error.message : 'invalid playbackUri',
        );
      }
    }

    for (const job of this.jobs.values()) {
      if (job.status !== 'queued' && job.status !== 'running') continue;
      const jobStart = Date.parse(job.start);
      const jobEnd = Date.parse(job.end);
      if (startMs < jobEnd && jobStart < endMs) {
        throw new ExportRequestError('overlap', 'another export overlaps this interval');
      }
    }

    const id = randomUUID();
    const record: ExportJobRecord = {
      id,
      channel: request.channel,
      start: new Date(startMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      end: new Date(endMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      format: 'mp4',
      status: 'queued',
      progress: 0,
      bytes: null,
      error: null,
      createdAt: new Date(this.now()).toISOString(),
      startedAt: null,
      finishedAt: null,
      filePath: join(this.config.EXPORT_DIR, `${id}.mp4`),
      durationSeconds,
      ...(playbackUri ? { playbackUri } : {}),
    };

    this.jobs.set(id, record);
    this.logger?.info?.(
      { id, channel: record.channel, start: record.start, end: record.end },
      'export queued',
    );
    setImmediate(() => void this.pump());
    return toView(record);
  }

  get(id: string): ExportJobView {
    const job = this.jobs.get(id);
    if (!job) throw new ExportRequestError('not_found', 'export not found');
    return toView(job);
  }

  list(): ExportJobView[] {
    return [...this.jobs.values()].map(toView);
  }

  /** True while a job is running (holds the recorded slot). */
  isRunning(): boolean {
    return this.current !== undefined;
  }

  /**
   * Cancel the running job, if any, and resolve only after its runner has
   * settled (ffmpeg exited, escalating to SIGKILL if needed). Playback
   * preemption awaits this so it never opens a second recorded stream
   * while a cancelled export is still shutting down. Queued jobs are
   * untouched: their `beforeRun` waits for the slot holder.
   */
  async cancelCurrent(): Promise<void> {
    const run = this.activeRun;
    if (!run || this.current === undefined) return;
    this.controller?.abort();
    this.runner.cancel();
    await run.catch(() => undefined);
  }

  /** Absolute path for a completed download; throws when it is not ready. */
  fileFor(id: string): { path: string; filename: string; view: ExportJobView } {
    const job = this.jobs.get(id);
    if (!job) throw new ExportRequestError('not_found', 'export not found');
    if (job.status !== 'succeeded') {
      throw new ExportRequestError('not_ready', `export is ${job.status}`);
    }
    const start = job.start.replace(/[-:]/g, '');
    return {
      path: job.filePath,
      filename: `channel${job.channel}_${start}.mp4`,
      view: toView(job),
    };
  }

  /** Stop ffmpeg and remove partial files. Called from the API's onClose hook. */
  cancelAll(): void {
    this.shutdown = true;
    this.controller?.abort();
    this.runner.cancel();
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    for (const job of this.jobs.values()) {
      if (job.status === 'queued' || job.status === 'running') {
        job.status = 'canceled';
        job.finishedAt = new Date(this.now()).toISOString();
        job.error = 'canceled on shutdown';
        void unlink(job.filePath).catch(() => undefined);
        void unlink(`${job.filePath}.imkh`).catch(() => undefined);
      }
    }
    this.current = undefined;
  }

  async cleanup(): Promise<void> {
    await this.ready;
    // Timer sweep: files may have been orphaned by a crash mid-run, not just by
    // a restart, so reconcile by mtime on every interval too.
    const swept = await reconcileExportDir(this.config.EXPORT_DIR, {
      ttlMs: this.ttlMs,
      now: this.now,
    }).catch(() => ({ removed: 0, kept: 0 }));
    if (swept.removed > 0) {
      this.logger?.info?.({ removed: swept.removed }, 'removed stale export files');
    }

    const cutoff = this.now() - this.ttlMs;
    for (const [id, job] of [...this.jobs.entries()]) {
      if (job.status === 'queued' || job.status === 'running') continue;
      const finishedAt = job.finishedAt ? Date.parse(job.finishedAt) : 0;
      if (finishedAt > cutoff) continue;
      await unlink(job.filePath).catch(() => undefined);
      await unlink(`${job.filePath}.imkh`).catch(() => undefined);
      this.jobs.delete(id);
    }
  }

  private async pump(): Promise<void> {
    if (this.shutdown || this.current) return;
    await this.ready;
    if (this.shutdown || this.current) return;
    const job = [...this.jobs.values()].find((candidate) => candidate.status === 'queued');
    if (!job) return;

    this.current = job;
    job.status = 'running';
    job.progress = 0;
    job.startedAt = new Date(this.now()).toISOString();
    const controller = new AbortController();
    this.controller = controller;
    this.logger?.info?.(
      { id: job.id, channel: job.channel, start: job.start, end: job.end },
      'export started',
    );

    const running = this.execute(job, controller);
    this.activeRun = running;
    try {
      await running;
    } finally {
      if (this.activeRun === running) this.activeRun = undefined;
      if (this.current === job) this.current = undefined;
      if (this.controller === controller) this.controller = undefined;
      try {
        this.onIdle?.();
      } catch (error) {
        this.logger?.warn?.(
          { id: job.id, reason: redactRtsp(messageOf(error)) },
          'export idle hook failed',
        );
      }
      // The next job starts only here, after the runner has settled.
      void this.pump();
    }
  }

  private async execute(job: ExportJobRecord, controller: AbortController): Promise<void> {
    try {
      try {
        await this.beforeRun?.(controller.signal);
      } catch (error) {
        // Cancellation is a decision, not a hook failure: honor it.
        if (error instanceof ExportCanceledError || controller.signal.aborted) throw error;
        this.logger?.warn?.(
          { id: job.id, reason: redactRtsp(messageOf(error)) },
          'export beforeRun hook failed',
        );
      }
      await mkdir(this.config.EXPORT_DIR, { recursive: true });
      const downloader = this.downloader;
      const playbackUri = job.playbackUri;
      let result: { bytes: number };

      if (downloader && playbackUri) {
        // Prefer recorded RTSP: one pass, no temp segment file. The ISAPI
        // download stays as the fallback when RTSP fails.
        try {
          result = await this.runRtsp(job, controller.signal);
        } catch (error) {
          if (error instanceof ExportCanceledError || controller.signal.aborted) throw error;
          // Slot-busy is contention, not a codec failure: the ISAPI download
          // consumes the same archive slot (and blocks live SETUP), so it must
          // not be tried as a fallback for it.
          if (error instanceof ExportSlotBusyError) throw error;
          if (error instanceof ExportRequestError) throw error;
          this.logger?.warn?.(
            { id: job.id, reason: redactRtsp(messageOf(error)) },
            'rtsp export failed; falling back to download',
          );
          await unlink(job.filePath).catch(() => undefined);
          result = await this.runDownloaded(job, downloader, playbackUri, controller.signal);
        }
      } else {
        result = await this.runRtsp(job, controller.signal);
      }

      if (result.bytes > this.maxBytes) {
        await unlink(job.filePath).catch(() => undefined);
        throw new ExportRequestError(
          'too_large',
          `export exceeded the ${Math.round(this.maxBytes / 1024 ** 3)} GB limit`,
        );
      }

      job.status = 'succeeded';
      job.progress = 100;
      job.bytes = result.bytes;
      job.finishedAt = new Date(this.now()).toISOString();
      this.logger?.info?.(
        { id: job.id, channel: job.channel, bytes: result.bytes },
        'export finished',
      );
    } catch (error) {
      await unlink(job.filePath).catch(() => undefined);
      job.finishedAt = new Date(this.now()).toISOString();
      if (error instanceof ExportCanceledError || controller.signal.aborted) {
        job.status = 'canceled';
        job.error = 'canceled';
      } else {
        job.status = 'failed';
        job.error = redactRtsp(error instanceof Error ? error.message : String(error));
        this.logger?.warn?.(
          { id: job.id, channel: job.channel, reason: job.error },
          'export failed',
        );
      }
    }
  }

  private async runRtsp(job: ExportJobRecord, signal: AbortSignal): Promise<{ bytes: number }> {
    const source = playbackSourceFor(this.config, {
      channel: job.channel,
      start: job.start,
      end: job.end,
      ...(job.playbackUri ? { playbackUri: job.playbackUri } : {}),
    });
    return this.runner.run({
      source,
      durationSeconds: job.durationSeconds,
      outputPath: job.filePath,
      input: 'rtsp',
      signal,
      onProgress: ({ percent }) => {
        if (job.status === 'running') job.progress = Math.min(99, Math.max(0, percent));
      },
    });
  }

  private async runDownloaded(
    job: ExportJobRecord,
    downloader: SegmentDownloader,
    playbackUri: string,
    signal: AbortSignal,
  ): Promise<{ bytes: number }> {
    const downloadedPath = `${job.filePath}.imkh`;
    try {
      const expectedBytes = sizeFromPlaybackUri(playbackUri);
      // Route through the shared builder so the download form (name/size
      // kept, segment-start substitution) is the code path in production,
      // not only in tests.
      const downloadUri = devicePlaybackUriFor(this.config, {
        channel: job.channel,
        start: job.start,
        end: job.end,
        playbackUri,
      });
      const downloaded = await downloader.download({
        playbackUri: downloadUri,
        outputPath: downloadedPath,
        ...(expectedBytes ? { expectedBytes } : {}),
        signal,
        onProgress: ({ bytes, total }) => {
          if (job.status !== 'running' || !total) return;
          job.progress = Math.min(49, Math.floor((bytes / total) * 49));
        },
      });
      if (downloaded.bytes > this.maxBytes) {
        throw new ExportRequestError(
          'too_large',
          `download exceeded the ${Math.round(this.maxBytes / 1024 ** 3)} GB limit`,
        );
      }

      return await this.runner.run({
        source: downloadedPath,
        durationSeconds: job.durationSeconds,
        outputPath: job.filePath,
        input: 'file',
        signal,
        onProgress: ({ percent }) => {
          if (job.status === 'running') job.progress = Math.min(99, 50 + Math.floor(percent / 2));
        },
      });
    } finally {
      await unlink(downloadedPath).catch(() => undefined);
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The `size` query parameter on a search result's playback URI. */
function sizeFromPlaybackUri(value: string): number | undefined {
  try {
    const size = Number(new URL(value).searchParams.get('size'));
    return Number.isFinite(size) && size > 0 ? size : undefined;
  } catch {
    return undefined;
  }
}

function toView(job: ExportJobRecord): ExportJobView {
  return {
    id: job.id,
    channel: job.channel,
    start: job.start,
    end: job.end,
    format: job.format,
    status: job.status,
    progress: job.progress,
    bytes: job.bytes,
    error: job.error,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

/** Exposed for tests that need the on-disk size without reaching the internals. */
export async function fileSize(path: string): Promise<number> {
  return (await stat(path)).size;
}
