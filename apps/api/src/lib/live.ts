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
  private timer: NodeJS.Timeout | undefined;
  private syncing: Promise<Go2RtcSyncResult> | undefined;
  private active = false;
  private failures = 0;

  constructor(options: LiveStreamsServiceOptions) {
    this.channels = options.channels;
    this.go2rtc = options.go2rtc;
    this.config = options.config;
    this.logger = options.logger;
    this.intervalMs = options.intervalMs ?? 5 * 60_000;
    this.retryBaseMs = options.retryBaseMs ?? 2_000;
    this.retryMaxMs = options.retryMaxMs ?? 60_000;
  }

  async sync(): Promise<Go2RtcSyncResult> {
    this.syncing ??= this.runSync().finally(() => {
      this.syncing = undefined;
    });
    return this.syncing;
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
    return this.go2rtc.syncStreams(desiredStreams(channels, this.config));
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
