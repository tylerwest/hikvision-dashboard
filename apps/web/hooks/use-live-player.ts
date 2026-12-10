'use client';

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { setLiveView } from '../lib/live-view';
import { useSession } from '../lib/query';
import {
  MAX_RECONNECT_ATTEMPTS,
  RECONNECT_DELAYS,
  readStoredTransport,
  storeTransport,
  streamUrl,
  transportOrder,
  type StreamsDocument,
  type TileState,
  type Transport,
} from '../lib/streams';
import { PlayerError, type PlaybackHandle } from './player-types';
import { useHls } from './use-hls';
import { useMse } from './use-mse';
import { useWhep } from './use-whep';

export interface UseLivePlayerOptions {
  source: string | null;
  media: StreamsDocument | null;
  enabled: boolean;
  /**
   * Recorded playback: a same-origin fragmented-MP4 URL. When set, MSE is used
   * directly and WebRTC/HLS are skipped because there is no go2rtc stream.
   */
  directMseUrl?: string | null;
  /**
   * Announce the viewer so the background preview task releases the NVR while
   * live video plays. Recorded playback has its own preemption and sets this
   * off.
   */
  announceLiveView?: boolean;
  onError?: (message: string) => void;
}

export interface UseLivePlayerResult {
  videoRef: RefObject<HTMLVideoElement | null>;
  state: TileState;
  transport: Transport | null;
  /** Milliseconds until the next automatic reconnect, when counting down. */
  retryIn: number | null;
  retry: () => void;
}

const TRANSPORT_TIMEOUTS: Record<Transport, number> = {
  webrtc: 20_000,
  mse: 20_000,
  hls: 25_000,
};

/**
 * Transport selector and reconnect loop. Tries WebRTC, then MSE, then HLS,
 * remembers the transport that last worked for this browser, and backs off
 * 1/2/4/8/16/30 s before giving up with a manual retry.
 */
export function useLivePlayer({
  source,
  media,
  enabled,
  directMseUrl = null,
  announceLiveView = true,
  onError,
}: UseLivePlayerOptions): UseLivePlayerResult {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const preferredRef = useRef<Transport | null>(readStoredTransport());
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const [state, setState] = useState<TileState>('idle');
  const [transport, setTransport] = useState<Transport | null>(null);
  const [retryIn, setRetryIn] = useState<number | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const startWhep = useWhep();
  const startMse = useMse();
  const startHls = useHls();

  const session = useSession();
  const csrfToken = session.data?.csrfToken;
  const liveViewIdRef = useRef<string>('');
  if (!liveViewIdRef.current) {
    liveViewIdRef.current =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `live-${Math.random().toString(36).slice(2)}`;
  }
  const liveViewReadyRef = useRef<Promise<void>>(Promise.resolve());
  const liveViewEnabled =
    announceLiveView && !directMseUrl && enabled && Boolean(source) && Boolean(media);

  useEffect(() => {
    if (!liveViewEnabled || !csrfToken) return;
    const id = liveViewIdRef.current;
    const announce = () => setLiveView(id, true, csrfToken);
    liveViewReadyRef.current = announce();
    const timer = window.setInterval(() => void announce(), 5_000);
    return () => {
      window.clearInterval(timer);
      void setLiveView(id, false, csrfToken);
    };
  }, [liveViewEnabled, csrfToken]);

  const retry = useCallback(() => {
    setRetryIn(null);
    setState('connecting');
    setRetryNonce((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!enabled || !source || (!media && !directMseUrl)) {
      setState(enabled ? 'idle' : 'stopped');
      setRetryIn(null);
      return;
    }

    const video = videoRef.current;
    if (!video) {
      setState('error');
      return;
    }

    let cancelled = false;
    let handle: PlaybackHandle | undefined;
    let currentController: AbortController | undefined;
    let retryTimer: number | undefined;
    let retryCount = 0;
    let attempting = false;

    const cleanup = () => {
      cancelled = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      retryTimer = undefined;
      currentController?.abort();
      currentController = undefined;
      handle?.stop();
      handle = undefined;
    };

    const scheduleRetry = (reason: string) => {
      if (cancelled) return;

      handle?.stop();
      handle = undefined;

      if (retryCount >= MAX_RECONNECT_ATTEMPTS) {
        setState('error');
        setRetryIn(null);
        onErrorRef.current?.(
          reason || `Streaming failed after ${MAX_RECONNECT_ATTEMPTS} reconnect attempts.`,
        );
        return;
      }

      const delay = RECONNECT_DELAYS[retryCount] ?? 30_000;
      retryCount += 1;
      setState('connecting');
      setRetryIn(delay);
      retryTimer = window.setTimeout(() => {
        retryTimer = undefined;
        void connect();
      }, delay);
    };

    const connect = async (): Promise<void> => {
      if (cancelled) return;
      setRetryIn(null);

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        scheduleRetry('The browser is offline.');
        return;
      }

      // Wait for the live-view announcement so the preview task has released
      // the NVR session before go2rtc opens its RTSP stream.
      if (announceLiveView && !directMseUrl) await liveViewReadyRef.current;

      const candidates: Transport[] = directMseUrl ? ['mse'] : transportOrder(preferredRef.current);

      for (const candidate of candidates) {
        if (cancelled) return;

        setState('connecting');
        const controller = new AbortController();
        currentController = controller;
        attempting = true;
        let timeout: number | undefined;

        try {
          const start =
            candidate === 'webrtc' ? startWhep : candidate === 'mse' ? startMse : startHls;

          const result = await new Promise<PlaybackHandle>((resolve, reject) => {
            timeout = window.setTimeout(() => {
              controller.abort();
              reject(new PlayerError(candidate, `${candidate} timed out`));
            }, TRANSPORT_TIMEOUTS[candidate]);

            start({
              video,
              url: directMseUrl ?? streamUrl(media!, candidate, source),
              signal: controller.signal,
              finite: Boolean(directMseUrl),
              onError: (error) => {
                if (cancelled || attempting) return;
                scheduleRetry(error.message);
              },
            }).then(
              (value) => {
                if (timeout !== undefined) window.clearTimeout(timeout);
                resolve(value);
              },
              (error: unknown) => {
                if (timeout !== undefined) window.clearTimeout(timeout);
                reject(error);
              },
            );
          });

          if (timeout !== undefined) window.clearTimeout(timeout);
          attempting = false;

          if (cancelled) {
            result.stop();
            return;
          }

          if (retryTimer !== undefined) {
            window.clearTimeout(retryTimer);
            retryTimer = undefined;
          }

          handle = result;
          if (!directMseUrl) {
            preferredRef.current = candidate;
            storeTransport(candidate);
          }
          setTransport(candidate);
          setState('playing');
          retryCount = 0;
          return;
        } catch {
          attempting = false;
          if (timeout !== undefined) window.clearTimeout(timeout);
          controller.abort();
          if (cancelled) return;
        } finally {
          currentController = undefined;
        }
      }

      if (!cancelled) {
        scheduleRetry('No video transport could connect.');
      }
    };

    void connect();
    return cleanup;
  }, [enabled, source, media, directMseUrl, retryNonce, startWhep, startMse, startHls]);

  return { videoRef, state, transport, retryIn, retry };
}
