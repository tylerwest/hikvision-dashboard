import { spawn } from 'node:child_process';
import { PassThrough, type Readable } from 'node:stream';
import type { AppConfig } from '../config.js';
import { ENDPOINTS } from '../isapi/endpoints.js';
import { devicePlaybackUriFor, redactRtsp, type PlaybackSourceInput } from '../lib/playback.js';
import { segmentDownloadBody } from './download.js';

/**
 * Playback counts as idle once the bridge has not delivered a frame for this
 * long. A paused player keeps its HTTP response open, so wall-clock liveness
 * alone cannot tell a watching user from an abandoned one. Idle is a
 * diagnostic only: an open session still holds the download.
 */
const PLAYBACK_IDLE_MS = 1_500;
/**
 * An open that has not read a byte from the device by now is dead. The
 * download answers in well under a second when the device can serve the
 * file, so waiting longer only delays an honest failure.
 */
const FIRST_INPUT_MS = 15_000;
/** How long a stopped session's ffmpeg has to exit before it is forced. */
const EXIT_GRACE_MS = 5_000;

export interface PlaybackMediaOpenResult {
  /** Fragmented MP4 suitable for `MediaSource`. */
  stream: Readable;
  /** Abort the download and stop ffmpeg. */
  stop: () => void;
}

export interface PlaybackMediaLogger {
  warn: (fields: object | string, message?: string) => void;
  info: (fields: object | string, message?: string) => void;
  debug: (fields: object | string, message?: string) => void;
}

export interface PlaybackDownloadClient {
  postBinary(
    path: string,
    body: string,
    signal?: AbortSignal,
  ): Promise<{ stream: Readable; contentLength?: number }>;
}

export interface PlaybackMediaServiceOptions {
  config: AppConfig;
  ffmpegPath: string;
  /** ISAPI download client; playback never opens the recorded RTSP slot. */
  downloadClient: PlaybackDownloadClient;
  /**
   * Full-segment cache written by the preview indexer. A cached segment is
   * remuxed from disk, so a seek costs a local decode instead of a device
   * download and no device bandwidth is used while it plays.
   */
  segmentCache?: {
    cachedFile(
      segment: { channel: number; segmentStart: string },
      options?: { expectedBytes?: number | null },
    ): Promise<string | null>;
  };
  logger?: PlaybackMediaLogger;
  /** Called before a new stream opens; awaited so its ffmpeg exits first. */
  beforeOpen?: () => void | Promise<void>;
  /** Called when a session stops, so a paused preview can resume. */
  onIdle?: () => void;
  /** How long to wait for a replaced session's ffmpeg to exit before escalating. Test seam. */
  exitTimeoutMs?: number;
  /** Test seam; defaults to `child_process.spawn`. */
  spawnImpl?: typeof spawn;
}

interface ActiveSession {
  stop: () => void;
  forceKill: () => void;
  /** Resolves when the session's ffmpeg has actually exited (or none is running). */
  done: Promise<void>;
}

/**
 * Turns a recorded segment into a fragmented MP4 for the browser's MSE player.
 *
 * Media comes from `ContentMgmt/download` (the IMKH container), not from the
 * recorded RTSP `tracks` stream. The device's RTSP playback engine is the
 * fragile part of this firmware: it serves a position only sometimes, and
 * repeated opens leave sessions behind until the NVR reboots itself. The
 * download path answers every time, never occupies the single recorded RTSP
 * slot, and streams at roughly forty times real time.
 *
 * A seek needs no device support: the download always starts at the segment
 * head and ffmpeg discards packets until the requested offset, so a seek is
 * accurate to the frame and costs only the time the device needs to send the
 * media before that offset.
 */
