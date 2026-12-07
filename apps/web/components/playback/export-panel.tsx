'use client';

import { useExportJob } from '@/hooks/use-playback';
import { formatClock } from '@/lib/dates';
import { exportFilename, isTerminalExport } from '@/lib/recordings';

/** Export job state and download controls below the playback timeline. */
export function ExportPanel({
  job,
  onReset,
}: {
  job: NonNullable<ReturnType<typeof useExportJob>['job']>;
  onReset: () => void;
}) {
  const href = `/api/exports/${job.id}/download`;
  return (
    <section className="panel export-panel" aria-live="polite">
      <div className="panel-heading">
        <h2>Export</h2>
        <span className={`pill export-status export-${job.status}`}>{job.status}</span>
      </div>
      <div
        className="export-progress"
        role="progressbar"
        aria-valuenow={job.progress}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span style={{ width: `${job.progress}%` }} />
      </div>
      <p className="muted small">
        CH {job.channel} · {formatClock(job.start)}–{formatClock(job.end)} · {job.progress}%
        {job.bytes ? ` · ${(job.bytes / 1024 / 1024).toFixed(1)} MB` : ''}
      </p>
      {job.error ? <p className="export-error small">{job.error}</p> : null}
      <div className="export-actions">
        {job.status === 'succeeded' ? (
          <a className="button primary" href={href} download={exportFilename(job)}>
            Download MP4
          </a>
        ) : null}
        <button
          type="button"
          className="button subtle"
          onClick={onReset}
          disabled={!isTerminalExport(job.status)}
        >
          Dismiss
        </button>
      </div>
    </section>
  );
}
