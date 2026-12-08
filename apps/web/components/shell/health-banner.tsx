'use client';

import { useConnectionState } from '@/hooks/use-connection';
import { useHealth } from '@/lib/query';

/**
 * Keep the shell visible when the API, the NVR, or the media plane is
 * unavailable. Each failure has its own sentence so the operator knows what to
 * check; the health query retries on its own.
 */
export function HealthBanner() {
  const health = useHealth();
  const connection = useConnectionState();
  const locked = health.data?.accountLock;

  if (connection.state === 'connecting' || connection.state === 'connected') {
    return null;
  }

  if (connection.state === 'locked' && locked) {
    const minutes = Math.max(1, Math.ceil(locked.retryAfterSeconds / 60));
    return (
      <div className="banner banner-warning" role="status">
        <span className="banner-icon" aria-hidden="true">
          !
        </span>
        <p>
          Device account locked. Wait {minutes} minute{minutes === 1 ? '' : 's'}, then sign in
          again; do not retry.
        </p>
      </div>
    );
  }

  return (
    <div
      className={`banner ${connection.tone === 'offline' ? 'banner-info' : 'banner-warning'}`}
      role="status"
    >
      <span className="banner-icon" aria-hidden="true">
        {connection.tone === 'offline' ? 'i' : '!'}
      </span>
      <p>{connection.detail}</p>
    </div>
  );
}
