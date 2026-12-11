import { ENDPOINTS } from '../isapi/endpoints.js';
import type { RequestOptions } from '../isapi/client.js';
import { IsapiLockedError } from '../isapi/errors.js';
import { asArray, asRecord, child, numberValue, textValue, type XmlRecord } from '../isapi/xml.js';
import { parseDeviceChannels } from './channels.js';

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

/** The media plane (go2rtc) is separate from the NVR; it can fail on its own. */
export interface MediaHealth {
  reachable: boolean;
  checkedAt: string;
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
  warnings: string[];
}

export interface HealthServiceOptions {
  ttlMs?: number;
  now?: () => number;
  /** Cheap go2rtc reachability probe; omitted in unit tests that do not care. */
  mediaCheck?: () => Promise<boolean>;
  /**
   * Called once when a build follows a degraded one. A rebooted NVR leaves
   * stale media producers behind, so the caller rebuilds the live streams here
   * instead of waiting for the next scheduled sync.
   */
  onRecovered?: (document: HealthDocument) => void;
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
  private readonly mediaCheck: (() => Promise<boolean>) | undefined;
  private readonly onRecovered: ((document: HealthDocument) => void) | undefined;
  private cached: HealthDocument | undefined;
  private cachedAt = 0;
  private inflight: Promise<HealthDocument> | undefined;
  /** Undefined until the first build, so boot is not treated as a recovery. */
  private wasDegraded: boolean | undefined;
  /** Device uptime at the previous build; a drop means the device rebooted. */
  private lastUptimeSeconds: number | null | undefined;

  constructor(client: HealthClient, options: HealthServiceOptions = {}) {
    this.client = client;
    this.ttlMs = options.ttlMs ?? 10_000;
    this.now = options.now ?? Date.now;
    this.mediaCheck = options.mediaCheck;
    this.onRecovered = options.onRecovered;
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
        const rebooted =
          document.uptimeSeconds !== null &&
          this.lastUptimeSeconds !== null &&
          this.lastUptimeSeconds !== undefined &&
          document.uptimeSeconds < this.lastUptimeSeconds;
        if ((this.wasDegraded === true || rebooted) && !document.degraded) {
          this.onRecovered?.(document);
        }
        if (document.uptimeSeconds !== null) {
          this.lastUptimeSeconds = document.uptimeSeconds;
        }
        this.wasDegraded = document.degraded;
        this.cached = document;
        this.cachedAt = this.now();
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

  private async build(nowMs: number): Promise<HealthDocument> {
    const [results, mediaReachable] = await Promise.all([
      Promise.allSettled(FETCHES.map(({ path }) => this.client.get(path))),
      this.mediaCheck ? this.mediaCheck().catch(() => false) : Promise.resolve(null),
    ]);

    const warnings = results.flatMap((result, index) =>
      result.status === 'rejected' ? [FETCHES[index]?.name ?? 'unknown'] : [],
    );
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
      media: mediaReachable === null ? null : { reachable: mediaReachable, checkedAt: serverTime },
      ...toStatus(value('status')),
      warnings,
    };
  }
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
