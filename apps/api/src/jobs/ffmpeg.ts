import { spawn, type ChildProcess } from 'node:child_process';
import { stat, unlink } from 'node:fs/promises';
import { isRecordedSlotBusy, redactRtsp } from '../lib/playback.js';

/**
 * Longest to keep retrying a recorded `tracks` open while the slot clears.
 * Exports are asynchronous, so they can wait out the device's zombie
 * sessions (minutes, observed live 2026-12-10) instead of falling back to
 * the ISAPI download, which consumes the same slot.
 */
const SLOT_WAIT_MS = 180_000;
/** Gap between slot-retry attempts. */
const SLOT_RETRY_MS = 1_000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Open failures caused by a hung/refused RTSP connect while the slot clears. */
function isSlotOpenTimeout(message: string): boolean {
  return /rtsp timeout|connection timed out|connection refused|connection reset|timed out/i.test(
    message,
  );
}

export interface ExportProgress {
  percent: number;
  outTimeSeconds: number;
}

export interface ExportRunOptions {
  source: string;
  durationSeconds: number;
  outputPath: string;
  /** RTSP playback is the default; `file` reads a downloaded IMKH segment. */
  input?: 'rtsp' | 'file';
  onProgress?: (progress: ExportProgress) => void;
  signal?: AbortSignal;
}

export interface ExportRunner {
  run(options: ExportRunOptions): Promise<{ bytes: number }>;
  cancel(): void;
}

export interface FrameExtractOptions {
  source: string;
  /** Milliseconds allowed before ffmpeg is killed. */
  timeoutMs?: number;
}

export interface FrameExtractor {
  extract(options: FrameExtractOptions): Promise<Buffer>;
}

export class ExportCanceledError extends Error {
  constructor() {
    super('export canceled');
    this.name = 'ExportCanceledError';
  }
}

/**
 * The single recorded slot stayed busy for the whole retry window. Distinct
 * from a media/codec failure: callers must not fall back to the ISAPI
 * download for it, because the download consumes the same slot.
 */
export class ExportSlotBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExportSlotBusyError';
  }
}

export interface FfmpegLogger {
  debug: (fields: object, message?: string) => void;
  info: (fields: object, message?: string) => void;
  warn: (fields: object, message?: string) => void;
}

export interface FfmpegExportRunnerOptions {
  ffmpegPath: string;
  logger?: FfmpegLogger;
}

/**
 * One export at a time. Stream copy first because the NVR has very little CPU;
 * when the source profile cannot be copied, retry once with libx264/AAC.
 */
export class FfmpegExportRunner implements ExportRunner {
  private readonly ffmpegPath: string;
  private readonly logger: FfmpegLogger | undefined;
  private active: ChildProcess | null = null;

  constructor(options: FfmpegExportRunnerOptions) {
    this.ffmpegPath = options.ffmpegPath;
    this.logger = options.logger;
  }

  cancel(): void {
    this.active?.kill();
    this.active = null;
  }

  async run(options: ExportRunOptions): Promise<{ bytes: number }> {
    // One slot deadline shared by both attempts: a slot held by playback
    // must not burn a full window on copy and another on transcode.
    const slotDeadline = Date.now() + SLOT_WAIT_MS;
    const startedAt = Date.now();
    try {
      await this.runAttemptWithSlotRetry(options, 'copy', slotDeadline);
    } catch (error) {
      if (error instanceof ExportCanceledError || error instanceof ExportSlotBusyError) throw error;
      this.logger?.warn(
        { mode: 'copy', reason: redactRtsp(messageOf(error)) },
        'ffmpeg copy failed; trying transcode',
      );
      await safeUnlink(options.outputPath);
      await this.runAttemptWithSlotRetry(options, 'transcode', slotDeadline);
    }
    this.logger?.debug(
      { input: options.input ?? 'rtsp', durationMs: Date.now() - startedAt },
      'ffmpeg export attempt finished',
    );

    const info = await stat(options.outputPath);
    if (info.size === 0) {
      await safeUnlink(options.outputPath);
      throw new Error('ffmpeg produced an empty file');
    }
    options.onProgress?.({ percent: 100, outTimeSeconds: options.durationSeconds });
    return { bytes: info.size };
  }

