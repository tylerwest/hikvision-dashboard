import { ENDPOINTS } from '../isapi/endpoints.js';
import type { RequestOptions } from '../isapi/client.js';
import { IsapiDeviceError, IsapiError, IsapiHttpError, IsapiLockedError } from '../isapi/errors.js';
import { asArray, asRecord, child, numberValue, textValue, type XmlRecord } from '../isapi/xml.js';
import { parseDeviceChannels } from './channels.js';
import { RxThroughputSampler, type RxBytesReader } from './throughput.js';

export interface HealthClient {
  get<T>(path: string, options?: RequestOptions): Promise<T>;
}

export interface DeviceHealth {
  model: string;
  firmware: string;
  deviceType: string;
}

export interface ClockHealth {
  deviceTime: string;
  serverTime: string;
  skewSeconds: number;
  ok: boolean;
}

export interface StorageHealth {
  status: string;
  capacityMb: number;
  freeMb: number;
  usedMb: number;
  /** Active allocation mode; `quota` overwrites the oldest footage when full. */
  workMode: string | null;
  rolling: boolean;
  ok: boolean;
}

export interface ChannelHealth {
  id: number;
  name: string;
  online: boolean;
  main?: number;
  sub?: number;
}

/** One go2rtc stream's producer/consumer counts. Source URLs are never included. */
export interface MediaStreamHealth {
  name: string;
  producers: number;
  consumers: number;
}

/** The media plane (go2rtc) is separate from the NVR; it can fail on its own. */
export interface MediaHealth {
  reachable: boolean;
  checkedAt: string;
  /** Per-stream counts when the probe could list go2rtc streams. */
  streams?: MediaStreamHealth[];
}

/** Minimal logger shape; a Pino child logger satisfies it. */
export interface HealthLogger {
  info: (fields: object, message?: string) => void;
  warn: (fields: object, message?: string) => void;
}

/** One failed endpoint fetch in the most recent build. Safe to log and show. */
export interface EndpointFailure {
  name: string;
  code: string;
  status?: number;
  subStatusCode?: string;
  retryAfterSeconds?: number;
  consecutive: number;
}

export interface HealthDocument {
  degraded: boolean;
  checkedAt: string;
  /** Set when the device reports a locked account; distinct from offline. */
  accountLock: { retryAfterSeconds: number } | null;
  device: DeviceHealth | null;
  clock: ClockHealth | null;
  storage: StorageHealth | null;
  channels: ChannelHealth[];
  media: MediaHealth | null;
  /** Seconds since the device booted; null when the status read failed. */
  uptimeSeconds: number | null;
  /** Free RAM in MB as the device reports it; null when unavailable. */
  memoryAvailableMb: number | null;
  /**
   * Smoothed inbound byte rate of this process's network namespace
   * (bytes/second). In the shipped container that is dominated by streams
   * downloaded from the NVR. Null until two samples exist or when the
   * counters are unavailable.
   */
  networkRxBytesPerSecond: number | null;
  warnings: string[];
}

interface PreviousHealth {
  degraded: boolean;
  clockOk: boolean | null;
  storageOk: boolean | null;
  mediaReachable: boolean | null;
  locked: boolean;
  channels: Map<number, { online: boolean; name: string }>;
  mediaStreams: Map<string, MediaStreamHealth>;
}

export interface HealthServiceOptions {
  ttlMs?: number;
  now?: () => number;
  logger?: HealthLogger;
  /**
   * Cheap go2rtc probe; omitted in unit tests that do not care. A bare
   * boolean is reachability only; the object form also carries per-stream
   * producer/consumer counts for transition detection.
   */
  mediaCheck?: () =>
    | Promise<boolean | { reachable: boolean; streams?: MediaStreamHealth[] }>
    | boolean
    | { reachable: boolean; streams?: MediaStreamHealth[] };
  /**
   * Called once when a build follows a degraded one. A rebooted NVR leaves
   * stale media producers behind, so the caller rebuilds the live streams here
   * instead of waiting for the next scheduled sync.
   */
  onRecovered?: (document: HealthDocument) => void;
  /**
   * Called when device uptime drops between two successful samples, i.e. the
   * NVR rebooted. Never called for a steady or rising uptime.
   */
  onReboot?: (uptimeSeconds: { before: number; after: number }) => void;
  /** Receive-counter source for the throughput sample. Test seam. */
  readRxBytes?: RxBytesReader;
}

