'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Freshness } from '@/components/shell/freshness';
import {
  EVENTS_PAGE_SIZE,
  EVENTS_POLL_MS,
  EVENT_DEFAULT_WINDOW,
  EVENT_WINDOWS,
  eventClock,
  mergeEventPages,
  sourceLabel,
  type RecentEvent,
} from '@/lib/events';
import { queryFreshness, useEvents } from '@/lib/query';

/** Recent recording activity, polled from the device's archive. */
export function RecentEvents() {
  const [minutes, setMinutes] = useState<number>(EVENT_DEFAULT_WINDOW);
  const [page, setPage] = useState(0);
  const events = useEvents(minutes);
  const accumulated = useRef<{ minutes: number; items: RecentEvent[] }>({
    minutes,
    items: [],
  });

  useEffect(() => {
    setPage(0);
  }, [minutes]);

  const items = useMemo(() => {
    const incoming = events.data?.items ?? [];
    if (accumulated.current.minutes !== minutes) {
      accumulated.current = { minutes, items: [] };
    }
    if (incoming.length > 0) {
      accumulated.current = {
        minutes,
        items: mergeEventPages(accumulated.current.items, incoming),
      };
    }
    return accumulated.current.items;
  }, [events.data, minutes]);

  if (events.isPending) {
    return (
      <section className="panel live-loading" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <p>Checking recent recordings…</p>
      </section>
    );
  }

  if (events.isError) {
    return (
      <section className="panel empty-panel" role="alert">
        <h2>Events unavailable</h2>
        <p className="muted">
          The API could not search recent recordings. The device may be busy or offline.
        </p>
        <button type="button" className="button" onClick={() => void events.refetch()}>
          Try again
        </button>
      </section>
    );
  }

  const document = events.data;
  const freshness = queryFreshness(events, {
    timestamp: document?.polledAt,
    pollMs: EVENTS_POLL_MS,
  });
  const pages = Math.max(1, Math.ceil(items.length / EVENTS_PAGE_SIZE));
  const safePage = Math.min(page, pages - 1);
  const pageItems = items.slice(safePage * EVENTS_PAGE_SIZE, (safePage + 1) * EVENTS_PAGE_SIZE);

  return (
    <>
      <section className="health-strip events-summary" aria-label="Event status">
        <div className="health-item">
          <span className="stat-label">Events</span>
          <span className="health-value">{items.length}</span>
          <span className="health-detail">Newest first</span>
        </div>
        <div className="health-item events-window">
          <span className="stat-label">Window</span>
          <div className="segmented" role="group" aria-label="Event window">
            {EVENT_WINDOWS.map((value) => (
              <button
                key={value}
                type="button"
                className={value === minutes ? 'active' : undefined}
                aria-pressed={value === minutes}
                onClick={() => setMinutes(value)}
              >
                {value} min
              </button>
            ))}
          </div>
        </div>
        <div className="health-item health-freshness">
          <Freshness freshness={freshness} />
        </div>
      </section>

      <section className="panel" aria-labelledby="recent-events-title">
        <div className="panel-heading">
          <h2 id="recent-events-title">Recent recordings</h2>
          <span className="muted small">Newest first</span>
        </div>

        {items.length === 0 ? (
          <p className="muted small" data-testid="events-empty">
            No recordings in the last {document?.window?.minutes ?? minutes} minutes.
          </p>
        ) : (
          <>
            <ul className="event-list" data-testid="event-list">
              {pageItems.map((event) => (
                <li key={event.playbackUri} className="event-row">
                  <span className={`pill event-channel`}>CH {event.channel}</span>
                  <span className="pill event-source">{sourceLabel(event.source)}</span>
                  <span className="event-time">
                    {eventClock(event.start)}–{eventClock(event.end)}
                  </span>
                  <span className="muted small">{event.start.slice(0, 10)}</span>
                  <Link
                    className="button subtle event-open"
                    href={`/playback?channel=${event.channel}&start=${encodeURIComponent(event.start)}&end=${encodeURIComponent(event.end)}&autoplay=1`}
                  >
                    Open in playback
                  </Link>
                </li>
              ))}
            </ul>

            <div className="events-pager">
              <span className="muted small">
                Page {safePage + 1} of {pages}
              </span>
              <div className="editor-row">
                <button
                  className="button subtle"
                  type="button"
                  onClick={() => setPage(Math.max(0, safePage - 1))}
                  disabled={safePage === 0}
                >
                  Previous
                </button>
                <button
                  className="button subtle"
                  type="button"
                  onClick={() => setPage(Math.min(pages - 1, safePage + 1))}
                  disabled={safePage >= pages - 1}
                >
                  Next
                </button>
              </div>
            </div>
          </>
        )}
      </section>
    </>
  );
}
