'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { LiveChannel, StreamsDocument } from '@/lib/streams';
import { VideoTile } from './video-tile';

const LAYOUTS = [1, 4, 9, 16] as const;
type Layout = (typeof LAYOUTS)[number];

/** A channel can only render video when it is online and has a configured stream. */
export function livePlayable(channel: LiveChannel): boolean {
  return channel.online && Boolean(channel.streams.main ?? channel.streams.sub);
}

export interface LiveGridProps {
  /** Every configured channel; the grid filters to the playable ones. */
  channels: LiveChannel[];
  media: StreamsDocument;
  /** Channel requested by `/?channel=N`, focused on first render. */
  initialFocusId?: number | null;
  /** Increments when the device recovers; tiles reattach immediately. */
  recoveryKey?: number;
}

/**
 * The browser-native replacement for the ActiveX grid. It owns the playable
 * filter: callers pass every configured channel and the grid renders only the
 * ones that can show video, so the empty state and slot count always agree
 * with what is on screen.
 */
export function LiveGrid({ channels, media, initialFocusId, recoveryKey = 0 }: LiveGridProps) {
  const playable = channels.filter(livePlayable);
  const [layout, setLayout] = useState<Layout>(4);
  const [focusedId, setFocusedId] = useState<number | null>(() =>
    initialFocusId && playable.some((channel) => channel.id === initialFocusId)
      ? initialFocusId
      : null,
  );

  useEffect(() => {
    if (!initialFocusId) return;
    const tile = document.querySelector(`.live-grid [data-channel-id="${initialFocusId}"]`);
    tile?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [initialFocusId]);

  if (playable.length === 0) {
    return (
      <section className="panel empty-panel" aria-labelledby="live-empty-title">
        <h2 id="live-empty-title">No live channels</h2>
        <p className="muted">
          {channels.length === 0
            ? 'No channels are configured on this NVR.'
            : 'Every channel is offline or has no stream configured.'}
        </p>
        <Link className="button subtle" href="/channels">
          Open channels
        </Link>
      </section>
    );
  }

  const focusedChannel = playable.find((channel) => channel.id === focusedId) ?? playable[0];
  const visibleChannels = layout === 1 ? (focusedChannel ? [focusedChannel] : []) : playable;
  const columns = Math.sqrt(layout);
  const emptySlots = Math.max(0, layout - visibleChannels.length);

  return (
    <section className="live-panel" aria-labelledby="live-title">
      <div className="live-toolbar">
        <div className="live-focus">
          <span className="muted small">Focused</span>
          <strong>{focusedChannel?.name ?? 'No channel'}</strong>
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

      <div className={`live-grid live-grid-cols-${columns}`}>
        {visibleChannels.map((channel) => (
          <VideoTile
            key={channel.id}
            channel={channel}
            media={media}
            focused={focusedChannel?.id === channel.id}
            slotVisible={layout > 1 || focusedChannel?.id === channel.id}
            recoveryKey={recoveryKey}
            onFocus={() => setFocusedId(channel.id)}
          />
        ))}

        {Array.from({ length: emptySlots }, (_, index) => (
          <div key={`empty-${index}`} className="video-tile grid-empty" aria-hidden="true" />
        ))}
      </div>
    </section>
  );
}