const FETCHES = [
  { name: 'deviceInfo', path: ENDPOINTS.deviceInfo },
  { name: 'channelsStatus', path: ENDPOINTS.channelsStatus },
  { name: 'channels', path: ENDPOINTS.channels },
  { name: 'storage', path: ENDPOINTS.storage },
  { name: 'time', path: ENDPOINTS.time },
  { name: 'status', path: ENDPOINTS.status },
] as const;

const CLOCK_TOLERANCE_SECONDS = 120;

export class HealthService {
  private readonly client: HealthClient;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly mediaCheck: HealthServiceOptions['mediaCheck'];
  private readonly onRecovered: ((document: HealthDocument) => void) | undefined;
  private readonly onReboot:
    ((uptimeSeconds: { before: number; after: number }) => void) | undefined;
  private readonly logger: HealthLogger | undefined;
  private readonly failureCounts = new Map<string, number>();
  private lastFailures: EndpointFailure[] = [];
  private previous: PreviousHealth | undefined;
  private readonly transitionRing: Array<Record<string, unknown>> = [];
  private cached: HealthDocument | undefined;
  private cachedAt = 0;
  private inflight: Promise<HealthDocument> | undefined;
  /** Undefined until the first build, so boot is not treated as a recovery. */
  private wasDegraded: boolean | undefined;
  /** Device uptime at the previous build; a drop means the device rebooted. */
  private lastUptimeSeconds: number | null | undefined;
  private readonly throughput: RxThroughputSampler;

  constructor(client: HealthClient, options: HealthServiceOptions = {}) {
    this.client = client;
    this.ttlMs = options.ttlMs ?? 10_000;
    this.now = options.now ?? Date.now;
    this.mediaCheck = options.mediaCheck;
    this.onRecovered = options.onRecovered;
    this.onReboot = options.onReboot;
    this.logger = options.logger;
    this.throughput = new RxThroughputSampler(options.readRxBytes);
  }

  /** Bounded ring of state transitions (newest last), for diagnostics. */
  transitions(limit = 100): Array<Record<string, unknown>> {
    return this.transitionRing.slice(-limit);
  }

  /** Consecutive failure count per endpoint name from the latest builds. */
  failureCountsSnapshot(): Record<string, number> {
    return Object.fromEntries(this.failureCounts);
  }

  /**
   * Sample the throughput counter without building health or contacting the
   * device, so the footer poll costs no ISAPI requests.
   */
  sampleThroughput(): number | null {
    return this.throughput.update(this.now());
  }

  async get(): Promise<HealthDocument> {
    const now = this.now();
    if (this.cached && now - this.cachedAt < this.ttlMs) {
      return this.cached;
    }
    if (this.inflight) {
      return this.inflight;
    }

    this.inflight = this.build(now)
      .then((document) => {
        // Recovery is either a degraded→healthy transition within our own
        // polling, or device uptime dropping between builds. The uptime
        // check also catches a reboot that happened entirely between polls
        // (dashboard closed during the outage), where no degraded build
        // was ever observed.
        const previousUptime = this.lastUptimeSeconds;
        const uptimeSeconds = document.uptimeSeconds;
        const rebooted =
          uptimeSeconds !== null &&
          previousUptime !== null &&
          previousUptime !== undefined &&
          uptimeSeconds < previousUptime;
        this.logTransitions(document, rebooted, previousUptime);
        const recovered = (this.wasDegraded === true || rebooted) && !document.degraded;
        // Commit the new state before invoking callbacks: a throwing callback
        // must not make get() reject or re-detect the same drop next poll.
        if (document.uptimeSeconds !== null) {
          this.lastUptimeSeconds = document.uptimeSeconds;
        }
        this.wasDegraded = document.degraded;
        this.cached = document;
        this.cachedAt = this.now();

        if (
          rebooted &&
          uptimeSeconds !== null &&
          previousUptime !== null &&
          previousUptime !== undefined
        ) {
          try {
            this.onReboot?.({ before: previousUptime, after: uptimeSeconds });
          } catch (error) {
            this.logger?.warn({ err: error }, 'health reboot callback failed');
          }
        }
        if (recovered) {
          try {
            this.onRecovered?.(document);
          } catch (error) {
            this.logger?.warn({ err: error }, 'health recovery callback failed');
          }
        }
        return document;
      })
      .finally(() => {
        this.inflight = undefined;
      });
    return this.inflight;
  }

