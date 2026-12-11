import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppConfig } from '../config.js';
import {
  isRecordedAuthFailure,
  isRecordedOpenRetryable,
  playbackSourceFor,
  redactRtsp,
} from '../lib/playback.js';

/** Seconds between preview frames. One frame per 10 s keeps a segment small. */
export const THUMBNAIL_INTERVAL_SECONDS = 10;
/** Width of the preview JPEG; the timeline card never needs more. */
const THUMBNAIL_WIDTH = 192;
/** Reject a frame further than this many intervals from the requested time. */
const NEAREST_TOLERANCE = 1.5;
/** A recorded stream request that takes this long to return has stalled. */
const OPEN_STALL_MS = 20_000;
/**
 * Window for retrying a recorded open that produced no frames. Must exceed
 * one ffmpeg `-timeout` (30 s): a silent first attempt consumes the whole
 * window when it times out, leaving nothing to retry inside — the previous
 * 30 s window could never respawn after exactly that failure.
 */
const OPEN_RETRY_WINDOW_MS = 90_000;
/** No stream bytes for this long means the device stopped sending. */
const DATA_STALL_MS = 25_000;
/** Bytes are arriving but no frame is stored for this long. */
const FRAME_STALL_MS = 45_000;
/** Ignore age pruning if the device clock is this far from the newest manifest. */
const CLOCK_TRUST_MS = 30 * 86_400_000;

export interface ThumbnailSegment {
  channel: number;
  /** Start of the recorded segment the frame belongs to. */
  segmentStart: string;
  /** End of the segment; the recorded stream is read up to here. */
  segmentEnd: string;
  /** Device playback URI from the search result. */
  playbackUri?: string;
}

export interface ThumbnailFrame {
  at: string;
  bytes: number;
}

export interface ThumbnailManifest {
  version: 1;
  channel: number;
  segmentStart: string;
  segmentEnd: string;
  intervalSeconds: number;
  complete: boolean;
  bytes: number;
  updatedAt: string;
  frames: ThumbnailFrame[];
}

export type ThumbnailState = 'missing' | 'indexing' | 'partial' | 'complete' | 'error';

export interface ThumbnailProgress {
  state: ThumbnailState;
  frames: ThumbnailFrame[];
  complete: boolean;
  /** End the stored manifest covers, when one exists. */
  manifestEnd: string | null;
}

export interface ThumbnailHit {
  jpeg: Buffer;
  /** Time of the returned frame, not of the request. */
  at: string;
}

export type ThumbnailPassOutcome =
  'complete' | 'partial' | 'cancelled' | 'busy' | 'error' | 'no-frames';

export interface ThumbnailPassResult {
  outcome: ThumbnailPassOutcome;
  frames: number;
  complete: boolean;
  /** Redacted one-line failure reason, when the pass errored. */
  reason: string | null;
}

/** How the last pass ended, kept so a stuck slot has a visible cause. */
export interface ThumbnailLastPass {
  channel: number;
  segmentStart: string;
  segmentEnd: string;
  frames: number;
  complete: boolean;
  outcome: ThumbnailPassOutcome;
  /** Redacted one-line failure reason, when the pass errored. */
  reason: string | null;
  endedAt: string;
  durationMs: number;
  bytesRead: number;
}

export interface ThumbnailActivePass {
  channel: number;
  segmentStart: string;
  segmentEnd: string;
  /** Frames written so far for this segment. */
  frames: number;
  /** Frames the whole segment yields at this interval. */
  expectedFrames: number;
  /** True until the device answers the recorded stream request. */
  opening: boolean;
  /** True when the stored manifest covers the whole segment. */
  complete: boolean;
  /** Bytes already stored for this segment on disk. */
  manifestBytes: number;
  startedAt: string;
  elapsedMs: number;
  /** Bytes received from the recorded stream for this pass. */
  bytesRead: number;
  lastDataAt: string | null;
  /** Milliseconds since the last stream byte; null before the first byte. */
  noDataForMs: number | null;
  lastFrameAt: string | null;
  /** Milliseconds since the last frame was stored; null before the first. */
  sinceLastFrameMs: number | null;
}

export type ThumbnailStallReason = 'opening' | 'silent' | 'no-frames';

export interface ThumbnailDiagnosis {
  stalled: boolean;
  reason: ThumbnailStallReason | null;
  /** One plain sentence naming what to look at. */
  detail: string | null;
}

