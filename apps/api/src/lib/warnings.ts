import type { ClockHealth, HealthDocument } from './health.js';
import type { SystemNetwork, SystemTime } from './system.js';

export interface WarningItem {
  id: 'ntp' | 'clock' | 'storage' | 'upnp' | 'offline' | 'media';
  severity: 'warn' | 'info';
  message: string;
  href: string;
}

/** Alias matching the `/api/warnings` response wording. */
export type SystemWarning = WarningItem;

/** Probes the warnings route depends on, in stable reporting order. */
export const WARNING_SOURCES = ['health', 'network', 'time'] as const;

/** A probe the warnings route depends on; failures are reported, not hidden. */
export type WarningSource = (typeof WARNING_SOURCES)[number];

export interface WarningsResponse {
  warnings: SystemWarning[];
  incomplete: boolean;
  unavailable: WarningSource[];
}

/**
 * Derive the warning list from the health and system read models. This is a
 * pure function on purpose: no second cache, and the `/api/warnings` route
 * reuses the SystemService caches for the values it needs.
 */
export function buildWarnings(input: {
  health?: HealthDocument | undefined;
  network?: SystemNetwork | undefined;
  time?: SystemTime | undefined;
  nowMs: number;
}): WarningItem[] {
  const warnings: WarningItem[] = [];
  const time = input.time;
  if (time && time.timeMode?.toUpperCase() === 'NTP' && !time.ntpConfigured) {
    warnings.push({
      id: 'ntp',
      severity: 'warn',
      message: 'The device is in NTP mode but no NTP server is configured.',
      href: '/system/time',
    });
  }

  const clock = input.health?.clock;
  if (clock && !clock.ok) {
    warnings.push({
      id: 'clock',
      severity: 'warn',
      message: clockMessage(clock),
      href: '/system/time',
    });
  }

  const storage = input.health?.storage;
  if (storage && !storage.ok) {
    warnings.push({
      id: 'storage',
      severity: 'warn',
      message:
        storage.freeMb <= 0
          ? 'Storage is full and is not set to overwrite the oldest recordings.'
          : `Storage status is ${storage.status}.`,
      href: '/system/storage',
    });
  }

  if (input.network?.upnpEnabled === true) {
    warnings.push({
      id: 'upnp',
      severity: 'warn',
      message: 'UPnP is enabled. Disable it unless the device must map its own ports.',
      href: '/system/network',
    });
  }

  const offline = input.health?.channels.filter((channel) => !channel.online).length ?? 0;
  if (offline > 0) {
    warnings.push({
      id: 'offline',
      severity: 'info',
      message: `${offline} channel${offline === 1 ? '' : 's'} offline.`,
      href: '/channels',
    });
  }

  const media = input.health?.media;
  if (media && !media.reachable) {
    warnings.push({
      id: 'media',
      severity: 'warn',
      message: 'Live and playback media is unreachable.',
      href: '/',
    });
  }

  return warnings;
}

const ONE_DAY_SECONDS = 24 * 60 * 60;
const THIRTY_DAYS_SECONDS = 30 * ONE_DAY_SECONDS;

/**
 * Human-readable clock skew. A wildly wrong calendar (e.g. 1970 after a hard
 * reboot) is not a minute count; name the device time so the operator can
 * correct it. Otherwise speak in days/minutes/seconds with the direction.
 * `skewSeconds` is device time minus server time, so negative means behind.
 */
function clockMessage(clock: ClockHealth): string {
  const deviceYear = deviceYearOf(clock.deviceTime);
  // Never read "0 seconds ahead" or "NaN seconds ahead" for unreadable input.
  if (!Number.isFinite(clock.skewSeconds) || !Number.isFinite(deviceYear)) {
    return 'The dashboard could not read the device clock; set the date and time on the device.';
  }

  if (deviceYear < 2020 || Math.abs(clock.skewSeconds) > THIRTY_DAYS_SECONDS) {
    return `The device clock is set to ${clock.deviceTime}; set the date and time on the device.`;
  }

  const direction = clock.skewSeconds < 0 ? 'behind' : 'ahead';
  const absSkew = Math.abs(clock.skewSeconds);
  if (absSkew >= ONE_DAY_SECONDS) {
    const days = Math.round(absSkew / ONE_DAY_SECONDS);
    return `The device clock is ${days} day${days === 1 ? '' : 's'} ${direction}.`;
  }
  if (absSkew >= 120) {
    const minutes = Math.round(absSkew / 60);
    return `The device clock is ${minutes} minutes ${direction}.`;
  }

  const seconds = Math.abs(Math.round(clock.skewSeconds));
  return `The device clock is ${seconds} second${seconds === 1 ? '' : 's'} ${direction}.`;
}

function deviceYearOf(deviceTime: string): number {
  const leadingYear = /^(\d{4})/.exec(deviceTime.trim());
  if (leadingYear) return Number(leadingYear[1]);
  const deviceMs = Date.parse(deviceTime);
  return Number.isNaN(deviceMs) ? Number.NaN : new Date(deviceMs).getUTCFullYear();
}