  invalidate(): void {
    this.cached = undefined;
    this.cachedAt = 0;
  }

  /**
   * Emit one log line per state change (never per poll) and keep the bounded
   * transition ring for diagnostics. Steady-state polls stay silent; the
   * lines that matter for instability are degraded/recovered, reboot,
   * clock, storage, lock, media reachability, channel flips, and streams
   * left with consumers but no producer.
   */
  private logTransitions(
    document: HealthDocument,
    rebooted: boolean,
    previousUptime: number | null | undefined,
  ): void {
    const prev = this.previous;
    const emit = (level: 'info' | 'warn', event: string, fields: Record<string, unknown>) => {
      const record = { at: document.checkedAt, event, ...fields };
      this.transitionRing.push(record);
      if (this.transitionRing.length > 100) this.transitionRing.shift();
      this.logger?.[level](record, event);
    };

    if (rebooted) {
      emit('warn', 'device.reboot_detected', {
        previousUptimeSeconds: previousUptime ?? null,
        uptimeSeconds: document.uptimeSeconds,
      });
    }
    if (prev?.degraded !== document.degraded) {
      if (document.degraded) {
        emit('warn', 'device.degraded', {
          failures: this.lastFailures,
          warnings: document.warnings,
        });
      } else if (prev) {
        emit('info', 'device.recovered', {
          rebooted,
          uptimeSeconds: document.uptimeSeconds,
          memoryAvailableMb: document.memoryAvailableMb,
        });
      }
    }

    const locked = document.accountLock !== null;
    if (locked && !(prev?.locked ?? false)) {
      emit('warn', 'device.locked', {
        retryAfterSeconds: document.accountLock?.retryAfterSeconds ?? null,
      });
    } else if (!locked && prev?.locked) {
      emit('info', 'device.lock_cleared', {});
    }

    if (prev) {
      const clockOk = document.clock?.ok ?? null;
      if (prev.clockOk === true && clockOk === false) {
        emit('warn', 'clock.unhealthy', {
          skewSeconds: document.clock?.skewSeconds ?? null,
          deviceTime: document.clock?.deviceTime ?? null,
          serverTime: document.clock?.serverTime ?? null,
        });
      } else if (prev.clockOk === false && clockOk === true) {
        emit('info', 'clock.recovered', { skewSeconds: document.clock?.skewSeconds ?? null });
      }

      const storageOk = document.storage?.ok ?? null;
      if (prev.storageOk === true && storageOk === false) {
        emit('warn', 'storage.unhealthy', {
          status: document.storage?.status ?? null,
          freeMb: document.storage?.freeMb ?? null,
          capacityMb: document.storage?.capacityMb ?? null,
        });
      } else if (prev.storageOk === false && storageOk === true) {
        emit('info', 'storage.recovered', { status: document.storage?.status ?? null });
      }

      // Channel flips during a degraded build are explained by the outage
      // itself; logging each one would bury the degraded/recovered pair.
      if (!prev.degraded && !document.degraded) {
        for (const channel of document.channels) {
          const before = prev.channels.get(channel.id);
          if (!before || before.online === channel.online) continue;
          emit(
            channel.online ? 'info' : 'warn',
            channel.online ? 'channel.online' : 'channel.offline',
            {
              channel: channel.id,
              name: channel.name,
            },
          );
        }
      }
    }

    const mediaReachable = document.media?.reachable ?? null;
    if (mediaReachable !== null && prev?.mediaReachable !== mediaReachable) {
      if (mediaReachable === false) {
        emit('warn', 'media.unreachable', {});
      } else if (prev) {
        emit('info', 'media.recovered', {});
      }
    }
    if (prev && document.media?.streams) {
      for (const stream of document.media.streams) {
        const before = prev.mediaStreams.get(stream.name);
        const producerless = stream.producers === 0 && stream.consumers > 0;
        const wasProducerless =
          before !== undefined && before.producers === 0 && before.consumers > 0;
        if (producerless && !wasProducerless) {
          emit('warn', 'media.producerless', {
            stream: stream.name,
            producers: stream.producers,
            consumers: stream.consumers,
          });
        } else if (!producerless && wasProducerless) {
          emit('info', 'media.producer_restored', {
            stream: stream.name,
            producers: stream.producers,
            consumers: stream.consumers,
          });
        }
      }
    }

    this.previous = {
      degraded: document.degraded,
      clockOk: document.clock?.ok ?? null,
      storageOk: document.storage?.ok ?? null,
      mediaReachable,
      locked,
      channels: new Map(
        document.channels.map((channel) => [
          channel.id,
          { online: channel.online, name: channel.name },
        ]),
      ),
      mediaStreams: new Map((document.media?.streams ?? []).map((s) => [s.name, s])),
    };
  }

