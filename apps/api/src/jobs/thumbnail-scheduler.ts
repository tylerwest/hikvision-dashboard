import type { AppConfig } from '../config.js';
import type { RecordingItem } from '../isapi/recordings.js';
import type { ThumbnailLastPass, ThumbnailSegment, Thumbnails } from './thumbnail-index.js';

/** Two minutes behind the device clock is enough for the last write to settle. */
const FINALIZE_GRACE_MS = 2 * 60_000;
/** After a device error, wait before trying the queue again. */
const ERROR_BACKOFF_MS = 60_000;
/**
 * How long a segment whose pass failed (error, no frames, or a partial with
 * no new frames) is skipped before it may be tried once more. One corrupt
 * segment must not block the rest of the queue, so the retry window is long;
 * a repeated failure re-marks it from the new failure time.
 */
const SEGMENT_FAILURE_RETRY_MS = 10 * 60_000;
/** How soon to re-check for live consumers after gating a pass start. */
const LIVE_RETRY_MS = 5_000;
/** How often to probe for live consumers while a pass is running. */
const LIVE_WATCH_MS = 5_000;

export type ScheduledTaskState = 'idle' | 'working' | 'paused' | 'held' | 'retrying' | 'stalled';

export interface ScheduledTaskQueueItem {
  channel: number;
  segmentStart: string;
  segmentEnd: string;
}

export interface ScheduledTasksDocument {
  /** Operator-facing task name. */
  name: string;
  state: ScheduledTaskState;
  active: Awaited<ReturnType<Thumbnails['queue']>>['active'];
  queue: ScheduledTaskQueueItem[];
  queueCount: number;
  lastPass: ThumbnailLastPass | null;
  diagnosis: Awaited<ReturnType<Thumbnails['queue']>>['diagnosis'];
  /** True while the device is busy for background work: the recorded slot is held, or live consumers are active. */
  recordedActive: boolean;
  /** True when the operator paused previews from the Tasks page. */
  held: boolean;
  retentionDays: number;
  storageBytes: number;
  /** Bytes of cached full segments under the preview directory. */
  cachedBytes: number;
  intervalSeconds: number;
  updatedAt: string;
}

export interface ThumbnailSchedulerLogger {
  debug: (fields: object | string, message?: string) => void;
  warn: (fields: object | string, message?: string) => void;
}

export interface ThumbnailSchedulerOptions {
  config: AppConfig;
  thumbnails: Thumbnails;
  /** Configured channels that may have recordings. */
  channels: { list(): Promise<Array<{ id: number }>> };
  recordings: {
    search(channel: number, start: string, end: string): Promise<{ items: RecordingItem[] }>;
  };
  /**
   * True while the device is busy for background work: playback or a
   * snapshot holds the recorded slot, or an export is running.
   */
  recordedBusy: () => boolean;
  /**
   * True while any live consumer is attached (or a live viewer is waiting).
   * Gates pass starts and cancels a pass already running when a viewer
   * arrives mid-pass: the device rejects new live setups while a thumbnail
   * download is open, so the pass yields. Absent means no live gating.
   */
  liveActive?: () => Promise<boolean>;
  /** Delay before re-checking live consumers after gating a pass. Default 5s. */
  liveRetryMs?: number;
  /** Interval for probing live consumers during a running pass. Default 5s; 0 disables the watcher. */
  liveWatchMs?: number;
  /**
   * How long a segment whose pass failed is skipped (rotated to the back of
   * the queue and excluded on rediscovery) before one retry. Default 10 min.
   */
  failureRetryMs?: number;
  /** Device clock, not the server clock. */
  deviceTime: () => Promise<string | null>;
  logger?: ThumbnailSchedulerLogger;
  now?: () => number;
  pollMs?: number;
  retentionDays?: number | (() => number);
  finalizeGraceMs?: number;
}

/**
 * Discovers finalized segments and feeds them to the thumbnail indexer as a
 * background task. Nothing else may start an index pass. A pass starts only
 * when the device is idle for background work: no recorded-slot holder and
 * no live consumers. A pass already running when a live viewer arrives is
 * cancelled, so live view pauses preview work like playback, exports, and
 * snapshots do.
 */
