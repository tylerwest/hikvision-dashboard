'use client';

import { useEffect, useRef, useState } from 'react';
import { recordingAt, thumbnailIndexUrl, thumbnailUrl, type RecordingItem } from '@/lib/recordings';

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
const DEBOUNCE_MS = 120;
const RETRY_MS = 2_000;
/** How many consecutive misses to retry while the pointer holds still. */
const MAX_RETRIES = 15;

/**
 * Resolves the indexed frame for `previewMs`. The index pass runs server-side;
 * this hook only reads cached frames and retries a few times so a frame that
 * arrives a moment later still fills the card. It never substitutes a frame
 * from another time: a miss stays a miss.
 */
export function useTimelinePreview(
  recordings: RecordingItem[],
  previewMs: number | null,
): PreviewState {
  const [result, setResult] = useState<TimelinePreview>(EMPTY);
  const startedRef = useRef(new Set<string>());
  const retriesRef = useRef(0);

  useEffect(() => {
    retriesRef.current = 0;
  }, [previewMs]);

  useEffect(() => {
    if (previewMs === null) {
      setResult(EMPTY);
      return;
    }
    const recording = recordingAt(recordings, previewMs);
    if (!recording) {
      setResult(EMPTY);
      return;
    }

    // Start the index once per segment. The server serializes passes, so a
    // repeated call while one is active is a no-op.
    if (!startedRef.current.has(recording.playbackUri)) {
      startedRef.current.add(recording.playbackUri);
      void fetch(thumbnailIndexUrl(recording), { credentials: 'same-origin' }).catch(
        () => undefined,
      );
    }

    setResult((previous) => ({ ...previous, status: previous.url ? previous.status : 'pending' }));

    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    const load = () => {
      void fetch(thumbnailUrl(recording, previewMs), {
        credentials: 'same-origin',
        signal: controller.signal,
        cache: 'no-store',
      })
        .then(async (response) => {
          if (disposed) return;
          if (response.status !== 200) {
            setResult({ status: 'miss', url: null, at: null });
            if (retriesRef.current < MAX_RETRIES) {
              retriesRef.current += 1;
              retryTimer = setTimeout(load, RETRY_MS);
            }
            return;
          }
          const blob = await response.blob();
          if (disposed) return;
          retriesRef.current = 0;
          setResult({
            status: 'ready',
            url: URL.createObjectURL(blob),
            at: response.headers.get('x-thumbnail-time'),
          });
        })
        .catch(() => {
          if (!disposed) setResult({ status: 'miss', url: null, at: null });
        });
    };

    const debounce = setTimeout(load, DEBOUNCE_MS);
    return () => {
      disposed = true;
      controller.abort();
      clearTimeout(debounce);
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [recordings, previewMs]);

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
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    },
    [],
  );

  return { ...result, timeMs: previewMs ?? 0 };
}
