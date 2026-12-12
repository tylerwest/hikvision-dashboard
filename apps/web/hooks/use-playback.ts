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
  const generationRef = useRef(0);
  const csrfRef = useRef(csrfToken);
  csrfRef.current = csrfToken;
  const { notify, beginStreamClose, endStreamClose } = useToast();
  const toastRef = useRef({ notify, beginStreamClose, endStreamClose });
  toastRef.current = { notify, beginStreamClose, endStreamClose };

  const stopActive = useCallback(
    async (options: { superseded?: boolean } = {}) => {
      const stream = activeRef.current;
      if (activeRef.current === stream) activeRef.current = null;
      setSession((current) => (current?.stream === stream ? null : current));
      if (!stream) return;
      // A start() replacing this session is mid-flight user intent, not an
      // exit: suppress the closing toast episode for superseded stops.
      const silent = Boolean(options.superseded);
      if (!silent) beginStreamClose();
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
      if (!silent) {
        endStreamClose();
        if (!closed) notify("Couldn't close the playback stream.", 'error');
      }
    },
    [beginStreamClose, endStreamClose, notify],
  );

  const closeStreamSilently = useCallback(async (stream: string) => {
    try {
      await apiFetch<void>(`/api/playback/${encodeURIComponent(stream)}`, {
        method: 'DELETE',
        ...(csrfRef.current ? { csrfToken: csrfRef.current } : {}),
      });
    } catch {
      // Best effort: a superseded start must not leave its stream orphaned.
    }
  }, []);

  const start = useCallback(
    async (recording: RecordingItem, startIso?: string): Promise<PlaybackSession | null> => {
      if (!csrfToken) {
        setError('The session is still loading. Try again in a moment.');
        return null;
      }

      // Serialize rapid starts: each new start supersedes the previous one,
      // whose late completion is ignored (and its stream closed) instead of
      // orphaning a device-side session.
      const generation = ++generationRef.current;
      const isCurrent = () => generation === generationRef.current;
      setBusy(true);
      setError(null);
      try {
        await stopActive({ superseded: true });
        if (!isCurrent()) return null;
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
        if (!isCurrent()) {
          await closeStreamSilently(next.stream);
          return null;
        }
        activeRef.current = next.stream;
        setSession(next);
        return next;
      } catch (cause) {
        if (isCurrent()) setError(messageOf(cause));
        return null;
      } finally {
        if (isCurrent()) setBusy(false);
      }
    },
    [csrfToken, stopActive, closeStreamSilently],
  );

  const stop = useCallback(async () => {
    const generation = ++generationRef.current;
    const isCurrent = () => generation === generationRef.current;
    setBusy(true);
    try {
      await stopActive();
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }, [stopActive]);

  useEffect(() => {
    return () => {
      generationRef.current += 1;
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
          report("Couldn't close the playback stream.", 'error');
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
