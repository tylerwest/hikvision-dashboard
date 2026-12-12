'use client';

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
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
import { useToast } from '@/components/shell/toast-provider';
import { reportClientEvent } from '../lib/client-events';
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
  onError?: (message: string) => void;
}

export interface UseLivePlayerResult {
  videoRef: RefObject<HTMLVideoElement | null>;
  state: TileState;
  transport: Transport | null;
  /** Milliseconds until the next automatic reconnect, when counting down. */
  retryIn: number | null;
  /** True while a live stream is connected but making no progress (>=4 s). */
  stalled: boolean;
  /** Epoch ms when the current connection attempt started, while connecting. */
  connectStartedAt: number | null;
  retry: () => void;
  /** Abort the current attempt and wait for a manual retry. */
  cancel: () => void;
}

const TRANSPORT_TIMEOUTS: Record<Transport, number> = {
  webrtc: 20_000,
  mse: 20_000,
  hls: 25_000,
};

/**
 * Recorded playback (`directMseUrl`) waits on the API bridge, which retries
 * the device's single recorded slot for up to 180 s while a killed
 * predecessor's session clears (and the rewrite proxy allows 200 s). The
 * browser must outwait that window: abandoning at 20 s kills the bridge
 * ffmpeg, which leaves a fresh zombie session on the device and makes the
 * next attempt fail the same way — observed live 2026-12-10 (54 bridge
 * attempts over 182 s, every browser attempt timed out at 20 s).
 */
const RECORDED_OPEN_TIMEOUT_MS = 190_000;

/**
 * A live transport can stay "connected" after the NVR restarts while media
 * stops arriving: the player keeps its last frame, no error fires, and the tile
 * still says Live. Watch the playhead so a frozen stream reconnects on its own.
 */