  private async probeMedia(): Promise<{
    reachable: boolean;
    streams?: MediaStreamHealth[];
  } | null> {
    if (!this.mediaCheck) return null;
    try {
      const result = await this.mediaCheck();
      return typeof result === 'boolean' ? { reachable: result } : result;
    } catch {
      return { reachable: false };
    }
  }

  private async build(nowMs: number): Promise<HealthDocument> {
    const [results, mediaProbe] = await Promise.all([
      Promise.allSettled(FETCHES.map(({ path }) => this.client.get(path))),
      this.probeMedia(),
    ]);

    const warnings = results.flatMap((result, index) =>
      result.status === 'rejected' ? [FETCHES[index]?.name ?? 'unknown'] : [],
    );
    this.lastFailures = results.flatMap((result, index) => {
      const name = FETCHES[index]?.name ?? 'unknown';
      if (result.status === 'fulfilled') {
        this.failureCounts.delete(name);
        return [];
      }
      const consecutive = (this.failureCounts.get(name) ?? 0) + 1;
      this.failureCounts.set(name, consecutive);
      return [endpointFailure(name, result.reason, consecutive)];
    });
    const locked = results.find(
      (result): result is PromiseRejectedResult =>
        result.status === 'rejected' && result.reason instanceof IsapiLockedError,
    );
    const accountLock =
      locked && locked.reason instanceof IsapiLockedError
        ? { retryAfterSeconds: locked.reason.retryAfterSeconds }
        : null;

    const value = (name: (typeof FETCHES)[number]['name']): unknown => {
      const index = FETCHES.findIndex((entry) => entry.name === name);
      const result = index >= 0 ? results[index] : undefined;
      return result?.status === 'fulfilled' ? result.value : undefined;
    };

    const device = toDevice(value('deviceInfo'));
    const serverTime = new Date(nowMs).toISOString();
    const clock = toClock(value('time'), serverTime);
    const storage = toStorage(value('storage'));
    const channels = parseDeviceChannels(value('channelsStatus'), value('channels')).map(
      (channel): ChannelHealth => ({
        id: channel.id,
        name: channel.name,
        online: channel.online,
        ...(channel.online && channel.streamIds[0] !== undefined
          ? { main: channel.streamIds[0] }
          : {}),
        ...(channel.online && channel.streamIds[1] !== undefined
          ? { sub: channel.streamIds[1] }
          : {}),
      }),
    );

    return {
      degraded: device === null,
      checkedAt: serverTime,
      accountLock,
      device,
      clock,
      storage,
      channels,
      media:
        mediaProbe === null
          ? null
          : {
              reachable: mediaProbe.reachable,
              checkedAt: serverTime,
              ...(mediaProbe.streams ? { streams: mediaProbe.streams } : {}),
            },
      ...toStatus(value('status')),
      networkRxBytesPerSecond: this.throughput.update(this.now()),
      warnings,
    };
  }
}

