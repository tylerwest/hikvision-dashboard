'use client';

import { formatClock } from '@/lib/dates';
import type { QueryFreshness } from '@/lib/query';

/**
 * Shows when a view was last refreshed and marks it stale after a failed
 * refresh. It consumes the parent query's freshness and never starts a poll.
 */
export function Freshness({
  freshness,
  label = 'Checked',
}: {
  freshness: QueryFreshness;
  label?: string;
}) {
  if (freshness.checkedAt === null) {
    return <p className="freshness muted small">{label} not yet</p>;
  }

  return (
    <p className="freshness small">
      <span className="muted">
        {label} {formatClock(freshness.checkedAt)}
      </span>
      {freshness.stale ? (
        <>
          {' '}
          <span className="pill pill-warning">Stale</span>{' '}
          <span className="muted">{freshness.reason}</span>
        </>
      ) : null}
    </p>
  );
}
