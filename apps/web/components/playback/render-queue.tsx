'use client';

import { formatClock } from '@/lib/dates';
import { useRenderQueue } from '@/lib/query';

function segmentLabel(entry: { segmentStart: string; segmentEnd: string }): string {
  return `${formatClock(entry.segmentStart)}–${formatClock(entry.segmentEnd)}`;
}

/**
 * Developer view of the single preview render slot: which segment is being
 * read, how many frames are written, and the hovered request waiting next.
 */
export function RenderQueue() {
  const queue = useRenderQueue(true);
  const active = queue.data?.active ?? null;
  const pending = queue.data?.pending ?? null;

  return (
    <section className="panel render-queue" aria-labelledby="render-queue-title">
      <div className="panel-heading">
        <h2 id="render-queue-title">Render queue</h2>
        <span className="pill">
          {active ? (active.tee ? 'tee' : 'reading') : pending ? 'waiting' : 'idle'}
        </span>
      </div>

      {active ? (
        <div className="render-queue-row">
          <span>
            CH {active.channel} · {segmentLabel(active)}
          </span>
          <span className="muted small">{active.frames} frames</span>
          {active.priorityAt ? (
            <span className="muted small">priority {formatClock(active.priorityAt)}</span>
          ) : null}
        </div>
      ) : (
        <p className="muted small">{pending ? 'Waiting for the device.' : 'Nothing to render.'}</p>
      )}

      {pending ? (
        <div className="render-queue-row muted small">
          <span>
            Next: CH {pending.channel} · {segmentLabel(pending)}
          </span>
          {pending.at ? <span>at {formatClock(pending.at)}</span> : null}
        </div>
      ) : null}
    </section>
  );
}
