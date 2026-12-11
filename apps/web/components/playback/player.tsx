'use client';

import { useEffect, useRef, type RefObject } from 'react';
import { useLivePlayer } from '@/hooks/use-live-player';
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
  onEnded: () => void;
  onError: (message: string) => void;
  /** The browser refused autoplay; the controls must show Play, not Pause. */
  onAutoplayBlocked: () => void;
  /** Optional shared element ref so the controller can seek locally in-buffer. */
  videoRef?: RefObject<HTMLVideoElement | null>;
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
  const callbacks = useRef({ onTime, onEnded, onAutoplayBlocked, startMs, playing, rate });
  callbacks.current = { onTime, onEnded, onAutoplayBlocked, startMs, playing, rate };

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
    const handleEnded = () => callbacks.current.onEnded();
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

    video.addEventListener('timeupdate', report);
    video.addEventListener('loadedmetadata', handleReady);
    video.addEventListener('ended', handleEnded);
    return () => {
      video.removeEventListener('timeupdate', report);
      video.removeEventListener('loadedmetadata', handleReady);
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
      ) : player.state !== 'playing' ? (
        <div className="playback-overlay">
          {player.state === 'connecting' ? (
            <>
              <span className="spinner" aria-hidden="true" />
              <p className="tile-overlay-title">Opening recording…</p>
              <p className="muted small">
                {player.retryIn
                  ? `Retrying in ${Math.ceil(player.retryIn / 1_000)} s`
                  : 'This can take a few seconds on the NVR.'}
              </p>
            </>
          ) : player.state === 'error' ? (
            <>
              <p className="tile-overlay-title">Playback unavailable</p>
              <p className="muted small">The recording source could not start.</p>
              <button type="button" className="button primary" onClick={player.retry}>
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