export class ThumbnailScheduler {
  private readonly thumbnails: Thumbnails;
  private readonly channels: ThumbnailSchedulerOptions['channels'];
  private readonly recordings: ThumbnailSchedulerOptions['recordings'];
  private readonly recordedBusy: () => boolean;
  private readonly liveActive: ThumbnailSchedulerOptions['liveActive'];
  private readonly liveRetryMs: number;
  private readonly liveWatchMs: number;
  private readonly failureRetryMs: number;
  private readonly deviceTime: () => Promise<string | null>;
  private readonly logger: ThumbnailSchedulerLogger | undefined;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly retentionDaysOf: () => number;
  private readonly finalizeGraceMs: number;
  private queue: ThumbnailSegment[] = [];
  private timer: NodeJS.Timeout | undefined;
  private liveRetryTimer: NodeJS.Timeout | undefined;
  private liveWatchTimer: NodeJS.Timeout | undefined;
  /** Bumped on every watcher start/clear so a probe in flight at clear cannot cancel. */
  private liveWatchGeneration = 0;
  private liveWatchPolling = false;
  private discovering = false;
  private running = false;
  private stopped = false;
  private passActive = false;
  /** Key of the segment the active pass is indexing, so discovery never re-queues it. */
  private passKey: string | null = null;
  private pumping = false;
  private pumpRequested = false;
  private pauseUntilMs = 0;
  private held = false;
  /** Segment key -> retry-at (scheduler clock) for passes that failed. */
  private readonly failures = new Map<string, number>();

  constructor(options: ThumbnailSchedulerOptions) {
    this.thumbnails = options.thumbnails;
    this.channels = options.channels;
    this.recordings = options.recordings;
    this.recordedBusy = options.recordedBusy;
    this.liveActive = options.liveActive;
    this.liveRetryMs = options.liveRetryMs ?? LIVE_RETRY_MS;
    this.liveWatchMs = options.liveWatchMs ?? LIVE_WATCH_MS;
    this.failureRetryMs = options.failureRetryMs ?? SEGMENT_FAILURE_RETRY_MS;
    this.deviceTime = options.deviceTime;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.pollMs = options.pollMs ?? options.config.THUMBNAIL_POLL_SECONDS * 1_000;
    const retention = options.retentionDays ?? options.config.THUMBNAIL_RETENTION_DAYS;
    this.retentionDaysOf = typeof retention === 'function' ? retention : () => retention;
    this.finalizeGraceMs = options.finalizeGraceMs ?? FINALIZE_GRACE_MS;
  }

  /** Start the discovery loop; the first tick runs shortly after boot. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.schedule(5_000);
  }

  stop(): void {
    this.stopped = true;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.clearLiveRetry();
    this.clearLiveWatch();
    this.pumpRequested = false;
    this.queue = [];
    void this.thumbnails.cancel();
  }

  /** Wake the scheduler when the recorded slot frees up. */
  kick(): void {
    if (this.stopped) return;
    void this.pump();
  }

  /** Operator pause: stop rendering and leave the device alone until resumed. */
  pause(): void {
    if (this.held) return;
    this.held = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.clearLiveRetry();
    this.clearLiveWatch();
    this.pumpRequested = false;
    if (this.passActive) void this.thumbnails.cancel();
  }

  /** Operator resume: discover again now and continue the queue. */
  resume(): void {
    if (!this.held) return;
    this.held = false;
    if (!this.stopped) void this.tick();
  }

  get isHeld(): boolean {
    return this.held;
  }

  /** Apply a new retention setting now instead of waiting for the next poll. */
  retentionChanged(): void {
    if (!this.stopped && !this.held) void this.tick();
  }

