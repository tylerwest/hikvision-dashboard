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

export interface ThumbnailQueueEntry {
  channel: number;
  segmentStart: string;
  segmentEnd: string;
  /** Hovered time the pass writes next, when the pointer set one. */
  priorityAt: string | null;
  /** Frames written so far for this segment. */
  frames: number;
  /** True when the pass reads a tee of the playback download. */
  tee: boolean;
}

export interface ThumbnailQueuePending {
  channel: number;
  segmentStart: string;
  segmentEnd: string;
  at: string | null;
}

/** Developer view of the single render slot and the request waiting behind it. */
export interface ThumbnailQueueSnapshot {
  active: ThumbnailQueueEntry | null;
  pending: ThumbnailQueuePending | null;
  intervalSeconds: number;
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
  /** The newest standalone request waiting for the device. */
  private pending: { segment: ThumbnailSegment; atMs: number | null } | null = null;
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
        return progressOf(manifest, manifest ? 'partial' : 'busy');
      }
      this.cancel();
    } else if (this.isDeviceBusy()) {
      this.pending = { segment, atMs: priorityAt };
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
      if (this.generation === generation) {
        this.activeKey = null;
        this.activeSegment = null;
        this.activePriorityAtMs = null;
      }
      this.logger?.warn({
        reason: redactRtsp(error instanceof Error ? error.message : String(error)),
        channel: segment.channel,
      });
      return progressOf(manifest, 'error');
    }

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
    return {
      active: segment
        ? {
            channel: segment.channel,
            segmentStart: segment.segmentStart,
            segmentEnd: segment.segmentEnd,
            priorityAt: isoOrNull(this.activePriorityAtMs),
            frames: manifest?.frames.length ?? 0,
            tee: this.activeTee,
          }
        : null,
      pending: this.pending
        ? {
            channel: this.pending.segment.channel,
            segmentStart: this.pending.segment.segmentStart,
            segmentEnd: this.pending.segment.segmentEnd,
            at: isoOrNull(this.pending.atMs),
          }
        : null,
      intervalSeconds: THUMBNAIL_INTERVAL_SECONDS,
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

  /** Stop the active pass; the API calls this on shutdown or preemption. */
  cancel(): void {
    this.generation += 1;
    this.cancelled = true;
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

    void this.consumeStream(
      stream,
      segment,
      () => (this.activeKey === key ? this.activePriorityAtMs : null),
      () => this.activeKey === key && this.activeStream === stream,
    )
      .catch((error) => {
        if (this.cancelled) return;
        this.logger?.warn({
          reason: redactRtsp(error instanceof Error ? error.message : String(error)),
          channel: segment.channel,
        });
      })
      .finally(() => {
        // A preempted pass no longer owns the slot; the pass that replaced it
        // must not lose its stream or child to this cleanup.
        if (this.activeKey !== key) return;
        this.activeKey = null;
        this.activeSegment = null;
        this.activeTee = false;
        this.activePriorityAtMs = null;
        this.activeStream = null;
        this.activeChild = null;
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
    void this.ensure(next.segment, next.atMs ?? undefined);
  }

  private async consumeStream(
    stream: Readable,
    segment: ThumbnailSegment,
    priorityAt: () => number | null,
    isCurrent: () => boolean,
  ): Promise<void> {
    const dir = this.segmentDir(segment);
    await mkdir(dir, { recursive: true });
    // Read the existing manifest before spawning: no await may sit between the
    // spawn call and the stream listeners, or an early ffmpeg exit is lost.
    const existing = await this.readManifest(segment);
    // The pass may have been preempted while those awaits ran; never spawn a
    // child that would steal the replacement pass's stream.
    if (!isCurrent()) {
      stream.destroy();
      return;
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

    const writeFrame = (jpg: Buffer, atMs: number) => {
      if (frames.some((frame) => Date.parse(frame.at) === atMs)) return;
      // The pointer is the priority: skip frames before the slot that covers
      // the hovered time so the first frame written is the one nearest it. The
      // pass still reads the whole segment; this only reorders what is stored.
      const target = priorityAt();
      if (target !== null) {
        const step = THUMBNAIL_INTERVAL_SECONDS * 1_000;
        const startAt = Date.parse(segment.segmentStart);
        const slot = startAt + Math.floor((target - startAt) / step) * step;
        if (atMs < slot) return;
      }
      const at = new Date(atMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const file = join(dir, `${atMs}.jpg`);
      frames.push({ at, bytes: jpg.length });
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

    stream.pipe(child.stdin!);
    // Both sides end by design: playback closes the download, or the download
    // ends and ffmpeg exits. EPIPE is not an error here.
    stream.on('error', () => undefined);
    child.stdin?.on('error', () => undefined);

    await finished;
    // Fall back to the segment clock for any frame whose showinfo line never
    // arrived, so a log-level change cannot leave the index empty.
    drainFrames(true);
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
  prune(): Promise<void>;
  reconcile(): Promise<void>;
}

export function keyFor(segment: ThumbnailSegment): string {
  return `${segment.channel}/${Date.parse(segment.segmentStart)}`;
}

function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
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
