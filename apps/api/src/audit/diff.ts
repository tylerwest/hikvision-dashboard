import type { AuditChange } from './store.js';

const MAX_CHANGES = 20;
const MAX_VALUE_LENGTH = 120;
const SECRET_KEY = /password|passwd|secret|token|credential/i;

/**
 * Bounded before/after diff of the device document. Only leaf values are kept,
 * credential-like keys are redacted, and long values are truncated so the audit
 * log stays small and secret-free.
 */
export function diffAuditChanges(before: unknown, after: unknown): AuditChange[] {
  const changes: AuditChange[] = [];
  walk(before, after, '', changes);
  return changes;
}

function walk(before: unknown, after: unknown, path: string, changes: AuditChange[]): void {
  if (changes.length >= MAX_CHANGES) return;
  if (isScalar(before) && isScalar(after)) {
    if (String(before) === String(after)) return;
    const field = path || 'value';
    if (SECRET_KEY.test(field)) {
      changes.push({ field, before: 'redacted', after: 'redacted' });
      return;
    }
    changes.push({ field, before: format(before), after: format(after) });
    return;
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    const length = Math.max(before.length, after.length);
    for (let index = 0; index < length; index += 1) {
      walk(before[index], after[index], `${path}[${index}]`, changes);
      if (changes.length >= MAX_CHANGES) return;
    }
    return;
  }

  if (isRecord(before) && isRecord(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      walk(before[key], after[key], path ? `${path}.${key}` : key, changes);
      if (changes.length >= MAX_CHANGES) return;
    }
  }
}

function isScalar(value: unknown): value is string | number | boolean | null | undefined {
  return (
    value === null || value === undefined || ['string', 'number', 'boolean'].includes(typeof value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function format(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH)}…` : text;
}
