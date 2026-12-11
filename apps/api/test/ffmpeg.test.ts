import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  ExportCanceledError,
  ExportSlotBusyError,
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
  it('throws ExportSlotBusyError when the recorded slot never clears', async () => {
    const children: ReturnType<typeof fakeChild>[] = [];
    const spawnImpl = vi.fn(() => {
      const child = fakeChild();
      children.push(child);
      return child;
    }) as unknown as typeof spawn;
    const runner = new FfmpegExportRunner({
      ffmpegPath: 'ffmpeg',
      spawnImpl,
      slotWaitMs: 60,
      slotRetryMs: 10,
      killGraceMs: 10,
    });

    const running = runner.run({
      source: 'rtsp://192.0.2.10/Streaming/tracks/101/',
      durationSeconds: 60,
      outputPath: '/unused/export.mp4',
      input: 'rtsp',
    });
    const assertion = expect(running).rejects.toBeInstanceOf(ExportSlotBusyError);

    const closedChildren = new Set<unknown>();
    const deadlineMs = Date.now() + 3_000;
    while (Date.now() < deadlineMs) {
      const child = children[children.length - 1];
      if (child && !closedChildren.has(child)) {
        closedChildren.add(child);
        child.stderr.write('method DESCRIBE failed: 453 Not Enough Bandwidth\n');
        await new Promise((resolve) => setImmediate(resolve));
        child.emit('close', 1);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    await assertion;
    expect(spawnImpl.mock.calls.length).toBeGreaterThan(1);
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
      source: 'rtsp://192.0.2.10/Streaming/tracks/101/',
      durationSeconds: 60,
      outputPath: '/unused/export.mp4',
      input: 'rtsp',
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
