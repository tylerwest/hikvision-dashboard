'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import { useLivePlayer } from '@/hooks/use-live-player';
import { reportClientEvent } from '@/lib/client-events';
import type { PlaybackSession } from '@/lib/recordings';
import type { StreamsDocument } from '@/lib/streams';

export interface PlaybackPlayerProps {
  media: StreamsDocument | null;
  session: PlaybackSession | null;
  /** A segment is selected but its device session has not been opened yet. */
  hasSelection?: boolean;
  playing: boolean;
  rate: number;
  /** Wall-clock position the session started at, used to map media time. */
  onTime: (recordedMs: number) => void;
  onEnded: (naturalEnd: boolean) => void;
  onError: (message: string) => void;
  /** The browser refused autoplay; the controls must show Play, not Pause. */
  onAutoplayBlocked: () => void;
  /** Optional shared element ref so the controller can seek locally in-buffer. */
  videoRef?: RefObject<HTMLVideoElement | null>;
  /** Abort the connecting attempt and stop the session (overlay Cancel). */
  onCancel?: () => void;
  /** Reopen the recording at the current position (Retry). */
  onRetryPlayback: () => void;
  /** End of the selected recording; an end well before it is unavailable. */
  recordingEndMs?: number;
  /** Report the connecting state so the page can gate transport controls. */
  onConnectingChange?: (connecting: boolean) => void;
}

