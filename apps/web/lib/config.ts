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

/** Ask the device to restart. The connection may drop as it goes down. */
export function rebootDevice(
  csrfToken: string,
): Promise<{ ok: true; rebooting: true; connectionDropped?: boolean }> {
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
