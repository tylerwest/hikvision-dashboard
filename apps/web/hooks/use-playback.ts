'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useToast } from '@/components/shell/toast-provider';
import { ApiError, apiFetch } from '../lib/api';
import {
  exportFilename,
  isTerminalExport,
  type ExportJob,
  type PlaybackSession,
  type RecordingItem,
} from '../lib/recordings';

export interface UsePlaybackResult {
  session: PlaybackSession | null;
  busy: boolean;
  error: string | null;
  start: (recording: RecordingItem, startIso?: string) => Promise<PlaybackSession | null>;
  stop: () => Promise<void>;
  clearError: () => void;
}

/**
 * Owns the server-side playback source. Seeking restarts the source at the
 * requested timestamp, which is the only reliable seek on this firmware.
 */
export function usePlayback(csrfToken: string | undefined): UsePlaybackResult {
  const [session, setSession] = useState<PlaybackSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeRef = useRef<string | null>(null);
  const csrfRef = useRef(csrfToken);
  csrfRef.current = csrfToken;
  const { notify, beginStreamClose, endStreamClose } = useToast();
  const toastRef = useRef({ notify, beginStreamClose, endStreamClose });
  toastRef.current = { notify, beginStreamClose, endStreamClose };

  const stopActive = useCallback(async () => {
    const stream = activeRef.current;
    activeRef.current = null;
    setSession(null);
    if (!stream) return;
    // The closing toast stays until the API confirms the session is gone.
    beginStreamClose();
    let closed = false;
    try {
      await apiFetch<void>(`/api/playback/${encodeURIComponent(stream)}`, {
        method: 'DELETE',
        ...(csrfRef.current ? { csrfToken: csrfRef.current } : {}),
      });
      closed = true;
    } catch {
      // The source may already be gone; a failed teardown must not block a seek.
    }
    endStreamClose();
    if (!closed) notify('Playback stream did not close.', 'error');
  }, [beginStreamClose, endStreamClose, notify]);

  const start = useCallback(
    async (recording: RecordingItem, startIso?: string): Promise<PlaybackSession | null> => {
      if (!csrfToken) {
        setError('The session is still loading. Try again in a moment.');
        return null;
      }

      setBusy(true);
      setError(null);
      try {
        await stopActive();
        const start = startIso ?? recording.start;
        const end = recording.end;
        if (Date.parse(start) >= Date.parse(end)) {
          setError('That seek position is at the end of the recording.');
          return null;
        }

        const next = await apiFetch<PlaybackSession>('/api/playback', {
          method: 'POST',
          csrfToken,
          body: JSON.stringify({
            channel: recording.channel,
            start,
            end,
            segmentStart: recording.start,
            playbackUri: recording.playbackUri,
          }),
        });
        activeRef.current = next.stream;
        setSession(next);
        return next;
      } catch (cause) {
        setError(messageOf(cause));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [csrfToken, stopActive],
  );

  const stop = useCallback(async () => {
    setBusy(true);
    try {
      await stopActive();
    } finally {
      setBusy(false);
    }
  }, [stopActive]);

  useEffect(() => {
    return () => {
      const stream = activeRef.current;
      activeRef.current = null;
      if (!stream) return;
      const token = csrfRef.current;
      // Leaving the page still confirms the close on the destination page:
      // the global toast outlives this hook.
      const { notify: report, beginStreamClose: begin, endStreamClose: end } = toastRef.current;
      begin();
      void apiFetch<void>(`/api/playback/${encodeURIComponent(stream)}`, {
        method: 'DELETE',
        ...(token ? { csrfToken: token } : {}),
      }).then(
        () => end(),
        () => {
          end();
          report('Playback stream did not close.', 'error');
        },
      );
    };
  }, []);

  return {
    session,
    busy,
    error,
    start,
    stop,
    clearError: () => setError(null),
  };
}

export interface UseExportJobResult {
  job: ExportJob | null;
  starting: boolean;
  error: string | null;
  start: (
    recording: RecordingItem,
    options?: { autoDownload?: boolean },
  ) => Promise<ExportJob | null>;
  reset: () => void;
}

export function useExportJob(csrfToken: string | undefined): UseExportJobResult {
  const [job, setJob] = useState<ExportJob | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const autoDownloadRef = useRef(false);
  const downloadedRef = useRef<string | null>(null);

  const start = useCallback(
    async (
      recording: RecordingItem,
      options?: { autoDownload?: boolean },
    ): Promise<ExportJob | null> => {
      if (!csrfToken) {
        setError('The session is still loading. Try again in a moment.');
        return null;
      }
      setStarting(true);
      setError(null);
      setJob(null);
      autoDownloadRef.current = Boolean(options?.autoDownload);
      downloadedRef.current = null;
      try {
        const created = await apiFetch<ExportJob>('/api/exports', {
          method: 'POST',
          csrfToken,
          body: JSON.stringify({
            channel: recording.channel,
            start: recording.start,
            end: recording.end,
            format: 'mp4',
            playbackUri: recording.playbackUri,
          }),
        });
        setJob(created);
        return created;
      } catch (cause) {
        setError(messageOf(cause));
        return null;
      } finally {
        setStarting(false);
      }
    },
    [csrfToken],
  );

  useEffect(() => {
    if (!job || isTerminalExport(job.status)) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void apiFetch<ExportJob>(`/api/exports/${encodeURIComponent(job.id)}`)
        .then((next) => {
          if (!cancelled) setJob(next);
        })
        .catch((cause: unknown) => {
          if (!cancelled) setError(messageOf(cause));
        });
    }, 1_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [job]);

  // A row Download action requests the whole segment once. When the queued
  // export finishes, hand the file to the browser without a second click.
  useEffect(() => {
    if (!job || job.status !== 'succeeded' || !autoDownloadRef.current) return;
    if (downloadedRef.current === job.id) return;
    downloadedRef.current = job.id;
    const link = document.createElement('a');
    link.href = `/api/exports/${encodeURIComponent(job.id)}/download`;
    link.download = exportFilename(job);
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, [job]);

  return {
    job,
    starting,
    error,
    start,
    reset: () => {
      autoDownloadRef.current = false;
      downloadedRef.current = null;
      setJob(null);
      setError(null);
    },
  };
}

function messageOf(cause: unknown): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error) return cause.message;
  return 'The request failed.';
}
