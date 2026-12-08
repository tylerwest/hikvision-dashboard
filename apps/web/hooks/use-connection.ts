'use client';

import { ApiError } from '../lib/api';
import { useHealth } from '../lib/query';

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
    };
  }

  if (health.isError) {
    if (health.error instanceof ApiError && health.error.status >= 500) {
      return {
        state: 'api-error',
        label: 'API error',
        detail: 'The dashboard API returned an error. Check the container log.',
        tone: 'offline',
      };
    }
    return {
      state: 'api-offline',
      label: 'Status unavailable',
      detail: 'The dashboard API is unreachable. Retrying every 30 seconds.',
      tone: 'offline',
    };
  }

  const data = health.data;
  if (data?.accountLock) {
    return {
      state: 'locked',
      label: 'Account locked',
      detail: 'The NVR locked the account after failed sign-ins.',
      tone: 'warning',
    };
  }
  if (data?.degraded) {
    return {
      state: 'device-offline',
      label: 'Device offline',
      detail: 'The NVR is unreachable. Showing the shell with the last known state.',
      tone: 'offline',
    };
  }
  if (data?.media && !data.media.reachable) {
    return {
      state: 'media-offline',
      label: 'Media offline',
      detail: 'The media server is unreachable. Live and playback video will not play.',
      tone: 'warning',
    };
  }
  if ((data?.warnings.length ?? 0) > 0) {
    return {
      state: 'degraded',
      label: 'Some checks failed',
      detail: `Some device checks failed: ${data?.warnings.join(', ')}.`,
      tone: 'warning',
    };
  }

  return {
    state: 'connected',
    label: 'Connected',
    detail: 'The NVR and media server are reachable.',
    tone: 'online',
  };
}
