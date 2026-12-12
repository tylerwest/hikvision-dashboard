'use client';

import { formatClock } from '@/lib/dates';

const RATES = [0.5, 1, 2, 4] as const;

export interface TransportControlsProps {
  playing: boolean;
  rate: number;
  positionMs: number | null;
  recordingStartMs: number;
  recordingEndMs: number;
  disabled: boolean;
  onTogglePlay: () => void;
  onStep: (direction: -1 | 1) => void;
  onRate: (rate: number) => void;
  onSkip: (seconds: number) => void;
  onSnapshot: () => void;
  snapshotBusy?: boolean;
}

export function TransportControls({
  playing,
  rate,
  positionMs,
  recordingStartMs,
  recordingEndMs,
  disabled,
  onTogglePlay,
  onStep,
  onRate,
  onSkip,
  onSnapshot,
  snapshotBusy = false,
}: TransportControlsProps) {
  const atStart = positionMs !== null && positionMs <= recordingStartMs + 1;
  const atEnd = positionMs !== null && positionMs >= recordingEndMs - 1;

  return (
    <div className="transport" role="toolbar" aria-label="Playback controls">
      <div className="transport-group">
        <button
          type="button"
          className="button subtle transport-button"
          onClick={() => onStep(-1)}
          disabled={disabled || atStart}
          aria-label="Previous frame"
          title="Previous frame"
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
          onClick={() => onStep(1)}
          disabled={disabled || atEnd}
          aria-label="Next frame"
          title="Next frame"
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