/** Read-only view of the one background pass. */
export interface ThumbnailQueueSnapshot {
  active: ThumbnailActivePass | null;
  lastPass: ThumbnailLastPass | null;
  diagnosis: ThumbnailDiagnosis;
  intervalSeconds: number;
  deviceBusy: boolean;
}

export interface ThumbnailLogger {
  warn: (fields: object | string, message?: string) => void;
  debug: (fields: object | string, message?: string) => void;
}

export interface ThumbnailIndexOptions {
  config: AppConfig;
  ffmpegPath: string;
  dir: string;
  /** Bytes kept under `dir`; 0 disables pruning (tests). */
  cacheBytes?: number;
  /** Days of previews kept, when a device clock is available. */
  retentionDays?: number | (() => number);
  logger?: ThumbnailLogger;
  /** True while a recorded-playback stream is open. */
  isDeviceBusy?: () => boolean;
  /** Test seam; defaults to `child_process.spawn`. */
  spawnImpl?: typeof spawn;
  /** How long `cancel()` waits for ffmpeg to exit at each kill stage. Test seam. */
  cancelExitTimeoutMs?: number;
  /** Window for retrying a no-frames recorded open inside one pass. Test seam. */
  openRetryWindowMs?: number;
  now?: () => number;
}

/**
 * Builds one small JPEG per 10 s for a finalized recorded segment by reading
 * the segment over recorded RTSP. The scheduler is the only caller: previews
 * are never generated from a hover, selection, or playback request. RTSP
 * honours `starttime`, so a pass seeks to the segment start and reads
 * sequentially; live streams are unaffected (they use separate sessions).
 */
export class ThumbnailIndexService {
  private readonly config: AppConfig;
  private readonly ffmpegPath: string;
  private readonly dir: string;
  private readonly cacheBytes: number;
  private readonly retentionDaysOf: () => number;
  private readonly logger: ThumbnailIndexOptions['logger'];
  private readonly isDeviceBusy: () => boolean;
  private readonly spawnImpl: typeof spawn;
  private readonly cancelExitTimeoutMs: number;
  private readonly openRetryWindowMs: number;
  private readonly now: () => number;
  private activeKey: string | null = null;
  private activeSegment: ThumbnailSegment | null = null;
  private activeChild: ReturnType<typeof spawn> | null = null;
  private activeStartedAtMs = 0;
  private activeOpening = false;
  private activeBytesRead = 0;
  private activeFramesWritten = 0;
  private activeLastDataAtMs: number | null = null;
  private activeLastFrameAtMs: number | null = null;
  /**
   * Frames already on disk when the pass started. A resumed pass re-reads the
   * segment from its start and stores nothing until it passes them; that
   * catch-up must not read as a stall.
   */
  private activeResumeFrames = 0;
  /** How the previous pass ended, so a stuck slot has a visible cause. */
  private lastPass: ThumbnailLastPass | null = null;
  /** Bumped by `cancel()` so a pass that ends late is discarded. */
  private generation = 0;
  private cancelled = false;
  /** Resolves when the active ffmpeg process has actually exited. */
  private activeClosed: Promise<void> | null = null;

