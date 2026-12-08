import type { RequestOptions } from '../isapi/client.js';
import { ENDPOINTS } from '../isapi/endpoints.js';
import {
  asArray,
  asRecord,
  booleanValue,
  child,
  numberValue,
  textValue,
  type XmlRecord,
} from '../isapi/xml.js';

export interface SystemClient {
  get<T>(path: string, options?: RequestOptions): Promise<T>;
}

export interface SystemCpu {
  description: string | null;
  utilization: number | null;
}

export interface SystemMemory {
  description: string | null;
  usageMb: number | null;
  availableMb: number | null;
}

export interface SystemInfo {
  deviceName: string | null;
  model: string | null;
  firmware: string | null;
  firmwareReleasedDate: string | null;
  encoder: string | null;
  encoderReleasedDate: string | null;
  deviceType: string | null;
  /** Device identifiers are operational facts, shown on the system card. */
  serialNumber?: string;
  macAddress?: string;
  uptimeSeconds: number | null;
  cpu: SystemCpu | null;
  memory: SystemMemory | null;
}

export interface NtpServer {
  id: number | null;
  addressingType: string | null;
  hostName: string | null;
  portNo: number | null;
}

export interface SystemTime {
  timeMode: string | null;
  localTime: string | null;
  timeZone: string | null;
  serverTime: string;
  skewSeconds: number | null;
  ok: boolean;
  /** NTP servers configured on the device. Empty when none is reachable. */
  ntpServers: NtpServer[];
  /** True when at least one server has a usable host name. */
  ntpConfigured: boolean;
}

export interface SystemNetwork {
  ipAddress: string | null;
  subnetMask: string | null;
  gateway: string | null;
  primaryDns: string | null;
  secondaryDns: string | null;
  addressingType: string | null;
  macAddress: string | null;
  upnpEnabled?: boolean | null;
}

export interface SystemHddSmart {
  temperatureC: number | null;
  powerOnDays: number | null;
  selfEvaluation: string | null;
  overallEvaluation: string | null;
  selfTestStatus: string | null;
}

export interface SystemHdd {
  id: number | null;
  name: string | null;
  status: string | null;
  type: string | null;
  capacityMb: number | null;
  freeMb: number | null;
  property: string | null;
  /** SMART data when the firmware exposes it for this disk. */
  smart: SystemHddSmart | null;
}

export interface SystemStorage {
  hdd: SystemHdd[];
  workMode: string | null;
  /** Quota mode overwrites the oldest footage when the disk is full. */
  rolling: boolean;
  capacityMb: number;
  freeMb: number;
  /** Capacity minus reported free space. Zero free means "used = capacity". */
  usedMb: number;
  /** False when the device reports 0 MB free; the UI explains why. */
  freeKnown: boolean;
  ok: boolean;
}

export interface SystemUser {
  id: number | null;
  userName: string;
  userLevel: string | null;
  inherent: boolean;
}

export interface SystemServiceOptions {
  ttlMs?: number;
  now?: () => number;
}

const DEFAULT_TTL_MS = 20_000;
const CLOCK_TOLERANCE_SECONDS = 120;

/** Read-only ISAPI system data with a short per-section cache. */
export class SystemService {
  private readonly client: SystemClient;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { value: unknown; at: number }>();
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(client: SystemClient, options: SystemServiceOptions = {}) {
    this.client = client;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  info(): Promise<SystemInfo> {
    return this.cached('info', async () => {
      const [deviceDocument, statusDocument] = await Promise.all([
        this.client.get(ENDPOINTS.deviceInfo),
        this.client.get(ENDPOINTS.status).catch(() => undefined),
      ]);
      return toInfo(deviceDocument, statusDocument);
    });
  }

  time(): Promise<SystemTime> {
    return this.cached('time', async () => {
      const [timeResult, ntpResult] = await Promise.allSettled([
        this.client.get(ENDPOINTS.time),
        this.client.get(ENDPOINTS.ntpServers),
      ]);
      if (timeResult.status === 'rejected') throw timeResult.reason;

      // Some firmware only exposes the single slot, not the collection. Fall
      // back to slot 1 so a configured server is not reported as missing.
      let ntpDocument = ntpResult.status === 'fulfilled' ? ntpResult.value : undefined;
      if (ntpDocument === undefined) {
        ntpDocument = await this.client.get(ENDPOINTS.ntpServer).catch(() => undefined);
      }

      return toTime(timeResult.value, new Date(this.now()).toISOString(), ntpDocument);
    });
  }

  network(): Promise<SystemNetwork> {
    return this.cached('network', async () => {
      const [networkResult, upnpResult] = await Promise.allSettled([
        this.client.get(ENDPOINTS.network),
        this.client.get(ENDPOINTS.upnp),
      ]);

      if (networkResult.status === 'rejected' && upnpResult.status === 'rejected') {
        throw networkResult.reason;
      }

      return toNetwork(
        networkResult.status === 'fulfilled' ? networkResult.value : undefined,
        upnpResult.status === 'fulfilled' ? upnpResult.value : undefined,
      );
    });
  }

  storage(): Promise<SystemStorage> {
    return this.cached('storage', async () => {
      const storage = toStorage(await this.client.get(ENDPOINTS.storage));
      const smart = await Promise.allSettled(
        storage.hdd.map((disk) =>
          disk.id === null
            ? Promise.resolve(null)
            : this.client.get<unknown>(smartStatusPath(disk.id)),
        ),
      );

      return {
        ...storage,
        hdd: storage.hdd.map((disk, index) => {
          const result = smart[index];
          return {
            ...disk,
            smart: result?.status === 'fulfilled' ? toSmart(result.value) : null,
          };
        }),
      };
    });
  }

  users(): Promise<SystemUser[]> {
    return this.cached('users', async () => toUsers(await this.client.get(ENDPOINTS.users)));
  }

  invalidate(): void {
    this.cache.clear();
    this.inflight.clear();
  }

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const now = this.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < this.ttlMs) return Promise.resolve(hit.value as T);

