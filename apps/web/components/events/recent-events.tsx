'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Freshness } from '@/components/shell/freshness';
import {
  EVENTS_PAGE_SIZE,
  EVENT_DEFAULT_WINDOW,
  EVENT_WINDOWS,
  archiveCouldNotBeReadMessage,
  couldNotSearchMessage,
  eventClock,
  mergeEventPages,
  sourceLabel,
  type RecentEvent,
} from '@/lib/events';
import { queryFreshness, useEvents } from '@/lib/query';
import { STATUS_MS } from '@/lib/refresh';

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
    // Placeholder data still belongs to the previous window selection:
    // do not merge its rows into the new window.
    const placeholderMismatch =
      events.isPlaceholderData && events.data?.window?.minutes !== minutes;
    const incoming = placeholderMismatch ? [] : (events.data?.items ?? []);
    if (accumulated.current.minutes !== minutes) {
      accumulated.current = { minutes, items: [] };
    }
    // Merge (and prune to the server window) on every poll, even an empty one.
    // A null window (incomplete poll) clears accumulated rows.
    accumulated.current = {
      minutes,
      items: mergeEventPages(
        accumulated.current.items,
        incoming,
        placeholderMismatch ? null : (events.data?.window ?? null),
      ),
    };
    return accumulated.current.items;
  }, [events.data, events.isPlaceholderData, minutes]);

  // Count and pager are derived from the rendered list, so they cannot
  // desynchronise from what is on screen (e.g. while placeholder data
  // for another window is being suppressed).
  const placeholderMismatch = events.isPlaceholderData && events.data?.window?.minutes !== minutes;
  const displayItems = placeholderMismatch ? [] : items;
  const pageCount = Math.max(1, Math.ceil(displayItems.length / EVENTS_PAGE_SIZE));

  useEffect(() => {
    if (page > pageCount - 1) {
      setPage(0);
    }
  }, [page, pageCount]);

  if (events.isPending) {
    return (
      <section className="panel live-loading" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <p>Checking recent recordings…</p>
      </section>
    );
  }

  if (events.isError && !events.data) {
    return (
      <section className="panel empty-panel" role="alert">
        <h2>Events unavailable</h2>
        <p className="muted">
          The API could not search recent recordings. The device may be busy or offline.
        </p>
        <button
          type="button"
          className="button"
          disabled={events.isFetching}
          onClick={() => void events.refetch()}
        >
          {events.isFetching ? 'Checking…' : 'Try again'}
        </button>
      </section>
    );
  }

  const document = events.data;
  const failedChannels = placeholderMismatch ? [] : (document?.failedChannels ?? []);
  // A null window means no channel could be searched at all.
  const incomplete = !placeholderMismatch && !!document && document.window === null;
  const baseFreshness = queryFreshness(events, {
    timestamp: document?.polledAt,
    pollMs: STATUS_MS,
  });
  // An incomplete poll agrees with the banner: mark the view stale.
  const freshness = incomplete
    ? { ...baseFreshness, stale: true, reason: 'The archive could not be read.' }
    : baseFreshness;
  const refreshFailed = events.isError && !!document && !placeholderMismatch;
  const notices: string[] = [];
  if (failedChannels.length > 0 || incomplete) {
    notices.push(
      displayItems.length === 0
        ? archiveCouldNotBeReadMessage(failedChannels)
        : couldNotSearchMessage(failedChannels),
    );
  }
  if (refreshFailed) {
    notices.push('Could not refresh.');
  }
  const safePage = Math.min(page, pageCount - 1);
  const pageItems = displayItems.slice(
    safePage * EVENTS_PAGE_SIZE,
    (safePage + 1) * EVENTS_PAGE_SIZE,
  );

  const retryButton = (
    <button
      type="button"
      className="button subtle"
      disabled={events.isFetching}
      onClick={() => void events.refetch()}
    >
      {events.isFetching ? 'Checking…' : 'Try again'}
    </button>
  );

  return (
    <>
      <section className="health-strip events-summary" aria-label="Event status">
        <div className="health-item">
          <span className="stat-label">Events</span>
          <span className="health-value">{placeholderMismatch ? '—' : displayItems.length}</span>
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

        {placeholderMismatch ? (
          <p className="muted small" data-testid="events-checking" aria-live="polite">
            Checking the last {minutes} minutes…
          </p>
        ) : displayItems.length === 0 ? (
          notices.length > 0 ? (
            <p className="muted small" data-testid="events-empty" role="alert">
              <span data-testid="events-search-notice">{notices.join(' ')}</span> {retryButton}
            </p>
          ) : (
            <p className="muted small" data-testid="events-empty">
              No recordings in the last {minutes} minutes.
            </p>
          )
        ) : (
          <>
            {notices.length > 0 ? (
              <p className="muted small" data-testid="events-search-notice" role="alert">
                <span>{notices.join(' ')}</span> {retryButton}
              </p>
            ) : null}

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
                Page {safePage + 1} of {pageCount}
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
                  onClick={() => setPage(Math.min(pageCount - 1, safePage + 1))}
                  disabled={safePage >= pageCount - 1}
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
