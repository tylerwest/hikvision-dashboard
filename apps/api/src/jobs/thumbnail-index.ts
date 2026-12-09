import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { AppConfig } from '../config.js';
import { ENDPOINTS } from '../isapi/endpoints.js';
import { devicePlaybackUriFor, redactRtsp } from '../lib/playback.js';
import { segmentDownloadBody, type SegmentDownloadClient } from './download.js';

/** Seconds between preview frames. One frame per 10 s keeps a segment small. */
export const THUMBNAIL_INTERVAL_SECONDS = 10;
/** Width of the preview JPEG; the timeline card never needs more. */
const THUMBNAIL_WIDTH = 192;
/** Reject a frame further than this many intervals from the requested time. */
const NEAREST_TOLERANCE = 1.5;
/** A device download request that takes this long to return has stalled. */
const OPEN_STALL_MS = 20_000;
/** No download bytes for this long means the device stopped sending. */
const DATA_STALL_MS = 25_000;
/** Bytes are arriving but no frame is stored for this long. */
const FRAME_STALL_MS = 45_000;
/** A queued request waiting this long while the device is free is orphaned. */
const PENDING_STALL_MS = 15_000;
/** Skipped frames kept in memory so a later, earlier hover can still be written. */
const MAX_DEFERRED_FRAMES = 720;

export interface ThumbnailSegment {
  channel: number;
  /** Start of the recorded segment the frame belongs to. */
  segmentStart: string;
  /** End of the segment; the device download is requested up to here. */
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

export type ThumbnailState = 'missing' | 'indexing' | 'partial' | 'complete' | 'busy' | 'error';

export interface ThumbnailProgress {
  state: ThumbnailState;
  frames: ThumbnailFrame[];
  complete: boolean;
}

export interface ThumbnailHit {
  jpeg: Buffer;
  /** Time of the returned frame, not of the request. */
  at: string;
}

export type ThumbnailPassOutcome =
  'complete' | 'partial' | 'cancelled' | 'preempted' | 'error' | 'no-frames';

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

export interface ThumbnailQueueEntry {
  channel: number;
  segmentStart: string;
  segmentEnd: string;
  /** Hovered time the pass writes next, when the pointer set one. */
  priorityAt: string | null;
  /** Frames written so far for this segment. */
  frames: number;
  /** Frames the whole segment yields at this interval. */
  expectedFrames: number;
  /** Frames read before the hovered slot and held until it is reached. */
  deferredFrames: number;
  /** True when the pass reads a tee of the playback download. */
  tee: boolean;
  /** True until the device download request returns. */
  opening: boolean;
  /** True when the stored manifest covers the whole segment. */
  complete: boolean;
  /** Bytes already stored for this segment on disk. */
  manifestBytes: number;
  startedAt: string;
  elapsedMs: number;
  /** Bytes received from the download for this pass. */
  bytesRead: number;
  lastDataAt: string | null;
  /** Milliseconds since the last download byte; null before the first byte. */
  noDataForMs: number | null;
  lastFrameAt: string | null;
  /** Milliseconds since the last frame was stored; null before the first. */
  sinceLastFrameMs: number | null;
}

export interface ThumbnailQueuePending {
  channel: number;
  segmentStart: string;
  segmentEnd: string;
  at: string | null;
  /** Milliseconds this request has waited for the device. */
  waitingMs: number;
}

export type ThumbnailStallReason =
  'download-opening' | 'download-silent' | 'no-frames' | 'tee-idle' | 'pending-orphaned';

export interface ThumbnailDiagnosis {
  stalled: boolean;
  reason: ThumbnailStallReason | null;
  /** One plain sentence naming what to look at. */
  detail: string | null;
}

/** Developer view of the single render slot and the request waiting behind it. */
export interface ThumbnailQueueSnapshot {
  active: ThumbnailQueueEntry | null;
  pending: ThumbnailQueuePending | null;
  lastPass: ThumbnailLastPass | null;
  diagnosis: ThumbnailDiagnosis;
  intervalSeconds: number;
  /** True while playback is actively streaming, which keeps a new pass queued. */
  deviceBusy: boolean;
}

export interface ThumbnailLogger {
  warn: (fields: object | string, message?: string) => void;
  debug: (fields: object | string, message?: string) => void;
}

export interface ThumbnailIndexOptions {
  config: AppConfig;
  client: SegmentDownloadClient;
  ffmpegPath: string;
  dir: string;
  /** Bytes kept under `dir`; 0 disables pruning (tests). */
  cacheBytes?: number;
  logger?: ThumbnailLogger;
  /** True while another device download is open, so no second one is started. */
  isDeviceBusy?: () => boolean;
  /** Test seam; defaults to `child_process.spawn`. */
  spawnImpl?: typeof spawn;
  now?: () => number;
}

/**
 * Builds one small JPEG per 10 s for a recorded segment by reading the same
 * `ContentMgmt/download` stream the media bridge uses. This firmware ignores
 * `starttime` and HTTP `Range`, so the only way to preview an arbitrary moment
 * is to have read that part of the segment already.
 *
 * A pass runs from either its own download or a tee of an active playback
 * session. Only one pass runs at a time: the NVR serializes downloads, so a
 * second connection would starve the player instead of running in parallel.
 */
export class ThumbnailIndexService {
  private readonly config: AppConfig;
  private readonly client: SegmentDownloadClient;
  private readonly ffmpegPath: string;
  private readonly dir: string;
  private readonly cacheBytes: number;
  private readonly logger: ThumbnailIndexOptions['logger'];
  private readonly isDeviceBusy: () => boolean;
  private readonly spawnImpl: typeof spawn;
  private readonly now: () => number;
  private activeKey: string | null = null;
  private activeSegment: ThumbnailSegment | null = null;
  private activeChild: ReturnType<typeof spawn> | null = null;
  private activeStream: Readable | null = null;
  /** True when the active pass reads a tee of the playback download. */
  private activeTee = false;
  /** Source time the current pass should reach first; null keeps every frame. */
  private activePriorityAtMs: number | null = null;
  /** When the current pass claimed the device slot (a download may still open). */
  private activeStartedAtMs = 0;
  private activeOpening = false;
  private activeBytesRead = 0;
  private activeFramesWritten = 0;
  private activeDeferredFrames = 0;
  private activeLastDataAtMs: number | null = null;
  private activeLastFrameAtMs: number | null = null;
  /** The newest standalone request waiting for the device. */
  private pending: { segment: ThumbnailSegment; atMs: number | null } | null = null;
  private pendingSinceMs = 0;
  /** How the previous pass ended, so a stuck slot has a visible cause. */
  private lastPass: ThumbnailLastPass | null = null;
  /** Bumped by `cancel()` so a download that resolves late is discarded. */
  private generation = 0;
  private cancelled = false;