  constructor(options: ThumbnailIndexOptions) {
    this.config = options.config;
    this.ffmpegPath = options.ffmpegPath;
    this.dir = options.dir;
    this.cacheBytes = options.cacheBytes ?? 0;
    const retention = options.retentionDays ?? 5;
    this.retentionDaysOf = typeof retention === 'function' ? retention : () => retention;
    this.logger = options.logger;
    this.isDeviceBusy = options.isDeviceBusy ?? (() => false);
    this.spawnImpl = options.spawnImpl ?? spawn;
    // SIGTERM first with a generous grace: ffmpeg releases the device's
    // recorded session on a clean exit, while SIGKILL leaves it zombie-held
    // for minutes (observed live 2026-12-10). Only escalate if it truly
    // will not exit.
    this.cancelExitTimeoutMs = options.cancelExitTimeoutMs ?? 5_000;
    this.openRetryWindowMs = options.openRetryWindowMs ?? OPEN_RETRY_WINDOW_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Run one pass for a finalized segment and resolve when it ends. The
   * scheduler owns ordering and never calls this while another pass or a
   * recorded-playback stream is active.
   */
  async index(segment: ThumbnailSegment): Promise<ThumbnailPassResult> {
    if (this.activeKey !== null) {
      return { outcome: 'busy', frames: 0, complete: false, reason: null };
    }
    if (this.isDeviceBusy()) {
      return { outcome: 'busy', frames: 0, complete: false, reason: null };
    }

    // Capture the generation before the manifest read: a `cancel()` that
    // lands during the read must abort this pass before it ever spawns,
    // not be overwritten by the pass starting up underneath it.
    const generation = this.generation;
    const cancelledAtEntry = this.cancelled;
    const manifest = await this.readManifest(segment);
    if (this.generation !== generation || (!cancelledAtEntry && this.cancelled)) {
      return { outcome: 'cancelled', frames: 0, complete: false, reason: null };
    }
    if (this.activeKey !== null) {
      return { outcome: 'busy', frames: 0, complete: false, reason: null };
    }
    // A manifest is only reusable when it covers the same segment end. An NVR
    // reports the still-recording segment clipped at its current end, so an
    // earlier pass can mark a partial range complete; re-indexing extends it to
    // the real end instead of leaving the newest minutes without previews.
    if (manifest?.complete && Date.parse(manifest.segmentEnd) === Date.parse(segment.segmentEnd)) {
      return {
        outcome: 'complete',
        frames: manifest.frames.length,
        complete: true,
        reason: null,
      };
    }

    this.activeKey = keyFor(segment);
    this.activeSegment = segment;
    this.cancelled = false;
    this.startActivity();
    this.activeResumeFrames = manifest?.frames.length ?? 0;
    this.activeOpening = true;

    try {
      const result = await this.consumeWithSlotRetry(segment);
      if (this.cancelled || this.generation !== generation) {
        this.recordPass(segment, 'cancelled', null);
        return {
          outcome: 'cancelled',
          frames: result.frames,
          complete: false,
          reason: null,
        };
      }
      const outcome: ThumbnailPassOutcome = result.complete ? 'complete' : 'partial';
      this.recordPass(segment, outcome, null);
      return { outcome, frames: result.frames, complete: result.complete, reason: null };
    } catch (error) {
      const message = redactRtsp(error instanceof Error ? error.message : String(error));
      if (this.cancelled) {
        this.recordPass(segment, 'cancelled', null);
        return { outcome: 'cancelled', frames: 0, complete: false, reason: null };
      }
      const outcome: ThumbnailPassOutcome = message.startsWith('thumbnail pass produced no frames')
        ? 'no-frames'
        : 'error';
      this.logger?.warn({ reason: message, channel: segment.channel });
      this.recordPass(segment, outcome, message);
      return { outcome, frames: 0, complete: false, reason: message };
    } finally {
      if (this.activeKey === keyFor(segment)) this.clearActive();
      this.resetActivity();
      void this.prune();
    }
  }

  async progress(segment: ThumbnailSegment): Promise<ThumbnailProgress> {
    const manifest = await this.readManifest(segment);
    const active = this.activeKey === keyFor(segment);
    if (active) return progressOf(manifest, 'indexing');
    return progressOf(manifest, manifest?.complete ? 'complete' : manifest ? 'partial' : 'missing');
  }

  /** Segment count and stored bytes for the Scheduled tasks page. */
  async stats(): Promise<{ segments: number; bytes: number }> {
    const { valid } = await this.listSegments();
    return {
      segments: valid.length,
      bytes: valid.reduce((sum, item) => sum + item.bytes, 0),
    };
  }

  /** View of the active pass and the last result for the Scheduled tasks page. */
  async queue(): Promise<ThumbnailQueueSnapshot> {
    const segment = this.activeSegment;
    const manifest = segment ? await this.readManifest(segment) : null;
    const nowMs = this.now();
    const startedMs = this.activeStartedAtMs || (segment ? Date.parse(segment.segmentStart) : 0);
    const elapsedMs = Math.max(0, nowMs - startedMs);
    const noDataForMs =
      this.activeLastDataAtMs === null ? null : Math.max(0, nowMs - this.activeLastDataAtMs);
    const sinceLastFrameMs =
      this.activeLastFrameAtMs === null ? null : Math.max(0, nowMs - this.activeLastFrameAtMs);
    const expectedFrames = segment ? expectedFramesFor(segment) : 0;
    const active = segment
      ? {
          channel: segment.channel,
          segmentStart: segment.segmentStart,
          segmentEnd: segment.segmentEnd,
          frames: manifest?.frames.length ?? 0,
          expectedFrames,
          opening: this.activeOpening,
          complete: Boolean(manifest?.complete),
          manifestBytes: manifest?.bytes ?? 0,
          startedAt: isoOrNull(startedMs) ?? segment.segmentStart,
          elapsedMs,
          bytesRead: this.activeBytesRead,
          lastDataAt: isoOrNull(this.activeLastDataAtMs),
          noDataForMs,
          lastFrameAt: isoOrNull(this.activeLastFrameAtMs),
          sinceLastFrameMs,
        }
      : null;
    return {
      active,
      lastPass: this.lastPass,
      diagnosis: diagnose({
        active,
        catchingUp: this.activeResumeFrames > 0 && this.activeFramesWritten === 0,
      }),
      intervalSeconds: THUMBNAIL_INTERVAL_SECONDS,
      deviceBusy: this.isDeviceBusy(),
    };
  }

  /**
   * The latest indexed frame at or before `atMs`, but only when it is close
   * enough to stand for that moment. A frame from another time is never
   * returned as if it were the requested one.
   */
  async nearest(segment: ThumbnailSegment, atMs: number): Promise<ThumbnailHit | null> {
    const manifest = await this.readManifest(segment);
    if (!manifest || manifest.frames.length === 0) return null;

    const frames = manifest.frames;
    let low = 0;
    let high = frames.length - 1;
    let found = -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (Date.parse(frames[middle]!.at) <= atMs) {
        found = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (found < 0) return null;
    const frame = frames[found]!;
    const at = Date.parse(frame.at);
    if (atMs - at > manifest.intervalSeconds * 1_000 * NEAREST_TOLERANCE) return null;

    try {
      const jpeg = await readFile(join(this.segmentDir(segment), `${at}.jpg`));
      return jpeg[0] === 0xff && jpeg[1] === 0xd8 ? { jpeg, at: frame.at } : null;
    } catch {
      return null;
    }
  }

  /**
   * Stop the active pass before a recorded stream opens. Resolves once the
   * ffmpeg process has exited, so the caller does not open a second recorded
   * `tracks` session while the first is still registered on the device. The
   * partial manifest stays on disk and the scheduler retries it later.
   */
  async cancel(): Promise<void> {
    const child = this.activeChild;
    const closed = this.activeClosed;
    this.generation += 1;
    this.cancelled = true;
    this.clearActive();
    if (!child || !closed) return;
    child.kill();
    // Wait for the process to actually exit, escalating to SIGKILL: opening
    // the preemptor's recorded stream while this ffmpeg is still registered
    // on the device is what produced the `453` cascade (and zombies).
    if (await waitFor(closed, this.cancelExitTimeoutMs)) return;
    child.kill('SIGKILL');
    await waitFor(closed, this.cancelExitTimeoutMs);
  }

  /** Remember how a pass ended so the Scheduled tasks page can explain it. */
  private recordPass(
    segment: ThumbnailSegment,
    outcome: ThumbnailPassOutcome,
    reason: string | null,
  ): void {
    const endedMs = this.now();
    const startedMs = this.activeStartedAtMs || endedMs;
    this.lastPass = {
      channel: segment.channel,
      segmentStart: segment.segmentStart,
      segmentEnd: segment.segmentEnd,
      frames: this.activeFramesWritten,
      complete: outcome === 'complete',
      outcome,
      reason,
      endedAt: isoOrNull(endedMs) ?? segment.segmentEnd,
      durationMs: Math.max(0, endedMs - startedMs),
      bytesRead: this.activeBytesRead,
    };
  }

  private clearActive(): void {
    this.activeKey = null;
    this.activeSegment = null;
    this.activeChild = null;
    this.activeClosed = null;
  }

  /** Start counting a new pass: wall clock, bytes, and frame writes. */
  private startActivity(): void {
    this.activeStartedAtMs = this.now();
    this.activeOpening = false;
    this.activeBytesRead = 0;
    this.activeFramesWritten = 0;
    this.activeLastDataAtMs = null;
    this.activeLastFrameAtMs = null;
    this.activeResumeFrames = 0;
  }

  private resetActivity(): void {
    this.activeStartedAtMs = 0;
    this.activeOpening = false;
    this.activeBytesRead = 0;
    this.activeFramesWritten = 0;
    this.activeLastDataAtMs = null;
    this.activeLastFrameAtMs = null;
    this.activeResumeFrames = 0;
  }

  /**
   * Drop segments older than `retentionDays` using the device clock, then drop
   * the oldest until the byte cap is met. Age pruning is skipped when the
   * device clock is unavailable or disagrees with the newest manifest, so a
   * bad NVR clock never wipes the cache.
   */
  async prune(deviceNowMs?: number | null): Promise<void> {
    const { valid } = await this.listSegments();
    let items = valid;

    const retentionDays = this.retentionDaysOf();
    if (retentionDays > 0 && deviceNowMs != null && Number.isFinite(deviceNowMs)) {
      const newestEnd = items.reduce(
        (latest, item) => Math.max(latest, Date.parse(item.segmentEnd)),
        -Infinity,
      );
      if (Number.isFinite(newestEnd) && Math.abs(deviceNowMs - newestEnd) <= CLOCK_TRUST_MS) {
        const cutoff = deviceNowMs - retentionDays * 86_400_000;
        const keep: typeof items = [];
        for (const item of items) {
          if (Date.parse(item.segmentEnd) < cutoff && item.key !== this.activeKey) {
            await rm(item.path, { recursive: true, force: true }).catch(() => undefined);
          } else {
            keep.push(item);
          }
        }
        items = keep;
      }
    }

    if (this.cacheBytes <= 0) return;
    let total = items.reduce((sum, item) => sum + item.bytes, 0);
    for (const item of items) {
      if (total <= this.cacheBytes) break;
      if (item.key === this.activeKey) continue;
      await rm(item.path, { recursive: true, force: true }).catch(() => undefined);
      total -= item.bytes;
    }
  }

  /**
   * Drop crash residue: a pass that never wrote a manifest leaves a directory
   * that can never be served, so the cache holds only readable segments across
   * a restart. Called at start-up, before the first pass.
   */
  async reconcile(): Promise<void> {
    const { invalid } = await this.listSegments();
    for (const path of invalid) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * A preempting consumer (playback, export, snapshot) may still be closing its
   * recorded session when this pass starts. The device answers `453` until that
   * session is gone, so retry within a bounded window instead of failing and
   * backing off for a minute. A no-frames open failure retries the same way:
   * `consumeStream` only throws that shape when zero frames were produced
   * (its pre-output equivalent), and a timeout-killed open surfaces only as
   * a downstream header error with no timeout wording in the retained tail.
   * Auth verdicts and spawn failures fail fast instead.
   */
  private async consumeWithSlotRetry(
    segment: ThumbnailSegment,
  ): Promise<{ frames: number; complete: boolean }> {
    const deadline = Date.now() + this.openRetryWindowMs;
    for (;;) {
      // Re-checked before every spawn, not only after a failure: a cancel
      // that lands during the retry sleep must not open a new stream.
      if (this.cancelled || this.activeKey !== keyFor(segment)) {
        throw new Error('thumbnail pass cancelled');
      }
      try {
        return await this.consumeStream(segment);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const authFailureSeen =
          error instanceof Error &&
          (error as Error & { recordedAuthFailure?: boolean }).recordedAuthFailure === true;
        if (
          this.cancelled ||
          this.activeKey !== keyFor(segment) ||
          !message.startsWith('thumbnail pass produced no frames') ||
          authFailureSeen ||
          !isRecordedOpenRetryable(message) ||
          Date.now() >= deadline
        ) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  }

  private async consumeStream(
    segment: ThumbnailSegment,
  ): Promise<{ frames: number; complete: boolean }> {
    const dir = this.segmentDir(segment);
    await mkdir(dir, { recursive: true });
    const existing = await this.readManifest(segment);
    if (this.activeKey !== keyFor(segment)) {
      return { frames: existing?.frames.length ?? 0, complete: Boolean(existing?.complete) };
    }

    const source = playbackSourceFor(this.config, {
      channel: segment.channel,
      start: segment.segmentStart,
      end: segment.segmentEnd,
      ...(segment.playbackUri ? { playbackUri: segment.playbackUri } : {}),
    });
    const child = this.spawnImpl(
      this.ffmpegPath,
      [
        '-hide_banner',
        '-nostdin',
        '-loglevel',
        'info',
        '-analyzeduration',
        '10000000',
        '-probesize',
        '10000000',
        '-rtsp_transport',
        'tcp',
        '-timeout',
        '30000000',
        '-skip_frame',
        'nokey',
        '-an',
        '-i',
        source,
        '-vf',
        `select='eq(pict_type,I)',fps=1/${THUMBNAIL_INTERVAL_SECONDS},scale=${THUMBNAIL_WIDTH}:-2,showinfo`,
        '-fps_mode',
        'vfr',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    this.activeChild = child;

    let resolveClosed!: () => void;
    this.activeClosed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    let jpegBuffer: Buffer = Buffer.alloc(0);
    let stderr = '';
    let stderrLine = '';
    const spawnFailure: { error: Error | null } = { error: null };
    let authFailureSeen = false;
    let writeQueue: Promise<void> = Promise.resolve();
    const frames: ThumbnailFrame[] = existing?.frames.slice() ?? [];
    const ptsQueue: number[] = [];
    let totalBytes = existing?.bytes ?? 0;
    const startedAt = this.now();

    const storeFrame = (jpg: Buffer, atMs: number) => {
      const at = new Date(atMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const file = join(dir, `${atMs}.jpg`);
      frames.push({ at, bytes: jpg.length });
      this.activeFramesWritten += 1;
      // Wall clock, not the frame's source time: the page reports how long ago
      // a frame was stored, and source times can be days behind the wall clock.
      this.activeLastFrameAtMs = this.now();
      frames.sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
      totalBytes += jpg.length;
      writeQueue = writeQueue
        .then(() => writeFile(file, jpg))
        .then(() => this.writeManifest(dir, segment, frames, totalBytes, false))
        .catch((error) => {
          this.logger?.warn({
            reason: error instanceof Error ? error.message : String(error),
            channel: segment.channel,
          });
        });
    };

    const writeFrame = (jpg: Buffer, atMs: number) => {
      if (this.activeKey !== keyFor(segment)) return;
      if (frames.some((frame) => Date.parse(frame.at) === atMs)) return;
      storeFrame(jpg, atMs);
    };

    const drainFrames = (useFallback: boolean) => {
      for (;;) {
        const split = splitJpeg(jpegBuffer);
        if (!split) return;
        if (split.kind === 'skip') {
          jpegBuffer = split.rest;
          continue;
        }
        if (ptsQueue.length === 0 && !useFallback) return;
        jpegBuffer = split.rest;
        const pts = ptsQueue.shift();
        writeFrame(
          split.jpeg,
          pts === undefined ? fallbackTime(frames, segment, startedAt) : timeOf(pts, segment),
        );
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.activeKey === keyFor(segment)) {
        this.activeOpening = false;
        this.activeBytesRead += chunk.length;
        this.activeLastDataAtMs = this.now();
      }
      jpegBuffer = Buffer.concat([jpegBuffer, chunk]);
      drainFrames(false);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (!authFailureSeen && isRecordedAuthFailure(chunk)) authFailureSeen = true;
      stderr = `${stderr}${chunk}`.slice(-20_000);
      stderrLine += chunk;
      const lines = stderrLine.split(/\r?\n/);
      stderrLine = lines.pop() ?? '';
      for (const line of lines) {
        const match = /pts_time:([0-9.]+)/.exec(line);
        if (!match) continue;
        const value = Number(match[1]);
        if (Number.isFinite(value)) ptsQueue.push(value);
      }
      drainFrames(false);
    });

    child.on('error', (error) => {
      spawnFailure.error = error;
    });

    const finished = new Promise<void>((resolve) => {
      const done = () => {
        resolve();
        resolveClosed();
      };
      child.on('close', done);
      child.on('error', done);
    });

    await finished;
    // Fall back to the segment clock for any frame whose showinfo line never
    // arrived, so a log-level change cannot leave the index empty.
    drainFrames(true);
    if (spawnFailure.error) {
      // Distinct from the no-frames shape so the retry gate never respawns
      // a binary that could not start at all.
      throw new Error(
        `thumbnail pass could not start ffmpeg: ${redactRtsp(spawnFailure.error.message)}`,
      );
    }
    if (frames.length === 0) {
      const tail = redactRtsp(stderr.trim().split(/\r?\n/).slice(-2).join(' '));
      const failure = new Error(
        `thumbnail pass produced no frames${tail ? `: ${tail}` : ''}`,
      ) as Error & { recordedAuthFailure?: boolean };
      if (authFailureSeen) failure.recordedAuthFailure = true;
      throw failure;
    }
    await writeQueue;
    // A cancelled pass ends early; only a pass that reached the end of the
    // segment is complete, and only when it also covers the start.
    const lastAt = Date.parse(frames[frames.length - 1]!.at);
    const firstAt = Date.parse(frames[0]!.at);
    const startAt = Date.parse(segment.segmentStart);
    const complete =
      lastAt >= Date.parse(segment.segmentEnd) - THUMBNAIL_INTERVAL_SECONDS * 2 * 1_000 &&
      firstAt - startAt <= THUMBNAIL_INTERVAL_SECONDS * 1.5 * 1_000;
    await this.writeManifest(dir, segment, frames, totalBytes, complete);
    this.logger?.debug({
      channel: segment.channel,
      frames: frames.length,
      complete,
      ms: this.now() - startedAt,
    });
    return { frames: frames.length, complete };
  }

  private async writeManifest(
    dir: string,
    segment: ThumbnailSegment,
    frames: ThumbnailFrame[],
    bytes: number,
    complete: boolean,
  ): Promise<void> {
    const manifest: ThumbnailManifest = {
      version: 1,
      channel: segment.channel,
      segmentStart: segment.segmentStart,
      segmentEnd: segment.segmentEnd,
      intervalSeconds: THUMBNAIL_INTERVAL_SECONDS,
      complete,
      bytes,
      updatedAt: new Date(this.now()).toISOString(),
      frames,
    };
    const path = join(dir, 'manifest.json');
    // Windows can hold the manifest briefly (indexer, antivirus), so a rename
    // that would otherwise throw EPERM is retried instead of losing the pass.
    for (let attempt = 0; ; attempt += 1) {
      await writeFile(`${path}.tmp`, JSON.stringify(manifest));
      try {
        await rename(`${path}.tmp`, path);
        return;
      } catch (error) {
        if (attempt >= 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
      }
    }
  }

  private async readManifest(segment: ThumbnailSegment): Promise<ThumbnailManifest | null> {
    try {
      const raw = await readFile(join(this.segmentDir(segment), 'manifest.json'), 'utf8');
      const parsed = JSON.parse(raw) as ThumbnailManifest;
      return parsed.version === 1 && Array.isArray(parsed.frames) ? parsed : null;
    } catch {
      return null;
    }
  }

  private segmentDir(segment: ThumbnailSegment): string {
    return join(this.dir, String(segment.channel), String(Date.parse(segment.segmentStart)));
  }

  private async listSegments(): Promise<{
    valid: Array<{
      key: string;
      path: string;
      bytes: number;
      segmentStart: string;
      segmentEnd: string;
    }>;
    invalid: string[];
  }> {
    const valid: Array<{
      key: string;
      path: string;
      bytes: number;
      segmentStart: string;
      segmentEnd: string;
    }> = [];
    const invalid: string[] = [];
    let channels: string[];
    try {
      channels = await readdir(this.dir);
    } catch {
      return { valid, invalid };
    }
    for (const channel of channels) {
      const channelDir = join(this.dir, channel);
      let segments: string[];
      try {
        segments = await readdir(channelDir);
      } catch {
        continue;
      }
      for (const segmentStart of segments) {
        const path = join(channelDir, segmentStart);
        try {
          const info = await stat(path);
          if (!info.isDirectory()) {
            invalid.push(path);
            continue;
          }
          const manifest = JSON.parse(
            await readFile(join(path, 'manifest.json'), 'utf8'),
          ) as ThumbnailManifest;
          if (manifest.version !== 1 || !Array.isArray(manifest.frames)) {
            invalid.push(path);
            continue;
          }
          valid.push({
            key: `${channel}/${segmentStart}`,
            path,
            bytes: Number.isFinite(manifest.bytes) ? manifest.bytes : info.size,
            segmentStart: manifest.segmentStart,
            segmentEnd: manifest.segmentEnd,
          });
        } catch {
          // No readable manifest: crash residue that can never be served.
          invalid.push(path);
        }
      }
    }
    return {
      valid: valid.sort(
        (left, right) => Number(left.key.split('/')[1]) - Number(right.key.split('/')[1]),
      ),
      invalid,
    };
  }
}

/** Narrow type used by routes/tests; keeps the child-process detail private. */
export interface Thumbnails {
  index(segment: ThumbnailSegment): Promise<ThumbnailPassResult>;
  progress(segment: ThumbnailSegment): Promise<ThumbnailProgress>;
  queue(): Promise<ThumbnailQueueSnapshot>;
  nearest(segment: ThumbnailSegment, atMs: number): Promise<ThumbnailHit | null>;
  cancel(): Promise<void>;
  prune(deviceNowMs?: number | null): Promise<void>;
  reconcile(): Promise<void>;
  stats(): Promise<{ segments: number; bytes: number }>;
}

export function keyFor(segment: ThumbnailSegment): string {
  return `${segment.channel}/${Date.parse(segment.segmentStart)}`;
}

function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Frames a segment yields at the preview interval. */
function expectedFramesFor(segment: ThumbnailSegment): number {
  return Math.max(
    1,
    Math.ceil(
      (Date.parse(segment.segmentEnd) - Date.parse(segment.segmentStart)) /
        (THUMBNAIL_INTERVAL_SECONDS * 1_000),
    ),
  );
}

function seconds(ms: number): string {
  const value = Math.max(1, Math.round(ms / 1_000));
  return `${value}s`;
}

/**
 * Decide whether the slot looks stuck. The page shows this verdict instead of
 * making the operator compare timestamps, so "stuck" has a named cause.
 */
/** Race a promise against a timeout; resolves true only if it settled first. */
async function waitFor(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  const result = await Promise.race([promise.then(() => true as const), timeout]);
  if (timer !== undefined) clearTimeout(timer);
  return result;
}

function diagnose(input: {
  active: ThumbnailActivePass | null;
  catchingUp?: boolean;
}): ThumbnailDiagnosis {
  const { active } = input;
  if (!active) return { stalled: false, reason: null, detail: null };
  if (active.opening && active.elapsedMs >= OPEN_STALL_MS) {
    return {
      stalled: true,
      reason: 'opening',
      detail: `The device has not answered the preview stream request for ${seconds(active.elapsedMs)}.`,
    };
  }
  if (!active.opening) {
    const silent = active.noDataForMs ?? active.elapsedMs;
    if (silent >= DATA_STALL_MS) {
      return {
        stalled: true,
        reason: 'silent',
        detail: `No preview data for ${seconds(silent)}; the device stream looks stopped.`,
      };
    }
    const sinceFrame = active.sinceLastFrameMs ?? active.elapsedMs;
    if (
      !input.catchingUp &&
      active.bytesRead > 0 &&
      active.frames < active.expectedFrames &&
      sinceFrame >= FRAME_STALL_MS
    ) {
      return {
        stalled: true,
        reason: 'no-frames',
        detail: `Bytes are arriving but no frame has been written for ${seconds(sinceFrame)}.`,
      };
    }
  }
  return { stalled: false, reason: null, detail: null };
}

function progressOf(manifest: ThumbnailManifest | null, state: ThumbnailState): ThumbnailProgress {
  return {
    state,
    frames: manifest?.frames ?? [],
    complete: Boolean(manifest?.complete),
    manifestEnd: manifest?.segmentEnd ?? null,
  };
}

function timeOf(ptsSeconds: number, segment: ThumbnailSegment): number {
  if (!Number.isFinite(ptsSeconds)) return fallbackTime([], segment, 0);
  return Date.parse(segment.segmentStart) + Math.round(ptsSeconds * 1_000);
}

/** Approximate the next slot when a PTS line is missing. */
function fallbackTime(
  frames: ThumbnailFrame[],
  segment: ThumbnailSegment,
  _startedAt: number,
): number {
  const start = Date.parse(segment.segmentStart);
  const last =
    frames.length > 0 ? Date.parse(frames.at(-1)!.at) : start - THUMBNAIL_INTERVAL_SECONDS * 1_000;
  return Math.min(
    Date.parse(segment.segmentEnd) - 1_000,
    Math.max(start, last + THUMBNAIL_INTERVAL_SECONDS * 1_000),
  );
}

const SOI = Buffer.from([0xff, 0xd8]);

type JpegSplit = { kind: 'frame'; jpeg: Buffer; rest: Buffer } | { kind: 'skip'; rest: Buffer };

/** Split the first complete JPEG off the buffer, skipping leading noise. */
function splitJpeg(buffer: Buffer): JpegSplit | null {
  if (buffer.length < 2) return null;
  const soi = buffer.indexOf(SOI);
  if (soi < 0) {
    // Keep a trailing 0xff in case the next chunk completes the marker.
    return { kind: 'skip', rest: buffer.subarray(-1) };
  }
  if (soi > 0) return { kind: 'skip', rest: buffer.subarray(soi) };
  for (let index = 2; index < buffer.length - 1; index += 1) {
    if (buffer[index] === 0xff && buffer[index + 1] === 0xd9) {
      return {
        kind: 'frame',
        jpeg: buffer.subarray(0, index + 2),
        rest: buffer.subarray(index + 2),
      };
    }
  }
  return null;
}