export class PlaybackMediaService {
  private readonly config: AppConfig;
  private readonly ffmpegPath: string;
  private readonly downloadClient: PlaybackDownloadClient;
  private readonly segmentCache: PlaybackMediaServiceOptions['segmentCache'];
  private readonly logger: PlaybackMediaServiceOptions['logger'];
  private readonly beforeOpen: (() => void | Promise<void>) | undefined;
  private readonly onIdle: (() => void) | undefined;
  private readonly exitTimeoutMs: number;
  private readonly spawnImpl: typeof spawn;
  private active: ActiveSession | undefined;
  private opening = false;
  /**
   * Per-open token. `opening` belongs to the newest `open()` call only: a
   * predecessor's late stop/close must never clear a successor's opening
   * state or fire a spurious idle notification while the successor is
   * still opening.
   */
  private openSeq = 0;
  private currentOpenId = 0;
  /** Last time the bridge delivered output; diagnostics only (see isBusy). */
  private lastActivityAt = 0;
  /** Fires once a session stops so a queued preview can start. */
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private shutdown = false;
  /**
   * Whether the open session reads the device (download) rather than the
   * local cache. Background previews may run alongside a cache playback.
   */
  private usingDevice = true;

  constructor(options: PlaybackMediaServiceOptions) {
    this.config = options.config;
    this.ffmpegPath = options.ffmpegPath;
    this.downloadClient = options.downloadClient;
    this.segmentCache = options.segmentCache;
    this.logger = options.logger;
    this.beforeOpen = options.beforeOpen;
    this.onIdle = options.onIdle;
    this.exitTimeoutMs = options.exitTimeoutMs ?? EXIT_GRACE_MS;
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  /** Whether a playback stream is open or about to open right now. */
  isActive(): boolean {
    return this.active !== undefined || this.opening;
  }

  /**
   * True while a session is opening or open. An open session keeps its
   * download running even when the player is paused, so frame activity must
   * not free it; only stop/close does.
   */
  isBusy(): boolean {
    return this.opening || this.active !== undefined;
  }

  /**
   * Whether playback is actively delivering frames. Diagnostics for the
   * Scheduled tasks page; unlike `isBusy` it goes false while paused.
   */
  isStreaming(): boolean {
    return this.active !== undefined && Date.now() - this.lastActivityAt < PLAYBACK_IDLE_MS;
  }

  /**
   * True when the open session is reading the device. A cache playback reads
   * only the disk, so background previews can keep the device busy.
   */
  usesDevice(): boolean {
    return this.isActive() && this.usingDevice;
  }

  async open(request: PlaybackSourceInput): Promise<PlaybackMediaOpenResult> {
    if (this.shutdown) {
      throw new Error('playback media is shutting down');
    }

    // Mark opening before any await: the scheduler must see the session as
    // taken for the whole cancel/replace/open sequence, not just after it.
    const openId = ++this.openSeq;
    this.currentOpenId = openId;
    this.opening = true;
    const openedAt = Date.now();
    const isCurrent = () => this.currentOpenId === openId;
    let sessionRef: ActiveSession | undefined;
    try {
      // A cached segment is served from disk: no device bandwidth is needed,
      // so a preview pass may keep running in the background.
      const cacheFile =
        (request.segmentStart
          ? await this.segmentCache
              ?.cachedFile(
                { channel: request.channel, segmentStart: request.segmentStart },
                { expectedBytes: expectedSegmentBytes(request) },
              )
              .catch(() => null)
          : null) ?? null;
      if (cacheFile) {
        this.usingDevice = false;
      } else {
        this.usingDevice = true;
        // Free the device bandwidth before opening: a preview pass would
        // otherwise compete with the very media the user is waiting for.
        try {
          await this.beforeOpen?.();
        } catch (error) {
          this.logger?.warn(
            { channel: request.channel, reason: redactRtsp(String(error)) },
            'playback beforeOpen failed',
          );
        }
      }

      // Stop the previous session and wait for its ffmpeg to actually exit
      // before touching the device, so two downloads never overlap from this
      // bridge and a seek cannot race its own predecessor's teardown.
      const previous = this.active;
      if (previous) await this.terminate(previous);

      // A newer open (or an explicit stop) superseded this one while it was
      // cancelling its predecessor: never start a stale download.
      if (!isCurrent()) {
        throw new Error('playback open superseded');
      }

      const offsetSeconds = offsetWithin(request);
      const controller = new AbortController();
      let response: Awaited<ReturnType<PlaybackMediaService['startDownload']>> | null = null;
      if (!cacheFile) {
        const uri = devicePlaybackUriFor(this.config, {
          channel: request.channel,
          start: request.start,
          end: request.end,
          ...(request.segmentStart ? { segmentStart: request.segmentStart } : {}),
          ...(request.playbackUri ? { playbackUri: request.playbackUri } : {}),
        });
        response = await this.startDownload(uri, controller.signal);
        if (!isCurrent()) {
          controller.abort();
          response.stream.destroy();
          throw new Error('playback open superseded');
        }
      }

      this.lastActivityAt = 0;
      const output = new PassThrough();
      let stopped = false;
      let currentChild: ReturnType<typeof spawn> | undefined;
      let anyOutput = false;
      let inputBytes = 0;

      let finishDone!: () => void;
      const done = new Promise<void>((resolve) => {
        finishDone = resolve;
      });

      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const clearKillTimer = () => {
        if (killTimer !== undefined) clearTimeout(killTimer);
        killTimer = undefined;
      };

      const stop = () => {
        if (stopped) return;
        stopped = true;
        this.logger?.debug(
          { channel: request.channel, hadOutput: anyOutput, inputBytes },
          'playback media stopped',
        );
        if (isCurrent()) {
          this.clearIdleTimer();
          this.opening = false;
          this.usingDevice = true;
        }
        if (this.active === session) this.active = undefined;
        controller.abort();
        response?.stream.destroy();
        const child = currentChild;
        if (!child) {
          finishDone();
          output.destroy();
        } else {
          // Close both pipes first: an unread stdout pipe blocks ffmpeg in
          // write(), where it ignores SIGTERM until the kill timeout. Closing
          // stdin lets it flush; destroying stdout unblocks it so the kill
          // lands immediately. A wedged child is still forced as a last resort.
          child.stdin?.end();
          child.stdout?.destroy();
          child.kill();
          output.resume();
          killTimer = setTimeout(() => child.kill('SIGKILL'), EXIT_GRACE_MS);
          killTimer.unref?.();
        }
        if (isCurrent()) this.notifyIdle();
      };

      const session: ActiveSession = {
        stop,
        forceKill: () => currentChild?.kill('SIGKILL'),
        done,
      };
      sessionRef = session;

      const child = this.spawnImpl(
        this.ffmpegPath,
        playbackArguments(offsetSeconds, cacheFile ?? 'pipe:0', Boolean(cacheFile)),
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
      currentChild = child;
      // A dead child breaks the pipe; the close handler reports it.
      child.stdin?.on('error', () => undefined);
      if (cacheFile) child.stdin?.end();

      const finishSession = (error?: Error) => {
        if (isCurrent()) {
          this.opening = false;
          this.clearIdleTimer();
          this.usingDevice = true;
        }
        if (this.active === session) this.active = undefined;
        finishDone();
        if (error) output.destroy(error);
        else output.end();
        if (isCurrent()) this.notifyIdle();
      };

      // A device that accepts the request and then sends nothing must not
      // hold the player open forever.
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      if (response) {
        watchdog = setTimeout(() => {
          if (stopped || inputBytes > 0) return;
          this.logger?.warn(
            { channel: request.channel, offsetSeconds, ms: Date.now() - openedAt },
            'playback download sent no data',
          );
          stop();
          output.destroy(new Error('the device sent no recorded data'));
        }, FIRST_INPUT_MS);
        watchdog.unref?.();

        response.stream.on('data', (chunk: Buffer) => {
          inputBytes += chunk.length;
          if (inputBytes === chunk.length) {
            this.logger?.info(
              {
                channel: request.channel,
                offsetSeconds,
                msToFirstByte: Date.now() - openedAt,
              },
              'playback download started',
            );
          }
          clearTimeout(watchdog);
        });
        response.stream.on('error', (error) => {
          if (stopped) return;
          finishSession(
            new Error(
              `download failed: ${redactRtsp(error instanceof Error ? error.message : String(error))}`,
            ),
          );
        });
        response.stream.pipe(child.stdin!);
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        if (!anyOutput) {
          this.logger?.info(
            {
              channel: request.channel,
              offsetSeconds,
              source: cacheFile ? 'cache' : 'device',
              inputBytes,
              msToFirstFrame: Date.now() - openedAt,
            },
            'playback media first frame',
          );
        }
        anyOutput = true;
        this.onActivity(openId);
        if (!output.write(chunk)) {
          child.stdout?.pause();
          output.once('drain', () => child.stdout?.resume());
        }
      });

      child.stderr?.setEncoding('utf8');
      let stderr = '';
      child.stderr?.on('data', (chunk: string) => {
        stderr = `${stderr}${chunk}`.slice(-2_000);
      });

      child.on('error', (error) => {
        if (stopped) return;
        finishSession(error);
      });
      // A stopped session only needs the process gone, not its stdio drained:
      // waiting for 'close' here held DELETE for the full kill timeout when the
      // client had already stopped reading the media pipe.
      child.on('exit', () => {
        if (stopped) finishDone();
      });
      child.on('close', (code) => {
        if (currentChild === child) currentChild = undefined;
        if (watchdog !== undefined) clearTimeout(watchdog);
        clearKillTimer();
        response?.stream.destroy();
        if (stopped) {
          finishDone();
          output.destroy();
          return;
        }
        if (code && code !== 0) {
          this.logger?.warn(
            {
              channel: request.channel,
              offsetSeconds,
              exitCode: code,
              inputBytes,
              hadOutput: anyOutput,
              durationMs: Date.now() - openedAt,
              stderrTail: redactRtsp(stderr.trim().split(/\r?\n/).slice(-2).join(' ')),
            },
            'playback ffmpeg exited',
          );
          finishSession(new Error('playback remux failed'));
          return;
        }
        finishSession();
      });

      this.active = session;
      this.logger?.debug(
        { channel: request.channel, start: request.start, offsetSeconds },
        'playback media opening',
      );
      return { stream: output, stop };
    } catch (error) {
      // Only this open's own session may be stopped here: a successor that
      // already took over keeps its active session and opening state.
      if (sessionRef && this.active === sessionRef) sessionRef.stop();
      if (isCurrent()) {
        this.opening = false;
        this.usingDevice = true;
      }
      throw error;
    }
  }

  /**
   * Ask the device for the segment file. The download endpoint answers in
   * milliseconds and has not been observed to fail on a live device, so one
   * retry covers a transient socket error without stacking requests.
   */
  private async startDownload(
    uri: string,
    signal: AbortSignal,
  ): Promise<{ stream: Readable; contentLength?: number }> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.downloadClient.postBinary(
          ENDPOINTS.recordDownload,
          segmentDownloadBody(uri),
          signal,
        );
      } catch (error) {
        lastError = error;
        if (signal.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    throw lastError instanceof Error ? lastError : new Error('playback download failed');
  }

  /** Stop a replaced session and wait (with kill escalation) for its ffmpeg to exit. */
  private async terminate(session: ActiveSession): Promise<void> {
    session.stop();
    if (await this.waitDone(session, this.exitTimeoutMs)) return;
    session.forceKill();
    await this.waitDone(session, this.exitTimeoutMs);
  }

  private async waitDone(session: ActiveSession, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
      timer.unref?.();
    });
    const done = session.done.then(() => true as const);
    const result = await Promise.race([done, timeout]);
    if (timer !== undefined) clearTimeout(timer);
    return result;
  }

  /** Bridge delivered a frame: track activity and cancel a preview pass on resume. */
  private onActivity(openId: number): void {
    // A replaced session's late frame must not clear the successor's
    // opening state or pose as the successor's activity.
    if (this.currentOpenId !== openId) return;
    this.opening = false;
    const now = Date.now();
    // Only a device stream competes with previews. Cached playback reads disk
    // and may be bursty, so a gap between its chunks must not cancel a pass.
    if (
      this.usingDevice &&
      this.lastActivityAt !== 0 &&
      now - this.lastActivityAt >= PLAYBACK_IDLE_MS
    ) {
      try {
        void Promise.resolve(this.beforeOpen?.()).catch((error) => {
          this.logger?.warn({ reason: redactRtsp(String(error)) }, 'playback resume hook failed');
        });
      } catch (error) {
        this.logger?.warn({ reason: redactRtsp(String(error)) }, 'playback resume hook failed');
      }
    }
    this.lastActivityAt = now;
    this.scheduleIdle();
  }

  /** Check back once the session should have gone quiet. */
  private scheduleIdle(): void {
    if (this.idleTimer !== undefined) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.active === undefined || this.opening) return;
      if (this.isStreaming()) {
        this.scheduleIdle();
        return;
      }
      this.notifyIdle(false);
    }, PLAYBACK_IDLE_MS);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === undefined) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  /**
   * Let the preview indexer start a request it queued while playback owned
   * the device bandwidth. Fires when a session stops; the idle path only
   * re-checks (an open-but-paused session still holds the download, so the
   * scheduler's busy predicate keeps it out until stop/close).
   */
  private notifyIdle(ended = true): void {
    if (this.opening) return;
    if (ended && this.active !== undefined) return;
    if (this.isStreaming()) return;
    try {
      this.onIdle?.();
    } catch (error) {
      this.logger?.warn({ reason: redactRtsp(String(error)) }, 'playback idle hook failed');
    }
  }

  /**
   * Stop the active session (if any) and wait, bounded, for its ffmpeg to
   * exit. Used by `DELETE /api/playback/:stream` and by API shutdown, where
   * the process must not exit while a child is still running.
   */
  async stopActive(): Promise<void> {
    const session = this.active;
    if (session) {
      await this.terminate(session);
      return;
    }
    // No session yet, but an open may be in flight: invalidate its token so
    // its pending download aborts instead of opening after the stop.
    if (this.opening) {
      this.currentOpenId = ++this.openSeq;
      this.opening = false;
    }
  }

  /** Stop the active session on API shutdown. */
  cancelAll(): void {
    this.shutdown = true;
    this.currentOpenId = ++this.openSeq;
    this.opening = false;
    this.active?.stop();
    this.active = undefined;
    this.clearIdleTimer();
  }
}

