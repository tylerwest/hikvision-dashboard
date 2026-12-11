import { spawn, type ChildProcess } from 'node:child_process';
import { stat, unlink } from 'node:fs/promises';
import { isRecordedAuthFailure, isRecordedOpenRetryable, redactRtsp } from '../lib/playback.js';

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

/**
 * Retry-relevant facts about a failed attempt that the truncated error
 * message cannot carry: whether any output/progress was produced, whether
 * stderr ever showed an auth verdict, and whether ffmpeg never started.
 */
interface RecordedFailureMeta {
  recordedPreOutput?: boolean;
  recordedAuthFailure?: boolean;
  recordedSpawnFailure?: boolean;
}

function tagRecordedFailure(error: Error, meta: RecordedFailureMeta): Error {
  Object.assign(error, meta);
  return error;
}

function recordedMeta(error: unknown): RecordedFailureMeta {
  return error instanceof Error ? (error as Error & RecordedFailureMeta) : {};
}

/** Grace between SIGTERM and SIGKILL when a child will not exit. */
const KILL_GRACE_MS = 5_000;

/**
 * Escalate a child kill: SIGTERM first (ffmpeg runs RTSP TEARDOWN and frees
 * the device slot on a clean exit), then SIGKILL after the grace window.
 * Resolves once the child has closed — or the second grace expires, which
 * cannot happen for a real SIGKILLed process and only bounds fake/hung
 * children — so callers never settle while ffmpeg may still hold the slot.
 */
async function terminateChild(
  child: ChildProcess,
  closed: Promise<void>,
  graceMs: number,
): Promise<void> {
  try {
    child.kill();
  } catch {
    return;
  }
  if (await raceClosed(closed, graceMs)) return;
  try {
    child.kill('SIGKILL');
  } catch {
    return;
  }
  await raceClosed(closed, graceMs);
}

function raceClosed(closed: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
    void closed.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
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
  /** Grace between SIGTERM and SIGKILL on cancel/timeout. Test seam. */
  killGraceMs?: number;
  /** How long to retry opening while the recorded slot clears. Test seam. */
  slotWaitMs?: number;
  /** Gap between slot-open retries. Test seam. */
  slotRetryMs?: number;
  /** Test seam; defaults to `child_process.spawn`. */
  spawnImpl?: typeof spawn;
}

/**
 * One export at a time. Stream copy first because the NVR has very little CPU;
 * when the source profile cannot be copied, retry once with libx264/AAC.
 */
export class FfmpegExportRunner implements ExportRunner {
  private readonly ffmpegPath: string;
  private readonly logger: FfmpegLogger | undefined;
  private readonly killGraceMs: number;
  private readonly slotWaitMs: number;
  private readonly slotRetryMs: number;
  private readonly spawnImpl: typeof spawn;
  private active: ChildProcess | null = null;
  /** Escalating cancel for the in-flight attempt; settled runs clear it. */
  private cancelActive: (() => void) | undefined;

  constructor(options: FfmpegExportRunnerOptions) {
    this.ffmpegPath = options.ffmpegPath;
    this.logger = options.logger;
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.slotWaitMs = options.slotWaitMs ?? SLOT_WAIT_MS;
    this.slotRetryMs = options.slotRetryMs ?? SLOT_RETRY_MS;
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  cancel(): void {
    this.cancelActive?.();
  }

  async run(options: ExportRunOptions): Promise<{ bytes: number }> {
    // One slot deadline shared by both attempts: a slot held by playback
    // must not burn a full window on copy and another on transcode.
    const slotDeadline = Date.now() + this.slotWaitMs;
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
    let lastSlotError = '';
    for (;;) {
      // Never start a retry attempt past the shared slot deadline.
      if (attempts > 0 && Date.now() >= deadline) {
        this.logger?.warn(
          { mode, attempts, waitedMs: Date.now() - startedAt },
          'ffmpeg recorded slot stayed busy',
        );
        throw new ExportSlotBusyError(`recorded slot stayed busy: ${redactRtsp(lastSlotError)}`);
      }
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
        // in a local-file error is not contention. Pre-output failures
        // retry by default (a DESCRIBE hang surfaces only as a downstream
        // header error); spawn failures, auth verdicts, and failures after
        // progress do not — those keep the copy-to-transcode fallback.
        const meta = recordedMeta(error);
        const slotBusy =
          options.input !== 'file' &&
          !(error instanceof ExportCanceledError) &&
          !options.signal?.aborted &&
          meta.recordedSpawnFailure !== true &&
          meta.recordedAuthFailure !== true &&
          meta.recordedPreOutput !== false &&
          isRecordedOpenRetryable(messageOf(error));
        if (!slotBusy) throw error;
        lastSlotError = messageOf(error);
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
        await delay(Math.min(this.slotRetryMs, Math.max(0, deadline - Date.now())));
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

      const child = this.spawnImpl(this.ffmpegPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.active = child;
      let stderr = '';
      let sawProgress = false;
      let authFailureSeen = false;
      let settled = false;
      let terminating = false;
      let resolveClosed!: () => void;
      const closed = new Promise<void>((resolveClosedPromise) => {
        resolveClosed = resolveClosedPromise;
      });

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener('abort', onAbort);
        if (this.active === child) this.active = null;
        if (this.cancelActive === requestCancel) this.cancelActive = undefined;
        if (error) reject(error);
        else resolve();
      };

      // Cancel escalates SIGTERM -> SIGKILL and settles only after the
      // child has closed, so the queue never pumps the next job (or a
      // playback preempts) while this ffmpeg still holds the device slot.
      const requestCancel = () => {
        if (settled || terminating) return;
        terminating = true;
        void (async () => {
          await terminateChild(child, closed, this.killGraceMs);
          finish(new ExportCanceledError());
        })();
      };
      this.cancelActive = requestCancel;

      const onAbort = () => requestCancel();
      options.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        for (const line of chunk.split(/\r?\n/)) {
          const seconds = progressSeconds(line);
          if (seconds !== undefined) {
            sawProgress = true;
            options.onProgress?.({
              percent: Math.min(99, Math.max(0, Math.floor((seconds / duration) * 100))),
              outTimeSeconds: seconds,
            });
          }
        }
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (!authFailureSeen && isRecordedAuthFailure(chunk)) authFailureSeen = true;
        stderr = `${stderr}${chunk}`.slice(-4_000);
      });

      child.on('error', (error) => {
        resolveClosed();
        if (terminating) return;
        finish(
          tagRecordedFailure(
            new Error(`ffmpeg could not start (${this.ffmpegPath}): ${redactRtsp(error.message)}`),
            { recordedSpawnFailure: true, recordedPreOutput: false },
          ),
        );
      });

      child.on('close', (code) => {
        resolveClosed();
        if (terminating || settled) return;
        if (code === 0) {
          finish();
          return;
        }
        finish(
          tagRecordedFailure(
            new Error(
              `ffmpeg ${mode} exited with code ${code ?? 'unknown'}: ${redactRtsp(
                stderr.trim().split(/\r?\n/).slice(-3).join(' '),
              )}`,
            ),
            { recordedPreOutput: !sawProgress, recordedAuthFailure: authFailureSeen },
          ),
        );
      });
    });
  }
}

