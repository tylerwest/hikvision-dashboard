import type { AppConfig } from '../config.js';
import type { ChannelInfo, ChannelService } from './channels.js';
import { rtspUrl, type Go2RtcClient, type Go2RtcLogger, type Go2RtcSyncResult } from './go2rtc.js';

export interface LiveStreamsServiceOptions {
  channels: ChannelService;
  go2rtc: Go2RtcClient;
  config: AppConfig;
  logger?: Go2RtcLogger;
  intervalMs?: number;
  /** First retry delay while go2rtc or the NVR is unavailable. */
  retryBaseMs?: number;
  /** Cap for the retry delay. */
  retryMaxMs?: number;
  /** Rebuild attempts after a recovery signal before giving up. */
  reconnectAttempts?: number;
  /** Delay between rebuild attempts while no channel reports online yet. */
  reconnectRetryDelayMs?: number;
}

/**
 * Keeps go2rtc's stream list aligned with the NVR's proxy channels.
 *
 * Sources are registered from the API process, not committed to YAML, so NVR
 * credentials stay in `/data/config.json`. Registration is idempotent: existing names are
 * left alone and only managed `chN_main` / `chN_sub` names are removed when a
 * channel goes offline.
 */
export class LiveStreamsService {
  private readonly channels: ChannelService;
  private readonly go2rtc: Go2RtcClient;
  private readonly config: AppConfig;
  private readonly logger: Go2RtcLogger | undefined;
  private readonly intervalMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly reconnectAttempts: number;
  private readonly reconnectRetryDelayMs: number;
  private timer: NodeJS.Timeout | undefined;
  private syncing: Promise<Go2RtcSyncResult> | undefined;
  /** Serializes sync and reconnect so they never write go2rtc concurrently. */
  private tail: Promise<unknown> = Promise.resolve();
  private active = false;
  private failures = 0;
  /** True when the last sync had no online channels, so it may be transient. */
  private desiredEmpty = false;

  constructor(options: LiveStreamsServiceOptions) {
    this.channels = options.channels;
    this.go2rtc = options.go2rtc;
    this.config = options.config;
    this.logger = options.logger;
    this.intervalMs = options.intervalMs ?? 5 * 60_000;
    this.retryBaseMs = options.retryBaseMs ?? 2_000;
    this.retryMaxMs = options.retryMaxMs ?? 60_000;
    this.reconnectAttempts = options.reconnectAttempts ?? 6;
    this.reconnectRetryDelayMs = options.reconnectRetryDelayMs ?? 10_000;
  }

  async sync(): Promise<Go2RtcSyncResult> {
    this.syncing ??= this.enqueue(() => this.runSync()).finally(() => {
      this.syncing = undefined;
    });
    return this.syncing;
  }

  /** Run `fn` after every previously queued sync/reconnect has settled. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Rebuild the managed sources after the device comes back. A rebooted NVR
   * leaves go2rtc holding a dead producer socket, so a plain sync (which only
   * adds missing names) would leave every tile frozen forever.
   */
  async reconnect(reason = 'device recovered'): Promise<void> {
    // Serialized with the periodic sync: a rebuild deleting/re-registering
    // sources while a sync lists and prunes the same names could leave a
    // stream missing until the next tick.
    await this.enqueue(() => this.rebuild(reason));
  }

  private async rebuild(reason: string): Promise<void> {
    try {
      // The first healthy build can precede the cameras reporting online
      // (PoE still booting): an empty desired set then is transient, not
      // "nothing to do" — retry briefly instead of giving up silently.
      for (let attempt = 0; attempt < this.reconnectAttempts; attempt += 1) {
        const channels = await this.channels.list();
        const desired = desiredStreams(channels, this.config);
        if (Object.keys(desired).length > 0) {
          this.desiredEmpty = false;
          const result = await this.go2rtc.restartStreams(desired);
          this.failures = 0;
          this.logger?.info(
            { reason, added: result.added.length, removed: result.removed.length },
            'live streams rebuilt',
          );
          return;
        }
        if (attempt + 1 < this.reconnectAttempts) {
          await new Promise((resolve) => setTimeout(resolve, this.reconnectRetryDelayMs));
        }
      }
      this.logger?.warn({ reason }, 'live stream rebuild skipped: no online channels yet');
    } catch (error: unknown) {
      // The periodic loop keeps retrying; a failed rebuild must never throw
      // into the health request that triggered it.
      this.logger?.warn({ reason: reasonOf(error) }, 'live stream rebuild failed');
    }
  }

  /**
   * Sync immediately, keep the list fresh after go2rtc/channel restarts, and
   * retry failures with backoff. The supervisor does not wait for go2rtc: this
   * loop is what makes a cold media plane or an absent NVR a non-event.
   */
  startPeriodic(intervalMs = this.intervalMs): void {
    if (this.active) return;
    this.active = true;
    this.failures = 0;
    this.schedule(0, intervalMs);
  }

  stopPeriodic(): void {
    this.active = false;
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(delayMs: number, intervalMs: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.attempt(intervalMs);
    }, delayMs);
    this.timer.unref?.();
  }

  private async attempt(intervalMs: number): Promise<void> {
    try {
      await this.sync();
      if (this.desiredEmpty) {
        // A cold NVR or a failed channel read yields nothing to register. Retry
        // on the short backoff rather than waiting a full interval, otherwise
        // live view stays blank until the next steady tick.
        this.failures += 1;
        const delay = Math.min(
          this.retryMaxMs,
          this.retryBaseMs * 2 ** Math.min(this.failures - 1, 16),
        );
        this.logger?.debug({ retryInMs: delay }, 'no live channels yet; retrying');
        if (this.active) this.schedule(delay, intervalMs);
        return;
      }
      this.failures = 0;
      if (this.active) this.schedule(intervalMs, intervalMs);
    } catch (error: unknown) {
      this.failures += 1;
      const delay = Math.min(
        this.retryMaxMs,
        this.retryBaseMs * 2 ** Math.min(this.failures - 1, 16),
      );
      this.logger?.warn(
        { reason: reasonOf(error), retryInMs: delay },
        'go2rtc sync failed; retrying',
      );
      if (this.active) this.schedule(delay, intervalMs);
    }
  }

  private async runSync(): Promise<Go2RtcSyncResult> {
    const channels = await this.channels.list();
    const desired = desiredStreams(channels, this.config);
    this.desiredEmpty = Object.keys(desired).length === 0;
    this.logger?.debug(
      {
        channels: channels.length,
        online: channels.filter((channel) => channel.online).length,
        desiredStreams: Object.keys(desired).length,
      },
      'live sync desired state',
    );
    return this.go2rtc.syncStreams(desired);
  }
}

export function desiredStreams(channels: ChannelInfo[], config: AppConfig): Record<string, string> {
  const desired: Record<string, string> = {};

  for (const channel of channels) {
    if (!channel.online) continue;
    const [mainStreamId, subStreamId] = channel.streamIds;
    if (channel.streams.main && mainStreamId !== undefined) {
      desired[channel.streams.main] = rtspUrl(config, mainStreamId);
    }
    if (channel.streams.sub && subStreamId !== undefined) {
      desired[channel.streams.sub] = rtspUrl(config, subStreamId);
    }
  }

  return desired;
}

function reasonOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
