import type { AuditInput, AuditStore } from './store.js';

/** Minimal logger shape; a Pino child logger satisfies it. */
export interface LifecycleLogger {
  warn: (fields: object, message?: string) => void;
}

/**
 * Audit writes for process and device restarts. Both are best-effort: the
 * caller must never fail a boot or a health poll because the log is unwritable,
 * so failures are caught and logged instead of thrown.
 */
function recordQuietly(
  audit: AuditStore,
  logger: LifecycleLogger | undefined,
  action: string,
  entry: AuditInput,
): void {
  try {
    void audit.record(entry).catch((error: unknown) => {
      logger?.warn({ err: error, action }, 'lifecycle audit write failed');
    });
  } catch (error: unknown) {
    // A store that throws synchronously must not fail the boot or health poll.
    logger?.warn({ err: error, action }, 'lifecycle audit write failed');
  }
}

/** Record that the dashboard process itself just started (configured mode). */
export function recordAppRestart(audit: AuditStore, logger?: LifecycleLogger): void {
  recordQuietly(audit, logger, 'app.restart', {
    userName: 'system',
    action: 'app.restart',
    target: 'dashboard',
    result: 'success',
    changes: [{ field: 'process', before: 'stopped', after: 'running' }],
  });
}

/** Record that the NVR rebooted, detected from a dropping device uptime. */
export function recordDeviceRestart(
  audit: AuditStore,
  uptimeSeconds: { before: number; after: number },
  logger?: LifecycleLogger,
): void {
  recordQuietly(audit, logger, 'device.restart', {
    userName: 'system',
    action: 'device.restart',
    target: 'device',
    result: 'success',
    changes: [
      {
        field: 'uptime',
        before: String(uptimeSeconds.before),
        after: String(uptimeSeconds.after),
      },
    ],
  });
}
