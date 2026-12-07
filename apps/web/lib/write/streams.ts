import { apiFetch } from '../api';

export interface StreamWriteInput {
  width: number;
  height: number;
  bitrateKbps: number;
  frameRate: number;
  expectedHash?: string;
}

export async function updateStream(
  channelId: number,
  kind: 'main' | 'sub',
  input: StreamWriteInput,
  csrfToken: string,
): Promise<{ ok: true; stream: string; params: Record<string, number>; hash: string }> {
  return apiFetch(`/api/channels/${channelId}/streams/${kind}`, {
    method: 'PUT',
    body: JSON.stringify(input),
    csrfToken,
  });
}

export const ALLOWED_RESOLUTIONS = [
  { width: 2560, height: 1440, label: '2560×1440' },
  { width: 1920, height: 1080, label: '1920×1080' },
  { width: 1280, height: 720, label: '1280×720' },
  { width: 640, height: 480, label: '640×480' },
] as const;
