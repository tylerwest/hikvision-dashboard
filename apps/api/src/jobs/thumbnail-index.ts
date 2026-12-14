import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import type { AppConfig } from '../config.js';
import { ENDPOINTS } from '../isapi/endpoints.js';
import { devicePlaybackUriFor, redactRtsp } from '../lib/playback.js';
import { pacedReadable, segmentDownloadBody, type SegmentDownloadClient } from './download.js';

/** Seconds between preview frames. One frame per 10 s keeps a segment small. */
const THUMBNAIL_INTERVAL_SECONDS = 10;
/** Width of the preview JPEG; the timeline card never needs more. */
const THUMBNAIL_WIDTH = 192;
/** Reject a frame further than this many intervals from the requested time. */
const NEAREST_TOLERANCE = 1.5;
/** A download request that takes this long to return has stalled. */
const OPEN_STALL_MS = 20_000;
/** No download bytes for this long means the device stopped sending. */
const DATA_STALL_MS = 25_000;
/** Bytes are arriving but no frame is stored for this long. */
const FRAME_STALL_MS = 45_000;
/** Ignore age pruning if the device clock is this far from the newest manifest. */
const CLOCK_TRUST_MS = 30 * 86_400_000;
/**
 * A clean download can still stop early when the device closes the body above
 * a short recording. Allow a small tail difference; a missing chunk of minutes
 * is many megabytes and must not become a cache file.
 */
const CACHE_SIZE_TOLERANCE_BYTES = 1024 * 1024;

export interface ThumbnailSegment {
  channel: number;
  /** Start of the recorded segment the frame belongs to. */
  segmentStart: string;
  /** End of the segment; the download is read up to here. */
  segmentEnd: string;
  /** Device playback URI from the search result. */
  playbackUri?: string;
  /** Search-result size in bytes; used for the cache/generation progress. */
  size?: number | null;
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
  /** True when the segment's recording is corrupt (demux went invalid mid-file). */
  corrupt?: boolean;
  bytes: number;
  updatedAt: string;
  frames: ThumbnailFrame[];
}

export type ThumbnailState = 'missing' | 'indexing' | 'partial' | 'complete' | 'error' | 'corrupt';

export interface ThumbnailProgress {
  state: ThumbnailState;
  frames: ThumbnailFrame[];
  complete: boolean;
  corrupt: boolean;
  /** Bytes of the full-segment playback cache on disk; 0 when absent. */
  cachedBytes: number;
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

/** How the last pass ended, kept so a stuck pass has a visible cause. */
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
  /** True until the device answers the segment download request. */
  opening: boolean;
  /** True when the stored manifest covers the whole segment. */
  complete: boolean;
  /** Bytes already stored for this segment on disk. */
  manifestBytes: number;
  startedAt: string;
  elapsedMs: number;
  /** Bytes received from the segment download for this pass. */
  bytesRead: number;
  /** Search-result size of the segment, when known. */
  expectedBytes: number | null;
  /** Bytes of the full-segment playback cache written by this pass. */
  cachedBytes: number;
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

export interface ThumbnailCoverageSegment {
  segmentStart: string;
  segmentEnd: string;
  state: ThumbnailState;
  frames: number;
  /** First and last stored preview frame times, when any exist. */
  thumbnailStart: string | null;
  thumbnailEnd: string | null;
  /** Bytes of the full-segment playback cache on disk; 0 when not cached. */
  cachedBytes: number;
}

export interface ThumbnailCoverageActive {
  channel: number;
  segmentStart: string;
  segmentEnd: string;
  /** Download bytes received and written into the playback cache so far. */
  bytesRead: number;
  expectedBytes: number | null;
  cachedBytes: number;
}

/** Timeline overlay data: generated previews, cached segments, active pass. */
export interface ThumbnailCoverage {
  intervalSeconds: number;
  active: ThumbnailCoverageActive | null;
  segments: ThumbnailCoverageSegment[];
}

export interface ThumbnailLogger {
  warn: (fields: object | string, message?: string) => void;
  debug: (fields: object | string, message?: string) => void;
}

export interface ThumbnailIndexOptions {
  config: AppConfig;
  /** Downloads the segment over `ContentMgmt/download` (IMKH container). */
  client: SegmentDownloadClient;
  ffmpegPath: string;
  dir: string;
  /** Bytes kept under `dir`; 0 disables the cap (tests). */
  cacheBytes?: number;
  /** Days of previews kept, when a device clock is available. */
  retentionDays?: number | (() => number);
  /**
   * Background download cap in bytes per second, read once at the start
   * of each pass. Undefined or non-positive means unpaced, as before.
   */
  downloadBytesPerSecond?: () => number;
  logger?: ThumbnailLogger;
  /** True while a recorded-playback stream is open. */
  isDeviceBusy?: () => boolean;
  /** Test seam; defaults to `child_process.spawn`. */
  spawnImpl?: typeof spawn;
  /** How long `cancel()` waits for ffmpeg to exit at each kill stage. Test seam. */
  cancelExitTimeoutMs?: number;
  /** Delay awaited at the start of each queued frame write. Test seam; defaults to 0. */
  frameWriteDelayMs?: number;
  /** End a pass whose download goes silent-but-open for this long. Test seam. */
  stallWatchdogMs?: number;
  now?: () => number;
}

/**
 * Builds one small JPEG per 10 s for a finalized recorded segment by
 * downloading the segment (`ContentMgmt/download`, IMKH) and piping it into
 * ffmpeg stdin. The scheduler is the only caller: previews are never
 * generated from a hover, selection, or playback request. The download
 * always starts at the segment start, so frame PTS map back to segment time
 * by adding the segment start.
 */
export class ThumbnailIndexService {
  private readonly config: AppConfig;
  private readonly client: SegmentDownloadClient;
  private readonly ffmpegPath: string;
  private readonly dir: string;
  private readonly cacheBytes: number;
  private readonly retentionDaysOf: () => number;
  private readonly downloadBytesPerSecond: (() => number) | undefined;
  private readonly logger: ThumbnailIndexOptions['logger'];
  private readonly isDeviceBusy: () => boolean;
  private readonly spawnImpl: typeof spawn;
  private readonly cancelExitTimeoutMs: number;
  private readonly frameWriteDelayMs: number;
  private readonly stallWatchdogMs: number;
  private readonly now: () => number;
  private activeKey: string | null = null;
  /** Generation token of the active pass; a superseded pass must not touch it. */
  private activeGeneration: number | null = null;
  /**
   * Generation of the most recently started pass. Never cleared, so a dying
   * pass can tell "superseded by a successor that already finished" from
   * "cancelled with no successor", which the nullable `activeGeneration`
   * cannot: both look like `null` once the successor's pass ends.
   */
  private lastStartedGeneration: number | null = null;
  /** Aborts the active pass's pre-spawn download request, when one is open. */
  private activeOpenController: AbortController | null = null;
  /** Shared in-flight `cancel()`; concurrent calls await the same promise. */
  private cancelInFlight: Promise<void> | null = null;
  /** Tail of the active pass's frame/manifest write chain; `cancel()` awaits it. */
  private activeWriteQueue: Promise<void> | null = null;
  private activeSegment: ThumbnailSegment | null = null;
  private activeChild: ReturnType<typeof spawn> | null = null;
  private activeStream: Readable | null = null;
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
  /** How the previous pass ended, so a stuck pass has a visible cause. */
  private lastPass: ThumbnailLastPass | null = null;
  /** Bumped by `cancel()` so a pass that ends late is discarded. */
  private generation = 0;
  private cancelled = false;
  /** Resolves when the active ffmpeg process has actually exited. */
  private activeClosed: Promise<void> | null = null;

