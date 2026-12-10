'use client';

import { useEffect, useState } from 'react';
import type { LiveChannel, StreamsDocument } from '@/lib/streams';
import { OfflineTile } from './offline-tile';
import { VideoTile } from './video-tile';

const LAYOUTS = [1, 4, 9, 16] as const;
type Layout = (typeof LAYOUTS)[number];

export interface LiveGridProps {
  channels: LiveChannel[];
  media: StreamsDocument;
  /** Channel requested by `/?channel=N`, focused on first render. */
  initialFocusId?: number | null;
  /** Increments when the device recovers; tiles reattach immediately. */
  recoveryKey?: number;
  onToast: (message: string, tone: 'error' | 'info') => void;
}

/**
 * The browser-native replacement for the ActiveX grid. Defaults to 2×2, keeps
 * offline channels as placeholders, and only attaches online channels.
 */
export function LiveGrid({
  channels,
  media,
  initialFocusId,
  recoveryKey = 0,
  onToast,
}: LiveGridProps) {
  const [layout, setLayout] = useState<Layout>(4);
  const [focusedId, setFocusedId] = useState<number | null>(() =>
    initialFocusId && channels.some((channel) => channel.id === initialFocusId)
      ? initialFocusId
      : null,
  );

  useEffect(() => {
    if (!initialFocusId) return;
    const tile = document.querySelector(`.live-grid [data-channel-id="${initialFocusId}"]`);
    tile?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [initialFocusId]);

  const focusedChannel =
    channels.find((channel) => channel.id === focusedId) ??
    channels.find((channel) => channel.online) ??
    channels[0];
  const visibleChannels = layout === 1 ? (focusedChannel ? [focusedChannel] : []) : channels;
  const columns = Math.sqrt(layout);
  const emptySlots = Math.max(0, layout - visibleChannels.length);

  return (
    <section className="live-panel" aria-labelledby="live-title">
      <div className="live-toolbar">
        <div className="live-focus">
          <span className="muted small">Focused</span>
          <strong>{focusedChannel?.name ?? 'No channel'}</strong>
          {focusedChannel ? (
            <span className={`channel-state ${focusedChannel.online ? 'online' : 'offline'}`}>
              {focusedChannel.online ? 'Online' : 'Offline'}
            </span>
          ) : null}
        </div>

        <div className="layout-picker" role="group" aria-label="Grid layout">
          {LAYOUTS.map((value) => {
            const size = Math.sqrt(value);
            return (
              <button
                key={value}
                type="button"
                className="layout-button"
                aria-pressed={layout === value}
                onClick={() => setLayout(value)}
              >
                {size}×{size}
              </button>
            );
          })}
        </div>
      </div>

      <h2 id="live-title" className="sr-only">
        Live view
      </h2>

      <div
        className="live-grid"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
        {visibleChannels.map((channel) => {
          const focus = () => setFocusedId(channel.id);
          return channel.online ? (
            <VideoTile
              key={channel.id}
              channel={channel}
              media={media}
              focused={focusedChannel?.id === channel.id}
              slotVisible={layout > 1 || focusedChannel?.id === channel.id}
              recoveryKey={recoveryKey}
              onFocus={focus}
              onToast={onToast}
            />
          ) : (
            <OfflineTile
              key={channel.id}
              channel={channel}
              focused={focusedChannel?.id === channel.id}
              onFocus={focus}
            />
          );
        })}

        {Array.from({ length: emptySlots }, (_, index) => (
          <div key={`empty-${index}`} className="video-tile grid-empty" aria-hidden="true" />
        ))}
      </div>
    </section>
  );
}
