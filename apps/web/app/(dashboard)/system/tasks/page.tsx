'use client';

import { Freshness } from '@/components/shell/freshness';
import { StatCard } from '@/components/system/stat-card';
import { formatClock, formatDay, durationLabel } from '@/lib/dates';
import {
  queryFreshness,
  useScheduledTaskControl,
  useScheduledTasks,
  useSession,
} from '@/lib/query';
import {
  scheduledTaskStateLabel,
  type ScheduledTaskSegment,
  type ScheduledTasksDocument,
} from '@/lib/scheduled-tasks';
import { STATUS_MS } from '@/lib/refresh';
import { formatStorage } from '@/lib/system';

export default function ScheduledTasksPage() {
  const tasks = useScheduledTasks();
  const session = useSession();
  const control = useScheduledTaskControl(session.data?.csrfToken);
  const data = tasks.data;
  const freshness = queryFreshness(tasks, {
    pollMs: STATUS_MS,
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
        <TaskDetails
          data={data}
          controlDisabled={!session.data?.csrfToken || control.isPending}
          controlError={control.isError}
          onToggle={() => control.mutate(!data.held)}
        />
      )}
    </>
  );
}

function TaskDetails({
  data,
  controlDisabled,
  controlError,
  onToggle,
}: {
  data: ScheduledTasksDocument;
  controlDisabled: boolean;
  controlError: boolean;
  onToggle: () => void;
}) {
  const storageMb = data.storageBytes / (1024 * 1024);

  return (
    <>
      <section className="panel" aria-labelledby="previews-title">
        <div className="panel-heading">
          <h2 id="previews-title">{data.name}</h2>
          <div className="task-controls">
            <span className={`pill ${stateTone(data.state)}`}>
              {scheduledTaskStateLabel(data.state)}
            </span>
            <button
              className="button subtle"
              type="button"
              disabled={controlDisabled}
              onClick={onToggle}
            >
              {data.held ? 'Resume' : 'Pause'}
            </button>
          </div>
        </div>

        {data.active ? (
          <>
            <p className="muted small">
              {segmentLabel(data.active)} · {data.active.frames} of {data.active.expectedFrames}{' '}
              frames · {durationLabel(data.active.elapsedMs / 1_000)} elapsed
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
            {data.held
              ? 'Previews are paused. Resume to continue the queue.'
              : data.state === 'paused'
                ? 'Another recording task is running; previews resume after it.'
                : data.state === 'retrying'
                  ? 'The last pass failed; the queue will retry shortly.'
                  : 'Nothing is rendering right now.'}
          </p>
        )}

        {controlError ? (
          <p className="small" role="alert">
            The task state did not change. Try again.
          </p>
        ) : null}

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
          label="Stored previews"
          value={formatStorage(storageMb)}
          detail={`Kept for ${data.retentionDays} day${data.retentionDays === 1 ? '' : 's'}`}
        />
        <StatCard
          label="Cached segments"
          value={formatCacheSize(data.cachedBytes)}
          detail={data.cachedBytes > 0 ? 'Ready for instant playback' : 'No cached segments'}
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

/** Sub-megabyte caches would otherwise round to a misleading `0 MB`. */
function formatCacheSize(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  if (!Number.isFinite(bytes) || bytes <= 0 || megabytes >= 1) {
    return formatStorage(megabytes);
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function segmentLabel(segment: ScheduledTaskSegment): string {
  const start = Date.parse(segment.segmentStart);
  const end = Date.parse(segment.segmentEnd);
  const sameDay = formatDateKey(start) === formatDateKey(end);
  const range = sameDay
    ? `${formatClock(start)}–${formatClock(end)}`
    : `${formatClock(start)} – ${formatDay(end)} ${formatClock(end)}`;
  return `CH ${segment.channel} · ${formatDay(start)} ${range} · ${durationLabel(
    (end - start) / 1_000,
  )}`;
}

function formatDateKey(ms: number): string {
  return Number.isNaN(ms) ? 'invalid' : new Date(ms).toISOString().slice(0, 10);
}

function percent(value: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.round((value / total) * 100));
}

function stateTone(state: ScheduledTasksDocument['state']): string {
  if (state === 'stalled' || state === 'held') return 'pill-warning';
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
