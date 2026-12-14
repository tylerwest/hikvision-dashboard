export interface SystemCpu {
  description: string | null;
  utilization: number | null;
}

export interface SystemMemory {
  description: string | null;
  usageMb: number | null;
  availableMb: number | null;
}

/**
 * Mirrors `GET /api/system/info`. Serial, MAC, and the configured address are
 * operational facts shown on the system card.
 */
export interface SystemInfo {
  deviceName: string | null;
  model: string | null;
  firmware: string | null;
  firmwareReleasedDate: string | null;
  encoder: string | null;
  encoderReleasedDate: string | null;
  deviceType: string | null;
  serialNumber?: string;
  macAddress?: string;
  address?: string;
  uptimeSeconds: number | null;
  cpu: SystemCpu | null;
  memory: SystemMemory | null;
}

/** Mirrors `GET /api/system/throughput` (container counters only, no NVR contact). */
export interface SystemThroughput {
  networkRxBytesPerSecond: number | null;
  sampledAt: string;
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
  ntpServers: NtpServer[];
  ntpConfigured: boolean;
  recommendedNtp?: { hostName: string; portNo: number };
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
  smart?: SystemHddSmart | null;
}

export interface SystemStorage {
  hdd: SystemHdd[];
  workMode: string | null;
  rolling: boolean;
  capacityMb: number;
  freeMb: number;
  usedMb: number;
  freeKnown: boolean;
  ok: boolean;
}

export interface SystemUser {
  id: number | null;
  userName: string;
  userLevel: string | null;
  inherent: boolean;
}

export interface TimezonePreset {
  id: string;
  group: string;
  label: string;
  token: string;
}

/** The firmware drops the `+` before a DST offset on read-back. */
export function canonicalTimezone(token: string): string {
  const parts = [...token.matchAll(/([A-Za-z]+)([+-]?)(\d{1,2}):(\d{2}):(\d{2})/g)].map((match) => {
    const [, name = '', sign = '', hour = '0', minute = '00', second = '00'] = match;
    return (
      `${name.toUpperCase()}${sign === '-' ? '-' : '+'}` +
      `${hour.padStart(2, '0')}:${minute}:${second}`
    );
  });
  return parts.length > 0 ? parts.join('|') : token.trim().toUpperCase();
}

export interface SystemWarning {
  id: 'ntp' | 'clock' | 'storage' | 'upnp' | 'offline' | 'media';
  severity: 'warn' | 'info';
  message: string;
  href: string;
}

/** Probes the warnings route depends on, in stable reporting order. */
export type WarningSource = 'health' | 'network' | 'time';

/** Mirrors the `GET /api/warnings` success body. */
export interface WarningsResponse {
  warnings: SystemWarning[];
  incomplete: boolean;
  unavailable: WarningSource[];
}

export function formatStorage(megabytes: number | null | undefined): string {
  if (megabytes === null || megabytes === undefined) return 'Unknown';
  if (!Number.isFinite(megabytes) || megabytes <= 0) return '0 MB';
  if (megabytes >= 1024 * 1024) return `${(megabytes / (1024 * 1024)).toFixed(2)} TB`;
  if (megabytes >= 1024) return `${(megabytes / 1024).toFixed(1)} GB`;
  return `${megabytes.toFixed(0)} MB`;
}

/** Exact device value, separated for readability: `953,869 MB`. */
export function formatStorageExact(megabytes: number | null | undefined): string {
  if (megabytes === null || megabytes === undefined) return 'Unknown';
  if (!Number.isFinite(megabytes)) return 'Unknown';
  return `${Math.round(megabytes).toLocaleString('en-US')} MB`;
}

/** Both the exact MB value and the scaled unit: `953,869 MB (931.5 GB)`. */
export function formatStorageDetailed(megabytes: number | null | undefined): string {
  const exact = formatStorageExact(megabytes);
  if (exact === 'Unknown') return exact;
  const scaled = formatStorage(megabytes);
  return exact === scaled ? exact : `${exact} (${scaled})`;
}

export function formatFreeSpace(megabytes: number | null | undefined): string {
  if (megabytes === null || megabytes === undefined) return 'Unknown';
  if (!Number.isFinite(megabytes)) return 'Unknown';
  return `${formatStorage(megabytes)} free`;
}

/** Byte rate in decimal units: `12.5 MB/s`, `512 KB/s`, `850 B/s`. */
export function formatThroughput(bytesPerSecond: number | null | undefined): string {
  if (bytesPerSecond === null || bytesPerSecond === undefined) return 'Unknown';
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond < 0) return 'Unknown';
  if (bytesPerSecond >= 1_000_000) {
    const megabytesPerSecond = bytesPerSecond / 1_000_000;
    const shown =
      megabytesPerSecond >= 100
        ? `${Math.round(megabytesPerSecond)}`
        : megabytesPerSecond >= 10
          ? megabytesPerSecond.toFixed(1)
          : megabytesPerSecond.toFixed(2);
    return `${shown} MB/s`;
  }
  if (bytesPerSecond >= 1_000) {
    const kilobytesPerSecond = bytesPerSecond / 1_000;
    return `${kilobytesPerSecond >= 100 ? Math.round(kilobytesPerSecond) : kilobytesPerSecond.toFixed(1)} KB/s`;
  }
  return `${Math.round(bytesPerSecond)} B/s`;
}

export function formatUptime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return 'Unknown';
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  if (days > 0) return `${days}d ${hours}h`;
  const minutes = Math.floor((seconds % 3_600) / 60);
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

export function formatSkew(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return 'Unknown';
  const absolute = Math.abs(seconds);
  const direction = seconds < 0 ? 'behind' : 'ahead';
  if (absolute < 120) return `${absolute}s ${direction}`;
  if (absolute < 7_200) return `${Math.round(absolute / 60)} minutes ${direction}`;
  if (absolute < 172_800) return `${Math.round(absolute / 3_600)} hours ${direction}`;
  return `${Math.round(absolute / 86_400)} days ${direction}`;
}

export function formatDay(value: string | null | undefined): string {
  if (!value) return 'Unknown';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value.slice(0, 10) || 'Unknown';
  return parsed.toISOString().slice(0, 10);
}

/**
 * Show the device's own wall-clock time. `localTime` already carries the
 * device offset, so converting to UTC would display a different time than the
 * NVR, its recordings, and its on-screen display.
 */
export function formatDeviceLocal(value: string | null | undefined): string {
  if (!value) return 'Unknown';
  const match = value.match(
    /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?([+-]\d{2}:\d{2}|Z)$/,
  );
  if (!match) return value;
  const offset = match[3] === 'Z' ? 'UTC+00:00' : `UTC${match[3]}`;
  return `${match[1]} ${match[2]} (${offset})`;
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return 'Unknown';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, ' UTC');
}
