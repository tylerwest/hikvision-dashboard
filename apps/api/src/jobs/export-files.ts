import { readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export interface ReconcileExportDirOptions {
  /** Remove export files whose mtime is older than this. */
  ttlMs: number;
  now?: () => number;
}

export interface ReconcileExportDirResult {
  removed: number;
  kept: number;
}

/**
 * Remove finished exports left on disk by a previous process. The in-memory
 * queue cannot see those files, so without this sweep `/data` keeps every MP4
 * across restarts.
 */
export async function reconcileExportDir(
  dir: string,
  options: ReconcileExportDirOptions,
): Promise<ReconcileExportDirResult> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { removed: 0, kept: 0 };
    }
    throw error;
  }

  const cutoff = (options.now?.() ?? Date.now()) - options.ttlMs;
  let removed = 0;
  let kept = 0;

  for (const entry of entries) {
    if (!entry.isFile() || !/\.(mp4|imkh)$/i.test(entry.name)) continue;
    const path = join(dir, entry.name);
    let info;
    try {
      info = await stat(path);
    } catch {
      continue;
    }
    if (info.mtimeMs < cutoff) {
      await unlink(path).catch(() => undefined);
      removed += 1;
    } else {
      kept += 1;
    }
  }

  return { removed, kept };
}
