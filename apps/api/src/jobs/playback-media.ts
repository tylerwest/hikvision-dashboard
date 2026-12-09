import { spawn } from 'node:child_process';
import { PassThrough, type Readable } from 'node:stream';
import type { AppConfig } from '../config.js';
import { ENDPOINTS } from '../isapi/endpoints.js';
import { devicePlaybackUriFor, redactRtsp, type PlaybackSourceInput } from '../lib/playback.js';
import { segmentDownloadBody, type SegmentDownloadClient } from './download.js';
import type { ThumbnailSegment } from './thumbnail-index.js';

/**
 * Playback counts as idle once it has not downloaded a byte for this long. A
 * paused player keeps its HTTP response open, so wall-clock liveness alone
 * cannot tell a watching user from an abandoned one.
 */
const PLAYBACK_IDLE_MS = 1_500;

export interface PlaybackMediaOpenResult {
  /** Fragmented MP4 suitable for `MediaSource`. */
  stream: Readable;
  /** Kill ffmpeg, cancel the download, and release the single session slot. */
  stop: () => void;
}

export interface PlaybackMediaLogger {
  warn: (fields: object | string, message?: string) => void;
  debug: (fields: object | string, message?: string) => void;
}

export interface PlaybackMediaServiceOptions {
  config: AppConfig;
  client: SegmentDownloadClient;
  ffmpegPath: string;
  logger?: PlaybackMediaLogger;
  /** Called before a new device download opens (stops a preview pass). */
  beforeOpen?: () => void;
  /** Called when a session stops or goes idle, so a queued preview can start. */
  onIdle?: () => void;
  /** Test seam; defaults to `child_process.spawn`. */
  spawnImpl?: typeof spawn;
}

/**
 * Turns the IMKH response from `ContentMgmt/download` into a fragmented MP4
 * stream. This is the playback path for firmware whose recorded-playback RTSP
 * rejects Digest: the same download that exports already use is remuxed in
 * flight and fed to the browser's MSE player.
 *
 * One session is allowed at a time. The NVR is sensitive to concurrent
 * downloads and the browser only plays one recording per tab, so a second
 * request cancels the first instead of stacking device load.
 */
export class PlaybackMediaService {
  private readonly config: AppConfig;
  private readonly client: SegmentDownloadClient;
  private readonly ffmpegPath: string;
  private readonly logger: PlaybackMediaServiceOptions['logger'];
  private readonly beforeOpen: (() => void) | undefined;
  private readonly onIdle: (() => void) | undefined;
  private readonly spawnImpl: typeof spawn;
  private active: { stop: () => void } | undefined;
  private opening = false;
  /** Last time playback downloaded a byte; an idle session must not block previews. */
  private lastActivityAt = 0;
  /** Fires once a session stops sending bytes so a queued preview can start. */
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private thumbnailSink: ((stream: Readable, segment: ThumbnailSegment) => void) | undefined;
  private shutdown = false;