export class FfmpegFrameExtractor implements FrameExtractor {
  private readonly ffmpegPath: string;
  private readonly logger: FfmpegLogger | undefined;
  private readonly killGraceMs: number;
  private readonly slotRetryMs: number;
  private readonly spawnImpl: typeof spawn;

  constructor(options: FfmpegExportRunnerOptions) {
    this.ffmpegPath = options.ffmpegPath;
    this.logger = options.logger;
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.slotRetryMs = options.slotRetryMs ?? SLOT_RETRY_MS;
    this.spawnImpl = options.spawnImpl ?? spawn;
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
        // Same classification as the other recorded consumers: pre-output
        // failures retry by default until the snapshot deadline; spawn
        // failures, auth verdicts, and oversize output fail fast.
        const meta = recordedMeta(error);
        if (
          meta.recordedSpawnFailure === true ||
          meta.recordedAuthFailure === true ||
          meta.recordedPreOutput === false ||
          !isRecordedOpenRetryable(messageOf(error)) ||
          Date.now() >= deadline
        ) {
          this.logger?.warn(
            { attempts, durationMs: Date.now() - startedAt, reason: redactRtsp(messageOf(error)) },
            'ffmpeg snapshot failed',
          );
          throw error;
        }
        if (attempts === 1) {
          this.logger?.debug({ attempts }, 'ffmpeg snapshot open failed; retrying');
        }
        await delay(this.slotRetryMs);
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
      '-timeout',
      '30000000',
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
      const child = this.spawnImpl(this.ffmpegPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let stderr = '';
      let authFailureSeen = false;
      let settled = false;
      let terminating = false;
      let resolveClosed!: () => void;
      const closed = new Promise<void>((resolveClosedPromise) => {
        resolveClosed = resolveClosedPromise;
      });

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(Buffer.concat(chunks));
      };

      // Timeout and oversize escalate SIGTERM -> SIGKILL and settle only
      // after the child closes, so the slot is really free afterwards.
      const terminateAndFinish = (error: Error) => {
        if (settled || terminating) return;
        terminating = true;
        void (async () => {
          await terminateChild(child, closed, this.killGraceMs);
          finish(
            tagRecordedFailure(error, {
              // Byte count, not buffered chunks: the oversize chunk is
              // rejected before buffering but is still produced output.
              recordedPreOutput: bytes === 0,
              recordedAuthFailure: authFailureSeen,
            }),
          );
        })();
      };

      const timer = setTimeout(() => {
        terminateAndFinish(new Error('ffmpeg snapshot timed out'));
      }, timeoutMs);
      timer.unref?.();

      child.stdout?.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 20 * 1024 * 1024) {
          terminateAndFinish(new Error('ffmpeg snapshot produced too much data'));
          return;
        }
        chunks.push(chunk);
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (!authFailureSeen && isRecordedAuthFailure(chunk)) authFailureSeen = true;
        stderr = `${stderr}${chunk}`.slice(-4_000);
      });

      child.on('error', (error) => {
        resolveClosed();
        if (terminating) return;
        finish(
          tagRecordedFailure(
            new Error(`ffmpeg could not start (${this.ffmpegPath}): ${redactRtsp(error.message)}`),
            { recordedSpawnFailure: true, recordedPreOutput: false },
          ),
        );
      });

      child.on('close', (code) => {
        resolveClosed();
        if (terminating || settled) return;
        if (code === 0 && chunks.length > 0) {
          finish();
          return;
        }
        finish(
          tagRecordedFailure(
            new Error(
              `ffmpeg snapshot failed: ${redactRtsp(
                stderr.trim().split(/\r?\n/).slice(-3).join(' ') || `exit ${code ?? 'unknown'}`,
              )}`,
            ),
            { recordedPreOutput: bytes === 0, recordedAuthFailure: authFailureSeen },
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
