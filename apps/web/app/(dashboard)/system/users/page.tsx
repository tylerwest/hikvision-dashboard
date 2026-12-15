'use client';

import Link from 'next/link';
import { Freshness } from '@/components/shell/freshness';
import { useSystemUsers } from '@/hooks/use-system';
import { queryFreshness, useSession } from '@/lib/query';
import { SLOW_MS } from '@/lib/refresh';

export default function SystemUsersPage() {
  const session = useSession();
  const users = useSystemUsers(session.data !== undefined);
  const freshness = queryFreshness(users, { pollMs: SLOW_MS });

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Users</h1>
          <p className="muted">Device accounts reported by ISAPI.</p>
        </div>
        <Link className="button subtle" href="/system">
          Back to system
        </Link>
      </div>

      <Freshness freshness={freshness} />

      {users.isError ? (
        <section className="panel empty-panel" role="alert">
          <h2>User list unavailable</h2>
          <p className="muted">The NVR did not return its accounts.</p>
          <button className="button" type="button" onClick={() => void users.refetch()}>
            Try again
          </button>
        </section>
      ) : (
        <section className="panel" aria-label="Device users">
          <div className="panel-heading">
            <h2>Device accounts</h2>
            <span className="muted small">{users.data?.length ?? 0} account(s)</span>
          </div>

          {users.isPending ? (
            <p className="muted">Loading users…</p>
          ) : users.data && users.data.length > 0 ? (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">ID</th>
                    <th scope="col">User name</th>
                    <th scope="col">Level</th>
                    <th scope="col">Type</th>
                  </tr>
                </thead>
                <tbody>
                  {users.data.map((user) => (
                    <tr key={`${user.id ?? user.userName}`}>
                      <td>{user.id ?? '—'}</td>
                      <td>{user.userName}</td>
                      <td>{user.userLevel ?? 'Unknown'}</td>
                      <td>{user.inherent ? 'Built-in' : 'Configured'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted">The device returned no accounts.</p>
          )}
        </section>
      )}
    </>
  );
}
