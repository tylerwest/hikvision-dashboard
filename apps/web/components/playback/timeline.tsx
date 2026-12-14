'use client';

import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { useTimelinePreview } from '@/hooks/use-timeline-preview';
import { clamp, formatClock } from '@/lib/dates';
import type { PlaybackSegmentsDocument } from '@/lib/playback-status';
import { recordingDurationSeconds, type RecordingItem } from '@/lib/recordings';

const MIN_SPAN_MS = 10_000;
const TICKS = 5;
const KEY_SEEK_MS = 10_000;

export interface PlaybackTimelineProps {
  recordings: RecordingItem[];
  dayStartMs: number;
  dayEndMs: number;
  positionMs: number | null;
  selectedUri: string | null;
  onSeek: (atMs: number) => void;
  /** While connecting or starting, seeking is gated off. */
  disabled?: boolean;
  /** Cached segments, generated preview spans, and the active generator pass. */
  status?: PlaybackSegmentsDocument | null;
}

export function PlaybackTimeline({
  recordings,
  dayStartMs,
  dayEndMs,
  positionMs,
  selectedUri,
  onSeek,
  disabled = false,
  status = null,
}: PlaybackTimelineProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ start: dayStartMs, end: dayEndMs });
  const [dragMs, setDragMs] = useState<number | null>(null);
  const [hoverMs, setHoverMs] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  /**
   * The pointer handlers need the authoritative drag state. React state updates
   * are batched, so a fast down/move/up could run `onPointerMove` and
   * `finishDrag` against a render where `dragging` is still false and silently
   * drop the seek. The ref is updated synchronously; the state only drives CSS.
   */
  const draggingRef = useRef(false);
  /** Apply the initial segment focus once per day, until the user adjusts it. */
  const focusedForDay = useRef<string | null>(null);
  const userAdjusted = useRef(false);

  useEffect(() => {
    setView({ start: dayStartMs, end: dayEndMs });
    setDragMs(null);
    setDragging(false);
    draggingRef.current = false;
    focusedForDay.current = null;
    userAdjusted.current = false;
  }, [dayStartMs, dayEndMs]);

  useEffect(() => {
    if (userAdjusted.current || !selectedUri) return;
    const key = `${dayStartMs}:${selectedUri}`;
    if (focusedForDay.current === key) return;
    const recording = recordings.find((item) => item.playbackUri === selectedUri);
    if (!recording) return;
    focusedForDay.current = key;

    const padding = 30 * 60_000;
    const start = Math.max(dayStartMs, Date.parse(recording.start) - padding);
    const end = Math.min(dayEndMs, Date.parse(recording.end) + padding);
    const span = Math.max(end - start, MIN_SPAN_MS);
    if (span >= dayEndMs - dayStartMs) return;
    const centered = start - (span - (end - start)) / 2;
    const clamped = clamp(centered, dayStartMs, dayEndMs - span);
    setView({ start: clamped, end: clamped + span });
  }, [selectedUri, recordings, dayStartMs, dayEndMs]);

  const daySpan = Math.max(1, dayEndMs - dayStartMs);
  const span = Math.max(1, view.end - view.start);
  const toRatio = (ms: number) => clamp((ms - view.start) / span, 0, 1);
  const toMs = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return view.start;
    const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
    return view.start + ratio * span;
  };

  const zoom = (factor: number, anchorMs: number) => {
    const nextSpan = clamp(span * factor, MIN_SPAN_MS, daySpan);
    if (nextSpan >= daySpan) {
      setView({ start: dayStartMs, end: dayEndMs });
      return;
    }
    let start = anchorMs - (anchorMs - view.start) * (nextSpan / span);
    start = clamp(start, dayStartMs, dayEndMs - nextSpan);
    setView({ start, end: start + nextSpan });
  };

  const wheelState = useRef({ view, span, daySpan, zoom });
  wheelState.current = { view, span, daySpan, zoom };

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    // Read the latest view through a ref instead of re-attaching the listener on
    // every render. A detached listener lets the wheel scroll the page, which
    // moves the timeline under the pointer mid-interaction.
    const onWheel = (event: WheelEvent) => {
      const state = wheelState.current;
      if (state.daySpan <= MIN_SPAN_MS) return;
      event.preventDefault();
      const rect = track.getBoundingClientRect();
      const ratio = rect.width > 0 ? clamp((event.clientX - rect.left) / rect.width, 0, 1) : 0.5;
      const anchor = state.view.start + ratio * state.span;
      state.zoom(event.deltaY < 0 ? 0.8 : 1.25, anchor);
    };
    track.addEventListener('wheel', onWheel, { passive: false });
    return () => track.removeEventListener('wheel', onWheel);
  }, []);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0) return;
    // Set the authoritative state first: Edge can reject a capture request for a
    // synthetic pointer, and a throw before this would drop the whole drag.
    draggingRef.current = true;
    setDragging(true);
    setDragMs(clamp(toMs(event.clientX), dayStartMs, dayEndMs));
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Capture is an optimisation; bubbling still delivers move/up to the track.
    }
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) {
      setHoverMs(clamp(toMs(event.clientX), dayStartMs, dayEndMs));
      return;
    }
    setDragMs(clamp(toMs(event.clientX), dayStartMs, dayEndMs));
  };

  const onPointerLeave = () => {
    if (draggingRef.current) return;
    setHoverMs(null);
  };

  const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const at = clamp(toMs(event.clientX), dayStartMs, dayEndMs);
    setDragging(false);
    setDragMs(null);
    // A click or drag seeks to the pointer position; a segment click therefore
    // starts that recording at the clicked time, not its first frame.
    onSeek(at);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const base = markerMs ?? view.start;
    const dayLast = Math.max(dayStartMs, dayEndMs - 1);
    switch (event.key) {
      case 'ArrowLeft':
        event.preventDefault();
        onSeek(clamp(base - KEY_SEEK_MS, dayStartMs, dayLast));
        break;
      case 'ArrowRight':
        event.preventDefault();
        onSeek(clamp(base + KEY_SEEK_MS, dayStartMs, dayLast));
        break;
      case 'Home':
        event.preventDefault();
        onSeek(dayStartMs);
        break;
      case 'End':
        event.preventDefault();
        onSeek(dayLast);
        break;
      default:
        break;
    }
  };

  const markerMs = dragMs ?? positionMs;
  const dragLabelMs = dragging && dragMs !== null ? dragMs : null;
  const dragLabelRatio = dragLabelMs === null ? 0 : toRatio(dragLabelMs);
  // Keep the pill inside the track at both ends instead of letting the track's
  // overflow clip it.
  const dragLabelTransform =
    dragLabelRatio < 0.15
      ? 'translateX(0)'
      : dragLabelRatio > 0.85
        ? 'translateX(-100%)'
        : 'translateX(-50%)';
  const previewMs = dragMs ?? hoverMs;
  const preview = useTimelinePreview(recordings, previewMs);
  const previewRatio = previewMs === null ? 0 : toRatio(previewMs);
  const previewTransform =
    previewRatio < 0.2
      ? 'translateX(0)'
      : previewRatio > 0.8
        ? 'translateX(-100%)'
        : 'translateX(-50%)';

  const ticks = Array.from({ length: TICKS }, (_, index) => {
    const ms = view.start + (span * index) / (TICKS - 1);
    return {
      ms,
      ratio: toRatio(ms),
      edge: index === 0 ? 'start' : index === TICKS - 1 ? 'end' : 'mid',
    };
  });

  const statusByStart = new Map<number, NonNullable<typeof status>['segments'][number]>();
  for (const item of status?.segments ?? []) {
    statusByStart.set(Date.parse(item.segmentStart), item);
  }
  const active = status?.active ?? null;
  let activeMs: number | null = null;
  if (active) {
    const activeStart = Date.parse(active.segmentStart);
    const activeEnd = Date.parse(active.segmentEnd);
    const progress =
      active.expectedBytes && active.expectedBytes > 0
        ? clamp(active.bytesRead / active.expectedBytes, 0, 1)
        : active.cachedBytes > 0
          ? 1
          : 0;
    activeMs = activeStart + clamp(progress, 0, 1) * Math.max(0, activeEnd - activeStart);
  }

  return (
    <section className="panel playback-timeline" aria-labelledby="timeline-title">
      <div className="panel-heading">
        <h2 id="timeline-title">Timeline</h2>
        <div className="timeline-tools">
          <button
            type="button"
            className="button subtle"
            onClick={() => zoom(1.4, markerMs ?? (view.start + view.end) / 2)}
            disabled={span >= daySpan}
          >
            Zoom out
          </button>
          <button
            type="button"
            className="button subtle"
            onClick={() => zoom(0.7, markerMs ?? (view.start + view.end) / 2)}
            disabled={span <= MIN_SPAN_MS}
          >
            Zoom in
          </button>
          <button
            type="button"
            className="button subtle"
            onClick={() => setView({ start: dayStartMs, end: dayEndMs })}
            disabled={span >= daySpan}
          >
            Reset
          </button>
        </div>
      </div>

      <div className="timeline-stage">
        <div
          ref={trackRef}
          className={`timeline-track${dragging ? ' is-dragging' : ''}`}
          role="slider"
          aria-label="Recording timeline"
          aria-valuemin={dayStartMs}
          aria-valuemax={dayEndMs}
          aria-valuenow={markerMs ?? dayStartMs}
          aria-valuetext={markerMs ? formatClock(markerMs) : 'No position'}
          aria-disabled={disabled || undefined}
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={finishDrag}
          onPointerLeave={onPointerLeave}
          onPointerCancel={() => {
            draggingRef.current = false;
            setDragging(false);
            setDragMs(null);
          }}
          onKeyDown={onKeyDown}
        >
          <div className="timeline-axis">
            {ticks.map((tick) => (
              <span
                key={tick.ms}
                className="timeline-tick"
                style={{
                  left: `${tick.ratio * 100}%`,
                  transform:
                    tick.edge === 'start'
                      ? 'translateX(0)'
                      : tick.edge === 'end'
                        ? 'translateX(-100%)'
                        : 'translateX(-50%)',
                }}
              >
                {formatClock(tick.ms)}
              </span>
            ))}
          </div>

          {recordings.map((recording) => {
            const start = Date.parse(recording.start);
            const end = Date.parse(recording.end);
            if (
              Number.isNaN(start) ||
              Number.isNaN(end) ||
              end <= view.start ||
              start >= view.end
            ) {
              return null;
            }
            const left = toRatio(start);
            const right = toRatio(end);
            const width = right - left;
            if (width <= 0) return null;
            const preview = statusByStart.get(start);
            const cached = (preview?.cachedBytes ?? 0) > 0;
            const previewStart = preview?.thumbnailStart
              ? Date.parse(preview.thumbnailStart)
              : null;
            const previewEnd = preview?.thumbnailEnd ? Date.parse(preview.thumbnailEnd) : null;
            return (
              <Fragment key={recording.playbackUri}>
                <span
                  className={`timeline-segment${
                    selectedUri === recording.playbackUri ? ' selected' : ''
                  }${cached ? ' cached' : ''}`}
                  style={{ left: `${left * 100}%`, width: `${width * 100}%` }}
                  title={`${formatClock(start)}–${formatClock(end)} (${Math.round(
                    recordingDurationSeconds(recording) / 60,
                  )} min)${cached ? ' · cached for instant seek' : ''}`}
                  aria-hidden="true"
                />
                {previewStart !== null &&
                previewEnd !== null &&
                previewEnd >= view.start &&
                previewStart <= view.end ? (
                  <span
                    className="timeline-previews"
                    style={{
                      left: `${toRatio(previewStart) * 100}%`,
                      width: `${Math.max(0, toRatio(previewEnd) - toRatio(previewStart)) * 100}%`,
                    }}
                    title="Preview frames generated"
                    aria-hidden="true"
                  />
                ) : null}
              </Fragment>
            );
          })}

          {activeMs !== null && activeMs >= view.start && activeMs <= view.end ? (
            <>
              <span
                className="timeline-generator"
                style={{ left: `${toRatio(activeMs) * 100}%` }}
                title="Generating previews and cache"
                aria-hidden="true"
              />
              <span
                className="timeline-generator-label"
                style={{
                  left: `${toRatio(activeMs) * 100}%`,
                  transform: toRatio(activeMs) > 0.85 ? 'translateX(-100%)' : 'translateX(-50%)',
                }}
                aria-hidden="true"
              >
                Previews
              </span>
            </>
          ) : null}

          {markerMs !== null ? (
            <span
              className="timeline-playhead"
              style={{ left: `${toRatio(markerMs) * 100}%` }}
              aria-hidden="true"
            />
          ) : null}

          {dragLabelMs !== null ? (
            <span
              className="timeline-drag-time"
              style={{
                left: `${dragLabelRatio * 100}%`,
                transform: dragLabelTransform,
              }}
              aria-hidden="true"
            >
              {formatClock(dragLabelMs)}
            </span>
          ) : null}
        </div>

        {/* Outside the track: the track clips its overflow, so the card must
            float above it rather than inside it. */}
        {previewMs !== null ? (
          <span
            className="timeline-preview"
            style={{ left: `${previewRatio * 100}%`, transform: previewTransform }}
            aria-hidden="true"
          >
            {preview.status === 'ready' && preview.url ? (
              // The clock is the frame's own time, not the hovered time.
              // A blob URL cannot use next/image, so a plain img is correct.
              <img src={preview.url} alt="" width={192} height={108} />
            ) : (
              <span className="timeline-preview-empty">
                {preview.status === 'miss' ? 'Preview not ready' : 'Loading preview…'}
              </span>
            )}
            <span className="timeline-preview-time">
              {preview.at ? formatClock(Date.parse(preview.at)) : formatClock(previewMs)}
            </span>
          </span>
        ) : null}
      </div>

      {recordings.length === 0 ? (
        <p className="muted small timeline-empty">
          No recordings on this day. Pick a day with a dot in the calendar.
        </p>
      ) : (
        <p className="muted small timeline-empty">
          {recordings.length} recording{recordings.length === 1 ? '' : 's'} · click or drag to seek
          · scroll to zoom · green = cached, bar = previews
        </p>
      )}
    </section>
  );
}
