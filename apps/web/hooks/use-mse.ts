'use client';

import { useCallback } from 'react';
import { PlayerError, type PlaybackHandle, type PlaybackStartInput } from './player-types';

/**
 * Recorded segments download far faster than real time. Without a cap the
 * browser source buffer fills to its quota in seconds, the next append fails,
 * and the player reconnects from the start of the segment. Keep a bounded
 * window instead: enough to cover 4× playback, never enough to exhaust MSE.
 */
const FINITE_BUFFER_AHEAD_SECONDS = 60;
const FINITE_BUFFER_BEHIND_SECONDS = 20;

const MSE_MIME_CANDIDATES = [
  // Prefer the most capable decoder first: a High-profile decoder also handles
  // Main/Baseline bitstreams, and the sub-stream profile varies by channel.
  'video/mp4; codecs="avc1.640028"',
  'video/mp4; codecs="avc1.64001F"',
  'video/mp4; codecs="avc1.4D401F"',
  'video/mp4; codecs="avc1.4D001E"',
  'video/mp4; codecs="avc1.42E01E"',
  'video/mp4',
];

/**
 * MSE fallback for networks where WebRTC is blocked. go2rtc serves fragmented
 * MP4 at `/api/stream.mp4`; chunks are appended as they arrive, which keeps
 * latency low without a playlist round-trip.
 */
export function useMse() {
  return useCallback(
    async ({
      video,
      url,
      signal,
      finite = false,
      onError,
    }: PlaybackStartInput): Promise<PlaybackHandle> => {
      if (typeof MediaSource === 'undefined') {
        throw new PlayerError('mse', 'This browser does not support MediaSource');
      }

      const fallbackMime = MSE_MIME_CANDIDATES.find((candidate) =>
        MediaSource.isTypeSupported(candidate),
      );
      if (!fallbackMime) {
        throw new PlayerError('mse', 'This browser cannot play H.264 in MediaSource');
      }

      const mediaSource = new MediaSource();
      const objectUrl = URL.createObjectURL(mediaSource);
      // Own the transport cancellation: Firefox keeps the streaming fetch open
      // when only the reader is cancelled, which leaves the go2rtc consumer
      // attached after Stop. Aborting this controller closes it in every
      // browser and also mirrors the outer signal from useLivePlayer.
      const controller = new AbortController();
      const abortFromOuter = () => controller.abort();
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', abortFromOuter, { once: true });
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      let stopped = false;

      const cleanup = (): Promise<void> => {
        stopped = true;
        signal.removeEventListener('abort', abortFromOuter);
        controller.abort();
        const cancelled = reader ? reader.cancel().catch(() => {}) : Promise.resolve();
        reader = null;
        if (video.src === objectUrl) {
          video.removeAttribute('src');
          video.load();
        }
        URL.revokeObjectURL(objectUrl);
        if (mediaSource.readyState === 'open') {
          try {
            mediaSource.endOfStream();
          } catch {
            // The stream can already be closed by the browser.
          }
        }
        return cancelled;
      };

      try {
        const responsePromise = fetch(url, { signal: controller.signal });
        video.src = objectUrl;
        const [response] = await Promise.all([
          responsePromise,
          waitForSourceOpen(mediaSource, controller.signal),
        ]);

        if (!response.ok || !response.body) {
          throw new PlayerError('mse', `MP4 stream returned HTTP ${response.status}`);
        }

        const responseType = (response.headers.get('content-type') ?? '').trim();
        if (!responseType.toLowerCase().startsWith('video/mp4')) {
          await response.body.cancel().catch(() => {});
          throw new PlayerError(
            'mse',
            `MP4 stream returned unexpected content type: ${responseType || 'unknown'}`,
          );
        }

        const mime = MediaSource.isTypeSupported(responseType) ? responseType : fallbackMime;
        const sourceBuffer = mediaSource.addSourceBuffer(mime);
        sourceBuffer.mode = 'segments';

        reader = response.body.getReader();

        // The response is an endless live stream, so the start promise must
        // resolve once the first chunk is appended and keep pumping in the
        // background. Awaiting the read loop would only time out and force an
        // unnecessary HLS fallback.
        const first = await reader.read();
        if (first.done || !first.value || first.value.byteLength === 0) {
          throw new PlayerError('mse', 'MSE stream ended before playback started');
        }
        await appendChunk(sourceBuffer, first.value);
        // Do not await play(): it resolves only when the browser has enough
        // media to start, which can be later than the first chunk and would
        // make the transport look timed out. The pump below feeds it.
        void video.play().catch(() => {});

        const appendWithQuotaRetry = async (chunk: Uint8Array): Promise<void> => {
          try {
            await appendChunk(sourceBuffer, chunk);
          } catch (error) {
            if (!finite || !isQuotaError(error)) throw error;
            // The source buffer hit its quota. Drop everything behind the
            // playhead and retry the same chunk once.
            await trimFiniteBuffer(sourceBuffer, video, true);
            await appendChunk(sourceBuffer, chunk);
          }
        };

        const pump = async (): Promise<void> => {
          try {
            while (!stopped && reader) {
              if (finite) {
                await trimFiniteBuffer(sourceBuffer, video);
                await waitForBufferRoom(video, controller.signal);
              }
              const { done, value } = await reader.read();
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              await appendWithQuotaRetry(value);
            }
            if (!stopped && !signal.aborted) {
              if (finite) {
                // A recorded clip ends at the segment boundary. Closing the
                // MediaSource lets the media element fire `ended`; treating it
                // as an error would trigger the live reconnect loop.
                try {
                  if (mediaSource.readyState === 'open') mediaSource.endOfStream();
                } catch {
                  // The browser may already have closed the source.
                }
              } else {
                onError(new PlayerError('mse', 'MSE stream ended'));
              }
            }
          } catch (error) {
            if (stopped || signal.aborted) return;
            onError(error instanceof Error ? error : new PlayerError('mse', 'MSE playback failed'));
          }
        };

        void pump();
        return { stop: cleanup };
      } catch (error) {
        const cancelled = stopped || signal.aborted;
        cleanup();
        if (cancelled) throw abortError();
        throw error instanceof Error ? error : new PlayerError('mse', 'MSE setup failed');
      }
    },
    [],
  );
}

