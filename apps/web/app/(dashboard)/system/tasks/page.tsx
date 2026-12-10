'use client';

import { Freshness } from '@/components/shell/freshness';
import { StatCard } from '@/components/system/stat-card';
import { formatClock } from '@/lib/dates';
import { queryFreshness, useScheduledTasks } from '@/lib/query';
import {
  scheduledTaskStateLabel,
  type ScheduledTaskSegment,
  type ScheduledTasksDocument,
} from '@/lib/scheduled-tasks';
import { formatStorage } from '@/lib/system';

export default function ScheduledTasksPage() {
  const tasks = useScheduledTasks();
  const data = tasks.data;
  const freshness = queryFreshness(tasks, {
    pollMs: 5_000,
    timestamp: data?.updatedAt ?? null,
  });

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Scheduled tasks</h1>
          <p className="muted">Background work that runs on the NVR.</p>
        </div>
      </div>

      <Freshness freshness={freshness} />

      {tasks.isError ? (
        <section className="panel empty-panel" role="alert">
          <h2>Task status unavailable</h2>
          <p className="muted">The API did not return the scheduled task state.</p>
          <button className="button" type="button" onClick={() => void tasks.refetch()}>
            Try again
          </button>
        </section>
      ) : tasks.isPending || !data ? (
        <section className="panel live-loading" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p>Loading task status…</p>
        </section>
      ) : (
        <TaskDetails data={data} />
      )}
    </>
  );
}

function TaskDetails({ data }: { data: ScheduledTasksDocument }) {
  const storageMb = data.storageBytes / (1024 * 1024);

  return (
    <>
      <section className="panel" aria-labelledby="previews-title">
        <div className="panel-heading">
          <h2 id="previews-title">{data.name}</h2>
          <span className={`pill ${stateTone(data.state)}`}>
            {scheduledTaskStateLabel(data.state)}
          </span>
        </div>

        {data.active ? (
          <>
            <p className="muted small">
              {segmentLabel(data.active)} · {data.active.frames} of {data.active.expectedFrames}{' '}
              frames
            </p>
            <div
              className="meter"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent(data.active.frames, data.active.expectedFrames)}
            >
              <span
                style={{ width: `${percent(data.active.frames, data.active.expectedFrames)}%` }}
              />
            </div>
          </>
        ) : (
          <p className="muted small">
            {data.state === 'paused'
              ? 'Playback is open; previews resume when it stops.'
              : data.state === 'live'
                ? 'Live view is open; previews resume when it stops.'
                : data.state === 'retrying'
                  ? 'The last pass failed; the queue will retry shortly.'
                  : 'Nothing is rendering right now.'}
          </p>
        )}

        {data.diagnosis.stalled && data.diagnosis.detail ? (
          <p className="small" role="status">
            {data.diagnosis.detail}
          </p>
        ) : null}
      </section>

      <div className="stat-grid">
        <StatCard
          label="Waiting"
          value={`${data.queueCount} segment${data.queueCount === 1 ? '' : 's'}`}
          detail={data.queue.length > 0 ? segmentLabel(data.queue[0]!) : 'Queue is clear'}
        />
        <StatCard
          label="Live view"
          value={data.liveView.active ? `${data.liveView.channels} streaming` : 'Off'}
          detail={
            data.liveView.active ? 'Previews pause while someone is watching' : 'No live viewers'
          }
          tone={data.liveView.active ? 'ok' : 'neutral'}
        />
        <StatCard
          label="Stored previews"
          value={formatStorage(storageMb)}
          detail={`Kept for ${data.retentionDays} day${data.retentionDays === 1 ? '' : 's'}`}
        />
        <StatCard
          label="Last pass"
          value={data.lastPass ? outcomeLabel(data.lastPass.outcome) : 'None yet'}
          detail={
            data.lastPass
              ? `${segmentLabel(data.lastPass)} · ${data.lastPass.frames} frames`
              : 'Previews start after a segment is finalized'
          }
        />
      </div>

      {data.queue.length > 0 ? (
        <section className="panel" aria-labelledby="queue-title">
          <div className="panel-heading">
            <h2 id="queue-title">Next up</h2>
          </div>
          <ul className="plain-list">
            {data.queue.slice(0, 5).map((segment) => (
              <li key={`${segment.channel}/${segment.segmentStart}`} className="muted small">
                {segmentLabel(segment)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

function segmentLabel(segment: ScheduledTaskSegment): string {
  return `CH ${segment.channel} · ${formatClock(Date.parse(segment.segmentStart))}–${formatClock(
    Date.parse(segment.segmentEnd),
  )}`;
}

function percent(value: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.round((value / total) * 100));
}

function stateTone(state: ScheduledTasksDocument['state']): string {
  if (state === 'stalled' || state === 'live') return 'pill-warning';
  return '';
}

function outcomeLabel(outcome: NonNullable<ScheduledTasksDocument['lastPass']>['outcome']): string {
  switch (outcome) {
    case 'complete':
      return 'Complete';
    case 'partial':
      return 'Partial';
    case 'cancelled':
      return 'Cancelled';
    case 'busy':
      return 'Busy';
    case 'no-frames':
      return 'No frames';
    default:
      return 'Failed';
  }
}
