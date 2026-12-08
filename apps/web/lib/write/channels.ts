import { apiFetch } from '../api';

export async function updateChannelName(
  channelId: number,
  name: string,
  csrfToken: string,
  expectedHash?: string,
): Promise<{ ok: true; channel: { id: number; name: string }; hash: string }> {
  return apiFetch(`/api/channels/${channelId}`, {
    method: 'PUT',
    body: JSON.stringify({ name, ...(expectedHash ? { expectedHash } : {}) }),
    csrfToken,
  });
}
