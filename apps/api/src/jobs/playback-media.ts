import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { AppConfig } from '../config.js';
import { playbackSourceFor, redactRtsp, type PlaybackSourceInput } from '../lib/playback.js';

/**
 * Playback counts as idle once the bridge has not delivered a frame for this
 * long. A paused player keeps its HTTP response open, so wall-clock liveness
 * alone cannot tell a watching user from an abandoned one.
 */
const PLAYBACK_IDLE_MS = 1_500;

export interface PlaybackMediaOpenResult {
  /** Fragmented MP4 suitable for `MediaSource`. */
  stream: Readable;
  /** Kill ffmpeg and release the single session slot. */
  stop: () => void;
}

export interface PlaybackMediaLogger {
  warn: (fields: object | string, message?: string) => void;
  debug: (fields: object | string, message?: string) => void;
}

export interface PlaybackMediaServiceOptions {
  config: AppConfig;
  ffmpegPath: string;
  logger?: PlaybackMediaLogger;
  /** Called before a new recorded stream opens; awaited so its ffmpeg exits first. */
  beforeOpen?: () => void | Promise<void>;
  /** Called when a session stops or goes idle, so a paused preview can resume. */
  onIdle?: () => void;
  /** Test seam; defaults to `child_process.spawn`. */
  spawnImpl?: typeof spawn;
}

/**
 * Remuxes the recorded RTSP stream into a fragmented MP4 for the browser's
 * MSE player. RTSP seeks to the requested `starttime` on the device, so no
 * segment download or offset trimming is needed.
 *
 * One session is allowed at a time: the device permits a single recorded
 * stream, and the browser only plays one recording per tab, so a second
 * request cancels the first instead of stacking device load.
 */
export class PlaybackMediaService {
  private readonly config: AppConfig;
  private readonly ffmpegPath: string;
  private readonly logger: PlaybackMediaServiceOptions['logger'];
  private readonly beforeOpen: (() => void) | undefined;
  private readonly onIdle: (() => void) | undefined;
  private readonly spawnImpl: typeof spawn;
  private active: { stop: () => void } | undefined;
  private opening = false;
  /** Last time the bridge delivered output; an idle session must not block previews. */
  private lastActivityAt = 0;
  /** Fires once a session stops delivering frames so a queued preview can start. */
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private shutdown = false;

  constructor(options: PlaybackMediaServiceOptions) {
    this.config = options.config;
    this.ffmpegPath = options.ffmpegPath;
    this.logger = options.logger;
    this.beforeOpen = options.beforeOpen;
    this.onIdle = options.onIdle;
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  /** Whether a playback stream is open or about to open right now. */
  isActive(): boolean {
    return this.active !== undefined || this.opening;
  }

  /**
   * True from the moment a session starts opening until it is either
   * delivering frames or gone. The scheduler must treat this as busy so a
   * preview pass never races the player for the single recorded slot.
   */
  isBusy(): boolean {
    return this.opening || this.isStreaming();
  }

  /**
   * Whether playback is actively delivering frames. A player left open but
   * paused keeps its recorded session registered, and the NVR can still hold
   * it; only a session streaming right now should keep the preview indexer
   * off the device.
   */
  isStreaming(): boolean {
    return this.active !== undefined && Date.now() - this.lastActivityAt < PLAYBACK_IDLE_MS;
  }

  async open(request: PlaybackSourceInput): Promise<PlaybackMediaOpenResult> {
    if (this.shutdown) {
      throw new Error('playback media is shutting down');
    }

    // Free the recorded slot before opening playback: a preview pass would
    // otherwise sit in front of the very seek the user wants.
    try {
      await this.beforeOpen?.();
    } catch (error) {
      this.logger?.warn(`playback beforeOpen failed: ${redactRtsp(String(error))}`);
    }

    // Stop the previous session before touching the device so the NVR never
    // sees two recorded streams from this bridge.
    this.active?.stop();

    const source = playbackSourceFor(this.config, {
      channel: request.channel,
      start: request.start,
      end: request.end,
      ...(request.playbackUri ? { playbackUri: request.playbackUri } : {}),
    });
    this.opening = true;
    this.lastActivityAt = 0;

    const child = this.spawnImpl(this.ffmpegPath, ffmpegArguments(source), {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stream = child.stdout;
    if (!stream) {
      this.opening = false;
      child.kill();
      throw new Error('ffmpeg did not expose stdout');
    }

    let stopped = false;
    let stderr = '';
    const stop = () => {
      if (stopped) return;
      stopped = true;
      this.clearIdleTimer();
      child.kill();
      this.opening = false;
      if (this.active === session) this.active = undefined;
      this.notifyIdle();
    };
    const session: { stop: () => void } = { stop };

    // Track real delivery so the indexer can use the device while the player
    // is paused, and cancel a preview pass the moment playback resumes so a
    // seek is never queued behind it.
    stream.on('data', () => {
      this.opening = false;
      const now = Date.now();
      if (this.lastActivityAt !== 0 && now - this.lastActivityAt >= PLAYBACK_IDLE_MS) {
        try {
          this.beforeOpen?.();
        } catch (error) {
          this.logger?.warn(`playback resume hook failed: ${redactRtsp(String(error))}`);
        }
      }
      this.lastActivityAt = now;
      this.scheduleIdle();
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-2_000);
    });
    child.on('error', (error) => {
      if (stopped) return;
      this.logger?.warn(`playback ffmpeg failed: ${redactRtsp(error.message)}`);
      stop();
      stream.destroy(error);
    });
    child.on('close', (code) => {
      if (!stopped) {
        stopped = true;
        this.clearIdleTimer();
        this.opening = false;
        if (this.active === session) this.active = undefined;
        this.notifyIdle();
        if (code && code !== 0) {
          const tail = redactRtsp(stderr.trim().split(/\r?\n/).slice(-2).join(' '));
          this.logger?.warn(`playback ffmpeg exited ${code}: ${tail}`);
          stream.destroy();
        }
      }
    });

    this.active = session;
    this.logger?.debug(`playback media opened for channel ${request.channel}`);
    return { stream, stop };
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
   * the recorded slot. This fires when a session stops (`ended`) or when an
   * open session goes idle; another session still opening or streaming
   * keeps the device.
   */
  private notifyIdle(ended = true): void {
    if (this.opening) return;
    if (ended && this.active !== undefined) return;
    if (this.isStreaming()) return;
    try {
      this.onIdle?.();
    } catch (error) {
      this.logger?.warn(`playback idle hook failed: ${redactRtsp(String(error))}`);
    }
  }

  /** Stop the active session on API shutdown. */
  cancelAll(): void {
    this.shutdown = true;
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
  isActive?(): boolean;
  /** True while opening or streaming; blocks the preview scheduler. */
  isBusy?(): boolean;
  /** True only while the bridge is actually delivering frames. */
  isStreaming?(): boolean;
}
