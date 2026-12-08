'use client';

import { useCallback } from 'react';
import { PlayerError, type PlaybackHandle, type PlaybackStartInput } from './player-types';

const CONNECTION_TIMEOUT_MS = 15_000;
const DISCONNECT_GRACE_MS = 5_000;

/**
 * WHEP (WebRTC) playback. go2rtc answers `POST /api/webrtc?src=...` with an
 * SDP answer; media flows peer-to-peer, so no proxy is involved after setup.
 */
export function useWhep() {
  return useCallback(
    async ({ video, url, signal, onError }: PlaybackStartInput): Promise<PlaybackHandle> => {
      const pc = new RTCPeerConnection();
      const media = new MediaStream();
      let attached: MediaStream | null = null;
      let stopped = false;
      let disconnectTimer: number | undefined;

      const close = () => {
        stopped = true;
        if (disconnectTimer !== undefined) window.clearTimeout(disconnectTimer);
        disconnectTimer = undefined;
        pc.close();
        if (video.srcObject === attached || video.srcObject instanceof MediaStream) {
          video.srcObject = null;
        }
        attached = null;
      };

      try {
        pc.addTransceiver('video', { direction: 'recvonly' });
        pc.addTransceiver('audio', { direction: 'recvonly' });

        pc.ontrack = (event) => {
          const stream = event.streams[0];
          if (stream) {
            attached = stream;
            video.srcObject = stream;
            return;
          }
          media.addTrack(event.track);
          attached = media;
          video.srcObject = media;
        };

        pc.onconnectionstatechange = () => {
          if (stopped) return;
          if (pc.connectionState === 'failed') {
            onError(new PlayerError('webrtc', 'WebRTC connection failed'));
            return;
          }
          if (pc.connectionState === 'disconnected') {
            disconnectTimer = window.setTimeout(() => {
              if (!stopped && pc.connectionState !== 'connected') {
                onError(new PlayerError('webrtc', 'WebRTC connection dropped'));
              }
            }, DISCONNECT_GRACE_MS);
            return;
          }
          if (disconnectTimer !== undefined) {
            window.clearTimeout(disconnectTimer);
            disconnectTimer = undefined;
          }
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await waitForIceGathering(pc, signal);
        throwIfAborted(signal);

        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/sdp' },
          body: pc.localDescription?.sdp ?? offer.sdp,
          signal,
        });

        const answer = await response.text();
        if (!response.ok) {
          throw new PlayerError('webrtc', `WHEP returned HTTP ${response.status}`);
        }
        if (!answer.trimStart().startsWith('v=')) {
          throw new PlayerError('webrtc', 'WHEP returned an invalid SDP answer');
        }

        await pc.setRemoteDescription({ type: 'answer', sdp: answer });
        await waitForConnection(pc, signal);

        await video.play().catch(() => {
          // The muted autoplay attribute covers normal browser policy. If play
          // is still blocked the UI keeps the last frame and the user can click.
        });

        return { stop: close };
      } catch (error) {
        close();
        if (signal.aborted) throw abortError();
        throw error instanceof Error ? error : new PlayerError('webrtc', 'WebRTC setup failed');
      }
    },
    [],
  );
}

function waitForIceGathering(pc: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();

  return new Promise((resolve) => {
    const finish = () => {
      window.clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    // Do not wait forever for a candidate that cannot be gathered on this LAN.
    const timer = window.setTimeout(finish, 3_000);
    pc.addEventListener('icegatheringstatechange', check);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function waitForConnection(pc: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (pc.connectionState === 'connected') {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      window.clearTimeout(timer);
      pc.removeEventListener('connectionstatechange', check);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };

    const check = () => {
      if (pc.connectionState === 'connected') {
        finish();
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        finish(new PlayerError('webrtc', 'WebRTC connection failed'));
      }
    };

    const onAbort = () => finish(abortError());
    const timer = window.setTimeout(
      () => finish(new PlayerError('webrtc', 'WebRTC connection timed out')),
      CONNECTION_TIMEOUT_MS,
    );

    pc.addEventListener('connectionstatechange', check);
    signal.addEventListener('abort', onAbort, { once: true });
    check();
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

function abortError(): Error {
  return new DOMException('Playback aborted', 'AbortError');
}