  constructor(options: ThumbnailIndexOptions) {
    this.config = options.config;
    this.client = options.client;
    this.ffmpegPath = options.ffmpegPath;
    this.dir = options.dir;
    this.cacheBytes = options.cacheBytes ?? 0;
    const retention = options.retentionDays ?? 5;
    this.retentionDaysOf = typeof retention === 'function' ? retention : () => retention;
    this.downloadBytesPerSecond = options.downloadBytesPerSecond;
    this.logger = options.logger;
    this.isDeviceBusy = options.isDeviceBusy ?? (() => false);
    this.spawnImpl = options.spawnImpl ?? spawn;
    // SIGTERM first with a generous grace so ffmpeg exits cleanly; only
    // escalate to SIGKILL if it truly will not exit.
    this.cancelExitTimeoutMs = options.cancelExitTimeoutMs ?? 5_000;
    this.frameWriteDelayMs = options.frameWriteDelayMs ?? 0;
    // Deliberately far above the 25 s diagnosis threshold so a backpressure
    // pause on a healthy download never trips the watchdog.
    this.stallWatchdogMs = options.stallWatchdogMs ?? 90_000;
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
    if (
      manifest?.complete &&
      manifest.corrupt !== true &&
      Date.parse(manifest.segmentEnd) === Date.parse(segment.segmentEnd)
    ) {
      // A complete manifest still needs its playback cache; a missing or
      // short cache (older build, evicted file, discarded truncation) is
      // backfilled by re-downloading the segment instead of trusting previews.
      const cachedBytes = await this.validCachedFileBytes(segment);
      if (cachedBytes > 0) {
        return {
          outcome: 'complete',
          frames: manifest.frames.length,
          complete: true,
          reason: null,
        };
      }
    }

    this.activeKey = keyFor(segment);
    this.activeGeneration = generation;
    this.lastStartedGeneration = generation;
    this.activeSegment = segment;
    this.cancelled = false;
    this.startActivity();
    this.activeResumeFrames = manifest?.frames.length ?? 0;
    this.activeOpening = true;
    // A newer pass for the same segment (after a cancel) owns the shared
    // tracking fields; this pass must not record over or clear them. The
    // watermark is never cleared, unlike `activeGeneration`.
    const isSuperseded = (): boolean => this.lastStartedGeneration !== generation;

    try {
      const result = await this.consumeStream(segment, generation);
      if (this.cancelled || this.generation !== generation) {
        if (!isSuperseded()) this.recordPass(segment, 'cancelled', null);
        return {
          outcome: 'cancelled',
          frames: result.frames,
          complete: false,
          reason: null,
        };
      }
      const outcome: ThumbnailPassOutcome = result.complete ? 'complete' : 'partial';
      if (!isSuperseded()) this.recordPass(segment, outcome, null);
      return { outcome, frames: result.frames, complete: result.complete, reason: null };
    } catch (error) {
      const message = redactRtsp(error instanceof Error ? error.message : String(error));
      if (isSuperseded()) {
        return { outcome: 'cancelled', frames: 0, complete: false, reason: null };
      }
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
      const superseded = isSuperseded();
      if (this.activeGeneration === generation) this.clearActive();
      if (!superseded) this.resetActivity();
      // No previews may outlive their playback cache. A cancelled, failed, or
      // short pass removes the whole segment directory, so a later scan never
      // finds frames without a cached copy; the scheduler re-indexes it later.
      // When a newer pass for this same segment is already running, that pass
      // owns the directory and enforces the invariant when it finishes.
      const newerPassRunning =
        this.activeKey === keyFor(segment) && this.activeGeneration !== generation;
      if (!newerPassRunning && (await this.validCachedFileBytes(segment)) <= 0) {
        await rm(this.segmentDir(segment), { recursive: true, force: true }).catch(() => undefined);
      }
      void this.prune();
    }
  }