    const pending = this.inflight.get(key) as Promise<T> | undefined;
    if (pending) return pending;

    const promise = load()
      .then((value) => {
        this.cache.set(key, { value, at: this.now() });
        return value;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }
}

export function toInfo(deviceDocument: unknown, statusDocument: unknown): SystemInfo {
  const root = asRecord(asRecord(deviceDocument).DeviceInfo);
  const status = asRecord(asRecord(statusDocument).DeviceStatus);
  const cpuEntry = asArray<XmlRecord>(asRecord(status.CPUList).CPU)[0];
  const memoryEntry = asArray<XmlRecord>(asRecord(status.MemoryList).Memory)[0];

  const serialNumber = textValue(child(root, 'serialNumber'));
  const macAddress = textValue(child(root, 'macAddress'));

  return {
    deviceName: textValue(child(root, 'deviceName')) ?? null,
    model: textValue(child(root, 'model')) ?? null,
    firmware: textValue(child(root, 'firmwareVersion')) ?? null,
    firmwareReleasedDate: textValue(child(root, 'firmwareReleasedDate')) ?? null,
    encoder: textValue(child(root, 'encoderVersion')) ?? null,
    encoderReleasedDate: textValue(child(root, 'encoderReleasedDate')) ?? null,
    deviceType: textValue(child(root, 'deviceType')) ?? null,
    ...(serialNumber ? { serialNumber } : {}),
    ...(macAddress ? { macAddress } : {}),
    uptimeSeconds: numberValue(child(status, 'deviceUpTime')) ?? null,
    cpu: cpuEntry
      ? {
          description: textValue(child(cpuEntry, 'cpuDescription')) ?? null,
          utilization: numberValue(child(cpuEntry, 'cpuUtilization')) ?? null,
        }
      : null,
    memory: memoryEntry
      ? {
          description: textValue(child(memoryEntry, 'memoryDescription')) ?? null,
          usageMb: numberValue(child(memoryEntry, 'memoryUsage')) ?? null,
          availableMb: numberValue(child(memoryEntry, 'memoryAvailable')) ?? null,
        }
      : null,
  };
}

export function toTime(
  timeDocument: unknown,
  serverTime: string,
  ntpDocument?: unknown,
): SystemTime {
  const root = asRecord(asRecord(timeDocument).Time);
  const localTime = textValue(child(root, 'localTime')) ?? null;
  const localMs = localTime ? Date.parse(localTime) : Number.NaN;
  const serverMs = Date.parse(serverTime);
  const skewSeconds =
    Number.isNaN(localMs) || Number.isNaN(serverMs)
      ? null
      : Math.round((localMs - serverMs) / 1000);
  const ntpServers = ntpDocument === undefined ? [] : toNtpServers(ntpDocument);

  return {
    timeMode: textValue(child(root, 'timeMode')) ?? null,
    localTime,
    timeZone: textValue(child(root, 'timeZone')) ?? null,
    serverTime,
    skewSeconds,
    ok: skewSeconds !== null && Math.abs(skewSeconds) <= CLOCK_TOLERANCE_SECONDS,
    ntpServers,
    ntpConfigured: ntpServers.some((server) => Boolean(server.hostName)),
  };
}

/**
 * The firmware can return either `<NTPServerList>` from the collection route or
 * a bare `<NTPServer>` from `/ntpServers/1`. Accept both.
 */
export function toNtpServers(ntpDocument: unknown): NtpServer[] {
  const root = asRecord(ntpDocument);
  const fromList = asArray<XmlRecord>(asRecord(root.NTPServerList).NTPServer);
  const single = asArray<XmlRecord>(root.NTPServer);
  return [...fromList, ...single]
    .map((entry): NtpServer => ({
      id: numberValue(child(entry, 'id')) ?? null,
      addressingType: textValue(child(entry, 'addressingType')) ?? null,
      hostName: textValue(child(entry, 'hostName')) ?? textValue(child(entry, 'ipAddress')) ?? null,
      portNo: numberValue(child(entry, 'portNo')) ?? null,
    }))
    .filter((server) => server.id !== null || server.hostName !== null);
}

export function toNetwork(networkDocument: unknown, upnpDocument: unknown): SystemNetwork {
  const list = asRecord(asRecord(networkDocument).NetworkInterfaceList);
  const iface = asArray<XmlRecord>(list.NetworkInterface)[0];
  const ip = asRecord(child(iface, 'IPAddress'));
  const gateway = asRecord(child(ip, 'DefaultGateway'));
  const upnpRoot = asRecord(asRecord(upnpDocument).UPnP);

  return {
    ipAddress: textValue(child(ip, 'ipAddress')) ?? null,
    subnetMask: textValue(child(ip, 'subnetMask')) ?? null,
    gateway: textValue(child(gateway, 'ipAddress')) ?? null,
    primaryDns: textValue(child(asRecord(child(ip, 'PrimaryDNS')), 'ipAddress')) ?? null,
    secondaryDns: textValue(child(asRecord(child(ip, 'SecondaryDNS')), 'ipAddress')) ?? null,
    addressingType: textValue(child(ip, 'addressingType')) ?? null,
    macAddress: textValue(child(asRecord(child(iface, 'Link')), 'MACAddress')) ?? null,
    upnpEnabled: booleanValue(child(upnpRoot, 'enabled')) ?? null,
  };
}

export function toStorage(storageDocument: unknown): SystemStorage {
  const root = asRecord(asRecord(storageDocument).storage);
  const hdd = asArray<XmlRecord>(asRecord(root.hddList).hdd).map((entry): SystemHdd => ({
    id: numberValue(child(entry, 'id')) ?? null,
    name: textValue(child(entry, 'hddName')) ?? null,
    status: textValue(child(entry, 'status')) ?? null,
    type: textValue(child(entry, 'hddType')) ?? null,
    capacityMb: numberValue(child(entry, 'capacity')) ?? null,
    freeMb: numberValue(child(entry, 'freeSpace')) ?? null,
    property: textValue(child(entry, 'property')) ?? null,
    smart: null,
  }));

  const capacityMb = hdd.reduce((sum, entry) => sum + (entry.capacityMb ?? 0), 0);
  const freeMb = hdd.reduce((sum, entry) => sum + (entry.freeMb ?? 0), 0);
  const statusOk = hdd.length > 0 && hdd.every((entry) => entry.status?.toLowerCase() === 'ok');
  const workMode = textValue(child(root, 'workMode')) ?? null;
  const rolling = workMode?.toLowerCase() === 'quota';

  return {
    hdd,
    workMode,
    rolling,
    capacityMb,
    freeMb,
    usedMb: Math.max(capacityMb - freeMb, 0),
    freeKnown: freeMb > 0,
    ok: statusOk && (freeMb > 0 || rolling),
  };
}

export function toSmart(smartDocument: unknown): SystemHddSmart | null {
  const root = asRecord(asRecord(smartDocument).SmartTestStatus);
  if (Object.keys(root).length === 0) return null;

  return {
    temperatureC: numberValue(child(root, 'temprature')) ?? null,
    powerOnDays: numberValue(child(root, 'powerOnDay')) ?? null,
    selfEvaluation: textValue(child(root, 'selfEvaluaingStatus')) ?? null,
    overallEvaluation: textValue(child(root, 'allEvaluaingStatus')) ?? null,
    selfTestStatus: textValue(child(root, 'selfTestStatus')) ?? null,
  };
}

function smartStatusPath(id: number): string {
  return `/ISAPI/ContentMgmt/Storage/hdd/${id}/SMARTTest/status`;
}

export function toUsers(usersDocument: unknown): SystemUser[] {
  const list = asRecord(asRecord(usersDocument).UserList);
  return asArray<XmlRecord>(list.User)
    .map((user): SystemUser | null => {
      const userName = textValue(child(user, 'userName'));
      if (!userName) return null;
      return {
        id: numberValue(child(user, 'id')) ?? null,
        userName,
        userLevel: textValue(child(user, 'userLevel')) ?? null,
        inherent: booleanValue(child(asRecord(child(user, 'attribute')), 'inherent')) === true,
      };
    })
    .filter((user): user is SystemUser => user !== null);
}
