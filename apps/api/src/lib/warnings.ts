import type { HealthDocument } from './health.js';
import type { SystemNetwork, SystemTime } from './system.js';

export interface WarningItem {
  id: 'ntp' | 'clock' | 'storage' | 'upnp' | 'offline' | 'media';
  severity: 'warn' | 'info';
  message: string;
  href: string;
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
      message: `The device clock is off by ${Math.abs(Math.round(clock.skewSeconds))} seconds.`,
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
