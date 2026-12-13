'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import type { SystemWarning, WarningsResponse } from '@/lib/system';

export interface WarningBannerProps {
  /** The `GET /api/warnings` response; absent while pending or failed. */
  data?: WarningsResponse;
  pending?: boolean;
  error?: boolean;
  onRetry?: () => void;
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
export function WarningBanner({ data, pending, error, onRetry }: WarningBannerProps) {
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const warnings = data?.warnings;
  // Derive completeness from both fields so a drifted payload that drops
  // `incomplete` (or only fills `unavailable`) still cannot read as complete.
  const incomplete = (data?.incomplete ?? false) || (data?.unavailable?.length ?? 0) > 0;

  useEffect(() => {
    setDismissed(readDismissed());
    setLoaded(true);
  }, []);

  useEffect(() => {
    if (!loaded || !Array.isArray(warnings)) return;
    const present = new Set(warnings.map(warningKey));
    const pruned = dismissed.filter((key) => present.has(key));
    if (pruned.length === dismissed.length) return;
    setDismissed(pruned);
    persist(pruned);
  }, [warnings, dismissed, loaded]);

  const visible = useMemo(
    () =>
      (Array.isArray(warnings) ? warnings : []).filter(
        (warning) => !dismissed.includes(warningKey(warning)),
      ),
    [warnings, dismissed],
  );

  const retry = onRetry ? (
    <button className="button subtle" type="button" onClick={onRetry}>
      Try again
    </button>
  ) : null;

  const showAll = () => {
    setDismissed([]);
    persist([]);
  };

  // Derived from warnings minus visible, so duplicate keys hide together.
  const hiddenCount = Array.isArray(warnings) ? warnings.length - visible.length : 0;
  const hidden =
    hiddenCount > 0 ? (
      <>
        <p>
          {hiddenCount} warning{hiddenCount === 1 ? '' : 's'} hidden.
        </p>
        <button className="button subtle" type="button" onClick={showAll}>
          Show
        </button>
      </>
    ) : null;

  if (!error && pending && !data) {
    return (
      <section className="panel warning-panel" aria-live="polite">
        <p className="muted">Checking device warnings…</p>
      </section>
    );
  }

  // Failed request, missing payload, or a drifted shape whose `warnings`
  // is not an array: none of these may read as "no warnings".
  if (error || !data || !Array.isArray(warnings)) {
    return (
      <section className="panel warning-panel" role="alert">
        <p>Could not read device warnings.</p>
        {retry}
      </section>
    );
  }

  if (visible.length === 0 && hiddenCount > 0) {
    return (
      <section className="panel warning-panel" role="status">
        {hidden}
        {incomplete ? (
          <>
            <p className="muted small">Some checks could not be read.</p>
            {retry}
          </>
        ) : null}
      </section>
    );
  }

  if (visible.length === 0) {
    if (incomplete) {
      return (
        <section className="panel warning-panel" role="status">
          <p>Some checks could not be read.</p>
          {retry}
        </section>
      );
    }
    return (
      <section className="panel warning-panel warning-clear" role="status">
        <p>
          <strong>No warnings.</strong>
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
      {hiddenCount > 0 ? <div role="status">{hidden}</div> : null}
      {incomplete ? (
        <>
          <p className="muted small">Some checks could not be read.</p>
          {retry}
        </>
      ) : null}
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
