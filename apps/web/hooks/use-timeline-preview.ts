'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { recordingAt, thumbnailUrl, type RecordingItem } from '@/lib/recordings';

export interface TimelinePreview {
  status: 'idle' | 'pending' | 'ready' | 'miss';
  /** Object URL for the indexed frame; owned by this hook. */
  url: string | null;
  /** The frame's own source time, never the hovered time. */
  at: string | null;
}

/** Hovered or dragged time for the preview card, or null when not pointing. */
export interface PreviewState extends TimelinePreview {
  timeMs: number;
}

const EMPTY: TimelinePreview = { status: 'idle', url: null, at: null };

interface ActiveRequest {
  recording: RecordingItem;
  timeMs: number;
  controller: AbortController;
}

/**
 * Resolves the cached frame for `previewMs`. The background scheduler builds
 * previews after a segment is finalized; this hook only reads them, so a hover
 * never starts device work. It never substitutes a frame from another time: a
 * miss stays a miss. The request starts on the first pointer position, with no
 * deliberate delay; moves inside the segment already being fetched coalesce to
 * one follow-up request instead of aborting the in-flight frame on each move.
 */
export function useTimelinePreview(
  recordings: RecordingItem[],
  previewMs: number | null,
): PreviewState {
  const [result, setResult] = useState<TimelinePreview>(EMPTY);
  const active = useRef<ActiveRequest | null>(null);
  const pending = useRef<{ recording: RecordingItem; timeMs: number } | null>(null);

  const load = useCallback((recording: RecordingItem, timeMs: number) => {
    const controller = new AbortController();
    active.current = { recording, timeMs, controller };
    setResult((previous) => ({ ...previous, status: previous.url ? previous.status : 'pending' }));

    const finish = (next: TimelinePreview) => {
      if (controller.signal.aborted) return;
      setResult(next);
    };

    void fetch(thumbnailUrl(recording, timeMs), {
      credentials: 'same-origin',
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(async (response) => {
        if (controller.signal.aborted) return;
        if (response.status !== 200) {
          finish({ status: 'miss', url: null, at: null });
          return;
        }
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        finish({
          status: 'ready',
          url: URL.createObjectURL(blob),
          at: response.headers.get('x-thumbnail-time'),
        });
      })
      .catch(() => {
        finish({ status: 'miss', url: null, at: null });
      })
      .finally(() => {
        if (active.current?.controller !== controller) return;
        active.current = null;
        const next = pending.current;
        pending.current = null;
        if (next) load(next.recording, next.timeMs);
      });
  }, []);

  useEffect(() => {
    if (previewMs === null) {
      pending.current = null;
      active.current?.controller.abort();
      active.current = null;
      setResult(EMPTY);
      return;
    }
    const recording = recordingAt(recordings, previewMs);
    if (!recording) {
      pending.current = null;
      active.current?.controller.abort();
      active.current = null;
      setResult(EMPTY);
      return;
    }

    const current = active.current;
    if (current && current.recording.playbackUri === recording.playbackUri) {
      if (current.timeMs === previewMs) {
        pending.current = null;
        return;
      }
      // Same segment: keep the in-flight frame and remember only the newest
      // pointer time, so a drag burst costs one follow-up request, not one per
      // move.
      pending.current = { recording, timeMs: previewMs };
      return;
    }

    pending.current = null;
    current?.controller.abort();
    load(recording, previewMs);
  }, [recordings, previewMs, load]);

  // Revoke the last object URL when it is replaced or the hook unmounts.
  const urlRef = useRef<string | null>(null);
  useEffect(() => {
    if (urlRef.current && urlRef.current !== result.url) {
      URL.revokeObjectURL(urlRef.current);
    }
    urlRef.current = result.url;
  }, [result.url]);
  useEffect(
    () => () => {
      pending.current = null;
      active.current?.controller.abort();
      active.current = null;
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    },
    [],
  );

  return { ...result, timeMs: previewMs ?? 0 };
}