  /**
   * Retry only while the single recorded `tracks` slot is still clearing after
   * a preempted pass. Any other failure returns immediately so the real
   * copy-to-transcode fallback still runs.
   */
  private async runAttemptWithSlotRetry(
    options: ExportRunOptions,
    mode: 'copy' | 'transcode',
    deadline: number,
  ): Promise<void> {
    const startedAt = Date.now();
    let attempts = 0;
    for (;;) {
      attempts += 1;
      try {
        await this.runAttempt(options, mode);
        if (attempts > 1) {
          this.logger?.info(
            { mode, attempts, waitedMs: Date.now() - startedAt },
            'ffmpeg recorded slot acquired after retries',
          );
        }
        return;
      } catch (error) {
        // File inputs never touch the recorded slot; a `453`-looking string
        // in a local-file error is not contention. Timeout-class open
        // failures count too: against a zombie-held slot ffmpeg either gets
        // a fast 453 or hangs at DESCRIBE until its RTSP timeout, and both
        // mean "not acquired yet" here.
        const slotBusy =
          options.input !== 'file' &&
          !(error instanceof ExportCanceledError) &&
          !options.signal?.aborted &&
          (isRecordedSlotBusy(messageOf(error)) || isSlotOpenTimeout(messageOf(error)));
        if (!slotBusy) throw error;
        if (Date.now() >= deadline) {
          this.logger?.warn(
            { mode, attempts, waitedMs: Date.now() - startedAt },
            'ffmpeg recorded slot stayed busy',
          );
          throw new ExportSlotBusyError(
            `recorded slot stayed busy: ${redactRtsp(messageOf(error))}`,
          );
        }
        if (attempts === 1) {
          this.logger?.debug({ mode, attempts }, 'ffmpeg recorded slot busy; retrying');
        }
        await delay(Math.min(SLOT_RETRY_MS, Math.max(0, deadline - Date.now())));
      }
    }
  }

  private runAttempt(options: ExportRunOptions, mode: 'copy' | 'transcode'): Promise<void> {
    this.logger?.debug(
      { mode, input: options.input ?? 'rtsp', durationSeconds: options.durationSeconds },
      'ffmpeg attempt started',
    );
    const duration = Math.max(0.1, options.durationSeconds);
    const args = ['-hide_banner', '-nostdin', '-y'];
    if (options.input !== 'file') {
      args.push('-rtsp_transport', 'tcp', '-timeout', '30000000');
    }
    args.push('-i', options.source, '-t', duration.toFixed(3));
    if (options.input !== 'file') {
      // Recorded RTSP advertises an audio track with no usable codec;
      // mapping video only keeps copy/transcode from failing on it.
      args.push('-map', '0:v:0');
    }

    if (mode === 'copy') {
      args.push('-c', 'copy');
    } else {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23');
      if (options.input === 'file') args.push('-c:a', 'aac');
    }
    args.push('-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', options.outputPath);

    return new Promise<void>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new ExportCanceledError());
        return;
      }

      const child = spawn(this.ffmpegPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.active = child;
      let stderr = '';
      let settled = false;

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener('abort', onAbort);
        if (this.active === child) this.active = null;
        if (error) reject(error);
        else resolve();
      };

      const onAbort = () => {
        child.kill();
        finish(new ExportCanceledError());
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        for (const line of chunk.split(/\r?\n/)) {
          const seconds = progressSeconds(line);
          if (seconds !== undefined) {
            options.onProgress?.({
              percent: Math.min(99, Math.max(0, Math.floor((seconds / duration) * 100))),
              outTimeSeconds: seconds,
            });
          }
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr = `${stderr}${chunk}`.slice(-4_000);
      });

      child.on('error', (error) => {
        finish(
          new Error(`ffmpeg could not start (${this.ffmpegPath}): ${redactRtsp(error.message)}`),
        );
      });

      child.on('close', (code) => {
        if (code === 0) {
          finish();
          return;
        }
        finish(
          new Error(
            `ffmpeg ${mode} exited with code ${code ?? 'unknown'}: ${redactRtsp(
              stderr.trim().split(/\r?\n/).slice(-3).join(' '),
            )}`,
          ),
        );
      });
    });
  }
}

