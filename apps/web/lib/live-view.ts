import { apiFetch } from './api';

/**
 * Announce a live viewer before go2rtc connects, so the background preview
 * task releases the NVR's single streaming session in time.
 */
export function setLiveView(id: string, active: boolean, csrfToken: string): Promise<void> {
  return apiFetch<void>('/api/live-view', {
    method: 'POST',
    csrfToken,
    body: JSON.stringify({ id, active }),
    keepalive: true,
    // This is a best-effort hint for the preview task. A 401 here must not
    // send the operator to the login page mid-playback; the health poll still
    // reports an expired session.
    allowUnauthorized: true,
  }).catch(() => undefined);
}
