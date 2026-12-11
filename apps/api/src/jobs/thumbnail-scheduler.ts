import type { AppConfig } from '../config.js';
import type { RecordingItem } from '../isapi/recordings.js';
import type { ThumbnailLastPass, ThumbnailSegment, Thumbnails } from './thumbnail-index.js';

/** Two minutes behind the device clock is enough for the last write to settle. */
const FINALIZE_GRACE_MS = 2 * 60_000;
/** After a device error, wait before trying the queue again. */
const ERROR_BACKOFF_MS = 60_000;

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
  /** True while the single recorded-stream slot is held by playback, an export, or a snapshot. */
  recordedActive: boolean;
  /** True when the operator paused previews from the Tasks page. */
  held: boolean;
  retentionDays: number;
  storageBytes: number;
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
  /** True while playback, an export, or a snapshot holds the recorded slot. */
  recordedBusy: () => boolean;
  /** Device clock, not the server clock. */
  deviceTime: () => Promise<string | null>;
  logger?: ThumbnailSchedulerLogger;
  now?: () => number;
  pollMs?: number;
  retentionDays?: number | (() => number);
  finalizeGraceMs?: number;
  /**
   * Start in the operator-paused state: no discovery or passes until
   * `resume()`. The shipped wiring sets this so a fresh container does not
   * immediately add a continuous recorded stream on top of live view
   * (device stability experiment, 2026-12-10).
   */
  startPaused?: boolean;
}

/**
 * Discovers finalized segments and feeds them to the thumbnail indexer as a
 * background task. Nothing else may start an index pass. Passes run alongside
 * live view; they yield only when another consumer holds the single recorded
 * stream slot (playback, an export, or a snapshot).
 */
export class ThumbnailScheduler {
  private readonly thumbnails: Thumbnails;
  private readonly channels: ThumbnailSchedulerOptions['channels'];
  private readonly recordings: ThumbnailSchedulerOptions['recordings'];
  private readonly recordedBusy: () => boolean;
  private readonly deviceTime: () => Promise<string | null>;
  private readonly logger: ThumbnailSchedulerLogger | undefined;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly retentionDaysOf: () => number;
  private readonly finalizeGraceMs: number;
  private queue: ThumbnailSegment[] = [];
  private timer: NodeJS.Timeout | undefined;
  private discovering = false;
  private running = false;
  private stopped = false;
  private passActive = false;
  private pauseUntilMs = 0;
  private held = false;

  constructor(options: ThumbnailSchedulerOptions) {
    this.thumbnails = options.thumbnails;
    this.channels = options.channels;
    this.recordings = options.recordings;
    this.recordedBusy = options.recordedBusy;
    this.deviceTime = options.deviceTime;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.pollMs = options.pollMs ?? options.config.THUMBNAIL_POLL_SECONDS * 1_000;
    const retention = options.retentionDays ?? options.config.THUMBNAIL_RETENTION_DAYS;
    this.retentionDaysOf = typeof retention === 'function' ? retention : () => retention;
    this.finalizeGraceMs = options.finalizeGraceMs ?? FINALIZE_GRACE_MS;
    this.held = options.startPaused ?? false;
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
    this.queue = [];
    void this.thumbnails.cancel();
  }

  /** Wake the scheduler when the recorded slot frees up. */
  kick(): void {
    if (this.stopped) return;
    this.pump();
  }

  /** Operator pause: stop rendering and leave the device alone until resumed. */
  pause(): void {
    if (this.held) return;
    this.held = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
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
      this.pump();
    } catch (error) {
      this.logger?.warn({
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.discovering = false;
      this.schedule(this.pollMs);
    }
  }

  /** Snapshot for the Scheduled tasks page. */
  async snapshot(): Promise<ScheduledTasksDocument> {
    const [base, stats] = await Promise.all([this.thumbnails.queue(), this.thumbnails.stats()]);
    const recordedActive = this.recordedBusy();
    const state: ScheduledTaskState = this.held
      ? 'held'
      : base.diagnosis.stalled
        ? 'stalled'
        : recordedActive
          ? 'paused'
          : base.active
            ? 'working'
            : this.pauseUntilMs > this.now()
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
        };
        try {
          const progress = await this.thumbnails.progress(segment);
          // A manifest built while the device was still recording covers a
          // clipped end; treat it as unfinished so it is extended to the real
          // end instead of leaving the newest minutes without previews.
          const coversEnd =
            progress.complete &&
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
    const seen = new Set<string>();
    this.queue = candidates.filter((segment) => {
      const key = `${segment.channel}/${segment.segmentStart}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    this.pump();
  }

  private pump(): void {
    if (this.stopped || this.held || this.passActive) return;
    if (this.queue.length === 0) return;
    if (this.pauseUntilMs > this.now()) {
      this.schedule(Math.max(1_000, this.pauseUntilMs - this.now()));
      return;
    }
    if (this.recordedBusy()) return;
    const next = this.queue.shift();
    if (!next) return;
    this.passActive = true;
    void this.runPass(next);
  }

  private async runPass(segment: ThumbnailSegment): Promise<void> {
    this.logger?.debug({
      channel: segment.channel,
      start: segment.segmentStart,
      end: segment.segmentEnd,
      queued: this.queue.length,
    });
    try {
      const result = await this.thumbnails.index(segment);
      if (result.outcome === 'busy') {
        this.queue.unshift(segment);
        this.pauseUntilMs = this.now() + 5_000;
      } else if (result.outcome === 'error' || result.outcome === 'no-frames') {
        this.pauseUntilMs = this.now() + ERROR_BACKOFF_MS;
      } else if (result.outcome === 'cancelled' && !result.complete) {
        // A recorded-slot consumer (playback, export, or snapshot) preempted
        // the pass; resume once it is idle. The short pause keeps a
        // cancellation from spinning if it came from a manual cancel while
        // the device is free.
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
      this.pauseUntilMs = this.now() + ERROR_BACKOFF_MS;
      this.logger?.warn({
        channel: segment.channel,
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.passActive = false;
      this.pump();
    }
  }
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
