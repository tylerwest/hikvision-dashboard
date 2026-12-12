import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  ExportCanceledError,
  FfmpegExportRunner,
  FfmpegFrameExtractor,
} from '../src/jobs/ffmpeg.js';

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

async function waitForSpawns(spawnImpl: ReturnType<typeof vi.fn>, count: number): Promise<void> {
  for (let attempt = 0; attempt < 300 && spawnImpl.mock.calls.length < count; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (spawnImpl.mock.calls.length < count) throw new Error(`expected ${count} spawns`);
}

async function tempOutputPath(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'ffmpeg-export-'));
  const path = join(dir, 'out.mp4');
  await writeFile(path, 'seed');
  return { dir, path };
}

const TIMEOUT_KILL_STDERR =
  '[mp4 @ 0x55f401abc2] dimensions not set\n' +
  '[out#0/mp4 @ 0x55f402def0] Could not write header (incorrect codec parameters ?): Invalid argument\n';

/** A child that only exits when SIGKILLed, like a hung ffmpeg ignoring SIGTERM. */
function stubbornChild() {
  const child = fakeChild();
  child.kill = vi.fn((signal?: string) => {
    if (signal === 'SIGKILL') {
      queueMicrotask(() => child.emit('close', null));
    }
  });
  return child;
}