  async progress(segment: ThumbnailSegment): Promise<ThumbnailProgress> {
    const manifest = await this.readManifest(segment);
    const cachedBytes = await this.validCachedFileBytes(segment);
    const active = this.activeKey === keyFor(segment);
    if (active) return progressOf(manifest, 'indexing', cachedBytes);
    return progressOf(
      manifest,
      manifest?.complete ? 'complete' : manifest ? 'partial' : 'missing',
      cachedBytes,
    );
  }

  /**
   * True when this segment's stored manifest marks it corrupt. Accepts either
   * a `ThumbnailSegment` or the `{ channel, start }` shape recording search
   * uses; only the channel and segment start identify the manifest.
   */
  async isCorruptSegment(
    segment: { channel: number; start: string } | ThumbnailSegment,
  ): Promise<boolean> {
    const normalized: ThumbnailSegment =
      'segmentStart' in segment
        ? segment
        : {
            channel: segment.channel,
            segmentStart: segment.start,
            segmentEnd: segment.start,
          };
    return (await this.progress(normalized)).corrupt;
  }

  /** Segment count and stored bytes for the Scheduled tasks page. */
  async stats(): Promise<{ segments: number; bytes: number; cachedBytes: number }> {
    const { valid } = await this.listSegments();
    return {
      segments: valid.length,
      bytes: valid.reduce((sum, item) => sum + item.bytes, 0),
      cachedBytes: valid.reduce((sum, item) => sum + item.cachedBytes, 0),
    };
  }

  /**
   * Full-segment playback cache file for a recording, when a thumbnail pass
   * finished downloading that segment. The file lives in the segment
   * directory, so it expires with the previews under the same retention.
   */
  async cachedFile(
    segment: { channel: number; segmentStart: string },
    options: { expectedBytes?: number | null } = {},
  ): Promise<string | null> {
    const normalized: ThumbnailSegment = {
      channel: segment.channel,
      segmentStart: segment.segmentStart,
      segmentEnd: segment.segmentStart,
    };
    const bytes = await this.cachedFileBytes(normalized);
    if (bytes <= 0) return null;
    const expected = options.expectedBytes ?? null;
    if (expected !== null && !cacheCoversExpected(bytes, expected)) {
      // The device can end a download cleanly before the advertised segment
      // size. Such a file has no media near the requested seek and would serve
      // an empty MP4, so drop the directory with it: the manifest's frames must
      // never outlive the cached copy. The scheduler re-indexes the segment.
      this.logger?.warn(
        {
          channel: normalized.channel,
          start: normalized.segmentStart,
          bytes,
          expectedBytes: expected,
        },
        'discarding truncated segment cache',
      );
      await rm(this.segmentDir(normalized), { recursive: true, force: true }).catch(
        () => undefined,
      );
      return null;
    }
    return this.cachePath(normalized);
  }