  /** Discover immediately; used by tests and the boot path. */
  async tick(): Promise<void> {
    if (this.stopped || this.discovering || this.held) return;
    this.discovering = true;
    try {
      const deviceNowMs = await this.readDeviceNow();
      if (deviceNowMs !== null) {
        await this.reconcileQueue(deviceNowMs);
      }
      await this.thumbnails.prune(deviceNowMs);
      void this.pump();
    } catch (error) {
      this.logger?.warn({
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.discovering = false;
      // A pump-initiated retry (live gate or backoff) owns the next tick;
      // do not overwrite it with the poll delay.
      if (!this.timer) this.schedule(this.pollMs);
    }
  }

  /** Snapshot for the Scheduled tasks page. */
  async snapshot(): Promise<ScheduledTasksDocument> {
    const [base, stats] = await Promise.all([this.thumbnails.queue(), this.thumbnails.stats()]);
    const recordedActive = this.recordedBusy() || (await this.readLiveActive(false));
    const state: ScheduledTaskState = this.held
      ? 'held'
      : base.diagnosis.stalled
        ? 'stalled'
        : recordedActive
          ? 'paused'
          : base.active
            ? 'working'
            : this.pauseUntilMs > this.now() || this.hasPendingFailureRetry()
              ? 'retrying'
              : 'idle';
    return {
      name: 'Timeline previews',
      state,
      active: base.active,
      queue: this.queue.slice(0, 20).map((segment) => ({
        channel: segment.channel,
        segmentStart: segment.segmentStart,
        segmentEnd: segment.segmentEnd,
      })),
      queueCount: this.queue.length,
      lastPass: base.lastPass,
      diagnosis: base.diagnosis,
      recordedActive,
      held: this.held,
      retentionDays: this.retentionDaysOf(),
      storageBytes: stats.bytes,
      cachedBytes: stats.cachedBytes,
      intervalSeconds: base.intervalSeconds,
      updatedAt: new Date(this.now()).toISOString(),
    };
  }

  private schedule(delayMs: number): void {
    if (this.stopped || this.held) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, delayMs);
    this.timer.unref?.();
  }

  /**
   * Re-check live consumers shortly without running discovery. This timer is
   * separate from the discovery timer above: while a viewer watches, only
   * the probe repeats, never the channel/recordings search.
   */
  private scheduleLiveRetry(): void {
    if (this.stopped || this.held) return;
    this.clearLiveRetry();
    this.liveRetryTimer = setTimeout(() => {
      this.liveRetryTimer = undefined;
      void this.pump();
    }, this.liveRetryMs);
    this.liveRetryTimer.unref?.();
  }

  private clearLiveRetry(): void {
    if (this.liveRetryTimer) clearTimeout(this.liveRetryTimer);
    this.liveRetryTimer = undefined;
  }

  /**
   * While a pass runs, probe for live viewers on an interval and cancel the
   * pass when one shows up: the device rejects new live setups while a
   * thumbnail download is open, so a pass that started just before a viewer
   * arrived must yield instead of finishing. One watcher at a time; the
   * generation bump on clear invalidates a probe still in flight, so a pass
   * that already settled is never cancelled after the fact.
   */
  private startLiveWatch(): void {
    if (!this.liveActive || this.liveWatchTimer || this.liveWatchMs <= 0) return;
    const generation = ++this.liveWatchGeneration;
    this.liveWatchPolling = false;
    this.liveWatchTimer = setInterval(() => {
      void this.pollLiveWatch(generation);
    }, this.liveWatchMs);
    this.liveWatchTimer.unref?.();
  }

  private clearLiveWatch(): void {
    if (this.liveWatchTimer) clearInterval(this.liveWatchTimer);
    this.liveWatchTimer = undefined;
    this.liveWatchGeneration += 1;
    this.liveWatchPolling = false;
  }

  private async pollLiveWatch(generation: number): Promise<void> {
    if (
      generation !== this.liveWatchGeneration ||
      !this.passActive ||
      this.liveWatchPolling ||
      this.stopped ||
      this.held
    ) {
      return;
    }
    this.liveWatchPolling = true;
    try {
      // Fail-open and silent: a broken probe reads as "not active" and must
      // neither cancel the pass nor warn on every watcher tick.
      const active = await this.readLiveActive(false);
      if (
        generation !== this.liveWatchGeneration ||
        !this.passActive ||
        this.stopped ||
        this.held ||
        !active
      ) {
        return;
      }
      // Clear before cancelling so the winding-down pass cannot be cancelled
      // again on the next tick; the 'cancelled' outcome requeues the segment.
      this.clearLiveWatch();
      void this.thumbnails.cancel();
    } finally {
      if (generation === this.liveWatchGeneration) this.liveWatchPolling = false;
    }
  }

  private async readDeviceNow(): Promise<number | null> {
    try {
      const value = await this.deviceTime();
      const ms = value ? deviceWallClockMs(value) : Number.NaN;
      return Number.isFinite(ms) ? ms : null;
    } catch {
      return null;
    }
  }

  private async reconcileQueue(deviceNowMs: number): Promise<void> {
    const retentionDays = this.retentionDaysOf();
    const windowStart = new Date(deviceNowMs - retentionDays * 86_400_000).toISOString();
    const windowEnd = new Date(deviceNowMs).toISOString();
    const candidates: ThumbnailSegment[] = [];
    let channels: Array<{ id: number }>;
    try {
      channels = await this.channels.list();
    } catch (error) {
      this.logger?.warn({
        reason: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    for (const channel of channels) {
      let items: RecordingItem[];
      try {
        const result = await this.recordings.search(channel.id, windowStart, windowEnd);
        items = result.items;
      } catch (error) {
        this.logger?.warn({
          channel: channel.id,
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      const inWindow = items.filter((item) => {
        const start = Date.parse(item.start);
        const end = Date.parse(item.end);
        return (
          Number.isFinite(start) &&
          Number.isFinite(end) &&
          end > start &&
          start >= deviceNowMs - retentionDays * 86_400_000 &&
          start <= deviceNowMs
        );
      });
      const newestStart = inWindow.reduce(
        (latest, item) => Math.max(latest, Date.parse(item.start)),
        -Infinity,
      );
      for (const item of inWindow) {
        const start = Date.parse(item.start);
        const end = Date.parse(item.end);
        const finalized = end <= deviceNowMs - this.finalizeGraceMs || start < newestStart;
        if (!finalized) continue;
        const segment: ThumbnailSegment = {
          channel: item.channel,
          segmentStart: item.start,
          segmentEnd: item.end,
          playbackUri: item.playbackUri,
          ...(item.size !== null && item.size !== undefined ? { size: item.size } : {}),
        };
        // A pass already running owns this segment until it settles: the
        // pass requeues it on failure/cancel, and on completion it must not
        // remain queued for another pass.
        if (this.passActive && segmentKey(segment) === this.passKey) continue;
        try {
          const progress = await this.thumbnails.progress(segment);
          // Corrupt segments are never retried; the manifest marking wins
          // over any completeness it also carries.
          if (progress.corrupt || progress.state === 'corrupt') continue;
          // A manifest built while the device was still recording covers a
          // clipped end; treat it as unfinished so it is extended to the real
          // end instead of leaving the newest minutes without previews. Even a
          // manifest that covers the end is unfinished without its playback
          // cache: previews without a cached copy are backfilled by re-indexing.
          const coversEnd =
            progress.complete &&
            progress.cachedBytes > 0 &&
            progress.manifestEnd !== null &&
            Date.parse(progress.manifestEnd) === Date.parse(segment.segmentEnd);
          if (coversEnd) continue;
        } catch {
          continue;
        }
        candidates.push(segment);
      }
    }

    candidates.sort((left, right) => Date.parse(right.segmentEnd) - Date.parse(left.segmentEnd));
    // Expired failure windows open their segment again; live ones stay out
    // of this rebuild so rediscovery cannot put a failed segment back at
    // the head. They are reconsidered once the window passes.
    this.pruneExpiredFailures();
    const seen = new Set<string>();
    this.queue = candidates.filter((segment) => {
      const key = segmentKey(segment);
      if (seen.has(key)) return false;
      seen.add(key);
      return this.failures.get(key) === undefined;
    });
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      // Coalesce: remember the request and re-run once below, so a kick
      // dropped during an in-flight probe is not lost.
      this.pumpRequested = true;
      return;
    }
    this.pumping = true;
    try {
      if (this.stopped || this.held || this.passActive) return;
      if (this.queue.length === 0) return;
      if (this.pauseUntilMs > this.now()) {
        this.schedule(Math.max(1_000, this.pauseUntilMs - this.now()));
        return;
      }
      if (this.recordedBusy()) return;
      if (await this.readLiveActive(true)) {
        // Gate at pass start: leave the queue untouched and re-check
        // shortly. A viewer arriving mid-pass is handled by the live
        // watcher in runPass, which cancels that pass.
        // Pump-only retry: arming the discovery timer here would re-run a
        // full discovery tick on every retry while a viewer watches.
        this.scheduleLiveRetry();
        return;
      }
      // State may have changed while the live probe was in flight.
      if (this.stopped || this.held || this.passActive || this.queue.length === 0) return;
      if (this.pauseUntilMs > this.now()) {
        this.schedule(Math.max(1_000, this.pauseUntilMs - this.now()));
        return;
      }
      if (this.recordedBusy()) return;
      const next = this.takeNextRunnable();
      if (!next) {
        // Every queued segment is inside its failure window. Wake for the
        // earliest retry, but no later than the next poll, so discovery of
        // new segments keeps its cadence.
        const retryAt = this.earliestFailureRetryAt();
        if (retryAt !== undefined) {
          const waitMs = Math.max(1_000, retryAt - this.now());
          this.schedule(Math.min(waitMs, this.pollMs));
        }
        return;
      }
      this.clearLiveRetry();
      this.passActive = true;
      this.passKey = segmentKey(next);
      void this.runPass(next);
    } catch (error) {
      this.logger?.warn({
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.pumping = false;
      if (this.pumpRequested) {
        this.pumpRequested = false;
        void this.pump();
      }
    }
  }

  /**
   * Live-consumer probe. Fail-open: a broken probe must not starve previews
   * forever, so a throw reads as "not active". Snapshot and watcher reads
   * stay silent to avoid warning on every poll.
   */
  private async readLiveActive(reportErrors: boolean): Promise<boolean> {
    if (!this.liveActive) return false;
    try {
      return await this.liveActive();
    } catch (error) {
      if (reportErrors) {
        this.logger?.warn({
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      return false;
    }
  }

  private async runPass(segment: ThumbnailSegment): Promise<void> {
    this.logger?.debug({
      channel: segment.channel,
      start: segment.segmentStart,
      end: segment.segmentEnd,
      queued: this.queue.length,
    });
    // ThumbnailPassResult.frames is the total manifest count after the pass,
    // so the manifest count before it separates a partial that advanced from
    // one stuck at a corrupt point with zero new frames. An unreadable
    // baseline fails open: only a known zero-progress partial is marked.
    let baselineFrames: number | null;
    try {
      baselineFrames = (await this.thumbnails.progress(segment)).frames.length;
    } catch {
      baselineFrames = null;
    }
    // Start watching only when the pass itself is about to run: index()
    // captures its cancelled-at-entry state before this point, so a watcher
    // cancel landing during the baseline read would be silently dropped.
    this.startLiveWatch();
    try {
      const result = await this.thumbnails.index(segment);
      // The pass has settled: stop the watcher before outcome handling so a
      // probe resolving now cannot cancel an already-finished pass.
      this.clearLiveWatch();
      const stuckPartial =
        result.outcome === 'partial' && baselineFrames !== null && result.frames <= baselineFrames;
      if (result.outcome === 'busy') {
        this.queue.unshift(segment);
        this.pauseUntilMs = this.now() + 5_000;
      } else if (result.outcome === 'error' || result.outcome === 'no-frames' || stuckPartial) {
        // Rotate to the back and skip on rediscovery for the failure window:
        // one bad segment must not head-of-line block the queue. The global
        // pause still applies to whatever runs next.
        const failedAt = this.markSegmentFailed(segment);
        this.pauseUntilMs = failedAt + ERROR_BACKOFF_MS;
      } else if (result.outcome === 'complete') {
        this.failures.delete(segmentKey(segment));
      } else if (result.outcome === 'cancelled' && !result.complete) {
        // The pass was cancelled (e.g. a user action preempted it); requeue
        // and resume once idle. The short pause keeps a cancellation from
        // spinning if it came from a manual cancel while the device is free.
        this.queue.unshift(segment);
        this.pauseUntilMs = this.now() + 5_000;
      }
      this.logger?.debug({
        channel: segment.channel,
        start: segment.segmentStart,
        outcome: result.outcome,
        frames: result.frames,
        complete: result.complete,
      });
    } catch (error) {
      const failedAt = this.markSegmentFailed(segment);
      this.pauseUntilMs = failedAt + ERROR_BACKOFF_MS;
      this.logger?.warn({
        channel: segment.channel,
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.clearLiveWatch();
      this.passActive = false;
      this.passKey = null;
      void this.pump();
    }
  }

  /** Rotate a failed segment to the back and bar its retry for the window. */
  private markSegmentFailed(segment: ThumbnailSegment): number {
    const failedAt = this.now();
    const key = segmentKey(segment);
    this.failures.set(key, failedAt + this.failureRetryMs);
    if (!this.queue.some((queued) => segmentKey(queued) === key)) {
      this.queue.push(segment);
    }
    return failedAt;
  }

  /**
   * Shift the head segment that may run now, rotating segments still inside
   * their failure window to the back. Undefined when every queued segment
   * is blocked (queue order is then unchanged) or the queue is empty.
   */
  private takeNextRunnable(): ThumbnailSegment | undefined {
    let rotations = this.queue.length;
    while (rotations > 0) {
      const candidate = this.queue.shift();
      if (!candidate) return undefined;
      if (this.isFailureBlocked(candidate)) {
        this.queue.push(candidate);
        rotations -= 1;
        continue;
      }
      return candidate;
    }
    return undefined;
  }

  /** True inside the failure window; an expired entry is pruned on encounter. */
  private isFailureBlocked(segment: ThumbnailSegment): boolean {
    const key = segmentKey(segment);
    const retryAt = this.failures.get(key);
    if (retryAt === undefined) return false;
    if (retryAt > this.now()) return true;
    this.failures.delete(key);
    return false;
  }

  private earliestFailureRetryAt(): number | undefined {
    let earliest: number | undefined;
    for (const segment of this.queue) {
      const retryAt = this.failures.get(segmentKey(segment));
      if (retryAt !== undefined && retryAt > this.now()) {
        earliest = earliest === undefined ? retryAt : Math.min(earliest, retryAt);
      }
    }
    return earliest;
  }

  private pruneExpiredFailures(): void {
    const nowMs = this.now();
    for (const [key, retryAt] of this.failures) {
      if (retryAt <= nowMs) this.failures.delete(key);
    }
  }

  private hasPendingFailureRetry(): boolean {
    this.pruneExpiredFailures();
    return this.failures.size > 0;
  }
}

/**
 * Same key shape as thumbnail-index's (unexported) keyFor: channel plus the
 * parsed segment start, so equivalent timestamp spellings share one entry.
 */
function segmentKey(segment: ThumbnailSegment): string {
  return `${segment.channel}/${Date.parse(segment.segmentStart)}`;
}

/**
 * The archive labels segments in the device's wall-clock time, not in UTC. An
 * NVR whose clock is set to a non-UTC zone reports `2026-12-09T22:12:26-06:00`
 * while its newest segment ends at `2026-12-09T22:12`, so finalization and
 * retention must compare against that wall clock. Parsing the ISO instant
 * would put the device six hours ahead and mark the still-recording segment
 * finalized at a truncated end.
 */
function deviceWallClockMs(value: string): number {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/.exec(value);
  const ms = Date.parse(match ? `${match[1]}Z` : value);
  return Number.isFinite(ms) ? ms : Number.NaN;
}
