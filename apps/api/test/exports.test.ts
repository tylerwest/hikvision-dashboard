import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SegmentDownloadOptions, SegmentDownloader } from '../src/jobs/download.js';
import {
  ExportCanceledError,
  ExportSlotBusyError,
  type ExportRunOptions,
  type ExportRunner,
} from '../src/jobs/ffmpeg.js';
import { ExportQueue, ExportRequestError } from '../src/jobs/export-queue.js';
import { TEST_CONFIG, buildTestApp, loginWithCsrf } from './helpers.js';

const MP4 = Buffer.from('fake-mp4-payload');

type RunnerMode = 'success' | 'fail' | 'pending';

class FakeRunner implements ExportRunner {
  readonly calls: ExportRunOptions[] = [];
  active = 0;
  maxActive = 0;
  mode: RunnerMode = 'success';
  failRtsp = false;
  failSlotBusy = false;
  bytes = MP4.length;
  delayMs = 0;
  onProgressHook: (() => void) | undefined;

  async run(options: ExportRunOptions): Promise<{ bytes: number }> {
    this.calls.push(options);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      options.onProgress?.({ percent: 50, outTimeSeconds: 1 });
      this.onProgressHook?.();
      if (this.failSlotBusy && options.input !== 'file') {
        throw new ExportSlotBusyError('recorded slot stayed busy: 453 Not Enough Bandwidth');
      }
      if (this.failRtsp && options.input !== 'file') {
        throw new Error('ffmpeg 401 for rtsp://admin:test-password@nvr/Streaming/tracks/101/');
      }
      if (this.mode === 'fail') {
        throw new Error('ffmpeg failed for rtsp://admin:test-password@nvr/Streaming/tracks/101/');
      }
      if (this.mode === 'pending') {
        await new Promise<void>((_resolve, reject) => {
          const onAbort = () => reject(new ExportCanceledError());
          if (options.signal?.aborted) {
            onAbort();
            return;
          }
          options.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      if (this.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      }
      await writeFile(
        options.outputPath,
        this.bytes === MP4.length ? MP4 : Buffer.alloc(this.bytes, 1),
      );
      return { bytes: this.bytes };
    } finally {
      this.active -= 1;
    }
  }

  cancel(): void {
    // The queue aborts the signal, which the pending mode observes.
  }
}

class FakeDownloader implements SegmentDownloader {
  readonly calls: SegmentDownloadOptions[] = [];
  bytes = Buffer.from('IMKH-segment-payload');
  fail = false;
  failPartial = false;
  pending = false;
  onProgressHook: (() => void) | undefined;

  async download(options: SegmentDownloadOptions): Promise<{ bytes: number }> {
    this.calls.push(options);
    if (this.failPartial) {
      await writeFile(options.outputPath, Buffer.from('partial'));
      throw new Error('download failed for rtsp://admin:test-password@nvr/Streaming/tracks/101/');
    }
    if (this.fail) throw new Error('download failed');
    if (this.pending) {
      await new Promise<void>((_resolve, reject) => {
        const onAbort = () => reject(new ExportCanceledError());
        if (options.signal?.aborted) {
          onAbort();
          return;
        }
        options.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    options.onProgress?.({ bytes: Math.floor(this.bytes.length / 2), total: this.bytes.length });
    this.onProgressHook?.();
    await writeFile(options.outputPath, this.bytes);
    options.onProgress?.({ bytes: this.bytes.length, total: this.bytes.length });
    this.onProgressHook?.();
    return { bytes: this.bytes.length };
  }
}

async function waitFor(
  queue: ExportQueue,
  id: string,
  status: string,
  timeoutMs = 3_000,
): Promise<ReturnType<ExportQueue['get']>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = queue.get(id);
    if (job.status === status) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`job ${id} did not reach ${status}; last=${queue.get(id).status}`);
}

describe('ExportQueue', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hik-export-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function queueWith(runner: FakeRunner, overrides: Record<string, unknown> = {}) {
    return new ExportQueue({
      config: { ...TEST_CONFIG, EXPORT_DIR: dir },
      runner,
      downloader: new FakeDownloader(),
      cleanupIntervalMs: 60 * 60_000,
      ...overrides,
    });
  }

  it('moves queued → running → succeeded with progress and a file', async () => {
    const runner = new FakeRunner();
    runner.delayMs = 20;
    const queue = queueWith(runner);

    const created = queue.create({
      channel: 1,
      start: '1970-05-11T23:44:22Z',
      end: '1970-05-12T00:22:21Z',
    });
    expect(created).toMatchObject({ status: 'queued', progress: 0, format: 'mp4' });

    const done = await waitFor(queue, created.id, 'succeeded');
    expect(done.progress).toBe(100);
    expect(done.bytes).toBe(MP4.length);
    expect((await stat(join(dir, `${created.id}.mp4`))).size).toBe(MP4.length);
    expect(runner.calls[0]?.input).toBe('file');
    expect(runner.calls[0]?.source.endsWith('.imkh')).toBe(true);
    expect(runner.calls[0]?.source).not.toContain(TEST_CONFIG.NVR_PASS);
    await expect(stat(join(dir, `${created.id}.mp4.imkh`))).rejects.toThrow();
    expect(queue.get(created.id)).not.toHaveProperty('filePath');
    queue.cancelAll();
  });

  it('runs one job at a time', async () => {
    const runner = new FakeRunner();
    runner.delayMs = 30;
    const queue = queueWith(runner);

    const first = queue.create({
      channel: 1,
      start: '1970-05-11T00:00:00Z',
      end: '1970-05-11T01:00:00Z',
    });
    const second = queue.create({
      channel: 2,
      start: '1970-05-11T02:00:00Z',
      end: '1970-05-11T03:00:00Z',
    });

    await waitFor(queue, first.id, 'succeeded');
    await waitFor(queue, second.id, 'succeeded');
    expect(runner.maxActive).toBe(1);
    queue.cancelAll();
  });

  it('downloads via IMKH and never attempts RTSP when a downloader is configured', async () => {
    const runner = new FakeRunner();
    // Would fail if RTSP were attempted; success proves it is not.
    runner.failRtsp = true;
    const downloader = new FakeDownloader();
    const queue = queueWith(runner, { downloader });

    const created = queue.create({
      channel: 1,
      start: '1970-06-03T01:53:29Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri:
        'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700603T015329Z&endtime=19700603T022328Z&name=00000000020000000&size=816918136',
    });

    const done = await waitFor(queue, created.id, 'succeeded');
    expect(done.bytes).toBe(MP4.length);
    expect(downloader.calls).toHaveLength(1);
    // The download URI keeps the segment's name/size and starts at the
    // segment start (here the job start), so the device sends the whole file.
    expect(downloader.calls[0]?.playbackUri).toContain('name=00000000020000000');
    expect(downloader.calls[0]?.playbackUri).toContain('size=816918136');
    expect(downloader.calls[0]?.playbackUri).toContain('starttime=19700603T015329Z');
    expect(downloader.calls[0]?.expectedBytes).toBe(816918136);
    expect(downloader.calls[0]?.outputPath.endsWith('.imkh')).toBe(true);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.input).toBe('file');
    expect(runner.calls[0]?.source).toBe(downloader.calls[0]?.outputPath);
    await expect(stat(join(dir, `${created.id}.mp4.imkh`))).rejects.toThrow();
    queue.cancelAll();
  });

  it('succeeds via IMKH while the recorded slot stays busy', async () => {
    const runner = new FakeRunner();
    // Throws ExportSlotBusyError for any RTSP input; the download path must
    // never surface it because no recorded RTSP session is opened.
    runner.failSlotBusy = true;
    const downloader = new FakeDownloader();
    const queue = queueWith(runner, { downloader });

    const created = queue.create({
      channel: 1,
      start: '1970-06-03T01:53:29Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri:
        'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700603T015329Z&endtime=19700603T022328Z&name=00000000020000000&size=816918136',
    });

    const done = await waitFor(queue, created.id, 'succeeded');
    expect(done.error).toBeNull();
    expect(downloader.calls).toHaveLength(1);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.input).toBe('file');
    queue.cancelAll();
  });

  it('maps download progress to 0–49% and file remux progress to 50–99%', async () => {
    const runner = new FakeRunner();
    const downloader = new FakeDownloader();
    const downloadProgress: number[] = [];
    const remuxProgress: number[] = [];
    let jobId = '';
    const queue = queueWith(runner, { downloader });
    downloader.onProgressHook = () => {
      if (jobId) downloadProgress.push(queue.get(jobId).progress);
    };
    runner.onProgressHook = () => {
      if (jobId) remuxProgress.push(queue.get(jobId).progress);
    };

    const created = queue.create({
      channel: 1,
      start: '1970-06-03T01:53:29Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri:
        'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700603T015329Z&endtime=19700603T022328Z&name=00000000020000000&size=816918136',
    });
    jobId = created.id;

    const done = await waitFor(queue, created.id, 'succeeded');
    expect(done.progress).toBe(100);
    expect(downloadProgress.length).toBeGreaterThan(0);
    expect(downloadProgress.every((value) => value >= 0 && value <= 49)).toBe(true);
    expect(downloadProgress.at(-1)).toBe(49);
    // FakeRunner reports 50% remux progress, which maps to 50 + 50/2 = 75.
    expect(remuxProgress).toEqual([75]);
    expect(remuxProgress.every((value) => value >= 50 && value <= 99)).toBe(true);
    queue.cancelAll();
  });

  it('builds the download URI from the job start when no playbackUri is supplied', async () => {
    const runner = new FakeRunner();
    runner.failRtsp = true;
    const downloader = new FakeDownloader();
    const queue = queueWith(runner, { downloader });

    const created = queue.create({
      channel: 1,
      start: '1970-05-11T00:00:00Z',
      end: '1970-05-11T01:00:00Z',
    });

    const done = await waitFor(queue, created.id, 'succeeded');
    expect(done.bytes).toBe(MP4.length);
    expect(downloader.calls).toHaveLength(1);
    // Without name/size the builder falls back to starttime=job.start on the
    // plain tracks path (device honoring this is verified in the P36-06 gate).
    expect(downloader.calls[0]?.playbackUri).toContain('/Streaming/tracks/101/');
    expect(downloader.calls[0]?.playbackUri).toContain('starttime=19700511T000000Z');
    expect(downloader.calls[0]?.playbackUri).toContain('endtime=19700511T010000Z');
    expect(downloader.calls[0]?.playbackUri).not.toContain('name=');
    expect(downloader.calls[0]?.playbackUri).not.toContain('size=');
    expect(downloader.calls[0]?.expectedBytes).toBeUndefined();
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.input).toBe('file');
    queue.cancelAll();
  });

