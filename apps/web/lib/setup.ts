import { apiFetch } from './api';

export interface SetupStatus {
  required: boolean;
  reason?: 'missing' | 'invalid_config';
  message?: string | null;
}

export interface ConnectionInput {
  host: string;
  user: string;
  password?: string;
  httpPort: number;
  rtspPort: number;
}

export function fetchSetupStatus(): Promise<SetupStatus> {
  return apiFetch<SetupStatus>('/api/setup', { allowUnauthorized: true });
}

export function testFirstRunConnection(input: ConnectionInput): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>('/api/setup/test', {
    method: 'POST',
    body: JSON.stringify(input),
    allowUnauthorized: true,
  });
}

export function saveFirstRunConnection(input: ConnectionInput & { password: string }): Promise<{
  restarting: boolean;
}> {
  return apiFetch('/api/setup', {
    method: 'POST',
    body: JSON.stringify(input),
    allowUnauthorized: true,
  });
}

/** Wait through the supervised API restart, then let the caller continue. */
export async function waitForConfigured(timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const status = await fetchSetupStatus();
      if (!status.required) return true;
    } catch {
      // The API is restarting; retry.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}
