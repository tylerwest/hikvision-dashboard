import { spawn } from 'node:child_process';
import { PassThrough, type Readable } from 'node:stream';
import type { AppConfig } from '../config.js';
import {
  isRecordedAuthFailure,
  isRecordedOpenRetryable,
  isRecordedSlotBusy,
  playbackSourceFor,
  redactRtsp,
  type PlaybackSourceInput,
} from '../lib/playback.js';

/**
 * Playback counts as idle once the bridge has not delivered a frame for this
 * long. A paused player keeps its HTTP response open, so wall-clock liveness
 * alone cannot tell a watching user from an abandoned one. Idle is a
 * diagnostic only: an open session still holds the recorded slot.
 */
const PLAYBACK_IDLE_MS = 1_500;
/**
 * Longest to keep retrying a recorded `tracks` open while the slot clears.
 * Longer than the other consumers' window: a killed predecessor can leave
 * the device session zombie-held for minutes (observed live 2026-12-10:
 * repeated fast `453` rejections past a 90 s window after a bridge ffmpeg
 * was killed), and the route sends response headers as soon as the session
 * opens, so the browser waits on an already-accepted stream rather than a
 * dead request.
 */
const SLOT_WAIT_MS = 180_000;
/** Gap between slot-retry attempts. */
const SLOT_RETRY_MS = 1_000;

export interface PlaybackMediaOpenResult {
  /** Fragmented MP4 suitable for `MediaSource`. */
  stream: Readable;
  /** Kill ffmpeg and release the single session slot. */
  stop: () => void;
}

export interface PlaybackMediaLogger {
  warn: (fields: object | string, message?: string) => void;
  info: (fields: object | string, message?: string) => void;
  debug: (fields: object | string, message?: string) => void;
}

export interface PlaybackMediaServiceOptions {
  config: AppConfig;
  ffmpegPath: string;
  logger?: PlaybackMediaLogger;
  /** Called before a new recorded stream opens; awaited so its ffmpeg exits first. */
  beforeOpen?: () => void | Promise<void>;
  /** Called when a session stops, so a paused preview can resume. */
  onIdle?: () => void;
  /** How long to wait for a replaced session's ffmpeg to exit before escalating. Test seam. */
  exitTimeoutMs?: number;
  /** How long to retry opening while the recorded slot clears. Test seam. */
  slotWaitMs?: number;
  /** Gap between slot-open retries. Test seam. */
  slotRetryMs?: number;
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
 * Remuxes the recorded RTSP stream into a fragmented MP4 for the browser's
 * MSE player. RTSP seeks to the requested `starttime` on the device, so no
 * segment download or offset trimming is needed.
 *
 * One session is allowed at a time: the device permits a single recorded
 * stream, and the browser only plays one recording per tab, so a second
 * request cancels the first instead of stacking device load. Opening
 * acquires the slot through a bounded retry: a previous session's ffmpeg
 * exit is awaited first, and a `453` respawns inside the same response
 * until the slot window expires, when the stream fails honestly instead of
 * delivering a truncated MP4.
 */
export class PlaybackMediaService {
  private readonly config: AppConfig;
  private readonly ffmpegPath: string;
  private readonly logger: PlaybackMediaServiceOptions['logger'];
  private readonly beforeOpen: (() => void | Promise<void>) | undefined;
  private readonly onIdle: (() => void) | undefined;
  private readonly exitTimeoutMs: number;
  private readonly slotWaitMs: number;
  private readonly slotRetryMs: number;
  private readonly spawnImpl: typeof spawn;
  private active: ActiveSession | undefined;
  private opening = false;
  /**
   * Per-open token. `opening` belongs to the newest `open()` call only: a
   * predecessor's late stop/close must never clear a successor's opening
   * state or fire a spurious idle notification while the successor is
   * still acquiring the slot.
   */
  private openSeq = 0;
  private currentOpenId = 0;
  /** Last time the bridge delivered output; diagnostics only (see isBusy). */
  private lastActivityAt = 0;
  /** Fires once a session stops so a queued preview can start. */
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private shutdown = false;

