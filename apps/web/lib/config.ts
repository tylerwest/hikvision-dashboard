import { apiFetch } from './api';
import type { ConnectionInput } from './setup';

export interface PublicDeviceConfig {
  version: 1;
  nvr: {
    host: string;
    user: string;
    httpPort: number;
    rtspPort: number;
    hasPassword: true;
  };
  thumbnails: { retentionDays: number };
  bandwidth?: { maxMbPerSecond: number; backgroundPercent: number };
  updatedAt?: string;
}

export interface DeploymentFacts {
  configPath: string;
  apiPort: number;
  go2rtcUrl: string;
  exportDir: string;
  auditLogPath: string;
  nodeEnv: string;
}

export interface ConfigurationDocument {
  config: PublicDeviceConfig;
  deployment: DeploymentFacts;
}

export function fetchConfiguration(): Promise<ConfigurationDocument> {
  return apiFetch<ConfigurationDocument>('/api/config');
}

export function testConfiguration(
  input: ConnectionInput,
  csrfToken: string,
): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>('/api/config/test', {
    method: 'POST',
    body: JSON.stringify(input),
    csrfToken,
  });
}

export function saveConfiguration(
  input: ConnectionInput,
  csrfToken: string,
): Promise<{ restarting: boolean }> {
  return apiFetch('/api/config', {
    method: 'PUT',
    body: JSON.stringify(input),
    csrfToken,
  });
}

export interface RebootResult {
  ok: true;
  rebooting: true;
  /** True when the API confirmed the device accepted the restart. */
  confirmed: boolean;
  /** True when the connection dropped before confirmation arrived. */
  connectionDropped?: boolean;
}

/**
 * Ask the device to restart. Confirmed means the device acknowledged;
 * unconfirmed with `connectionDropped` means the request landed but the
 * acknowledgement was lost as the device went down. A 502 `reboot_failed`
 * response rejects instead.
 */
export function rebootDevice(csrfToken: string): Promise<RebootResult> {
  return apiFetch('/api/system/reboot', {
    method: 'POST',
    body: JSON.stringify({}),
    csrfToken,
  });
}

/** Save the preview retention window; older previews are pruned right away. */
export function saveThumbnailRetention(
  retentionDays: number,
  csrfToken: string,
): Promise<{ retentionDays: number }> {
  return apiFetch('/api/config/thumbnails', {
    method: 'PUT',
    body: JSON.stringify({ retentionDays }),
    csrfToken,
  });
}

/** Save the NVR download cap shared by preview downloads. */
export function saveBandwidth(
  maxMbPerSecond: number,
  backgroundPercent: number,
  csrfToken: string,
): Promise<{ maxMbPerSecond: number; backgroundPercent: number }> {
  return apiFetch('/api/config/bandwidth', {
    method: 'PUT',
    body: JSON.stringify({ maxMbPerSecond, backgroundPercent }),
    csrfToken,
  });
}