const STALL_CHECK_MS = 2_000;
/** Soft stall: show "Reconnecting" after 4 s without progress. */
const STALL_SOFT_LIMIT_MS = 4_000;
/** Hard stall: reconnect after 10 s without progress. */
const STALL_LIMIT_MS = 10_000;
/** Reconnect budget resets only after 30 s of continuous progress. */
const HEALTHY_RESET_MS = 30_000;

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
  onError,
}: UseLivePlayerOptions): UseLivePlayerResult {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const preferredRef = useRef<Transport | null>(readStoredTransport());
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const { beginStreamClose, endStreamClose } = useToast();
  const streamCloseRef = useRef({ beginStreamClose, endStreamClose });
  streamCloseRef.current = { beginStreamClose, endStreamClose };

  const [state, setState] = useState<TileState>('idle');
  const [transport, setTransport] = useState<Transport | null>(null);
  const [retryIn, setRetryIn] = useState<number | null>(null);
  const [stalled, setStalled] = useState(false);
  const [connectStartedAt, setConnectStartedAt] = useState<number | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [cancelNonce, setCancelNonce] = useState(0);
  const suppressedRef = useRef(false);

  const startWhep = useWhep();
  const startMse = useMse();
  const startHls = useHls();

  const retry = useCallback(() => {
    suppressedRef.current = false;
    setRetryIn(null);
    setStalled(false);
    setState('connecting');
    setRetryNonce((value) => value + 1);
  }, []);

  const cancel = useCallback(() => {
    suppressedRef.current = true;
    setCancelNonce((value) => value + 1);
  }, []);

  useEffect(() => {
    if (suppressedRef.current) {
      setState('error');
      setRetryIn(null);
      setStalled(false);
      setConnectStartedAt(null);
      return;
    }
    if (!enabled || !source || (!media && !directMseUrl)) {
      setState(enabled ? 'idle' : 'stopped');
      setRetryIn(null);
      setStalled(false);
      setConnectStartedAt(null);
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
    let stallTimer: number | undefined;
    let retryCount = 0;
    let attempting = false;

    const stopWatchdog = () => {
      if (stallTimer !== undefined) window.clearInterval(stallTimer);
      stallTimer = undefined;
    };

    const cleanup = () => {
      cancelled = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      retryTimer = undefined;
      stopWatchdog();
      currentController?.abort();
      currentController = undefined;
      // Only an established stream has something to close. The shared toast
      // stays until the transport stop below has run, then ends; reconnect
      // retries inside this effect do not toast.
      const hadHandle = handle !== undefined;
      if (hadHandle) streamCloseRef.current.beginStreamClose();
      let stopped: void | Promise<void> | undefined;
      try {
        stopped = handle?.stop();
      } catch {
        stopped = undefined;
      } finally {
        handle = undefined;
      }
      if (hadHandle) {
        // End only once teardown settles (MSE cancel), not at initiation.
        if (stopped instanceof Promise) {
          void stopped.finally(() => streamCloseRef.current.endStreamClose());
        } else {
          streamCloseRef.current.endStreamClose();
        }
      }
    };

    const startWatchdog = () => {
      stopWatchdog();
      let lastTime = video.currentTime;
      let lastProgressAt = Date.now();
      let pausedSinceAt: number | null = null;
      let healthySince: number | null = null;

      const noteStall = () => {
        reportClientEvent({
          type: 'player.stall',
          ...(preferredRef.current ? { transport: preferredRef.current } : {}),
          message: 'Live stream stalled.',
          data: {
            readyState: video.readyState,
            networkState: video.networkState,
            paused: video.paused,
            currentTime: Math.round(video.currentTime * 10) / 10,
            attempts: retryCount,
          },
        });
        setStalled(false);
        scheduleRetry('Live stream stalled.');
      };

      stallTimer = window.setInterval(() => {
        if (cancelled || !handle) return;
        // Recorded playback ends on its own; only live streams reconnect.
        if (directMseUrl || document.visibilityState !== 'visible') {
          lastTime = video.currentTime;
          lastProgressAt = Date.now();
          pausedSinceAt = null;
          healthySince = null;
          setStalled(false);
          return;
        }
        if (video.currentTime > lastTime + 0.1) {
          const now = Date.now();
          lastTime = video.currentTime;
          lastProgressAt = now;
          pausedSinceAt = null;
          if (healthySince === null) healthySince = now;
          if (now - healthySince >= HEALTHY_RESET_MS) retryCount = 0;
          setStalled(false);
          return;
        }
        healthySince = null;
        const stuckForMs = Date.now() - lastProgressAt;
        if (video.paused || video.seeking) {
          // Pausing defers the stall check, but only for a bounded window:
          // a stream paused or seeking for 10 s is treated as stalled.
          if (pausedSinceAt === null) pausedSinceAt = Date.now();
          const pausedForMs = Date.now() - pausedSinceAt;
          if (pausedForMs >= STALL_LIMIT_MS) {
            noteStall();
          } else if (pausedForMs >= STALL_SOFT_LIMIT_MS) {
            setStalled(true);
          }
          return;
        }
        pausedSinceAt = null;
        if (stuckForMs >= STALL_LIMIT_MS) {
          noteStall();
        } else if (stuckForMs >= STALL_SOFT_LIMIT_MS) {
          setStalled(true);
        }
      }, STALL_CHECK_MS);
    };

    const scheduleRetry = (reason: string) => {
      if (cancelled) return;

      stopWatchdog();
      handle?.stop();
      handle = undefined;
      setStalled(false);
      setConnectStartedAt(null);

      // Recorded playback gets one long attempt (the 190 s open timeout);
      // composing it with the live reconnect loop would spin for many
      // minutes. Failure goes straight to the manual Retry in the player.
      if (directMseUrl) {
        setState('error');
        setRetryIn(null);
        onErrorRef.current?.(reason || 'The recording could not be opened.');
        return;
      }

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
      setStalled(false);
      stopWatchdog();

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        scheduleRetry('The browser is offline.');
        return;
      }

      const candidates: Transport[] = directMseUrl ? ['mse'] : transportOrder(preferredRef.current);

      for (const candidate of candidates) {
        if (cancelled) return;

        setState('connecting');
        const controller = new AbortController();
        currentController = controller;
        attempting = true;
        const attemptStartedAt = Date.now();
        setConnectStartedAt(attemptStartedAt);
        let timeout: number | undefined;

        try {
          const start =
            candidate === 'webrtc' ? startWhep : candidate === 'mse' ? startMse : startHls;

          const result = await new Promise<PlaybackHandle>((resolve, reject) => {
            timeout = window.setTimeout(
              () => {
                controller.abort();
                reject(new PlayerError(candidate, `${candidate} timed out`));
              },
              directMseUrl ? RECORDED_OPEN_TIMEOUT_MS : TRANSPORT_TIMEOUTS[candidate],
            );

            start({
              video,
              url: directMseUrl ?? streamUrl(media!, candidate, source),
              signal: controller.signal,
              finite: Boolean(directMseUrl),
              onError: (error) => {
                if (cancelled || attempting) return;
                reportClientEvent({
                  type: 'player.error',
                  transport: candidate,
                  message: error.message,
                  data: { attempts: retryCount },
                });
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
          reportClientEvent({
            type: 'player.transport',
            transport: candidate,
            message: 'playing',
            durationMs: Date.now() - attemptStartedAt,
            data: { attempts: retryCount },
          });
          if (!directMseUrl) {
            preferredRef.current = candidate;
            storeTransport(candidate);
          }
          setTransport(candidate);
          setState('playing');
          setConnectStartedAt(null);
          setStalled(false);
          startWatchdog();
          return;
        } catch (error) {
          attempting = false;
          if (timeout !== undefined) window.clearTimeout(timeout);
          controller.abort();
          if (cancelled) return;
          reportClientEvent({
            type: 'player.transport',
            transport: candidate,
            message: error instanceof Error ? error.message : 'Transport could not connect.',
            durationMs: Date.now() - attemptStartedAt,
            data: { attempts: retryCount },
          });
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
  }, [
    enabled,
    source,
    media,
    directMseUrl,
    retryNonce,
    cancelNonce,
    startWhep,
    startMse,
    startHls,
  ]);

  return { videoRef, state, transport, retryIn, stalled, connectStartedAt, retry, cancel };
}