/** Reduce a fetch failure to log-safe fields: codes only, never messages or bodies. */
function endpointFailure(name: string, reason: unknown, consecutive: number): EndpointFailure {
  if (reason instanceof IsapiLockedError) {
    return {
      name,
      code: 'device_locked',
      retryAfterSeconds: reason.retryAfterSeconds,
      consecutive,
    };
  }
  if (reason instanceof IsapiDeviceError) {
    return {
      name,
      code: 'device_error',
      status: reason.statusCode,
      ...(reason.subStatusCode ? { subStatusCode: reason.subStatusCode } : {}),
      consecutive,
    };
  }
  if (reason instanceof IsapiHttpError) {
    return { name, code: 'http_error', status: reason.status, consecutive };
  }
  if (reason instanceof IsapiError) {
    return { name, code: reason.code, consecutive };
  }
  return { name, code: 'unknown', consecutive };
}

/**
 * Uptime is the clearest signal that the device rebooted on its own; the
 * operator sees it in the health strip. Memory is reported for the same reason:
 * a device that boots with almost none free is about to restart under load.
 */
function toStatus(document: unknown): {
  uptimeSeconds: number | null;
  memoryAvailableMb: number | null;
} {
  const root = asRecord(asRecord(document).DeviceStatus);
  const memory = asRecord(asRecord(child(root, 'MemoryList')).Memory);
  return {
    uptimeSeconds: numberValue(child(root, 'deviceUpTime')) ?? null,
    memoryAvailableMb: numberValue(child(memory, 'memoryAvailable')) ?? null,
  };
}

function toDevice(document: unknown): DeviceHealth | null {
  const root = asRecord(asRecord(document).DeviceInfo);
  const model = textValue(child(root, 'model'));
  if (!model) return null;

  const firmwareVersion = textValue(child(root, 'firmwareVersion')) ?? '';
  const firmwareReleased = textValue(child(root, 'firmwareReleasedDate')) ?? '';
  return {
    model,
    firmware: [firmwareVersion, firmwareReleased].filter(Boolean).join(' '),
    deviceType: textValue(child(root, 'deviceType')) ?? '',
  };
}

function toClock(document: unknown, serverTime: string): ClockHealth | null {
  const root = asRecord(asRecord(document).Time);
  const deviceTime = textValue(child(root, 'localTime'));
  if (!deviceTime) return null;

  const deviceMs = Date.parse(deviceTime);
  const skewSeconds = Number.isNaN(deviceMs)
    ? 0
    : Math.round((deviceMs - Date.parse(serverTime)) / 1000);

  return {
    deviceTime,
    serverTime,
    skewSeconds,
    ok: !Number.isNaN(deviceMs) && Math.abs(skewSeconds) <= CLOCK_TOLERANCE_SECONDS,
  };
}

function toStorage(document: unknown): StorageHealth | null {
  const root = asRecord(asRecord(document).storage);
  const hdds = asArray<XmlRecord>(asRecord(root.hddList).hdd);
  if (hdds.length === 0) return null;

  const capacityMb = hdds.reduce((sum, hdd) => sum + (numberValue(child(hdd, 'capacity')) ?? 0), 0);
  const freeMb = hdds.reduce((sum, hdd) => sum + (numberValue(child(hdd, 'freeSpace')) ?? 0), 0);
  const status = textValue(child(hdds[0], 'status')) ?? 'unknown';
  const allOk = hdds.every((hdd) => textValue(child(hdd, 'status'))?.toLowerCase() === 'ok');
  const workMode = textValue(child(root, 'workMode')) ?? null;
  const rolling = workMode?.toLowerCase() === 'quota';

  return {
    status,
    capacityMb,
    freeMb,
    usedMb: Math.max(capacityMb - freeMb, 0),
    workMode,
    rolling,
    // Quota mode uses the whole volume and overwrites the oldest footage, so
    // a full disk with healthy hardware is not a fault.
    ok: allOk && (freeMb > 0 || rolling),
  };
}