  constructor(options: ThumbnailIndexOptions) {
    this.config = options.config;
    this.client = options.client;
    this.ffmpegPath = options.ffmpegPath;
    this.dir = options.dir;
    this.cacheBytes = options.cacheBytes ?? 0;
    this.logger = options.logger;
    this.isDeviceBusy = options.isDeviceBusy ?? (() => false);
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.now = options.now ?? Date.now;
  }

  /** Whether a pass is running (for the active playback session's segment). */
  isIndexing(segment: ThumbnailSegment): boolean {
    return this.activeKey === keyFor(segment);
  }

  /**
   * Start, re-target, or preempt a pass. The newest pointer position wins:
   * a pass for another segment is cancelled, and a running pass keeps its
   * priority target updated so the frame nearest the pointer is emitted first.
   * Never waits for a pass to finish. `atMs`, when given, is the hovered time.
   */
  async ensure(segment: ThumbnailSegment, atMs?: number): Promise<ThumbnailProgress> {
    const key = keyFor(segment);
    const startMs = Date.parse(segment.segmentStart);
    const endMs = Date.parse(segment.segmentEnd);
    const priorityAt = Number.isFinite(atMs)
      ? Math.min(Math.max(atMs as number, startMs), endMs)
      : null;
    const manifest = await this.readManifest(segment);
    if (manifest?.complete) return progressOf(manifest, 'complete');

    if (this.activeKey === key) {
      if (priorityAt !== null) this.activePriorityAtMs = priorityAt;
      return progressOf(manifest, 'indexing');
    }
    if (this.activeKey !== null) {
      // A playback tee is cancelled rather than queued: cancelling only stops
      // the index copy, the player's stream keeps running. The device is only
      // truly owned while playback is actually pulling bytes.
      if (this.isDeviceBusy()) {
        this.pending = { segment, atMs: priorityAt };
        this.pendingSinceMs = this.now();
        return progressOf(manifest, manifest ? 'partial' : 'busy');
      }
      this.cancel();
    } else if (this.isDeviceBusy()) {
      this.pending = { segment, atMs: priorityAt };
      this.pendingSinceMs = this.now();
      return progressOf(manifest, manifest ? 'partial' : 'busy');
    }

    // Claim the single slot before the first await so two requests cannot open
    // two downloads. Each claim is tagged so a late response can be discarded.
    const generation = this.generation;
    this.activeKey = key;
    this.activeSegment = segment;
    this.activeTee = false;
    this.activePriorityAtMs = priorityAt;
    this.cancelled = false;
    this.startActivity();
    this.activeOpening = true;

    let response: Awaited<ReturnType<SegmentDownloadClient['postBinary']>>;
    try {
      const playbackUri = devicePlaybackUriFor(this.config, {
        channel: segment.channel,
        start: segment.segmentStart,
        end: segment.segmentEnd,
        segmentStart: segment.segmentStart,
        ...(segment.playbackUri ? { playbackUri: segment.playbackUri } : {}),
      });
      response = await this.client.postBinary(
        ENDPOINTS.recordDownload,
        segmentDownloadBody(playbackUri),
      );
    } catch (error) {
      this.activeOpening = false;
      if (this.generation === generation) {
        this.activeKey = null;
        this.activeSegment = null;
        this.activePriorityAtMs = null;
      }
      const reason = redactRtsp(error instanceof Error ? error.message : String(error));
      this.logger?.warn({ reason, channel: segment.channel });
      this.recordPass(segment, 'error', reason);
      return progressOf(manifest, 'error');
    }
    this.activeOpening = false;

    if (this.generation !== generation) {
      response.stream.destroy();
      return progressOf(manifest, manifest?.complete ? 'complete' : 'partial');
    }
    this.run(segment, response.stream);
    return {
      state: 'indexing',
      frames: manifest?.frames ?? [],
      complete: false,
    };
  }

