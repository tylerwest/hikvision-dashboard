'use client';

import { useEffect, useRef, useState } from 'react';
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
const DEBOUNCE_MS = 120;

/**
 * Resolves the cached frame for `previewMs`. The background scheduler builds
 * previews after a segment is finalized; this hook only reads them, so a hover
 * never starts device work. It never substitutes a frame from another time: a
 * miss stays a miss.
 */
export function useTimelinePreview(
  recordings: RecordingItem[],
  previewMs: number | null,
): PreviewState {
  const [result, setResult] = useState<TimelinePreview>(EMPTY);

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

    setResult((previous) => ({ ...previous, status: previous.url ? previous.status : 'pending' }));

    const controller = new AbortController();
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
            return;
          }
          const blob = await response.blob();
          if (disposed) return;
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
