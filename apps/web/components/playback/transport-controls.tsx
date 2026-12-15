'use client';

import { formatClock } from '@/lib/dates';

const RATES = [0.5, 1, 2, 4, 8, 16] as const;

export interface TransportControlsProps {
  playing: boolean;
  rate: number;
  positionMs: number | null;
  recordingEndMs: number;
  disabled: boolean;
  canSkipPrevious: boolean;
  canSkipNext: boolean;
  onTogglePlay: () => void;
  onSkipSegment: (direction: -1 | 1) => void;
  onRate: (rate: number) => void;
  onSkip: (seconds: number) => void;
  onSnapshot: () => void;
  snapshotBusy?: boolean;
}

export function TransportControls({
  playing,
  rate,
  positionMs,
  recordingEndMs,
  disabled,
  canSkipPrevious,
  canSkipNext,
  onTogglePlay,
  onSkipSegment,
  onRate,
  onSkip,
  onSnapshot,
  snapshotBusy = false,
}: TransportControlsProps) {
  return (
    <div className="transport" role="toolbar" aria-label="Playback controls">
      <div className="transport-group">
        <button
          type="button"
          className="button subtle transport-button"
          onClick={() => onSkipSegment(-1)}
          disabled={disabled || !canSkipPrevious}
          aria-label="Previous segment"
          title="Previous segment"
        >
          ⏮
        </button>
        <button
          type="button"
          className="button subtle transport-button"
          onClick={() => onSkip(-10)}
          disabled={disabled}
          aria-label="Back 10 seconds"
        >
          −10s
        </button>
        <button
          type="button"
          className="button primary transport-button transport-play"
          onClick={onTogglePlay}
          disabled={disabled}
          aria-label={playing ? 'Pause' : 'Play'}
        >
          {playing ? 'Pause' : 'Play'}
        </button>
        <button
          type="button"
          className="button subtle transport-button"
          onClick={() => onSkip(10)}
          disabled={disabled}
          aria-label="Forward 10 seconds"
        >
          +10s
        </button>
        <button
          type="button"
          className="button subtle transport-button"
          onClick={() => onSkipSegment(1)}
          disabled={disabled || !canSkipNext}
          aria-label="Next segment"
          title="Next segment"
        >
          ⏭
        </button>
      </div>

      <div className="transport-group transport-time" aria-live="off">
        <span className="transport-label">Time</span>
        <span className="transport-clock">
          {positionMs === null ? '--:--:--' : formatClock(positionMs)}
        </span>
        <span className="muted small">/ {formatClock(recordingEndMs)}</span>
      </div>

      <label className="transport-group transport-rate">
        <span className="transport-label">Speed</span>
        <select
          value={rate}
          onChange={(event) => onRate(Number(event.target.value))}
          disabled={disabled}
          aria-label="Playback speed"
        >
          {RATES.map((value) => (
            <option key={value} value={value}>
              {value}×
            </option>
          ))}
        </select>
      </label>

      <div className="transport-group transport-actions">
        <button
          type="button"
          className="button subtle"
          onClick={onSnapshot}
          disabled={disabled || snapshotBusy}
          aria-label="Snapshot current frame"
        >
          {snapshotBusy ? 'Saving…' : 'Snapshot'}
        </button>
      </div>
    </div>
  );
}