  /**
   * Feed a copy of an active playback download into the index. Playback owns
   * the device, so this preempts a standalone pass immediately; the tee then
   * indexes from the playback position as the player reads.
   */
  consume(stream: Readable, segment: ThumbnailSegment): void {
    if (this.activeKey !== null && !this.activeTee) this.cancel();
    if (this.activeKey !== null) return;
    const key = keyFor(segment);
    this.activeKey = key;
    this.activeSegment = segment;
    this.activeTee = true;
    this.activePriorityAtMs = null;
    this.cancelled = false;
    this.startActivity();
    this.run(segment, stream);
  }

  /** Stop a standalone pass before playback opens its own device download. */
  cancelStandalone(): boolean {
    if (this.activeKey === null || this.activeTee) return false;
    this.cancel();
    return true;
  }

  async progress(segment: ThumbnailSegment): Promise<ThumbnailProgress> {
    const manifest = await this.readManifest(segment);
    const active = this.activeKey === keyFor(segment);
    if (active) return progressOf(manifest, 'indexing');
    return progressOf(manifest, manifest?.complete ? 'complete' : manifest ? 'partial' : 'missing');
  }

  /** Developer snapshot of the render slot and the request waiting behind it. */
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
          priorityAt: isoOrNull(this.activePriorityAtMs),
          frames: manifest?.frames.length ?? 0,
          expectedFrames,
          deferredFrames: this.activeDeferredFrames,
          tee: this.activeTee,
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
    const pending = this.pending
      ? {
          channel: this.pending.segment.channel,
          segmentStart: this.pending.segment.segmentStart,
          segmentEnd: this.pending.segment.segmentEnd,
          at: isoOrNull(this.pending.atMs),
          waitingMs: Math.max(0, nowMs - (this.pendingSinceMs || nowMs)),
        }
      : null;
    const deviceBusy = this.isDeviceBusy();
    return {
      active,
      pending,
      lastPass: this.lastPass,
      diagnosis: diagnose({ active, pending, deviceBusy }),
      intervalSeconds: THUMBNAIL_INTERVAL_SECONDS,
      deviceBusy,
    };
  }

