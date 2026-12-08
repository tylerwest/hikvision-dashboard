'use client';

import { TRANSPORT_LABELS, type TileState, type Transport } from '@/lib/streams';

export interface TileToolbarProps {
  state: TileState;
  stopped: boolean;
  fullscreen: boolean;
  transport: Transport | null;
  onSnapshot: () => void;
  onToggleFullscreen: () => void;
  onToggleStop: () => void;
  onRetry: () => void;
}

export function TileToolbar({
  state,
  stopped,
  fullscreen,
  transport,
  onSnapshot,
  onToggleFullscreen,
  onToggleStop,
  onRetry,
}: TileToolbarProps) {
  return (
    <div
      className="tile-toolbar"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {transport ? (
        <span className="tile-transport" title="Active playback transport">
          {TRANSPORT_LABELS[transport]}
        </span>
      ) : (
        <span className="tile-transport tile-transport-idle">—</span>
      )}

      <div className="tile-actions">
        <button
          type="button"
          className="tile-button"
          onClick={onSnapshot}
          title="Download a 1920×1080 snapshot"
          aria-label="Snapshot"
        >
          Snapshot
        </button>

        {state === 'error' ? (
          <button
            type="button"
            className="tile-button tile-button-primary"
            onClick={onRetry}
            aria-label="Retry"
          >
            Retry
          </button>
        ) : null}

        <button
          type="button"
          className="tile-button"
          onClick={onToggleFullscreen}
          aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
        >
          {fullscreen ? 'Exit' : 'Fullscreen'}
        </button>

        <button
          type="button"
          className="tile-button"
          onClick={onToggleStop}
          aria-label={stopped ? 'Start' : 'Stop'}
        >
          {stopped ? 'Start' : 'Stop'}
        </button>
      </div>
    </div>
  );
}