export class FfmpegFrameExtractor implements FrameExtractor {
  private readonly ffmpegPath: string;
  private readonly logger: FfmpegLogger | undefined;

  constructor(options: FfmpegExportRunnerOptions) {
    this.ffmpegPath = options.ffmpegPath;
    this.logger = options.logger;
  }

  async extract(options: FrameExtractOptions): Promise<Buffer> {
    const startedAt = Date.now();
    const deadline = startedAt + (options.timeoutMs ?? 30_000);
    let attempts = 0;
    for (;;) {
      attempts += 1;
      try {
        const frame = await this.extractOnce(options, Math.max(1_000, deadline - Date.now()));
        this.logger?.debug(
          { bytes: frame.length, attempts, durationMs: Date.now() - startedAt },
          'ffmpeg snapshot extracted',
        );
        return frame;
      } catch (error) {
        if (!isRecordedSlotBusy(messageOf(error)) || Date.now() >= deadline) {
          this.logger?.warn(
            { attempts, durationMs: Date.now() - startedAt, reason: redactRtsp(messageOf(error)) },
            'ffmpeg snapshot failed',
          );
          throw error;
        }
        if (attempts === 1) {
          this.logger?.debug({ attempts }, 'ffmpeg snapshot slot busy; retrying');
        }
        await delay(SLOT_RETRY_MS);
      }
    }
  }

  private extractOnce(options: FrameExtractOptions, timeoutMs: number): Promise<Buffer> {
    const args = [
      '-hide_banner',
      '-nostdin',
      '-analyzeduration',
      '10000000',
      '-probesize',
      '10000000',
      '-rtsp_transport',
      'tcp',
      '-i',
      options.source,
      '-frames:v',
      '1',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      'pipe:1',
    ];

    return new Promise<Buffer>((resolve, reject) => {
      const child = spawn(this.ffmpegPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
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
        if (error) reject(error);
        else resolve(Buffer.concat(chunks));
      };

      const timer = setTimeout(() => {
        child.kill();
        finish(new Error('ffmpeg snapshot timed out'));
      }, timeoutMs);
      timer.unref?.();

      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 20 * 1024 * 1024) {
          child.kill();
          finish(new Error('ffmpeg snapshot produced too much data'));
          return;
        }
        chunks.push(chunk);
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr = `${stderr}${chunk}`.slice(-4_000);
      });

      child.on('error', (error) => {
        finish(
          new Error(`ffmpeg could not start (${this.ffmpegPath}): ${redactRtsp(error.message)}`),
        );
      });

      child.on('close', (code) => {
        if (code === 0 && chunks.length > 0) {
          finish();
          return;
        }
        finish(
          new Error(
            `ffmpeg snapshot failed: ${redactRtsp(
              stderr.trim().split(/\r?\n/).slice(-3).join(' ') || `exit ${code ?? 'unknown'}`,
            )}`,
          ),
        );
      });
    });
  }
}

/** Parse ffmpeg `-progress` output. `out_time_ms` is microseconds on purpose. */
export function progressSeconds(line: string): number | undefined {
  const match = /^(out_time_us|out_time_ms)=(\d+)$/.exec(line.trim());
  if (match) {
    const value = Number(match[2]);
    return Number.isFinite(value) ? value / 1_000_000 : undefined;
  }
  const clock = /^out_time=(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(line.trim());
  if (clock) {
    return Number(clock[1]) * 3_600 + Number(clock[2]) * 60 + Number(clock[3]);
  }
  return undefined;
}

async function safeUnlink(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // The partial file may not exist; the retry should still proceed.
  }
}
