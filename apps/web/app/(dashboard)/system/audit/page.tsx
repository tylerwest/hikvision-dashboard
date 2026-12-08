'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Freshness } from '@/components/shell/freshness';
import { useAuditPage } from '@/hooks/use-writes';
import { queryFreshness, useSession } from '@/lib/query';
import type { AuditEntry } from '@/lib/write/audit';

const PAGE_SIZE = 25;

export default function AuditPage() {
  const session = useSession();
  const [page, setPage] = useState(0);
  const offset = page * PAGE_SIZE;
  const audit = useAuditPage(PAGE_SIZE, offset, session.data !== undefined);
  const total = audit.data?.total ?? 0;
  const shown = audit.data?.shown ?? 0;
  const pages = Math.max(1, Math.ceil(shown / PAGE_SIZE));
  const freshness = queryFreshness(audit, { pollMs: 60_000 });

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Audit log</h1>
          <p className="muted">Every change attempt, newest first.</p>
        </div>
        <Link className="button subtle" href="/system">
          Back to system
        </Link>
      </div>

      <Freshness freshness={freshness} />

      {session.isPending ? (
        <section className="panel live-loading" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p>Loading session…</p>
        </section>
      ) : audit.isError ? (
        <section className="panel empty-panel" role="alert">
          <h2>Audit log unavailable</h2>
          <p className="muted">The API did not return the audit log.</p>
          <button className="button" type="button" onClick={() => void audit.refetch()}>
            Try again
          </button>
        </section>
      ) : audit.isPending ? (
        <section className="panel live-loading" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p>Loading audit entries…</p>
        </section>
      ) : total === 0 ? (
        <section className="panel empty-panel">
          <h2>No writes yet</h2>
          <p className="muted">
            Successful and failed writes appear here after an administrator edits the device.
          </p>
        </section>
      ) : (
        <>
          <section className="panel">
            <div className="table-wrap">
              <table className="data-table audit-table">
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">User</th>
                    <th scope="col">Action</th>
                    <th scope="col">Target</th>
                    <th scope="col">Change</th>
                    <th scope="col">Result</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.data?.items.map((entry) => (
                    <AuditRow key={entry.id} entry={entry} />
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <div className="audit-pager">
            <span className="muted small">
              Page {page + 1} of {pages} ·{' '}
              {shown < total ? `newest ${shown} of ${total} entries` : `${total} entries`}
            </span>
            <div className="editor-row">
              <button
                className="button subtle"
                type="button"
                onClick={() => setPage((current) => Math.max(0, current - 1))}
                disabled={page === 0}
              >
                Previous
              </button>
              <button
                className="button subtle"
                type="button"
                onClick={() => setPage((current) => Math.min(pages - 1, current + 1))}
                disabled={page >= pages - 1}
              >
                Next
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );
}

function AuditRow({ entry }: { entry: AuditEntry }) {
  return (
    <tr>
      <td className="audit-time">{formatTimestamp(entry.ts)}</td>
      <td>{entry.userName}</td>
      <td>
        <code>{entry.action}</code>
      </td>
      <td className="audit-target">{entry.target}</td>
      <td className="audit-change">
        {entry.changes && entry.changes.length > 0 ? (
          <ul className="audit-change-list">
            {entry.changes.map((change) => (
              <li key={change.field}>
                <code>{change.field}</code>: {change.before ?? '—'} → {change.after ?? '—'}
              </li>
            ))}
          </ul>
        ) : (
          <span className="muted">Not recorded</span>
        )}
      </td>
      <td>
        <span className={`pill audit-result audit-${entry.result}`}>
          {entry.result === 'success' ? 'Success' : 'Failed'}
        </span>
        {entry.result === 'failure' ? (
          <span className="muted small audit-error">
            {entry.errorCode ?? 'Device rejected the change'}
            {entry.errorMessage ? `: ${entry.errorMessage}` : ''}
          </span>
        ) : null}
      </td>
    </tr>
  );
}

function formatTimestamp(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, ' UTC');
}