  it('cancels a job while its segment is still downloading', async () => {
    const runner = new FakeRunner();
    const downloader = new FakeDownloader();
    downloader.pending = true;
    const queue = queueWith(runner, { downloader });

    const created = queue.create({
      channel: 1,
      start: '1970-06-03T01:53:29Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri:
        'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700603T015329Z&endtime=19700603T022328Z&name=00000000020000000&size=816918136',
    });
    await waitFor(queue, created.id, 'running');
    await queue.cancelCurrent();

    expect(queue.get(created.id).status).toBe('canceled');
    expect(downloader.calls).toHaveLength(1);
    expect(runner.calls).toHaveLength(0);
    await expect(stat(join(dir, `${created.id}.mp4.imkh`))).rejects.toThrow();
    queue.cancelAll();
  });

  it('fails without remuxing when the download fails mid-write, and removes the partial file', async () => {
    const runner = new FakeRunner();
    const downloader = new FakeDownloader();
    downloader.failPartial = true;
    const queue = queueWith(runner, { downloader });

    const created = queue.create({
      channel: 1,
      start: '1970-05-11T00:00:00Z',
      end: '1970-05-11T01:00:00Z',
    });

    const failed = await waitFor(queue, created.id, 'failed');
    expect(failed.error).toContain('download failed');
    expect(failed.error).toContain('rtsp://***@');
    expect(failed.error).not.toContain(TEST_CONFIG.NVR_PASS);
    expect(downloader.calls).toHaveLength(1);
    expect(runner.calls).toHaveLength(0);
    await expect(stat(join(dir, `${created.id}.mp4.imkh`))).rejects.toThrow();
    queue.cancelAll();
  });