function formatElapsed(startedAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1_000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * Wraps the live transport stack for recorded playback. When the API exposes
 * a `mediaPath`, the element is fed a fragmented MP4 remuxed from the ISAPI
 * download (MSE only); otherwise it falls back to the `pb_*` go2rtc source.
 * The position is derived from the session start plus the element's currentTime.
 */
export function PlaybackPlayer({
  media,
  session,
  hasSelection = false,
  playing,
  rate,
  onTime,
  onEnded,
  onError,
  onAutoplayBlocked,
  videoRef: externalVideoRef,
  onCancel,
  onRetryPlayback,
  recordingEndMs,
  onConnectingChange,
}: PlaybackPlayerProps) {
  const player = useLivePlayer({
    source: session?.stream ?? null,
    media,
    enabled: Boolean(session),
    directMseUrl: session?.mediaPath ?? null,
    onError,
  });
  const { videoRef } = player;
  const startMs = session ? Date.parse(session.start) : Number.NaN;
  const sessionEndMs = session ? Date.parse(session.end) : Number.NaN;
  const endMs =
    recordingEndMs !== undefined && Number.isFinite(recordingEndMs) ? recordingEndMs : sessionEndMs;
  const [earlyEnded, setEarlyEnded] = useState(false);
  const [waitingForFrame, setWaitingForFrame] = useState(false);
  const [waitingSince, setWaitingSince] = useState<number | null>(null);
  const [elapsedNow, setElapsedNow] = useState(() => Date.now());
  const callbacks = useRef({
    onTime,
    onEnded,
    onAutoplayBlocked,
    startMs,
    endMs,
    playing,
    rate,
    transport: player.transport,
  });
  callbacks.current = {
    onTime,
    onEnded,
    onAutoplayBlocked,
    startMs,
    endMs,
    playing,
    rate,
    transport: player.transport,
  };

  useEffect(() => {
    setEarlyEnded(false);
    setWaitingForFrame(Boolean(session?.stream));
    setWaitingSince(session?.stream ? Date.now() : null);
  }, [session?.stream]);

  const connecting = player.state === 'connecting';
  useEffect(() => {
    onConnectingChange?.(connecting);
  }, [connecting, onConnectingChange]);

  useEffect(() => {
    if (!connecting && !waitingForFrame) return;
    const since = connecting ? player.connectStartedAt : waitingSince;
    if (since === null) return;
    setElapsedNow(Date.now());
    const timer = window.setInterval(() => setElapsedNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [connecting, waitingForFrame, player.connectStartedAt, waitingSince]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    // A new source reuses the same <video> element, so a timeupdate from the
    // previous media can arrive before the next metadata loads. Reporting it
    // would pair the new session's start with the old element's position and
    // move the clock to a time outside the open recording.
    let sessionReady = false;
    const report = () => {
      if (!sessionReady) return;
      const { startMs: base, onTime: emit } = callbacks.current;
      if (Number.isNaN(base)) return;
      emit(base + video.currentTime * 1_000);
    };
    const handleEnded = () => {
      const current = callbacks.current;
      let naturalEnd = true;
      // A finite stream ending well before the recording end is a failed
      // playback, not a natural end: say so and offer a retry.
      if (Number.isFinite(current.startMs) && Number.isFinite(current.endMs)) {
        const positionMs = current.startMs + video.currentTime * 1_000;
        if (positionMs < current.endMs - 2_000) {
          naturalEnd = false;
          setEarlyEnded(true);
          reportClientEvent({
            type: 'player.error',
            ...(current.transport ? { transport: current.transport } : {}),
            message: 'Playback ended before the recording finished.',
            data: {
              positionMs: Math.round(positionMs),
              recordingEndMs: Math.round(current.endMs),
            },
          });
        }
      }
      current.onEnded(naturalEnd);
    };
    const handleReady = () => {
      sessionReady = true;
      const {
        playing: shouldPlay,
        rate: currentRate,
        onAutoplayBlocked: blocked,
      } = callbacks.current;
      video.playbackRate = currentRate;
      if (shouldPlay) void video.play().catch(() => blocked());
      else video.pause();
    };
    // The MSE response starts with the init segment only; metadata alone can
    // be present while the requested position is still being downloaded.
    // Keep the opening overlay until the element has an actual frame.
    const handleFrame = () => setWaitingForFrame(false);

    video.addEventListener('timeupdate', report);
    video.addEventListener('loadedmetadata', handleReady);
    video.addEventListener('loadeddata', handleFrame);
    video.addEventListener('canplay', handleFrame);
    video.addEventListener('playing', handleFrame);
    video.addEventListener('ended', handleEnded);
    return () => {
      video.removeEventListener('timeupdate', report);
      video.removeEventListener('loadedmetadata', handleReady);
      video.removeEventListener('loadeddata', handleFrame);
      video.removeEventListener('canplay', handleFrame);
      video.removeEventListener('playing', handleFrame);
      video.removeEventListener('ended', handleEnded);
    };
  }, [videoRef, session?.stream]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || player.state !== 'playing') return;
    video.playbackRate = rate;
    if (playing) void video.play().catch(() => callbacks.current.onAutoplayBlocked());
    else video.pause();
  }, [playing, rate, player.state, videoRef]);

  return (
    <div className="playback-stage">
      <video
        ref={(element) => {
          videoRef.current = element;
          if (externalVideoRef) externalVideoRef.current = element;
        }}
        className="playback-video"
        playsInline
        muted
        aria-label="Recorded video"
      />

      {!session ? (
        <div className="playback-overlay">
          <p className="tile-overlay-title">
            {hasSelection ? 'Ready to play' : 'Select a recording'}
          </p>
          <p className="muted small">
            {hasSelection
              ? 'Press Play to open this recording.'
              : 'Pick a day with a dot in the calendar, then choose a segment on the timeline.'}
          </p>
        </div>
      ) : earlyEnded ? (
        <div className="playback-overlay">
          <p className="tile-overlay-title">Playback unavailable</p>
          <p className="muted small">This recording stopped before it finished.</p>
          <button
            type="button"
            className="button primary"
            onClick={() => {
              setEarlyEnded(false);
              onRetryPlayback();
            }}
          >
            Retry
          </button>
        </div>
      ) : waitingForFrame && player.state === 'playing' ? (
        <div className="playback-overlay">
          <span className="spinner" aria-hidden="true" />
          <p className="tile-overlay-title">Opening recording…</p>
          <p className="muted small">
            {waitingSince !== null ? formatElapsed(waitingSince, elapsedNow) : 'Opening…'}
          </p>
          <button
            type="button"
            className="button subtle"
            aria-label="Cancel opening recording"
            onClick={() => {
              player.cancel();
              onCancel?.();
            }}
          >
            Cancel
          </button>
        </div>
      ) : player.state !== 'playing' ? (
        <div className="playback-overlay">
          {player.state === 'connecting' ? (
            <>
              <span className="spinner" aria-hidden="true" />
              <p className="tile-overlay-title">Opening recording…</p>
              <p className="muted small">
                {player.retryIn
                  ? `Retrying in ${Math.ceil(player.retryIn / 1_000)} s`
                  : player.connectStartedAt !== null
                    ? formatElapsed(player.connectStartedAt, elapsedNow)
                    : 'Opening…'}
              </p>
              <button
                type="button"
                className="button subtle"
                aria-label="Cancel opening recording"
                onClick={() => {
                  player.cancel();
                  onCancel?.();
                }}
              >
                Cancel
              </button>
            </>
          ) : player.state === 'error' ? (
            <>
              <p className="tile-overlay-title">Playback unavailable</p>
              <p className="muted small">The recording source could not start.</p>
              <button type="button" className="button primary" onClick={onRetryPlayback}>
                Retry
              </button>
            </>
          ) : (
            <span className="spinner" aria-hidden="true" />
          )}
        </div>
      ) : null}
    </div>
  );
}
