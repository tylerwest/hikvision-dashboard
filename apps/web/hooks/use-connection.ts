'use client';

import { ApiError } from '../lib/api';
import { useHealth } from '../lib/query';
import type { ClockHealth } from '../lib/types';

export type ConnectionState =
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'device-offline'
  | 'media-offline'
  | 'locked'
  | 'api-offline'
  | 'api-error';

export interface ConnectionSummary {
  state: ConnectionState;
  /** Short label for the shell. */
  label: string;
  /** One sentence for the banner. */
  detail: string;
  tone: 'pending' | 'online' | 'warning' | 'offline';
  /** Short wrong-clock label for the header (e.g. `Clock 1970`), or null. */
  clockLabel: string | null;
}

/**
 * `Clock 1970` for a reset calendar, otherwise `Clock 5 min off` style.
 * Mirrors the API's clock wording: an unparseable device time (or a
 * non-finite skew) labels as unreadable instead of a bogus `Clock 0s off`.
 */
function clockLabelFor(clock: ClockHealth | null | undefined): string | null {
  if (!clock || clock.ok) return null;
  const deviceMs = Date.parse(clock.deviceTime);
  if (!Number.isFinite(deviceMs) || !Number.isFinite(clock.skewSeconds)) {
    return 'Clock unreadable';
  }
  const yearMatch = /^(\d{4})/.exec(clock.deviceTime.trim());
  const year = yearMatch ? Number(yearMatch[1]) : new Date(deviceMs).getUTCFullYear();
  if (year < 2020) return `Clock ${year}`;
  const absolute = Math.abs(clock.skewSeconds);
  if (absolute >= 86_400) return `Clock ${Math.round(absolute / 86_400)}d off`;
  if (absolute >= 3_600) return `Clock ${Math.round(absolute / 3_600)}h off`;
  if (absolute >= 120) return `Clock ${Math.round(absolute / 60)} min off`;
  return `Clock ${Math.round(absolute)}s off`;
}

/**
 * One reading of the health query for the whole shell. `degraded` from the API
 * only means the deviceInfo probe failed; a failed storage or media probe used
 * to leave the header saying "Connected", which is the wrong answer.
 */
export function useConnectionState(): ConnectionSummary {
  const health = useHealth();

  if (health.isPending) {
    return {
      state: 'connecting',
      label: 'Connecting',
      detail: 'Contacting the NVR.',
      tone: 'pending',
      clockLabel: null,
    };
  }

  if (health.isError) {
    if (health.error instanceof ApiError && health.error.status >= 500) {
      return {
        state: 'api-error',
        label: 'API error',
        detail: 'The dashboard API returned an error. Check the container log.',
        tone: 'offline',
        clockLabel: null,
      };
    }
    return {
      state: 'api-offline',
      label: 'Status unavailable',
      detail: 'The dashboard API is unreachable. Retrying every 30 seconds.',
      tone: 'offline',
      clockLabel: null,
    };
  }

  const data = health.data;
  // A degraded or locked reading is last-known, not live; do not present
  // its clock label in the header as if it were current.
  const clockLabel = data?.degraded || data?.accountLock ? null : clockLabelFor(data?.clock);
  if (data?.accountLock) {
    return {
      state: 'locked',
      label: 'Account locked',
      detail: 'The NVR locked the account after failed sign-ins.',
      tone: 'warning',
      clockLabel,
    };
  }
  if (data?.degraded) {
    return {
      state: 'device-offline',
      label: 'Device offline',
      detail: 'The NVR is unreachable. Showing the shell with the last known state.',
      tone: 'offline',
      clockLabel,
    };
  }
  if (data?.media && !data.media.reachable) {
    return {
      state: 'media-offline',
      label: 'Media offline',
      detail: 'The media server is unreachable. Live and playback video will not play.',
      tone: 'warning',
      clockLabel,
    };
  }
  if ((data?.warnings.length ?? 0) > 0) {
    return {
      state: 'degraded',
      label: 'Some checks failed',
      detail: `Some device checks failed: ${data?.warnings.join(', ')}.`,
      tone: 'warning',
      clockLabel,
    };
  }

  return {
    state: 'connected',
    label: 'Connected',
    detail: 'The NVR and media server are reachable.',
    tone: 'online',
    clockLabel,
  };
}
