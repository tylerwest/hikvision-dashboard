import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SegmentDownloader } from '../src/jobs/download.js';
import { reconcileExportDir } from '../src/jobs/export-files.js';
import { ExportQueue } from '../src/jobs/export-queue.js';
import type { ExportRunner } from '../src/jobs/ffmpeg.js';
import { TEST_CONFIG } from './helpers.js';

const runner: ExportRunner = {
  async run() {
    return { bytes: 1 };
  },
  cancel() {},
};

const downloader: SegmentDownloader = {
  async download() {
    return { bytes: 1 };
  },
};

describe('reconcileExportDir', () => {
  let dir: string;
  const nowMs = Date.parse('2026-12-02T12:00:00Z');
  const now = () => nowMs;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hik-export-files-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('removes old export files and keeps fresh ones and unrelated files', async () => {
    const old = join(dir, 'old.mp4');
    const fresh = join(dir, 'fresh.mp4');
    const partial = join(dir, 'old.mp4.imkh');
    const unrelated = join(dir, 'notes.txt');
    for (const path of [old, fresh, partial, unrelated]) {
      await writeFile(path, 'x');
    }
    const oldSeconds = (nowMs - 2 * 60 * 60_000) / 1_000;
    const freshSeconds = (nowMs - 5_000) / 1_000;
    await utimes(old, oldSeconds, oldSeconds);
    await utimes(partial, oldSeconds, oldSeconds);
    await utimes(fresh, freshSeconds, freshSeconds);
    await utimes(unrelated, oldSeconds, oldSeconds);

    const result = await reconcileExportDir(dir, { ttlMs: 60 * 60_000, now });

    expect(result).toEqual({ removed: 2, kept: 1 });
    await expect(stat(old)).rejects.toThrow();
    await expect(stat(partial)).rejects.toThrow();
    expect((await stat(fresh)).size).toBe(1);
    expect((await stat(unrelated)).size).toBe(1);
  });

  it('is a no-op when the directory does not exist', async () => {
    await expect(reconcileExportDir(join(dir, 'missing'), { ttlMs: 1_000, now })).resolves.toEqual({
      removed: 0,
      kept: 0,
    });
  });

  it('sweeps a previous process\u2019s files when a queue starts', async () => {
    const orphan = join(dir, 'orphan.mp4');
    await writeFile(orphan, 'x');
    const oldSeconds = (nowMs - 2 * 60 * 60_000) / 1_000;
    await utimes(orphan, oldSeconds, oldSeconds);

    const queue = new ExportQueue({
      config: { ...TEST_CONFIG, EXPORT_DIR: dir },
      runner,
      downloader,
      ttlMs: 60 * 60_000,
      now,
      cleanupIntervalMs: 60 * 60_000,
    });
    await queue.cleanup();
    queue.cancelAll();

    await expect(stat(orphan)).rejects.toThrow();
  });
});