  it('cancels during remux and removes the downloaded segment', async () => {
    const runner = new FakeRunner();
    runner.mode = 'pending';
    const downloader = new FakeDownloader();
    const queue = queueWith(runner, { downloader });

    const created = queue.create({
      channel: 1,
      start: '1970-05-11T00:00:00Z',
      end: '1970-05-11T01:00:00Z',
    });
    const deadline = Date.now() + 3_000;
    while (runner.calls.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.input).toBe('file');
    expect(downloader.calls).toHaveLength(1);

    await queue.cancelCurrent();

    expect(queue.get(created.id).status).toBe('canceled');
    expect(runner.active).toBe(0);
    await expect(stat(join(dir, `${created.id}.mp4.imkh`))).rejects.toThrow();
    queue.cancelAll();
  });

  it('gates the run in beforeRun, and honors cancellation thrown from it', async () => {
    const runner = new FakeRunner();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queue = queueWith(runner, {
      beforeRun: async () => {
        await gate;
      },
    });

    const created = queue.create({
      channel: 1,
      start: '1970-06-03T01:53:29Z',
      end: '1970-06-03T02:23:28Z',
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runner.calls).toHaveLength(0);
    release();
    await waitFor(queue, created.id, 'succeeded');
    queue.cancelAll();

    const cancelRunner = new FakeRunner();
    const cancelQueue = queueWith(cancelRunner, {
      beforeRun: () => {
        throw new ExportCanceledError();
      },
    });
    const canceled = cancelQueue.create({
      channel: 1,
      start: '1970-06-03T01:53:29Z',
      end: '1970-06-03T02:23:28Z',
    });
    await waitFor(cancelQueue, canceled.id, 'canceled');
    expect(cancelRunner.calls).toHaveLength(0);
    cancelQueue.cancelAll();
  });

  it('cancels when cancelCurrent aborts during a resolving beforeRun gate', async () => {
    const runner = new FakeRunner();
    const downloader = new FakeDownloader();
    let release!: () => void;
    let entered = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queue = queueWith(runner, {
      downloader,
      beforeRun: async () => {
        entered = true;
        await gate;
      },
    });

    const created = queue.create({
      channel: 1,
      start: '1970-06-03T01:53:29Z',
      end: '1970-06-03T02:23:28Z',
    });
    const deadline = Date.now() + 3_000;
    while (!entered && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(entered).toBe(true);

    const canceling = queue.cancelCurrent();
    release();
    await canceling;

    expect(queue.get(created.id).status).toBe('canceled');
    expect(downloader.calls).toHaveLength(0);
    expect(runner.calls).toHaveLength(0);
    queue.cancelAll();
  });

  it('rejects a download above the size cap before remuxing', async () => {
    const runner = new FakeRunner();
    const downloader = new FakeDownloader();
    const queue = queueWith(runner, { downloader, maxBytes: 10 });

    const created = queue.create({
      channel: 1,
      start: '1970-06-03T01:53:29Z',
      end: '1970-06-03T02:23:28Z',
      playbackUri:
        'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700603T015329Z&endtime=19700603T022328Z&name=00000000020000000&size=816918136',
    });

    const failed = await waitFor(queue, created.id, 'failed');
    expect(failed.error).toContain('GB limit');
    expect(downloader.calls).toHaveLength(1);
    expect(runner.calls).toHaveLength(0);
    await expect(stat(join(dir, `${created.id}.mp4.imkh`))).rejects.toThrow();
    queue.cancelAll();
  });

  it('rejects a playback URI for another host before queueing', () => {
    const queue = queueWith(new FakeRunner());
    expect(() =>
      queue.create({
        channel: 1,
        start: '1970-06-03T01:53:29Z',
        end: '1970-06-03T02:23:28Z',
        playbackUri: 'rtsp://evil.example/Streaming/tracks/101/',
      }),
    ).toThrow(ExportRequestError);
    queue.cancelAll();
  });

  it('rejects a mid-segment start when a segment playbackUri is supplied', () => {
    const runner = new FakeRunner();
    const downloader = new FakeDownloader();
    const queue = queueWith(runner, { downloader });

    let thrown: unknown;
    try {
      queue.create({
        channel: 1,
        // Segment starts at 01:53:29Z; this start is mid-segment.
        start: '1970-06-03T02:00:00Z',
        end: '1970-06-03T02:23:28Z',
        playbackUri:
          'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700603T015329Z&endtime=19700603T022328Z&name=00000000020000000&size=816918136',
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ExportRequestError);
    expect((thrown as ExportRequestError).code).toBe('invalid_request');
    expect((thrown as Error).message).toBe(
      'export must start at the beginning of the recording in playbackUri',
    );
    expect(queue.list()).toHaveLength(0);
    expect(downloader.calls).toHaveLength(0);
    expect(runner.calls).toHaveLength(0);
    queue.cancelAll();
  });

  it('rejects a mid-segment start when the segment URI carries name/size but no starttime', () => {
    const runner = new FakeRunner();
    const downloader = new FakeDownloader();
    const queue = queueWith(runner, { downloader });

    let thrown: unknown;
    try {
      queue.create({
        channel: 1,
        // No starttime to verify against; the device would ignore the
        // substituted starttime and deliver the segment head instead.
        start: '1970-06-03T02:00:00Z',
        end: '1970-06-03T02:23:28Z',
        playbackUri:
          'rtsp://192.0.2.10/Streaming/tracks/101/?name=00000000020000000&size=816918136',
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ExportRequestError);
    expect((thrown as ExportRequestError).code).toBe('invalid_request');
    expect((thrown as Error).message).toBe(
      'export must start at the beginning of the recording in playbackUri',
    );
    expect(queue.list()).toHaveLength(0);
    expect(downloader.calls).toHaveLength(0);
    expect(runner.calls).toHaveLength(0);
    queue.cancelAll();
  });

  it('still rejects when name/size are present but starttime is missing, even at the segment start second', () => {
    const runner = new FakeRunner();
    const downloader = new FakeDownloader();
    const queue = queueWith(runner, { downloader });

    let thrown: unknown;
    try {
      queue.create({
        channel: 1,
        // The segment start second, but the URI has no starttime, so the
        // guard has nothing to verify against and fails closed.
        start: '1970-06-03T01:53:29Z',
        end: '1970-06-03T02:23:28Z',
        playbackUri:
          'rtsp://192.0.2.10/Streaming/tracks/101/?name=00000000020000000&size=816918136',
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ExportRequestError);
    expect((thrown as ExportRequestError).code).toBe('invalid_request');
    expect((thrown as Error).message).toBe(
      'export must start at the beginning of the recording in playbackUri',
    );
    expect(queue.list()).toHaveLength(0);
    expect(downloader.calls).toHaveLength(0);
    expect(runner.calls).toHaveLength(0);
    queue.cancelAll();
  });

  it('rejects a fractional-second start with a segment playbackUri', () => {
    const runner = new FakeRunner();
    const downloader = new FakeDownloader();
    const queue = queueWith(runner, { downloader });

    let thrown: unknown;
    try {
      queue.create({
        channel: 1,
        // deviceTime truncates this to the segment start second, which would
        // otherwise pass while shifting the exported window by 500ms.
        start: '1970-06-03T01:53:29.500Z',
        end: '1970-06-03T02:23:28Z',
        playbackUri:
          'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700603T015329Z&endtime=19700603T022328Z&name=00000000020000000&size=816918136',
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ExportRequestError);
    expect((thrown as ExportRequestError).code).toBe('invalid_request');
    expect((thrown as Error).message).toBe(
      'export must start at the beginning of the recording in playbackUri',
    );
    expect(queue.list()).toHaveLength(0);
    expect(downloader.calls).toHaveLength(0);
    expect(runner.calls).toHaveLength(0);
    queue.cancelAll();
  });

  it('rejects exports longer than the configured maximum', () => {
    const queue = queueWith(new FakeRunner(), { maxDurationSeconds: 60 });
    expect(() =>
      queue.create({
        channel: 1,
        start: '1970-05-11T00:00:00Z',
        end: '1970-05-11T00:02:00Z',
      }),
    ).toThrow(ExportRequestError);
    queue.cancelAll();
  });

  it('rejects an overlapping export in any state before completion', () => {
    const runner = new FakeRunner();
    runner.delayMs = 30;
    const queue = queueWith(runner);
    queue.create({
      channel: 1,
      start: '1970-05-11T00:00:00Z',
      end: '1970-05-11T01:00:00Z',
    });

    expect(() =>
      queue.create({
        channel: 2,
        start: '1970-05-11T00:30:00Z',
        end: '1970-05-11T01:30:00Z',
      }),
    ).toThrow(/overlap/);
    queue.cancelAll();
  });

  it('records a failed state and redacts credentials', async () => {
    const runner = new FakeRunner();
    runner.mode = 'fail';
    const queue = queueWith(runner);
    const created = queue.create({
      channel: 1,
      start: '1970-05-11T00:00:00Z',
      end: '1970-05-11T01:00:00Z',
    });

    const failed = await waitFor(queue, created.id, 'failed');
    expect(failed.error).toContain('rtsp://***@');
    expect(failed.error).not.toContain(TEST_CONFIG.NVR_PASS);
    queue.cancelAll();
  });

  it('rejects a file above the size cap and deletes it', async () => {
    const runner = new FakeRunner();
    runner.bytes = 1_024;
    const queue = queueWith(runner, { maxBytes: 100 });
    const created = queue.create({
      channel: 1,
      start: '1970-05-11T00:00:00Z',
      end: '1970-05-11T01:00:00Z',
    });

    const failed = await waitFor(queue, created.id, 'failed');
    expect(failed.error).toContain('GB limit');
    await expect(stat(join(dir, `${created.id}.mp4`))).rejects.toThrow();
    queue.cancelAll();
  });

  it('cleans up finished temp files after the TTL', async () => {
    let now = 1_000_000;
    const runner = new FakeRunner();
    const queue = queueWith(runner, { now: () => now, ttlMs: 60_000 });
    const created = queue.create({
      channel: 1,
      start: '1970-05-11T00:00:00Z',
      end: '1970-05-11T01:00:00Z',
    });
    await waitFor(queue, created.id, 'succeeded');

    now += 60_001;
    await queue.cleanup();
    expect(() => queue.get(created.id)).toThrow(/not found/);
    await expect(stat(join(dir, `${created.id}.mp4`))).rejects.toThrow();
    queue.cancelAll();
  });

  it('cancels a running job and removes queued jobs on shutdown', async () => {
    const runner = new FakeRunner();
    runner.mode = 'pending';
    const queue = queueWith(runner);
    const running = queue.create({
      channel: 1,
      start: '1970-05-11T00:00:00Z',
      end: '1970-05-11T01:00:00Z',
    });
    const queued = queue.create({
      channel: 2,
      start: '1970-05-11T02:00:00Z',
      end: '1970-05-11T03:00:00Z',
    });
    await waitFor(queue, running.id, 'running');

    queue.cancelAll();
    expect(queue.get(running.id).status).toBe('canceled');
    expect(queue.get(queued.id).status).toBe('canceled');
  });

  it('cancelCurrent cancels only the running job and resolves after it settles', async () => {
    const runner = new FakeRunner();
    runner.mode = 'pending';
    const queue = queueWith(runner);
    const running = queue.create({
      channel: 1,
      start: '1970-05-11T00:00:00Z',
      end: '1970-05-11T01:00:00Z',
    });
    const queued = queue.create({
      channel: 2,
      start: '1970-05-11T02:00:00Z',
      end: '1970-05-11T03:00:00Z',
    });
    await waitFor(queue, running.id, 'running');

    await queue.cancelCurrent();
    // Settled, not just signalled: the job record already shows canceled
    // and the runner is no longer active when the promise resolves.
    expect(queue.get(running.id).status).toBe('canceled');
    // The queued job was not cancelled; the pump may already have started it.
    expect(['queued', 'running']).toContain(queue.get(queued.id).status);
    queue.cancelAll();
  });
});

describe('export routes', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hik-export-route-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('creates, reports progress, and downloads a video/mp4 file', async () => {
    const runner = new FakeRunner();
    runner.delayMs = 20;
    const queue = new ExportQueue({
      config: { ...TEST_CONFIG, EXPORT_DIR: dir },
      runner,
      downloader: new FakeDownloader(),
      cleanupIntervalMs: 60 * 60_000,
    });
    const built = buildTestApp({ exportQueue: queue, authenticate: async () => true });
    const { sid, csrfCookie, csrfToken } = await loginWithCsrf(built.app);

    const created = await built.app.inject({
      method: 'POST',
      url: '/api/exports',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
      payload: {
        channel: 1,
        start: '1970-05-11T23:44:22Z',
        end: '1970-05-12T00:22:21Z',
        playbackUri:
          'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700511T234422Z&endtime=19700512T002221Z&name=00000000020000000&size=1019216112',
      },
    });
    expect(created.statusCode).toBe(202);
    const createdBody = created.json() as { id: string; status: string };
    expect(createdBody.status).toBe('queued');
    expect(created.body).not.toContain(TEST_CONFIG.NVR_PASS);
    expect(created.body).not.toContain('/Streaming/tracks/');

    const done = await waitFor(queue, createdBody.id, 'succeeded');
    expect(done.progress).toBe(100);

    const statusResponse = await built.app.inject({
      method: 'GET',
      url: `/api/exports/${createdBody.id}`,
      cookies: { sid },
    });
    expect(statusResponse.statusCode).toBe(200);
    expect(statusResponse.json()).toMatchObject({ status: 'succeeded', progress: 100 });
    expect(statusResponse.body).not.toContain('rtsp://');

    const download = await built.app.inject({
      method: 'GET',
      url: `/api/exports/${createdBody.id}/download`,
      cookies: { sid },
    });
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-type']).toBe('video/mp4');
    expect(download.headers['content-disposition']).toContain('channel1_');
    expect(download.rawPayload).toEqual(MP4);
    expect(await readFile(join(dir, `${createdBody.id}.mp4`))).toEqual(MP4);

    await built.app.close();
  });

  it('returns 409 before a download is ready and 404 for unknown ids', async () => {
    const runner = new FakeRunner();
    runner.mode = 'pending';
    const queue = new ExportQueue({
      config: { ...TEST_CONFIG, EXPORT_DIR: dir },
      runner,
      downloader: new FakeDownloader(),
      cleanupIntervalMs: 60 * 60_000,
    });
    queue.create({
      channel: 1,
      start: '1970-05-11T00:00:00Z',
      end: '1970-05-11T01:00:00Z',
    });
    const built = buildTestApp({ exportQueue: queue, authenticate: async () => true });
    const { sid } = await loginWithCsrf(built.app);

    const unknown = await built.app.inject({
      method: 'GET',
      url: '/api/exports/00000000-0000-4000-8000-000000000000',
      cookies: { sid },
    });
    expect(unknown.statusCode).toBe(404);

    const jobs = queue.list();
    const running = jobs[0]!;
    const notReady = await built.app.inject({
      method: 'GET',
      url: `/api/exports/${running.id}/download`,
      cookies: { sid },
    });
    expect(notReady.statusCode).toBe(409);

    await built.app.close();
  });

  it('validates export length through the route', async () => {
    const queue = new ExportQueue({
      config: { ...TEST_CONFIG, EXPORT_DIR: dir },
      runner: new FakeRunner(),
      downloader: new FakeDownloader(),
      maxDurationSeconds: 60,
      cleanupIntervalMs: 60 * 60_000,
    });
    const built = buildTestApp({ exportQueue: queue, authenticate: async () => true });
    const { sid, csrfCookie, csrfToken } = await loginWithCsrf(built.app);

    const response = await built.app.inject({
      method: 'POST',
      url: '/api/exports',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
      payload: {
        channel: 1,
        start: '1970-05-11T00:00:00Z',
        end: '1970-05-11T02:00:00Z',
      },
    });
    expect(response.statusCode).toBe(422);

    await built.app.close();
  });
});
