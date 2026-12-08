'use client';

import Hls from 'hls.js';
import { useCallback } from 'react';
import { PlayerError, type PlaybackHandle, type PlaybackStartInput } from './player-types';

const MANIFEST_TIMEOUT_MS = 15_000;
const MAX_RECOVERIES = 2;

/**
 * HLS fallback. Safari uses its native HLS implementation; Chromium, Firefox,
 * and Edge go through hls.js so desktop Chrome never relies on native HLS.
 */
export function useHls() {
  return useCallback(
    async ({ video, url, signal, onError }: PlaybackStartInput): Promise<PlaybackHandle> => {
      if (prefersNativeHls(video)) {
        return startNative(video, url, signal, onError);
      }
      if (!Hls.isSupported()) {
        throw new PlayerError('hls', 'This browser cannot play HLS');
      }
      return startHlsJs(video, url, signal, onError);
    },
    [],
  );
}

function startHlsJs(
  video: HTMLVideoElement,
  url: string,
  signal: AbortSignal,
  onError: (error: Error) => void,
): Promise<PlaybackHandle> {
  const hls = new Hls({
    lowLatencyMode: true,
    liveSyncDurationCount: 3,
    enableWorker: true,
  });

  let stopped = false;
  let started = false;
  let networkRecoveries = 0;
  let mediaRecoveries = 0;
  let settle: { resolve: () => void; reject: (error: Error) => void } | undefined;

  const ready = new Promise<void>((resolve, reject) => {
    settle = { resolve, reject };
  });

  const cleanup = () => {
    stopped = true;
    hls.destroy();
    if (video.src?.startsWith('blob:')) {
      video.removeAttribute('src');
      video.load();
    }
  };

  const onHlsError = (_event: string, data: { fatal: boolean; type: string }) => {
    if (!data.fatal) return;

    if (!started) {
      settle?.reject(new PlayerError('hls', 'HLS manifest failed to load'));
      return;
    }

    if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRecoveries < MAX_RECOVERIES) {
      networkRecoveries += 1;
      hls.startLoad();
      return;
    }
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < MAX_RECOVERIES) {
      mediaRecoveries += 1;
      hls.recoverMediaError();
      return;
    }

    onError(new PlayerError('hls', 'HLS playback failed'));
  };

  hls.on(Hls.Events.ERROR, onHlsError);
  hls.on(Hls.Events.MANIFEST_PARSED, () => {
    if (stopped) return;
    settle?.resolve();
  });

  const onAbort = () => {
    settle?.reject(abortError());
  };
  signal.addEventListener('abort', onAbort, { once: true });

  const timer = window.setTimeout(() => {
    settle?.reject(new PlayerError('hls', 'HLS manifest timed out'));
  }, MANIFEST_TIMEOUT_MS);

  void (async () => {
    try {
      hls.attachMedia(video);
      hls.loadSource(url);
      await ready;
      if (stopped || signal.aborted) throw abortError();
      started = true;
      await video.play().catch(() => {});
    } catch (error) {
      settle?.reject(error instanceof Error ? error : new PlayerError('hls', 'HLS setup failed'));
      cleanup();
    }
  })();

  return ready.then(
    () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      return { stop: cleanup };
    },
    (error: unknown) => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      cleanup();
      throw error instanceof Error ? error : new PlayerError('hls', 'HLS setup failed');
    },
  );
}

function startNative(
  video: HTMLVideoElement,
  url: string,
  signal: AbortSignal,
  onError: (error: Error) => void,
): Promise<PlaybackHandle> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stopped = false;

    const cleanupInitial = () => {
      window.clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onReady);
      video.removeEventListener('error', onInitialError);
      signal.removeEventListener('abort', onAbort);
    };

    const onRuntimeError = () => {
      if (stopped) return;
      onError(new PlayerError('hls', 'Native HLS playback failed'));
    };

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanupInitial();
      if (error) {
        video.removeAttribute('src');
        video.load();
        reject(error);
      } else {
        video.addEventListener('error', onRuntimeError);
        resolve({
          stop: () => {
            stopped = true;
            video.removeEventListener('error', onRuntimeError);
            video.removeAttribute('src');
            video.load();
          },
        });
      }
    };

    const onReady = () => {
      void video.play().catch(() => {});
      finish();
    };
    const onInitialError = () => finish(new PlayerError('hls', 'Native HLS failed to load'));
    const onAbort = () => finish(abortError());
    const timer = window.setTimeout(
      () => finish(new PlayerError('hls', 'Native HLS timed out')),
      MANIFEST_TIMEOUT_MS,
    );

    video.addEventListener('loadedmetadata', onReady, { once: true });
    video.addEventListener('error', onInitialError, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });

    video.src = url;
    video.load();
  });
}

function prefersNativeHls(video: HTMLVideoElement): boolean {
  const isSafari = /^((?!chrome|android|crios|fxios|edg).)*safari/i.test(navigator.userAgent);
  return isSafari && video.canPlayType('application/vnd.apple.mpegurl') !== '';
}

function abortError(): Error {
  return new DOMException('Playback aborted', 'AbortError');
}