  constructor(options: PlaybackMediaServiceOptions) {
    this.config = options.config;
    this.ffmpegPath = options.ffmpegPath;
    this.logger = options.logger;
    this.beforeOpen = options.beforeOpen;
    this.onIdle = options.onIdle;
    this.exitTimeoutMs = options.exitTimeoutMs ?? 5_000;
    this.slotWaitMs = options.slotWaitMs ?? SLOT_WAIT_MS;
    this.slotRetryMs = options.slotRetryMs ?? SLOT_RETRY_MS;
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  /** Whether a playback stream is open or about to open right now. */
  isActive(): boolean {
    return this.active !== undefined || this.opening;
  }

  /**
   * True while a session is opening or open. An open session holds the
   * device's single recorded slot even when the player is paused (the
   * ffmpeg process and its RTSP session stay registered), so frame
   * activity must not free it; only stop/close does.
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

  async open(request: PlaybackSourceInput): Promise<PlaybackMediaOpenResult> {
    if (this.shutdown) {
      throw new Error('playback media is shutting down');
    }

    // Mark opening before any await: the scheduler must see the slot as
    // taken for the whole cancel/replace/open sequence, not just after it.
    // The slot deadline starts here, at entry, so time spent cancelling a
    // predecessor counts against the same window as the retries.
    const openId = ++this.openSeq;
    this.currentOpenId = openId;
    this.opening = true;
    const openedAt = Date.now();
    const deadline = openedAt + this.slotWaitMs;
    const isCurrent = () => this.currentOpenId === openId;
    let sessionRef: ActiveSession | undefined;
    try {
      // Free the recorded slot before opening playback: a preview pass would
      // otherwise sit in front of the very seek the user wants.
      try {
        await this.beforeOpen?.();
      } catch (error) {
        this.logger?.warn(
          { channel: request.channel, reason: redactRtsp(String(error)) },
          'playback beforeOpen failed',
        );
      }

      // Stop the previous session and wait for its ffmpeg to actually exit
      // before touching the device, so the NVR never sees two recorded
      // streams from this bridge and a seek cannot lose the race against
      // its own predecessor's teardown.
      const previous = this.active;
      if (previous) await this.terminate(previous);

      // A newer open (or an explicit stop) superseded this one while it was
      // cancelling its predecessor: never spawn for a stale open.
      if (!isCurrent()) {
        throw new Error('playback open superseded');
      }

      const source = playbackSourceFor(this.config, {
        channel: request.channel,
        start: request.start,
        end: request.end,
        ...(request.playbackUri ? { playbackUri: request.playbackUri } : {}),
      });
      this.lastActivityAt = 0;

      const output = new PassThrough();
      let stopped = false;
      let currentChild: ReturnType<typeof spawn> | undefined;
      let anyOutput = false;
      // Stderr is retained as a capped tail, so an early auth line can be
      // truncated away; remember it chunk-wise for the retry decision.
      let authFailureSeen = false;
      let attempts = 0;
      let retryLogged = false;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;

      let finishDone!: () => void;
      const done = new Promise<void>((resolve) => {
        finishDone = resolve;
      });

      const clearRetry = () => {
        if (retryTimer !== undefined) clearTimeout(retryTimer);
        retryTimer = undefined;
      };

      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const clearKillTimer = () => {
        if (killTimer !== undefined) clearTimeout(killTimer);
        killTimer = undefined;
      };

      const stop = () => {
        if (stopped) return;
        stopped = true;
        this.logger?.debug(
          { channel: request.channel, attempts, hadOutput: anyOutput },
          'playback media stopped',
        );
        if (isCurrent()) {
          this.clearIdleTimer();
          this.opening = false;
        }
        clearRetry();
        if (this.active === session) this.active = undefined;
        const child = currentChild;
        if (!child) {
          finishDone();
          output.destroy();
        } else {
          // Let ffmpeg exit through its SIGTERM handler (which sends RTSP
          // TEARDOWN and frees the device slot) instead of dying on EPIPE
          // when the output pipe is destroyed first — a killed session
          // otherwise lingers zombie-held on the device for minutes.
          // Drain and discard until the child actually closes, escalating
          // to SIGKILL if it will not exit.
          child.kill();
          output.resume();
          killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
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

      const finalClose = (code: number | null, stderr: string) => {
        if (isCurrent()) {
          this.opening = false;
          this.clearIdleTimer();
        }
        if (this.active === session) this.active = undefined;
        finishDone();
        if (code && code !== 0) {
          const tail = redactRtsp(stderr.trim().split(/\r?\n/).slice(-2).join(' '));
          this.logger?.warn(
            {
              channel: request.channel,
              exitCode: code,
              attempts,
              hadOutput: anyOutput,
              durationMs: Date.now() - openedAt,
              stderrTail: tail,
            },
            'playback ffmpeg exited',
          );
          output.destroy();
        } else {
          output.end();
        }
        if (isCurrent()) this.notifyIdle();
      };

      const onFailure = (error: Error, spawnError = false) => {
        if (stopped) return;
        // Pre-output exit failures retry inside the slot window by default:
        // a timeout-killed open surfaces only as a downstream header error
        // with no timeout wording. Spawn `error` events (ENOENT and
        // friends) and positively classified auth failures fail fast.
        // After output started, or past the deadline, fail honestly below.
        if (
          !spawnError &&
          !anyOutput &&
          Date.now() < deadline &&
          isRecordedOpenRetryable(error.message)
        ) {
          scheduleRetry(error.message);
          return;
        }
        this.logger?.warn(
          {
            channel: request.channel,
            attempts,
            durationMs: Date.now() - openedAt,
            reason: redactRtsp(error.message),
          },
          'playback ffmpeg failed',
        );
        if (isCurrent()) {
          this.opening = false;
          this.clearIdleTimer();
        }
        if (this.active === session) this.active = undefined;
        finishDone();
        output.destroy(error);
        if (isCurrent()) this.notifyIdle();
      };

      const scheduleRetry = (reasonText = '') => {
        if (!retryLogged) {
          retryLogged = true;
          this.logger?.debug(
            {
              channel: request.channel,
              attempts,
              reason: isRecordedSlotBusy(reasonText) ? 'recorded_slot_busy' : 'open_failed',
            },
            'playback slot busy; retrying',
          );
        }
        clearRetry();
        retryTimer = setTimeout(
          () => {
            retryTimer = undefined;
            spawnAttempt();
          },
          Math.min(this.slotRetryMs, Math.max(0, deadline - Date.now())),
        );
        retryTimer.unref?.();
      };

      const spawnAttempt = () => {
        if (stopped) return;
        if (!isCurrent()) {
          finishDone();
          output.destroy();
          return;
        }
        // Never start an attempt past the slot deadline: the window runs
        // from `open()` entry, so predecessor teardown time counts too.
        // Fail the stream cleanly, like a final close after the deadline.
        if (Date.now() >= deadline) {
          this.logger?.warn(
            {
              channel: request.channel,
              attempts,
              durationMs: Date.now() - openedAt,
              reason: 'recorded slot stayed busy',
            },
            'playback ffmpeg failed',
          );
          if (isCurrent()) {
            this.opening = false;
            this.clearIdleTimer();
          }
          if (this.active === session) this.active = undefined;
          clearRetry();
          finishDone();
          output.destroy();
          if (isCurrent()) this.notifyIdle();
          return;
        }
        attempts += 1;
        const child = this.spawnImpl(this.ffmpegPath, ffmpegArguments(source), {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        currentChild = child;
        if (!child.stdout) {
          child.kill();
          currentChild = undefined;
          onFailure(new Error('ffmpeg did not expose stdout'));
          return;
        }
        let stderr = '';

        child.stdout?.on('data', () => {
          if (!anyOutput) {
            this.logger?.info(
              {
                channel: request.channel,
                attempts,
                msToFirstFrame: Date.now() - openedAt,
              },
              'playback media first frame',
            );
          }
          anyOutput = true;
          this.onActivity(openId);
        });
        child.stdout?.pipe(output, { end: false });

        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk: string) => {
          if (!authFailureSeen && isRecordedAuthFailure(chunk)) authFailureSeen = true;
          stderr = `${stderr}${chunk}`.slice(-2_000);
        });
        child.on('error', (error) => onFailure(error, true));
        child.on('close', (code) => {
          if (currentChild === child) currentChild = undefined;
          clearKillTimer();
          if (stopped) {
            finishDone();
            output.destroy();
            return;
          }
          if (
            code &&
            code !== 0 &&
            !anyOutput &&
            !authFailureSeen &&
            Date.now() < deadline &&
            isRecordedOpenRetryable(stderr)
          ) {
            scheduleRetry(stderr);
            return;
          }
          finalClose(code, stderr);
        });
      };

      this.active = session;
      spawnAttempt();
      this.logger?.debug(
        { channel: request.channel, start: request.start },
        'playback media opening',
      );
      return { stream: output, stop };
    } catch (error) {
      // Only this open's own session may be stopped here: a successor that
      // already took over keeps its active session and opening state.
      if (sessionRef && this.active === sessionRef) sessionRef.stop();
      if (isCurrent()) this.opening = false;
      throw error;
    }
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
    if (this.lastActivityAt !== 0 && now - this.lastActivityAt >= PLAYBACK_IDLE_MS) {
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
   * the recorded slot. Fires when a session stops; the idle path only
   * re-checks (an open-but-paused session still holds the slot, so the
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
   * exit. Used by `DELETE /api/playback/:stream` and by API shutdown,
   * where the process must not exit while a child still holds the slot.
   */
  async stopActive(): Promise<void> {
    const session = this.active;
    if (session) {
      await this.terminate(session);
      return;
    }
    // No session yet, but an open may be in flight: invalidate its token so
    // its pending spawn attempt aborts instead of opening after the stop.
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

/**
 * The output flags produce a fragmented MP4 whose `moov` is first, which is
 * what `MediaSource` expects. TCP transport is the reliable choice on this
 * firmware.
 */
export function ffmpegArguments(source: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-rtsp_transport',
    'tcp',
    '-timeout',
    '30000000',
    '-i',
    source,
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
}