/** Whole seconds between the segment start and the requested position. */
function offsetWithin(request: PlaybackSourceInput): number {
  const startMs = Date.parse(request.start);
  const segmentMs = Date.parse(request.segmentStart ?? request.start);
  if (Number.isNaN(startMs) || Number.isNaN(segmentMs)) return 0;
  return Math.max(0, (startMs - segmentMs) / 1_000);
}

/**
 * Size the device reported for the segment in its search result. The download
 * URI carries it as `size`; cached playback uses it to reject a body the device
 * ended early before serving it as an empty MP4.
 */
function expectedSegmentBytes(request: PlaybackSourceInput): number | null {
  if (!request.playbackUri) return null;
  try {
    const raw = new URL(request.playbackUri).searchParams.get('size');
    const value = raw === null ? Number.NaN : Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Remux the IMKH download into the fragmented MP4 `MediaSource` expects.
 * `-ss` is an *output* option: the download is a pipe, so a position is
 * reached by discarding packets from the segment head, which is exact and
 * costs only the device read time.
 */
export function playbackArguments(
  offsetSeconds: number,
  input = 'pipe:0',
  seekable = false,
): string[] {
  const offset = Math.max(0, offsetSeconds).toFixed(3);
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    '-nostats',
    // A local cache file can seek in place; a device download is a pipe and
    // must read from byte 0, so only the seekable input seeks before -i.
    ...(seekable ? ['-ss', offset] : []),
    '-f',
    'mpeg',
    '-i',
    input,
    ...(seekable ? [] : ['-ss', offset]),
    '-map',
    '0:v:0',
    '-c',
    'copy',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    '-f',
    'mp4',
    'pipe:1',
  ];
}

/** Narrow type used by routes/tests; keeps the child-process detail private. */
export interface PlaybackMedia {
  open(request: PlaybackSourceInput): Promise<PlaybackMediaOpenResult>;
  cancelAll(): void;
  /** Stop the active session and wait (bounded) for ffmpeg to exit. */
  stopActive?(): void | Promise<void>;
  isActive?(): boolean;
  /** True while opening or open (paused included); blocks the preview scheduler. */
  isBusy?(): boolean;
  /** True only while the bridge is actually delivering frames. */
  isStreaming?(): boolean;
  /** True while the open session reads the device rather than the local cache. */
  usesDevice?(): boolean;
}
