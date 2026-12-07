'use client';

import type { KeyboardEvent } from 'react';
import type { LiveChannel } from '@/lib/streams';

export interface OfflineTileProps {
  channel: LiveChannel;
  focused: boolean;
  onFocus: () => void;
}

export function OfflineTile({ channel, focused, onFocus }: OfflineTileProps) {
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onFocus();
    }
  };

  return (
    <article
      className={`video-tile offline-tile${focused ? ' tile-focused' : ''}`}
      data-channel-id={channel.id}
      data-state="offline"
      role="button"
      tabIndex={0}
      aria-pressed={focused}
      aria-label={`${channel.name}, offline`}
      onClick={onFocus}
      onKeyDown={onKeyDown}
    >
      <div className="offline-body">
        <span className="status-dot offline" aria-hidden="true" />
        <h2>{channel.name}</h2>
        <p className="offline-label">Offline</p>
        <p className="muted small">
          No camera stream is available. The slot is kept so the grid stays stable.
        </p>
      </div>
      <span className="tile-channel-id">CH {channel.id}</span>
    </article>
  );
}
