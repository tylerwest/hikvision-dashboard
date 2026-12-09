'use client';

import { durationLabel, formatClock } from '@/lib/dates';
import { useRenderQueue } from '@/lib/query';

function segmentLabel(entry: { segmentStart: string; segmentEnd: string }): string {
  return `${formatClock(entry.segmentStart)}–${formatClock(entry.segmentEnd)}`;
}

function bytesLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function ago(ms: number | null): string {
  return ms === null ? 'not yet' : `${durationLabel(ms / 1_000)} ago`;
}

/**
 * Developer view of the single preview render slot: the segment being read, how
 * far it is, the request waiting behind it, how the last pass ended, and a
 * named cause when the slot looks stuck.
 */
export function RenderQueue() {
  const queue = useRenderQueue(true);
  const active = queue.data?.active ?? null;
  const pending = queue.data?.pending ?? null;
  const last = queue.data?.lastPass ?? null;
  const diagnosis = queue.data?.diagnosis ?? null;

  const status = diagnosis?.stalled
    ? 'stalled'
    : active
      ? active.tee
        ? 'tee'
        : 'reading'
      : pending
        ? 'waiting'
        : 'idle';

  return (
    <section className="panel render-queue" aria-labelledby="render-queue-title">
      <div className="panel-heading">
        <h2 id="render-queue-title">Render queue</h2>
        <span className={`pill ${diagnosis?.stalled ? 'pill-warning' : ''}`}>{status}</span>
      </div>

      {diagnosis?.stalled && diagnosis.detail ? (
        <p className="render-queue-stall" role="status">
          {diagnosis.detail}
        </p>
      ) : null}

      {active ? (
        <>
          <div className="render-queue-row">
            <strong>
              CH {active.channel} · {segmentLabel(active)}
            </strong>
            <span className="muted small">
              {active.opening
                ? 'opening download'
                : active.tee
                  ? 'tee of playback'
                  : 'own download'}
            </span>
          </div>
          <dl className="render-queue-facts">
            <div>
              <dt>Frames</dt>
              <dd>
                {active.frames} / {active.expectedFrames}
                {active.deferredFrames > 0 ? ` · ${active.deferredFrames} held` : ''}
                {active.complete ? ' · complete' : ''}
              </dd>
            </div>
            <div>
              <dt>Elapsed</dt>
              <dd>{durationLabel(active.elapsedMs / 1_000)}</dd>
            </div>
            <div>
              <dt>Downloaded</dt>
              <dd>{bytesLabel(active.bytesRead)}</dd>
            </div>
            <div>
              <dt>Last byte</dt>
              <dd>{ago(active.noDataForMs)}</dd>
            </div>
            <div>
              <dt>Last frame</dt>
              <dd>{ago(active.sinceLastFrameMs)}</dd>
            </div>
            <div>
              <dt>Stored</dt>
              <dd>{bytesLabel(active.manifestBytes)}</dd>
            </div>
            <div>
              <dt>Priority</dt>
              <dd>{active.priorityAt ? formatClock(active.priorityAt) : 'none'}</dd>
            </div>
            <div>
              <dt>Device</dt>
              <dd>{queue.data?.deviceBusy ? 'playback streaming' : 'free'}</dd>
            </div>
          </dl>
        </>
      ) : (
        <p className="muted small">{pending ? 'Waiting for the device.' : 'Nothing to render.'}</p>
      )}

      {pending ? (
        <div className="render-queue-row muted small">
          <span>
            Next: CH {pending.channel} · {segmentLabel(pending)}
          </span>
          <span>
            {pending.at ? `at ${formatClock(pending.at)} · ` : ''}waiting{' '}
            {durationLabel(pending.waitingMs / 1_000)}
          </span>
        </div>
      ) : null}

      {last ? (
        <div className="render-queue-row muted small">
          <span>
            Last pass: CH {last.channel} · {last.outcome} · {last.frames} frames ·{' '}
            {durationLabel(last.durationMs / 1_000)}
          </span>
          <span>{formatClock(last.endedAt)}</span>
          {last.reason ? <span className="render-queue-reason">{last.reason}</span> : null}
        </div>
      ) : null}
    </section>
  );
}