  constructor(options: PlaybackMediaServiceOptions) {
    this.config = options.config;
    this.client = options.client;
    this.ffmpegPath = options.ffmpegPath;
    this.logger = options.logger;
    this.beforeOpen = options.beforeOpen;
    this.onIdle = options.onIdle;
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  /**
   * Receive a copy of every byte an active playback session downloads. The
   * thumbnail indexer uses it so previews cost no extra device connection; the
   * NVR serializes downloads and a second one would starve the player.
   */
  setThumbnailSink(sink: (stream: Readable, segment: ThumbnailSegment) => void): void {
    this.thumbnailSink = sink;
  }

  /** Whether a playback download is open or about to open right now. */
  isActive(): boolean {
    return this.active !== undefined || this.opening;
  }

  /**
   * Whether playback is actively pulling bytes. A player left open but paused
   * keeps its download registered, and the NVR can still hold it; only a
   * session that is streaming right now should keep the preview indexer off the
   * device.
   */
  isStreaming(): boolean {
    return this.active !== undefined && Date.now() - this.lastActivityAt < PLAYBACK_IDLE_MS;
  }

  async open(request: PlaybackSourceInput): Promise<PlaybackMediaOpenResult> {
    if (this.shutdown) {
      throw new Error('playback media is shutting down');
    }

    // Free the device before opening the player's download: a preview index
    // pass would otherwise serialize in front of the very seek the user wants.
    try {
      this.beforeOpen?.();
    } catch (error) {
      this.logger?.warn(`playback beforeOpen failed: ${redactRtsp(String(error))}`);
    }

    // Stop the previous session before touching the device so the NVR never
    // sees two open download requests.
    this.active?.stop();

    const playbackUri = devicePlaybackUriFor(this.config, request);
    this.opening = true;
    this.lastActivityAt = 0;
    let response: Awaited<ReturnType<SegmentDownloadClient['postBinary']>>;
    try {
      response = await this.client.postBinary(
        ENDPOINTS.recordDownload,
        segmentDownloadBody(playbackUri),
      );
    } finally {
      // The preview indexer must stay off the device from here until the
      // session is registered below, so it cannot slip a pass into the gap.
      this.opening = false;
    }

    const child = this.spawnImpl(this.ffmpegPath, ffmpegArguments(seekOffsetSeconds(request)), {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stream = child.stdout;
    if (!stream) {
      response.stream.destroy();
      child.kill();
      throw new Error('ffmpeg did not expose stdout');
    }

    // Tee the download so the indexer sees the same bytes. A failure in the
    // indexer must never take playback down with it.
    let input: Readable = response.stream;
    if (this.thumbnailSink) {
      const tee = new PassThrough();
      response.stream.pipe(tee);
      input = tee;
      try {
        this.thumbnailSink(tee, {
          channel: request.channel,
          segmentStart: request.segmentStart ?? request.start,
          segmentEnd: request.end,
          ...(request.playbackUri ? { playbackUri: request.playbackUri } : {}),
        });
      } catch (error) {
        this.logger?.warn(`thumbnail tee failed: ${redactRtsp(String(error))}`);
      }
    }

    let stopped = false;
    let stderr = '';
    const stop = () => {
      if (stopped) return;
      stopped = true;
      this.clearIdleTimer();
      response.stream.destroy();
      input.destroy();
      child.stdin?.destroy();
      child.kill();
      if (this.active === session) this.active = undefined;
      this.notifyIdle();
    };
    const session: { stop: () => void } = { stop };

    // Track real activity so the indexer can use the device while the player is
    // paused, and cancel a preview pass the moment playback resumes so a seek is
    // never queued behind it. Attach after the pipes are wired: both the pipe
    // and this listener receive every chunk, and no buffered byte is skipped.
    input.on('data', () => {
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

    input.pipe(child.stdin!);
    response.stream.on('error', (error) => {
      this.logger?.warn(`playback download failed: ${redactRtsp(error.message)}`);
      stop();
      stream.destroy(error);
    });
    // ffmpeg exits as soon as the client disconnects; writing after that is a
    // normal EPIPE, not a playback failure.
    child.stdin?.on('error', () => undefined);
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
   * Let the preview indexer start a request it queued while playback owned the
   * device. This fires when a session stops (`ended`) or when an open session
   * goes idle; another session still opening or streaming keeps the device.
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
 * `-f mpeg` is required because the IMKH body arrives on stdin and ffmpeg
 * cannot probe a pipe reliably. The output flags produce a fragmented MP4 whose
 * `moov` is first, which is what `MediaSource` expects.
 *
 * The device download always starts at the segment start, so a seek is applied
 * as an output-side `-ss`: ffmpeg demuxes and discards packets before the
 * requested offset while copying. Input-side seek fails on the non-seekable
 * pipe. A zero offset keeps the existing arguments.
 */
export function ffmpegArguments(offsetSeconds = 0): string[] {
  const args = ['-hide_banner', '-loglevel', 'error', '-f', 'mpeg', '-i', 'pipe:0'];
  if (offsetSeconds > 0) {
    args.push('-ss', String(Number(offsetSeconds.toFixed(3))));
  }
  args.push(
    '-c',
    'copy',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    '-f',
    'mp4',
    'pipe:1',
  );
  return args;
}

/** Seconds between the segment start and the requested seek position. */
function seekOffsetSeconds(request: PlaybackSourceInput): number {
  const start = Date.parse(request.start);
  const segmentStart = Date.parse(request.segmentStart ?? request.start);
  if (!Number.isFinite(start) || !Number.isFinite(segmentStart)) return 0;
  return Math.max(0, (start - segmentStart) / 1_000);
}

/** Narrow type used by routes/tests; keeps the child-process detail private. */
export interface PlaybackMedia {
  open(request: PlaybackSourceInput): Promise<PlaybackMediaOpenResult>;
  cancelAll(): void;
  /** Optional so tests and alternate implementations can omit the tee. */
  setThumbnailSink?(sink: (stream: Readable, segment: ThumbnailSegment) => void): void;
  isActive?(): boolean;
  /** True only while the download is actually delivering bytes. */
  isStreaming?(): boolean;
}
