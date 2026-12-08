import { apiFetch } from '../api';

export interface NtpServerInput {
  hostName: string;
  portNo: number;
}

export interface NtpProbeResult {
  host: string;
  port: number;
  serverTime: string;
  offsetMs: number;
  stratum: number;
  synchronized: boolean;
}

export async function updateNtpServer(
  input: NtpServerInput,
  csrfToken: string,
): Promise<{ ok: true; ntp: NtpServerInput; timeMode: 'NTP'; hash: string }> {
  return apiFetch('/api/system/time/ntp', {
    method: 'PUT',
    body: JSON.stringify(input),
    csrfToken,
  });
}

export async function checkNtpServer(
  input: NtpServerInput,
  csrfToken: string,
): Promise<NtpProbeResult & { ok: true }> {
  return apiFetch('/api/system/time/ntp/check', {
    method: 'POST',
    body: JSON.stringify(input),
    csrfToken,
  });
}

export async function updateTimezone(
  timeZone: string,
  csrfToken: string,
): Promise<{
  ok: true;
  timeZone: string;
  localTime: string | null;
  clockOk: boolean | null;
  clockSkewSeconds: number | null;
}> {
  return apiFetch('/api/system/time/zone', {
    method: 'PUT',
    body: JSON.stringify({ timeZone }),
    csrfToken,
  });
}

export async function updateUpnp(
  enabled: boolean,
  csrfToken: string,
): Promise<{ ok: true; enabled: boolean }> {
  return apiFetch('/api/system/network/upnp', {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
    csrfToken,
  });
}