  /**
   * Preview, cache and active-pass state for a channel window, used to draw
   * cached segments and the generator's position on the playback timeline.
   */
  async coverage(channel: number, startMs: number, endMs: number): Promise<ThumbnailCoverage> {
    const segments: ThumbnailCoverageSegment[] = [];
    let names: string[];
    try {
      names = await readdir(join(this.dir, String(channel)));
    } catch {
      names = [];
    }
    for (const name of names) {
      const keyMs = Number(name);
      if (!Number.isFinite(keyMs) || keyMs < startMs || keyMs > endMs) continue;
      const segment: ThumbnailSegment = {
        channel,
        segmentStart: new Date(keyMs).toISOString(),
        segmentEnd: new Date(keyMs).toISOString(),
      };
      const manifest = await this.readManifest(segment);
      if (!manifest) continue;
      const cachedBytes = await this.validCachedFileBytes(segment);
      const isActive = this.activeKey === keyFor(segment);
      const state: ThumbnailState = isActive
        ? 'indexing'
        : manifest.corrupt
          ? 'corrupt'
          : manifest.complete && cachedBytes > 0
            ? 'complete'
            : manifest.frames.length > 0
              ? 'partial'
              : 'missing';
      segments.push({
        segmentStart: manifest.segmentStart,
        segmentEnd: manifest.segmentEnd,
        state,
        frames: manifest.frames.length,
        thumbnailStart: manifest.frames[0]?.at ?? null,
        thumbnailEnd: manifest.frames[manifest.frames.length - 1]?.at ?? null,
        cachedBytes,
      });
    }
    segments.sort((left, right) => Date.parse(left.segmentStart) - Date.parse(right.segmentStart));
    const activeSegment = this.activeSegment;
    const active =
      activeSegment && activeSegment.channel === channel
        ? {
            channel: activeSegment.channel,
            segmentStart: activeSegment.segmentStart,
            segmentEnd: activeSegment.segmentEnd,
            bytesRead: this.activeBytesRead,
            expectedBytes: activeSegment.size ?? null,
            cachedBytes: await this.cachedFileBytes(activeSegment),
          }
        : null;
    return { intervalSeconds: THUMBNAIL_INTERVAL_SECONDS, active, segments };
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
    const cachedBytes = segment ? await this.cachedFileBytes(segment) : 0;
    const active = segment
      ? {
          channel: segment.channel,
          segmentStart: segment.segmentStart,
          segmentEnd: segment.segmentEnd,
          // Frames from this pass stay in a pending manifest until the cache
          // is published, so include the in-memory count for live progress.
          frames: Math.max(
            manifest?.frames.length ?? 0,
            this.activeResumeFrames + this.activeFramesWritten,
          ),
          expectedFrames,
          opening: this.activeOpening,
          complete: Boolean(manifest?.complete),
          manifestBytes: manifest?.bytes ?? 0,
          startedAt: isoOrNull(startedMs) ?? segment.segmentStart,
          elapsedMs,
          bytesRead: this.activeBytesRead,
          expectedBytes: segment.size ?? null,
          cachedBytes,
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
    // A frame is only served alongside the cached segment it came from; a
    // preview that has outlived its cache would misrepresent what is playable.
    if ((await this.validCachedFileBytes(segment)) <= 0) return null;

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
   * Stop the active pass when playback or an export needs the device.
   * Destroys the download stream, ends ffmpeg stdin, and resolves once the
   * ffmpeg process has exited (SIGTERM, then SIGKILL after a bounded wait),
   * so no orphan process keeps burning CPU. A download that resolves after
   * the cancel is discarded via the generation check in `consumeStream`.
   * The partial manifest stays on disk and the scheduler retries it later.
   */
  cancel(): Promise<void> {
    if (this.cancelInFlight) return this.cancelInFlight;
    const run = this.cancelOnce();
    this.cancelInFlight = run;
    const clear = () => {
      if (this.cancelInFlight === run) this.cancelInFlight = null;
    };
    void run.then(clear, clear);
    return run;
  }

  private async cancelOnce(): Promise<void> {
    const child = this.activeChild;
    const closed = this.activeClosed;
    const stream = this.activeStream;
    const writeQueue = this.activeWriteQueue;
    const openController = this.activeOpenController;
    this.generation += 1;
    this.cancelled = true;
    // Free a download that has not answered yet instead of only discarding
    // its late response.
    openController?.abort();
    stream?.destroy();
    this.clearActive();
    // Let queued frame/manifest writes land (bounded) so a pass restarted
    // right after this cancel never races the previous pass's writes.
    if (writeQueue) await waitFor(writeQueue, this.cancelExitTimeoutMs);
    if (!child || !closed) return;
    child.stdin?.end();
    child.kill();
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
    this.activeGeneration = null;
    this.activeSegment = null;
    this.activeChild = null;
    this.activeStream = null;
    this.activeClosed = null;
    this.activeWriteQueue = null;
    this.activeOpenController = null;
  }

  /** Start counting a new pass: wall clock, bytes, and frame writes. */
  private startActivity(): void {
    this.activeStartedAtMs = this.now();
    this.activeWriteQueue = null;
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
   * Drop segment directories older than `retentionDays` using the device
   * clock, then apply the byte cap to whatever remains. Age and size evict
   * previews and the playback cache together, so a retained segment never has
   * thumbnails without its full cache. The retention window is the primary
   * bound: a trusted clock protects every segment inside it from the byte cap,
   * so the cap can never make the window shorter than the operator chose.
   * Age deletion needs the device clock, so a bad NVR clock never age-wipes the
   * cache. A pass-end prune falls back to the server clock for the window
   * guard, so a just-finished segment is not evicted before the next poll.
   */
  async prune(deviceNowMs?: number | null): Promise<void> {
    const { valid: items } = await this.listSegments();

    const retentionDays = this.retentionDaysOf();
    // A pass-end prune has no device clock. Fall back to the server clock so
    // the retention window still protects freshly finished segments from the
    // byte cap; a genuinely bad device clock still fails the trust check below.
    const clockNowMs = deviceNowMs ?? this.now();
    let windowCutoff: number | null = null;
    if (retentionDays > 0 && Number.isFinite(clockNowMs)) {
      const newestEnd = items.reduce(
        (latest, item) => Math.max(latest, Date.parse(item.segmentEnd)),
        -Infinity,
      );
      if (Number.isFinite(newestEnd) && Math.abs(clockNowMs - newestEnd) <= CLOCK_TRUST_MS) {
        windowCutoff = clockNowMs - retentionDays * 86_400_000;
        // Age deletion needs the device clock; the server clock alone is not
        // evidence that the recordings' timestamps are trustworthy.
        if (deviceNowMs != null && Number.isFinite(deviceNowMs)) {
          for (const item of items) {
            if (Date.parse(item.segmentEnd) < windowCutoff && item.key !== this.activeKey) {
              await rm(item.path, { recursive: true, force: true }).catch(() => undefined);
            }
          }
        }
      }
    }

    if (this.cacheBytes <= 0) return;
    const { valid } = await this.listSegments();
    // Never evict a segment inside the trusted retention window to satisfy the
    // cap. Cached segments are roughly 1 GiB per 40 minutes per channel, so a
    // day-long window is tens of GiB; a smaller configured cap must not erode
    // the window the operator asked for.
    let windowBytes = 0;
    if (windowCutoff !== null) {
      windowBytes = valid.reduce(
        (sum, item) =>
          Date.parse(item.segmentEnd) >= windowCutoff! ? sum + item.bytes + item.cachedBytes : sum,
        0,
      );
    }
    const capFloor = Math.max(this.cacheBytes, windowBytes);
    let total = valid.reduce((sum, item) => sum + item.bytes + item.cachedBytes, 0);
    for (const item of valid) {
      if (total <= capFloor) return;
      if (item.key === this.activeKey) continue;
      if (windowCutoff !== null && Date.parse(item.segmentEnd) >= windowCutoff) continue;
      await rm(item.path, { recursive: true, force: true }).catch(() => undefined);
      total -= item.bytes + item.cachedBytes;
    }
  }

  /**
   * Drop crash residue and enforce the preview/cache invariant at start-up:
   * a directory with frames but no playback cache can never be served as a
   * valid preview set, so it is removed and re-indexed from scratch. A hard
   * stop mid-pass leaves the cache temp file behind beside a valid manifest;
   * it is never served, so drop it on boot.
   */
  async reconcile(): Promise<void> {
    const { invalid, valid } = await this.listSegments();
    for (const path of invalid) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
    for (const item of valid) {
      await unlink(join(item.path, 'segment.imkh.tmp')).catch(() => undefined);
      await unlink(join(item.path, 'manifest.json.tmp')).catch(() => undefined);
      if (item.frames > 0 && item.cachedBytes <= 0) {
        await rm(item.path, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  private async consumeStream(
    segment: ThumbnailSegment,
    // Token captured by `index()` before its manifest read: a cancel landing
    // while `postBinary` is in flight bumps the generation, and the late
    // response is discarded even if a new pass for this segment has started.
    passGeneration: number,
  ): Promise<{ frames: number; complete: boolean }> {
    // Read once per pass: a policy change applies from the next pass, and
    // the pacing rate cannot drift mid-download.
    const downloadRate = this.downloadBytesPerSecond?.() ?? 0;
    const dir = this.segmentDir(segment);
    await mkdir(dir, { recursive: true });
    const existing = await this.readManifest(segment);
    if (this.generation !== passGeneration || this.activeKey !== keyFor(segment)) {
      // Nothing was written by this pass, so its effective completeness is
      // false even when the manifest it read was complete.
      return { frames: existing?.frames.length ?? 0, complete: false };
    }

    const playbackUri = devicePlaybackUriFor(this.config, {
      channel: segment.channel,
      start: segment.segmentStart,
      end: segment.segmentEnd,
      segmentStart: segment.segmentStart,
      ...(segment.playbackUri ? { playbackUri: segment.playbackUri } : {}),
    });
    let stream: Readable;
    // Binary requests carry no timeout, so a download that never answers
    // would hold the one-pass slot forever. Race the request against the
    // stall watchdog and abort it on expiry; `cancel()` aborts the same
    // controller, freeing the HTTP request immediately.
    const openController = new AbortController();
    if (this.lastStartedGeneration === passGeneration) {
      this.activeOpenController = openController;
    }
    let openTimedOut = false;
    let openTimer: ReturnType<typeof setTimeout> | undefined;
    let postPromise: ReturnType<SegmentDownloadClient['postBinary']> | undefined;
    try {
      postPromise = this.client.postBinary(
        ENDPOINTS.recordDownload,
        segmentDownloadBody(playbackUri),
        openController.signal,
      );
      const openTimeout = new Promise<never>((_resolve, reject) => {
        openTimer = setTimeout(() => {
          openTimedOut = true;
          openController.abort();
          reject(new Error('download opening timed out'));
        }, this.stallWatchdogMs);
      });
      const response = await Promise.race([postPromise, openTimeout]);
      stream = response.stream;
    } catch (error) {
      if (openTimedOut && postPromise) {
        // A client that ignores the signal may still answer late.
        void postPromise.then(
          (late) => {
            late.stream.destroy();
          },
          () => undefined,
        );
      }
      if (this.activeOpenController === openController) this.activeOpenController = null;
      if (this.generation === passGeneration) this.activeOpening = false;
      // Same shape as a stream that produced nothing, so the caller reports
      // the pass as no-frames instead of a distinct download failure.
      const detail = openTimedOut
        ? 'download opening timed out'
        : redactRtsp(error instanceof Error ? error.message : String(error));
      throw new Error(`thumbnail pass produced no frames: ${detail}`, { cause: error });
    } finally {
      if (openTimer !== undefined) clearTimeout(openTimer);
    }
    // The request answered; its signal must never abort the body stream now.
    if (this.activeOpenController === openController) this.activeOpenController = null;
    if (
      this.generation !== passGeneration ||
      this.cancelled ||
      this.activeKey !== keyFor(segment)
    ) {
      stream.destroy();
      return { frames: existing?.frames.length ?? 0, complete: false };
    }
    // Headers arrived, so the pass is no longer opening — regardless of
    // when the first paced byte is delivered.
    this.activeOpening = false;
    // Bytes-read/last-data tracking follows what is delivered to ffmpeg:
    // paced bytes count in `onChunk` at yield time, unpaced bytes count
    // on the raw stream below. Counting both would double-count.
    let lastDataAtMs = this.now();
    const countDownloadBytes = (bytes: number) => {
      if (this.generation !== passGeneration || this.activeKey !== keyFor(segment)) return;
      this.activeBytesRead += bytes;
      this.activeLastDataAtMs = this.now();
      lastDataAtMs = this.activeLastDataAtMs;
    };
    // First bytes of the delivered download, kept for the IMKH check at pass
    // end. The paced path's `onChunk` reports lengths only, so the prefix is
    // captured from a tap on the pipe into ffmpeg below, which sees the same
    // delivered bytes in both paths.
    let firstBytes: Buffer = Buffer.alloc(0);
    const capturePrefix = (chunk: Buffer) => {
      if (firstBytes.length >= 4) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      firstBytes = Buffer.concat([firstBytes, buffer.subarray(0, 4 - firstBytes.length)]);
    };
    const cacheFile = this.cachePath(segment);
    const cacheTmp = `${cacheFile}.tmp`;
    const expectedBytes = expectedBytesFor(segment);
    const cachedBytesAtStart = await this.cachedFileBytes(segment);
    const hasCache =
      cachedBytesAtStart > 0 && cacheCoversExpected(cachedBytesAtStart, expectedBytes);
    if (cachedBytesAtStart > 0 && !hasCache) {
      // A short leftover is not a usable cache; discard it before rewriting.
      await unlink(cacheFile).catch(() => undefined);
    }
    let cacheAvailable = hasCache;
    let cacheSink: ReturnType<typeof createWriteStream> | null = null;
    let cacheError: Error | null = null;
    let cacheWritten = 0;
    let inputCompleted = false;
    if (!hasCache) {
      await unlink(cacheTmp).catch(() => undefined);
      cacheSink = createWriteStream(cacheTmp);
      cacheSink.on('error', (error) => {
        cacheError = error instanceof Error ? error : new Error(String(error));
      });
    }
    const prefixTap = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        capturePrefix(chunk);
        if (cacheSink && !cacheSink.destroyed && !cacheError) {
          cacheWritten += chunk.length;
          cacheSink.write(chunk);
        }
        callback(null, chunk);
      },
    });
    prefixTap.on('error', () => undefined);
    const paced = Number.isFinite(downloadRate) && downloadRate > 0;
    if (paced) {
      stream = pacedReadable(stream, downloadRate, { onChunk: countDownloadBytes });
    }
    this.activeStream = stream;

    let child: ReturnType<typeof spawn>;
    try {
      child = this.spawnImpl(
        this.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'info',
          '-f',
          'mpeg',
          '-skip_frame',
          'nokey',
          '-an',
          '-i',
          'pipe:0',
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
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
    } catch (error) {
      stream.destroy();
      throw error;
    }
    this.activeChild = child;

    let resolveClosed!: () => void;
    this.activeClosed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    let jpegBuffer: Buffer = Buffer.alloc(0);
    let stderr = '';
    let stderrLine = '';
    let demuxInvalidSeen = false;
    const spawnFailure: { error: Error | null } = { error: null };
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
        .then(async () => {
          if (this.frameWriteDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.frameWriteDelayMs));
          }
          // A restarted pass owns the segment now; its frames list replaces
          // this one, so a queued write from this pass must not clobber it.
          // The watermark (not the nullable active generation) decides
          // supervision, including after that successor has finished.
          if (this.lastStartedGeneration !== passGeneration) return;
          await writeFile(file, jpg);
          if (this.lastStartedGeneration !== passGeneration) return;
          await this.writeManifest(
            dir,
            segment,
            frames,
            totalBytes,
            false,
            existing?.corrupt === true,
            () => this.lastStartedGeneration === passGeneration,
            // Frames stay in a pending manifest until the pass publishes the
            // playback cache, so no readable preview set ever exists without
            // its cached segment.
            false,
          );
        })
        .catch((error) => {
          this.logger?.warn({
            reason: error instanceof Error ? error.message : String(error),
            channel: segment.channel,
          });
        });
      this.activeWriteQueue = writeQueue;
    };

    const writeFrame = (jpg: Buffer, atMs: number) => {
      if (this.generation !== passGeneration || this.activeKey !== keyFor(segment)) return;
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
      jpegBuffer = Buffer.concat([jpegBuffer, chunk]);
      drainFrames(false);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (
        !demuxInvalidSeen &&
        /Invalid data found when processing input|Error during demuxing/.test(chunk)
      ) {
        demuxInvalidSeen = true;
      }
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

    let exitCode: number | null = null;
    const finished = new Promise<void>((resolve) => {
      const done = () => {
        resolve();
        resolveClosed();
      };
      child.on('close', (code) => {
        exitCode = typeof code === 'number' ? code : null;
        done();
      });
      child.on('error', () => {
        exitCode = null;
        done();
      });
    });

    // Bytes-read/last-data tracking follows the download, not ffmpeg's
    // frame output, so the stall diagnosis measures device silence. In
    // the paced path that counting already happened in `onChunk`.
    const downloadFailure: { error: Error | null } = { error: null };
    if (!paced) {
      stream.on('data', (chunk: Buffer) => countDownloadBytes(chunk.length));
    }
    stream.on('error', (error: Error) => {
      downloadFailure.error = error;
    });
    if (child.stdin) {
      child.stdin.on('error', () => undefined);
      // `endInput` owns ending stdin: a destroyed download emits `close`
      // without `end`, which `pipe` would never forward as an end anyway.
      // The tap only observes the first delivered bytes for the IMKH check.
      stream.pipe(prefixTap);
      prefixTap.pipe(child.stdin, { end: false });
    }
    // A destroyed download emits `close` without `end`, which never reaches
    // `pipe`. Without this, ffmpeg waits on stdin forever.
    let inputEnded = false;
    const endInput = () => {
      if (inputEnded) return;
      inputEnded = true;
      const stdin = child.stdin;
      if (stdin && !stdin.destroyed) stdin.end();
    };
    stream.on('end', () => {
      inputCompleted = true;
      endInput();
    });
    stream.on('close', endInput);

    // A download that stays open but silent would otherwise hang the pass
    // (and the one-pass slot) forever; end it so ffmpeg finishes with
    // whatever frames arrived. The check runs often, the threshold rarely.
    const stallWatchdog = setInterval(
      () => {
        if (this.now() - lastDataAtMs <= this.stallWatchdogMs) return;
        clearInterval(stallWatchdog);
        this.logger?.warn({
          reason: 'thumbnail download stalled; ending the pass',
          channel: segment.channel,
        });
        stream.destroy();
        endInput();
        // Ending stdin normally lets ffmpeg finish; escalate like `cancel()`
        // if it stays open past the grace period.
        void (async () => {
          if (await waitFor(finished, this.cancelExitTimeoutMs)) return;
          child.kill();
          if (await waitFor(finished, this.cancelExitTimeoutMs)) return;
          child.kill('SIGKILL');
          await waitFor(finished, this.cancelExitTimeoutMs);
        })();
      },
      Math.min(5_000, this.stallWatchdogMs),
    );
    stallWatchdog.unref?.();

    await finished;
    clearInterval(stallWatchdog);
    // Fall back to the segment clock for any frame whose showinfo line never
    // arrived, so a log-level change cannot leave the index empty.
    drainFrames(true);
    // ffmpeg is done (or dead); stop reading the download so a failed pass
    // does not keep draining the segment into a broken pipe.
    if (child.stdin) {
      stream.unpipe(prefixTap);
      prefixTap.unpipe(child.stdin);
    }
    stream.destroy();
    prefixTap.destroy();
    // Publish the playback cache only when the whole download arrived cleanly.
    // Cancel, stall teardown, or a download error leaves a `.tmp` that is
    // discarded: a truncated file would misrepresent its length to a seek.
    if (cacheSink) {
      const sink = cacheSink;
      const cacheOk =
        inputCompleted &&
        !downloadFailure.error &&
        !cacheError &&
        cacheWritten > 0 &&
        cacheCoversExpected(cacheWritten, expectedBytes) &&
        firstBytes.length >= 4 &&
        firstBytes.equals(Buffer.from('IMKH')) &&
        !this.cancelled &&
        this.generation === passGeneration;
      if (!cacheOk && cacheWritten > 0 && expectedBytes !== null) {
        this.logger?.debug(
          {
            channel: segment.channel,
            start: segment.segmentStart,
            bytes: cacheWritten,
            expectedBytes,
          },
          'segment cache download ended short',
        );
      }
      if (cacheOk) {
        await new Promise<void>((resolve) => {
          if (sink.destroyed) {
            resolve();
            return;
          }
          sink.end(() => resolve());
        });
        let renamed = false;
        for (let attempt = 0; attempt < 5 && !renamed; attempt += 1) {
          try {
            await rename(cacheTmp, cacheFile);
            renamed = true;
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
          }
        }
        if (renamed) {
          cacheAvailable = true;
          this.logger?.debug({
            channel: segment.channel,
            start: segment.segmentStart,
            bytes: cacheWritten,
            ms: this.now() - startedAt,
          });
        } else {
          await unlink(cacheTmp).catch(() => undefined);
        }
      } else {
        sink.destroy();
        await unlink(cacheTmp).catch(() => undefined);
      }
    }
    if (spawnFailure.error) {
      throw new Error(
        `thumbnail pass could not start ffmpeg: ${redactRtsp(spawnFailure.error.message)}`,
      );
    }
    // Corrupt evidence: a real IMKH body whose demux went invalid (latched
    // per stderr chunk, so an early event survives the retained tail), with
    // either frames produced or a body too large to be a device error
    // response. A download failure is a network problem, not corruption.
    // A pass that demuxes to EOF with full coverage and exit 0 heals: a
    // recoverable demux blip must not mark the segment corrupt forever.
    const isImkh = firstBytes.length >= 4 && firstBytes.equals(Buffer.from('IMKH'));
    const coverageComplete =
      frames.length > 0 &&
      Date.parse(frames[frames.length - 1]!.at) >=
        Date.parse(segment.segmentEnd) - THUMBNAIL_INTERVAL_SECONDS * 2 * 1_000 &&
      Date.parse(frames[0]!.at) - Date.parse(segment.segmentStart) <=
        THUMBNAIL_INTERVAL_SECONDS * 1.5 * 1_000;
    const effectiveCorrupt =
      isImkh &&
      demuxInvalidSeen &&
      (frames.length > 0 || this.activeBytesRead > 65_536) &&
      !downloadFailure.error &&
      !(coverageComplete && exitCode === 0);
    const healed = coverageComplete && exitCode === 0;
    const corrupt = healed ? false : effectiveCorrupt || existing?.corrupt === true;
    if (frames.length === 0 && !effectiveCorrupt) {
      const tail = redactRtsp(stderr.trim().split(/\r?\n/).slice(-2).join(' '));
      const detail = downloadFailure.error ? redactRtsp(downloadFailure.error.message) : tail;
      throw new Error(`thumbnail pass produced no frames${detail ? `: ${detail}` : ''}`);
    }
    await writeQueue;
    if (downloadFailure.error) {
      this.logger?.warn({
        reason: redactRtsp(downloadFailure.error.message),
        channel: segment.channel,
      });
    }
    // A cancelled pass ends early; only a pass that reached the end of the
    // segment and left a full playback cache is complete. A corrupt segment is
    // never complete. Coupling the two means the timeline can never report a
    // finished segment whose cached copy is missing.
    const complete = coverageComplete && !corrupt && cacheAvailable;
    // Chain the final manifest onto the same write queue `cancel()` awaits,
    // and recheck the watermark at execution: superseded → write nothing;
    // cancelled but still the latest started pass → write it partial.
    let effectiveComplete = false;
    let corruptWritten = false;
    if (this.lastStartedGeneration === passGeneration) {
      const finalFrames = frames.slice();
      const finalBytes = totalBytes;
      const finalComplete = complete;
      const finalCorrupt = corrupt;
      writeQueue = writeQueue.then(async () => {
        if (this.lastStartedGeneration !== passGeneration) return;
        const stillCurrent = this.generation === passGeneration && !this.cancelled;
        const toWrite = stillCurrent ? finalComplete : false;
        try {
          const written = await this.writeManifest(
            dir,
            segment,
            finalFrames,
            finalBytes,
            toWrite,
            finalCorrupt,
            // Abort the rename when superseded, or when a cancel landed
            // after `toWrite` was computed and would land `complete: true`.
            // A cancelled latest pass writing `complete: false` may proceed.
            () => this.lastStartedGeneration === passGeneration && !(toWrite && this.cancelled),
          );
          effectiveComplete = written ? toWrite : false;
          corruptWritten = written && finalCorrupt;
        } catch (error) {
          effectiveComplete = false;
          this.logger?.warn({
            reason: error instanceof Error ? error.message : String(error),
            channel: segment.channel,
          });
        }
      });
      this.activeWriteQueue = writeQueue;
      await writeQueue;
    }
    if (effectiveCorrupt && corruptWritten) {
      this.logger?.warn({
        reason: 'thumbnail segment corrupt',
        channel: segment.channel,
        start: segment.segmentStart,
      });
    }
    // Superseded by a restarted pass: it owns the manifest; nothing written.
    this.logger?.debug({
      channel: segment.channel,
      frames: frames.length,
      complete: effectiveComplete,
      ms: this.now() - startedAt,
    });
    return { frames: frames.length, complete: effectiveComplete };
  }

  /**
   * Write the manifest atomically (tmp + rename, retried for Windows locks).
   * Resolves true only when the rename landed; when `shouldContinue` turns
   * false the write is abandoned silently and resolves false. A `publish` of
   * false leaves the pending file in place: frames written during a pass are
   * not readable until the playback cache is published beside them.
   */
  private async writeManifest(
    dir: string,
    segment: ThumbnailSegment,
    frames: ThumbnailFrame[],
    bytes: number,
    complete: boolean,
    corrupt: boolean,
    shouldContinue?: () => boolean,
    publish = true,
  ): Promise<boolean> {
    const manifest: ThumbnailManifest = {
      version: 1,
      channel: segment.channel,
      segmentStart: segment.segmentStart,
      segmentEnd: segment.segmentEnd,
      intervalSeconds: THUMBNAIL_INTERVAL_SECONDS,
      complete,
      ...(corrupt ? { corrupt: true } : {}),
      bytes,
      updatedAt: new Date(this.now()).toISOString(),
      frames,
    };
    const path = join(dir, 'manifest.json');
    if (!publish) {
      if (shouldContinue && !shouldContinue()) return false;
      await writeFile(`${path}.tmp`, JSON.stringify(manifest));
      return true;
    }
    // Windows can hold the manifest briefly (indexer, antivirus), so a rename
    // that would otherwise throw EPERM is retried instead of losing the pass.
    for (let attempt = 0; ; attempt += 1) {
      if (shouldContinue && !shouldContinue()) return false;
      await writeFile(`${path}.tmp`, JSON.stringify(manifest));
      if (shouldContinue && !shouldContinue()) return false;
      try {
        await rename(`${path}.tmp`, path);
        return true;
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

  /** Playback cache file for a segment; written by the preview pass. */
  private cachePath(segment: ThumbnailSegment): string {
    return join(this.segmentDir(segment), 'segment.imkh');
  }

  /** Bytes of a completed playback cache file; 0 when absent. */
  private async cachedFileBytes(segment: ThumbnailSegment): Promise<number> {
    try {
      const info = await stat(this.cachePath(segment));
      return info.isFile() && info.size > 0 ? info.size : 0;
    } catch {
      return 0;
    }
  }

  /** Bytes of a cache that matches the advertised segment size; 0 otherwise. */
  private async validCachedFileBytes(segment: ThumbnailSegment): Promise<number> {
    const bytes = await this.cachedFileBytes(segment);
    return bytes > 0 && cacheCoversExpected(bytes, expectedBytesFor(segment)) ? bytes : 0;
  }

  private async listSegments(): Promise<{
    valid: Array<{
      key: string;
      path: string;
      bytes: number;
      cachedBytes: number;
      frames: number;
      segmentStart: string;
      segmentEnd: string;
    }>;
    invalid: string[];
  }> {
    const valid: Array<{
      key: string;
      path: string;
      bytes: number;
      cachedBytes: number;
      frames: number;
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
            cachedBytes: await cachedBytesOf(path),
            frames: manifest.frames.length,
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
  isCorruptSegment(
    segment: { channel: number; start: string } | ThumbnailSegment,
  ): Promise<boolean>;
  queue(): Promise<ThumbnailQueueSnapshot>;
  nearest(segment: ThumbnailSegment, atMs: number): Promise<ThumbnailHit | null>;
  /** Full-segment playback cache path, when the preview pass cached it. */
  cachedFile(
    segment: { channel: number; segmentStart: string },
    options?: { expectedBytes?: number | null },
  ): Promise<string | null>;
  /** Timeline overlay: previews, cached segments, and the active pass. */
  coverage(channel: number, startMs: number, endMs: number): Promise<ThumbnailCoverage>;
  cancel(): Promise<void>;
  prune(deviceNowMs?: number | null): Promise<void>;
  reconcile(): Promise<void>;
  stats(): Promise<{ segments: number; bytes: number; cachedBytes: number }>;
}

function keyFor(segment: ThumbnailSegment): string {
  return `${segment.channel}/${Date.parse(segment.segmentStart)}`;
}

/** Bytes of a segment directory's playback cache file; 0 when absent. */
async function cachedBytesOf(dir: string): Promise<number> {
  try {
    const info = await stat(join(dir, 'segment.imkh'));
    return info.isFile() && info.size > 0 ? info.size : 0;
  } catch {
    return 0;
  }
}

/** True when a cache file size matches the size the device advertised. */
function cacheCoversExpected(actual: number, expected: number | null): boolean {
  if (expected === null) return true;
  const tolerance = Math.min(CACHE_SIZE_TOLERANCE_BYTES, Math.floor(expected * 0.01));
  return actual + tolerance >= expected;
}

/** Advertised segment size, when the device provided a usable positive value. */
function expectedBytesFor(segment: ThumbnailSegment): number | null {
  return segment.size !== null && segment.size !== undefined && segment.size > 0
    ? segment.size
    : null;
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
      detail: `The device has not answered the preview download request for ${seconds(active.elapsedMs)}.`,
    };
  }
  if (!active.opening) {
    const silent = active.noDataForMs ?? active.elapsedMs;
    if (silent >= DATA_STALL_MS) {
      return {
        stalled: true,
        reason: 'silent',
        detail: `No preview data for ${seconds(silent)}; the device download looks stopped.`,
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

function progressOf(
  manifest: ThumbnailManifest | null,
  state: ThumbnailState,
  cachedBytes: number,
): ThumbnailProgress {
  const corrupt = manifest?.corrupt === true;
  // A manifest is only complete while its playback cache is on disk; the two
  // are written and evicted together, so a cacheless complete manifest is
  // reported as partial (and re-indexed) rather than trusted.
  const complete = Boolean(manifest?.complete) && cachedBytes > 0;
  return {
    state: corrupt ? 'corrupt' : state === 'complete' && !complete ? 'partial' : state,
    frames: manifest?.frames ?? [],
    complete,
    corrupt,
    cachedBytes,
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