function waitForSourceOpen(mediaSource: MediaSource, signal: AbortSignal): Promise<void> {
  if (mediaSource.readyState === 'open') return Promise.resolve();

  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      window.clearTimeout(timer);
      mediaSource.removeEventListener('sourceopen', onOpen);
      mediaSource.removeEventListener('sourceended', onEnded);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onOpen = () => finish();
    const onEnded = () => finish(new PlayerError('mse', 'MediaSource closed unexpectedly'));
    const onAbort = () => finish(abortError());
    const timer = window.setTimeout(
      () => finish(new PlayerError('mse', 'MediaSource did not open')),
      10_000,
    );

    mediaSource.addEventListener('sourceopen', onOpen, { once: true });
    mediaSource.addEventListener('sourceended', onEnded, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Seconds of media buffered ahead of the current playback position. */
function bufferedAhead(video: HTMLVideoElement): number {
  const ranges = video.buffered;
  let end = 0;
  for (let index = 0; index < ranges.length; index += 1) {
    if (ranges.start(index) <= video.currentTime + 0.5) {
      end = Math.max(end, ranges.end(index));
    }
  }
  return Math.max(0, end - video.currentTime);
}

/**
 * Pause the download pump until the playhead has consumed enough of the
 * buffer. Backpressure propagates through the HTTP response to ffmpeg and the
 * device download, so the segment is not fetched far ahead of playback.
 */
function waitForBufferRoom(video: HTMLVideoElement, signal: AbortSignal): Promise<void> {
  if (signal.aborted || bufferedAhead(video) <= FINITE_BUFFER_AHEAD_SECONDS) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let timer: number | undefined;
    const finish = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      video.removeEventListener('timeupdate', check);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const check = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      if (signal.aborted || bufferedAhead(video) <= FINITE_BUFFER_AHEAD_SECONDS) {
        finish();
        return;
      }
      timer = window.setTimeout(check, 250);
    };
    video.addEventListener('timeupdate', check);
    signal.addEventListener('abort', finish, { once: true });
    timer = window.setTimeout(check, 250);
  });
}

/** Drop recorded media far enough behind the playhead to keep MSE quota flat. */
async function trimFiniteBuffer(
  sourceBuffer: SourceBuffer,
  video: HTMLVideoElement,
  aggressive = false,
): Promise<void> {
  if (sourceBuffer.updating) return;
  const keepBehind = aggressive ? 1 : FINITE_BUFFER_BEHIND_SECONDS;
  const end = video.currentTime - keepBehind;
  if (end <= 1) return;
  const ranges = video.buffered;
  if (ranges.length === 0 || ranges.start(0) >= end - 0.5) return;

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      sourceBuffer.removeEventListener('updateend', onUpdate);
      sourceBuffer.removeEventListener('error', onError);
    };
    const onUpdate = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new PlayerError('mse', 'MediaSource buffer trim failed'));
    };
    sourceBuffer.addEventListener('updateend', onUpdate, { once: true });
    sourceBuffer.addEventListener('error', onError, { once: true });
    try {
      sourceBuffer.remove(0, end);
    } catch (error) {
      cleanup();
      reject(error instanceof Error ? error : new PlayerError('mse', 'MediaSource trim failed'));
    }
  });
}

function isQuotaError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'QuotaExceededError'
  );
}

function appendChunk(sourceBuffer: SourceBuffer, chunk: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    const onUpdate = () => {
      sourceBuffer.removeEventListener('updateend', onUpdate);
      sourceBuffer.removeEventListener('error', onError);
      resolve();
    };
    const onError = () => {
      sourceBuffer.removeEventListener('updateend', onUpdate);
      sourceBuffer.removeEventListener('error', onError);
      reject(new PlayerError('mse', 'MediaSource append failed'));
    };

    sourceBuffer.addEventListener('updateend', onUpdate, { once: true });
    sourceBuffer.addEventListener('error', onError, { once: true });

    try {
      // `fetch` can return a view over a SharedArrayBuffer; MediaSource only
      // accepts a plain ArrayBuffer, so copy the chunk into a fresh view.
      sourceBuffer.appendBuffer(new Uint8Array(chunk));
    } catch (error) {
      sourceBuffer.removeEventListener('updateend', onUpdate);
      sourceBuffer.removeEventListener('error', onError);
      reject(error instanceof Error ? error : new PlayerError('mse', 'MediaSource append failed'));
    }
  });
}

function abortError(): Error {
  return new DOMException('Playback aborted', 'AbortError');
}
