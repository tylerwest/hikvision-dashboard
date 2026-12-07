'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import type { SystemWarning } from '@/lib/system';

export interface WarningBannerProps {
  warnings: SystemWarning[] | undefined;
  pending?: boolean;
  error?: boolean;
}

const STORAGE_KEY = 'nvr.warnings.dismissed';

/** Stable identity for one warning; a changed message becomes a new warning. */
function warningKey(warning: SystemWarning): string {
  return `${warning.id}:${warning.message}`;
}

function readDismissed(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

/** Shared warning list used by every read-only system page. */
export function WarningBanner({ warnings, pending, error }: WarningBannerProps) {
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setDismissed(readDismissed());
    setLoaded(true);
  }, []);

  useEffect(() => {
    if (!loaded || !warnings) return;
    const present = new Set(warnings.map(warningKey));
    const pruned = dismissed.filter((key) => present.has(key));
    if (pruned.length === dismissed.length) return;
    setDismissed(pruned);
    persist(pruned);
  }, [warnings, dismissed, loaded]);

  const visible = useMemo(
    () => (warnings ?? []).filter((warning) => !dismissed.includes(warningKey(warning))),
    [warnings, dismissed],
  );

  if (error) {
    return (
      <div className="banner banner-info" role="status">
        <span className="banner-icon" aria-hidden="true">
          i
        </span>
        <p>Warnings are unavailable while the dashboard API is unreachable.</p>
      </div>
    );
  }

  if (pending && !warnings) {
    return (
      <section className="panel warning-panel" aria-live="polite">
        <p className="muted">Checking device warnings…</p>
      </section>
    );
  }

  if (!warnings || visible.length === 0) {
    return (
      <section className="panel warning-panel warning-clear" role="status">
        <p>
          <strong>No warnings.</strong> Time, storage, media, and channels look healthy.
        </p>
      </section>
    );
  }

  const dismiss = (warning: SystemWarning) => {
    const next = [...dismissed, warningKey(warning)];
    setDismissed(next);
    persist(next);
  };

  return (
    <section className="panel warning-panel" aria-label="Device warnings">
      <ul className="warning-list">
        {visible.map((warning) => (
          <li key={warningKey(warning)} className={`warning-item warning-${warning.severity}`}>
            <span className="warning-icon" aria-hidden="true">
              {warning.severity === 'warn' ? '!' : 'i'}
            </span>
            <span>{warning.message}</span>
            <Link href={warning.href}>Review</Link>
            <button
              className="warning-dismiss"
              type="button"
              aria-label={`Dismiss warning: ${warning.message}`}
              onClick={() => dismiss(warning)}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function persist(keys: string[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // Private mode or a full quota; dismissal simply does not survive reload.
  }
}
