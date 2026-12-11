'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useToast } from '@/components/shell/toast-provider';
import { useIdleVisibility } from '@/hooks/use-visible';
import { useLivePlayer } from '@/hooks/use-live-player';
import { downloadSnapshot } from '@/lib/snapshot';
import { stateLabel, type LiveChannel, type StreamKind, type StreamsDocument } from '@/lib/streams';
import { TileToolbar } from './tile-toolbar';

export interface VideoTileProps {
  channel: LiveChannel;
  media: StreamsDocument;
  focused: boolean;
  /** False when a 1×1 layout has another focused channel in the slot. */
  slotVisible: boolean;
  /** Increments when the device recovers; the tile reattaches without a click. */
  recoveryKey?: number;
  onFocus: () => void;
}

export function VideoTile({
  channel,
  media,
  focused,
  slotVisible,
  recoveryKey = 0,
  onFocus,
}: VideoTileProps) {
  const { notify } = useToast();
  const containerRef = useRef<HTMLElement | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [stopped, setStopped] = useState(false);
  const { active, visible } = useIdleVisibility(containerRef, {
    timeoutMs: 30_000,
    enabled: slotVisible,
  });

  const sourceKind: StreamKind = fullscreen ? 'main' : 'sub';
  const source = channel.streams[sourceKind];
  const player = useLivePlayer({
    source,
    media,
    enabled: !stopped && active && slotVisible,
    onError: (message) => notify(`${channel.name}: ${message}`, 'error'),
  });

  // After the device comes back, attach again even if the tile had already
  // exhausted its reconnect budget and was waiting for a manual Retry.
  const seenRecoveryKey = useRef(recoveryKey);
  const retry = player.retry;
  const playerState = player.state;
  const playerStalled = player.stalled;
  useEffect(() => {
    if (recoveryKey === seenRecoveryKey.current) return;
    // A tile that is playing and progressing needs no recovery nudge.
    if (playerState === 'playing' && !playerStalled) {
      seenRecoveryKey.current = recoveryKey;
      return;
    }
    // A manually stopped tile must not wake a stream just because the
    // device recovered; Start connects it again.
    if (stopped) {
      seenRecoveryKey.current = recoveryKey;
      return;
    }
    // Hidden tab or offscreen tile: leave the key unconsumed so regaining
    // visibility retries the exhausted tile (this effect reruns then).
    if (!visible || document.visibilityState !== 'visible') return;
    seenRecoveryKey.current = recoveryKey;
    retry();
  }, [recoveryKey, stopped, retry, playerState, playerStalled, visible]);

  useEffect(() => {
    const onFullscreenChange = () => {
      setFullscreen(document.fullscreenElement === containerRef.current);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  const toggleFullscreen = async () => {
    const element = containerRef.current;
    if (!element) return;

    try {
      if (document.fullscreenElement === element) {
        await document.exitFullscreen();
        return;
      }
      if (document.fullscreenElement) await document.exitFullscreen();
      await element.requestFullscreen();
    } catch (error) {
      notify(
        `Fullscreen is unavailable: ${error instanceof Error ? error.message : 'unknown error'}`,
        'error',
      );
    }
  };

  const handleSnapshot = async () => {
    try {
      const filename = await downloadSnapshot(channel);
      notify(`Downloaded ${filename}`, 'info');
    } catch (error) {
      notify(
        error instanceof Error ? error.message : 'Snapshot failed. The tile is still playing.',
        'error',
      );
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onFocus();
    }
    if (event.key === 'f') {
      event.preventDefault();
      void toggleFullscreen();
    }
  };

  const idle = !active && !stopped;
  const showStalled = player.state === 'playing' && player.stalled && !idle && !stopped;
  const label = stateLabel(player.state, { stopped, idle, stalled: showStalled });
  const showOverlay = player.state !== 'playing' || idle;

  return (
    <article
      ref={containerRef}
      className={`video-tile${focused ? ' tile-focused' : ''}${fullscreen ? ' tile-fullscreen' : ''}`}
      data-channel-id={channel.id}
      data-state={stopped ? 'stopped' : idle ? 'paused' : player.state}
      data-source={sourceKind}
      data-transport={player.transport ?? ''}
      role="group"
      tabIndex={0}
      aria-label={`${channel.name}, ${label}`}
      onClick={onFocus}
      onDoubleClick={() => void toggleFullscreen()}
      onKeyDown={onKeyDown}
    >
      <video
        ref={player.videoRef}
        className="tile-video"
        muted
        playsInline
        autoPlay
        aria-label={`${channel.name} live video`}
      />

      <header className="tile-header">
        <span
          className={`status-dot ${
            player.state === 'playing' ? (showStalled ? 'warning' : 'online') : 'pending'
          }`}
          aria-hidden="true"
        />
        <span className="tile-name">{channel.name}</span>
        <span className="tile-channel-id">CH {channel.id}</span>
        <span className="tile-stream">{sourceKind === 'main' ? 'Main' : 'Sub'}</span>
        <span
          className={`tile-state tile-state-${player.state}${showStalled ? ' tile-state-stalled' : ''}`}
        >
          {label}
        </span>
      </header>

      {showOverlay ? (
        <div
          className={`tile-overlay tile-overlay-${stopped ? 'stopped' : idle ? 'paused' : player.state}`}
        >
          {stopped ? (
            <>
              <p className="tile-overlay-title">Stopped</p>
              <button type="button" className="button primary" onClick={() => setStopped(false)}>
                Start stream
              </button>
            </>
          ) : idle ? (
            <>
              <p className="tile-overlay-title">Paused</p>
              <p className="muted small">The source is released while the tile is hidden.</p>
            </>
          ) : player.state === 'connecting' ? (
            <>
              <span className="spinner" aria-hidden="true" />
              <p className="tile-overlay-title">Connecting…</p>
              <p className="muted small">
                {player.retryIn
                  ? `Reconnecting in ${Math.ceil(player.retryIn / 1000)} s`
                  : 'Trying WebRTC, then MSE, then HLS.'}
              </p>
            </>
          ) : player.state === 'error' ? (
            <>
              <p className="tile-overlay-title">Stream unavailable</p>
              <p className="muted small">The device or media server is not answering.</p>
              <button type="button" className="button primary" onClick={player.retry}>
                Retry
              </button>
            </>
          ) : (
            <p className="tile-overlay-title">Idle</p>
          )}
        </div>
      ) : null}

      <TileToolbar
        state={player.state}
        stopped={stopped}
        fullscreen={fullscreen}
        transport={player.transport}
        onSnapshot={() => void handleSnapshot()}
        onToggleFullscreen={() => void toggleFullscreen()}
        onToggleStop={() => setStopped((value) => !value)}
        onRetry={player.retry}
      />
    </article>
  );
}