  /**
   * Start the queued request when the device is free. Playback calls this when
   * its session ends; without it a request queued behind playback waits for the
   * next pointer move.
   */
  pump(): void {
    this.startPending();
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

  /** Stop the active pass; the API calls this on shutdown or preemption. */
  cancel(): void {
    this.generation += 1;
    this.cancelled = true;
    const segment = this.activeSegment;
    const wasTee = this.activeTee;
    const stdin = this.activeChild?.stdin;
    if (stdin) this.activeStream?.unpipe(stdin);
    this.activeChild?.kill();
    // Destroy our own download so the device connection closes now. A tee is
    // shared with the player and is left to the playback session.
    if (!wasTee) this.activeStream?.destroy();
    this.activeStream = null;
    this.activeChild = null;
    this.activeKey = null;
    this.activeSegment = null;
    this.activeTee = false;
    this.activePriorityAtMs = null;
    if (segment) this.recordPass(segment, 'cancelled', null);
    this.resetActivity();
  }

  /** Remember how a pass ended so the developer panel can explain a stall. */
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
  /** Start counting a new pass: wall clock, bytes, and frame writes. */
  private startActivity(): void {
    this.activeStartedAtMs = this.now();
    this.activeOpening = false;
    this.activeBytesRead = 0;
    this.activeFramesWritten = 0;
    this.activeDeferredFrames = 0;
    this.activeLastDataAtMs = null;
    this.activeLastFrameAtMs = null;
  }

  private resetActivity(): void {
    this.activeStartedAtMs = 0;
    this.activeOpening = false;
    this.activeBytesRead = 0;
    this.activeFramesWritten = 0;
    this.activeDeferredFrames = 0;
    this.activeLastDataAtMs = null;
    this.activeLastFrameAtMs = null;
  }

  /** Drop the oldest segments until the cache is inside its byte cap. */
  async prune(): Promise<void> {
    if (this.cacheBytes <= 0) return;
    const { valid } = await this.listSegments();
    let total = valid.reduce((sum, item) => sum + item.bytes, 0);
    for (const item of valid) {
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
   * Run a pass whose slot is already claimed. `activePriorityAtMs` is read live
   * so a hover that moves mid-pass retargets what is written next.
   */
  private run(segment: ThumbnailSegment, stream: Readable): void {
    const key = keyFor(segment);
    this.activeStream = stream;
    let outcome: ThumbnailPassOutcome = 'partial';
    let reason: string | null = null;

    void this.consumeStream(
      stream,
      segment,
      () => (this.activeKey === key ? this.activePriorityAtMs : null),
      () => this.activeKey === key && this.activeStream === stream,
      !this.activeTee,
    )
      .then((result) => {
        outcome = result.preempted ? 'preempted' : result.complete ? 'complete' : 'partial';
      })
      .catch((error) => {
        const message = redactRtsp(error instanceof Error ? error.message : String(error));
        if (this.cancelled) return;
        outcome = message.startsWith('thumbnail pass produced no frames') ? 'no-frames' : 'error';
        reason = message;
        this.logger?.warn({ reason: message, channel: segment.channel });
      })
      .finally(() => {
        // A preempted pass no longer owns the slot; the pass that replaced it
        // must not lose its stream or child to this cleanup. Stream identity is
        // checked because a replacement for the same segment reuses its key.
        if (this.activeKey !== key || this.activeStream !== stream) return;
        this.recordPass(segment, outcome, reason);
        this.activeKey = null;
        this.activeSegment = null;
        this.activeTee = false;
        this.activePriorityAtMs = null;
        this.activeStream = null;
        this.activeChild = null;
        this.resetActivity();
        void this.prune();
        this.startPending();
      });
  }

  /** Start the newest queued standalone request once the device is free. */
  private startPending(): void {
    const next = this.pending;
    if (!next) return;
    if (this.activeKey !== null || this.isDeviceBusy()) return;
    this.pending = null;
    this.pendingSinceMs = 0;
    void this.ensure(next.segment, next.atMs ?? undefined);
  }

  private async consumeStream(
    stream: Readable,
    segment: ThumbnailSegment,
    priorityAt: () => number | null,
    isCurrent: () => boolean,
    ownsStream: boolean,
  ): Promise<{ frames: number; complete: boolean; preempted: boolean }> {
    const dir = this.segmentDir(segment);
    await mkdir(dir, { recursive: true });
    // Read the existing manifest before spawning: no await may sit between the
    // spawn call and the stream listeners, or an early ffmpeg exit is lost.
    const existing = await this.readManifest(segment);
    // The pass may have been preempted while those awaits ran; never spawn a
    // child that would steal the replacement pass's stream.
    if (!isCurrent()) {
      // A tee belongs to the player; destroying it would end playback. Only a
      // stream this pass opened itself may be closed here.
      if (ownsStream) stream.destroy();
      return {
        frames: existing?.frames.length ?? 0,
        complete: Boolean(existing?.complete),
        preempted: true,
      };
    }

    const child = this.spawnImpl(
      this.ffmpegPath,
      [
        '-hide_banner',
        '-nostdin',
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
    this.activeChild = child;

    let jpegBuffer: Buffer = Buffer.alloc(0);
    let stderr = '';
    let stderrLine = '';
    let writeQueue: Promise<void> = Promise.resolve();
    const frames: ThumbnailFrame[] = existing?.frames.slice() ?? [];
    const ptsQueue: number[] = [];
    let totalBytes = existing?.bytes ?? 0;
    const startedAt = this.now();
    /** Frames read before the hovered slot; written when they become eligible. */
    const deferred: Array<{ jpg: Buffer; atMs: number }> = [];

    const storeFrame = (jpg: Buffer, atMs: number) => {
      const at = new Date(atMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const file = join(dir, `${atMs}.jpg`);
      frames.push({ at, bytes: jpg.length });
      this.activeFramesWritten += 1;
      // Wall clock, not the frame's source time: the panel reports how long ago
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

    /** Store every held frame at or after `slot`; null clears the hold. */
    const flushDeferred = (slot: number | null) => {
      for (let index = 0; index < deferred.length;) {
        const item = deferred[index]!;
        if (slot !== null && item.atMs < slot) {
          index += 1;
          continue;
        }
        deferred.splice(index, 1);
        storeFrame(item.jpg, item.atMs);
      }
      this.activeDeferredFrames = deferred.length;
    };

    const writeFrame = (jpg: Buffer, atMs: number) => {
      if (!isCurrent()) return;
      if (frames.some((frame) => Date.parse(frame.at) === atMs)) return;
      // The pointer is the priority: hold back frames before the slot that
      // covers the hovered time so the first frame written is the one nearest
      // it. Held frames are still written when the pass ends or the pointer
      // moves earlier, so a hover never strands the start of a segment.
      const target = priorityAt();
      const slot = target === null ? null : slotFor(segment, target);
      if (slot !== null && atMs < slot) {
        if (deferred.length >= MAX_DEFERRED_FRAMES) deferred.shift();
        deferred.push({ jpg, atMs });
        this.activeDeferredFrames = deferred.length;
        return;
      }
      flushDeferred(slot);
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

    const finished = new Promise<void>((resolve) => {
      child.on('close', () => resolve());
      child.on('error', () => resolve());
    });

    stream.on('data', (chunk: Buffer) => {
      if (!isCurrent()) return;
      this.activeBytesRead += chunk.length;
      this.activeLastDataAtMs = this.now();
    });
    stream.pipe(child.stdin!);
    // Both sides end by design: playback closes the download, or the download
    // ends and ffmpeg exits. EPIPE is not an error here.
    stream.on('error', () => undefined);
    child.stdin?.on('error', () => undefined);
    // A destroyed tee or download emits `close` without `end`, which never
    // reaches `pipe`. Without this, ffmpeg waits on stdin forever and the slot
    // stays claimed after the player closes its tab.
    let inputEnded = false;
    const endInput = () => {
      if (inputEnded) return;
      inputEnded = true;
      const stdin = child.stdin;
      if (stdin && !stdin.destroyed) stdin.end();
    };
    stream.on('end', endInput);
    stream.on('close', endInput);

    await finished;
    // Fall back to the segment clock for any frame whose showinfo line never
    // arrived, so a log-level change cannot leave the index empty.
    drainFrames(true);
    // Nothing is held back once the pass ends: write the whole prefix.
    flushDeferred(null);
    if (frames.length === 0) {
      const tail = redactRtsp(stderr.trim().split(/\r?\n/).slice(-2).join(' '));
      throw new Error(`thumbnail pass produced no frames${tail ? `: ${tail}` : ''}`);
    }
    // Detach only this consumer; the tee also feeds the player.
    stream.unpipe(child.stdin!);
    await writeQueue;
    // A tee ends early when the player stops. Only a pass that reached the end
    // of the segment is complete, and only when it also covers the start; a
    // pass that began at a hovered position leaves a resumable prefix.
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
    return { frames: frames.length, complete, preempted: false };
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
    valid: Array<{ key: string; path: string; bytes: number }>;
    invalid: string[];
  }> {
    const valid: Array<{ key: string; path: string; bytes: number }> = [];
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
  ensure(segment: ThumbnailSegment, atMs?: number): Promise<ThumbnailProgress>;
  progress(segment: ThumbnailSegment): Promise<ThumbnailProgress>;
  queue(): Promise<ThumbnailQueueSnapshot>;
  nearest(segment: ThumbnailSegment, atMs: number): Promise<ThumbnailHit | null>;
  consume(stream: Readable, segment: ThumbnailSegment): void;
  isIndexing(segment: ThumbnailSegment): boolean;
  cancel(): void;
  /** Optional so alternate implementations need not preempt for playback. */
  cancelStandalone?(): boolean;
  /** Optional: start a queued pass when playback frees the device. */
  pump?(): void;
  prune(): Promise<void>;
  reconcile(): Promise<void>;
}

export function keyFor(segment: ThumbnailSegment): string {
  return `${segment.channel}/${Date.parse(segment.segmentStart)}`;
}

/** The 10 s frame slot that covers `targetMs` inside the segment. */
function slotFor(segment: ThumbnailSegment, targetMs: number): number {
  const step = THUMBNAIL_INTERVAL_SECONDS * 1_000;
  const startAt = Date.parse(segment.segmentStart);
  return startAt + Math.floor((targetMs - startAt) / step) * step;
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
 * Decide whether the slot looks stuck. The panel shows this verdict instead of
 * making the operator compare timestamps, so "stuck" has a named cause.
 */
function diagnose(input: {
  active: ThumbnailQueueEntry | null;
  pending: ThumbnailQueueSnapshot['pending'];
  deviceBusy: boolean;
}): ThumbnailDiagnosis {
  const { active, pending, deviceBusy } = input;
  if (active) {
    if (active.opening && active.elapsedMs >= OPEN_STALL_MS) {
      return {
        stalled: true,
        reason: 'download-opening',
        detail: `The device has not answered the download request for ${seconds(active.elapsedMs)}.`,
      };
    }
    if (!active.opening) {
      const silent = active.noDataForMs ?? active.elapsedMs;
      if (silent >= DATA_STALL_MS) {
        return active.tee
          ? {
              stalled: true,
              reason: 'tee-idle',
              detail: `The player has sent no bytes for ${seconds(silent)}; the preview follows playback.`,
            }
          : {
              stalled: true,
              reason: 'download-silent',
              detail: `No download bytes for ${seconds(silent)}; the device stream looks stopped.`,
            };
      }
      // Until the hovered slot is reached, frames are held on purpose and the
      // manifest stays at zero; that wait is not a stalled decoder.
      const sinceFrame = active.sinceLastFrameMs ?? active.elapsedMs;
      if (
        active.bytesRead > 0 &&
        active.frames < active.expectedFrames &&
        active.deferredFrames === 0 &&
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
  if (pending && !deviceBusy && pending.waitingMs >= PENDING_STALL_MS) {
    return {
      stalled: true,
      reason: 'pending-orphaned',
      detail: `The device is free but the queued request has waited ${seconds(pending.waitingMs)}.`,
    };
  }
  return { stalled: false, reason: null, detail: null };
}

function progressOf(manifest: ThumbnailManifest | null, state: ThumbnailState): ThumbnailProgress {
  return {
    state,
    frames: manifest?.frames ?? [],
    complete: Boolean(manifest?.complete),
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