describe('FfmpegExportRunner', () => {
  it('copies a downloaded segment in a single attempt', async () => {
    const { dir, path } = await tempOutputPath();
    try {
      const good = fakeChild();
      const spawnImpl = vi.fn(() => good) as unknown as typeof spawn;
      const runner = new FfmpegExportRunner({
        ffmpegPath: 'ffmpeg',
        spawnImpl,
        killGraceMs: 10,
      });

      const running = runner.run({
        source: '/unused/segment.imkh',
        durationSeconds: 60,
        outputPath: path,
        input: 'file',
      });
      await waitForSpawns(spawnImpl, 1);
      good.emit('close', 0);
      await expect(running).resolves.toEqual({ bytes: 4 });

      expect(spawnImpl).toHaveBeenCalledTimes(1);
      const args = spawnImpl.mock.calls[0]?.[1] as string[];
      expect(args[args.indexOf('-c') + 1]).toBe('copy');
      expect(args).toContain('/unused/segment.imkh');
      expect(args).not.toContain('-rtsp_transport');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('falls through to transcode on an auth failure', async () => {
    const { dir, path } = await tempOutputPath();
    try {
      const rejected = fakeChild();
      const transcoded = fakeChild();
      const children = [rejected, transcoded];
      const spawnImpl = vi.fn(() => children.shift()!) as unknown as typeof spawn;
      const runner = new FfmpegExportRunner({
        ffmpegPath: 'ffmpeg',
        spawnImpl,
        killGraceMs: 10,
      });

      const running = runner.run({
        source: '/unused/segment.imkh',
        durationSeconds: 60,
        outputPath: path,
        input: 'file',
      });
      await waitForSpawns(spawnImpl, 1);
      rejected.stderr.write('Server returned 401 Unauthorized\n');
      await new Promise((resolve) => setImmediate(resolve));
      rejected.emit('close', 1);

      await waitForSpawns(spawnImpl, 2);
      // The copy failure path unlinks the partial file before transcoding.
      await writeFile(path, 'seed');
      transcoded.emit('close', 0);
      await expect(running).resolves.toEqual({ bytes: 4 });

      expect(spawnImpl).toHaveBeenCalledTimes(2);
      const secondArgs = spawnImpl.mock.calls[1]?.[1] as string[];
      expect(secondArgs).toContain('libx264');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('falls through to transcode after progress on a copy failure', async () => {
    const { dir, path } = await tempOutputPath();
    try {
      const midStream = fakeChild();
      const transcoded = fakeChild();
      const children = [midStream, transcoded];
      const spawnImpl = vi.fn(() => children.shift()!) as unknown as typeof spawn;
      const runner = new FfmpegExportRunner({
        ffmpegPath: 'ffmpeg',
        spawnImpl,
        killGraceMs: 10,
      });

      const running = runner.run({
        source: '/unused/segment.imkh',
        durationSeconds: 60,
        outputPath: path,
        input: 'file',
      });
      await waitForSpawns(spawnImpl, 1);
      midStream.stdout.write('out_time_ms=5000000\n');
      midStream.stderr.write(TIMEOUT_KILL_STDERR);
      await new Promise((resolve) => setImmediate(resolve));
      midStream.emit('close', 1);

      await waitForSpawns(spawnImpl, 2);
      await writeFile(path, 'seed');
      transcoded.emit('close', 0);
      await expect(running).resolves.toEqual({ bytes: 4 });

      expect(spawnImpl).toHaveBeenCalledTimes(2);
      const secondArgs = spawnImpl.mock.calls[1]?.[1] as string[];
      expect(secondArgs).toContain('libx264');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('cancel escalates SIGTERM to SIGKILL and settles only after close', async () => {
    const child = stubbornChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const runner = new FfmpegExportRunner({
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      killGraceMs: 15,
    });

    const running = runner.run({
      source: '/unused/segment.imkh',
      durationSeconds: 60,
      outputPath: '/unused/export.mp4',
      input: 'file',
    });
    let settled = false;
    const tracked = running.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    runner.cancel();
    // SIGTERM alone must not settle the run while ffmpeg is still alive.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false);

    await expect(running).rejects.toBeInstanceOf(ExportCanceledError);
    await tracked;
    expect(settled).toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
});

describe('FfmpegFrameExtractor', () => {
  it('passes a 30s RTSP timeout and escalates on timeout', async () => {
    const child = stubbornChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const extractor = new FfmpegFrameExtractor({
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      killGraceMs: 15,
    });

    const extracting = extractor.extract({
      source: 'rtsp://192.0.2.10/Streaming/tracks/101/',
      timeoutMs: 30,
    });
    await expect(extracting).rejects.toThrow(/timed out/);

    const args = spawnImpl.mock.calls[0]?.[1] as string[];
    expect(args).toContain('-timeout');
    expect(args[args.indexOf('-timeout') + 1]).toBe('30000000');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('retries a pre-output header failure and extracts on the next attempt', async () => {
    const fail = fakeChild();
    const good = fakeChild();
    const children = [fail, good];
    const spawnImpl = vi.fn(() => children.shift()!) as unknown as typeof spawn;
    const extractor = new FfmpegFrameExtractor({
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      killGraceMs: 10,
    });

    const extracting = extractor.extract({
      source: 'rtsp://192.0.2.10/Streaming/tracks/101/',
      timeoutMs: 5_000,
    });
    await waitForSpawns(spawnImpl, 1);
    fail.stderr.write(TIMEOUT_KILL_STDERR);
    await new Promise((resolve) => setImmediate(resolve));
    fail.emit('close', 234);

    await waitForSpawns(spawnImpl, 2);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    good.stdout.write(jpeg);
    good.emit('close', 0);

    await expect(extracting).resolves.toEqual(jpeg);
    expect(spawnImpl).toHaveBeenCalledTimes(2);
  });

  it('fails a snapshot spawn error in a single attempt', async () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const extractor = new FfmpegFrameExtractor({
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      killGraceMs: 10,
    });

    const extracting = extractor.extract({
      source: 'rtsp://192.0.2.10/Streaming/tracks/101/',
      timeoutMs: 5_000,
    });
    const assertion = expect(extracting).rejects.toThrow(/could not start/);
    await waitForSpawns(spawnImpl, 1);
    child.emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }));
    await assertion;
    expect(spawnImpl).toHaveBeenCalledTimes(1);
  });

  it('escalates and rejects when the frame exceeds the size cap', async () => {
    const child = stubbornChild();
    const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
    const extractor = new FfmpegFrameExtractor({
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      killGraceMs: 15,
    });

    const extracting = extractor.extract({
      source: 'rtsp://192.0.2.10/Streaming/tracks/101/',
      timeoutMs: 5_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    child.stdout.write(Buffer.alloc(21 * 1024 * 1024, 1));

    await expect(extracting).rejects.toThrow(/too much data/);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
});
