import type { AppConfig } from '../config.js';
import { deviceTime } from '../isapi/recordings.js';

/** Minimum `endtime-starttime` window for recorded RTSP requests (see below). */
const MIN_RTSP_WINDOW_MS = 300_000;

export interface PlaybackLogger {
  debug: (fields: object | string, message?: string) => void;
}

export interface PlaybackRequest {
  channel: number;
  start: string;
  end: string;
  /**
   * Start of the recording the seek belongs to. Only the ISAPI download
   * fallback needs it: with `name`/`size` present the device ignores
   * `starttime`, so downloads start at the segment start. RTSP playback
   * seeks to `start` directly and ignores this field.
   */
  segmentStart?: string;
  /** Device playback URI from a search result; credentials are never accepted. */
  playbackUri?: string;
}

export interface PlaybackSession {
  stream: string;
  channel: number;
  start: string;
  end: string;
  createdAt: string;
  /** Same-origin MSE stream that remuxes the recorded RTSP feed. */
  mediaPath: string;
}

export interface PlaybackServiceOptions {
  config: AppConfig;
  logger?: PlaybackLogger;
  now?: () => number;
  ttlMs?: number;
  /** Concurrent playback sessions. The product has one playback surface. */
  maxTiles?: number;
}

export class PlaybackError extends Error {
  constructor(
    readonly code: 'invalid_request' | 'forbidden_source' | 'capacity_reached',
    message: string,
  ) {
    super(message);
    this.name = 'PlaybackError';
  }
}

/**
 * Tracks the short-lived recorded-playback sessions the `/media` bridge serves.
 * The RTSP source is built on demand from config and never leaves the server, so
 * playback does not depend on go2rtc (which only serves live view).
 */
export class PlaybackService {
  private readonly config: AppConfig;
  private readonly logger: PlaybackLogger | undefined;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxTiles: number;
  private readonly sessions = new Map<string, PlaybackSession>();
  /** The validated source request behind each session, for the media route. */
  private readonly requests = new Map<string, PlaybackRequest>();

  constructor(options: PlaybackServiceOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? 60 * 60_000;
    this.maxTiles = options.maxTiles ?? 1;
  }

  async start(request: PlaybackRequest): Promise<PlaybackSession> {
    const startMs = Date.parse(request.start);
    const endMs = Date.parse(request.end);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
      throw new PlaybackError('invalid_request', 'start and end must be a valid interval');
    }
    const segmentStart = segmentStartFor(request.segmentStart, startMs, endMs);
    const stream = `pb_${request.channel}_${Math.floor(startMs / 1_000)}`;

    this.removeStale(request.channel, stream);
    this.pruneExpired();
    // Re-opening the same source (a page reload on the same segment) reuses the
    // deterministic stream name. Replace that session instead of counting it
    // against capacity; otherwise the page can never load again until the TTL.
    if (this.sessions.has(stream)) {
      await this.stop(stream);
    }
    if (this.sessions.size >= this.maxTiles) {
      throw new PlaybackError(
        'capacity_reached',
        'Playback is already open. Stop it before starting another recording.',
      );
    }

    const session: PlaybackSession = {
      stream,
      channel: request.channel,
      start: new Date(startMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      end: new Date(endMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      createdAt: new Date(this.now()).toISOString(),
      mediaPath: `/api/playback/${stream}/media`,
    };
    this.sessions.set(stream, session);
    this.requests.set(stream, {
      channel: request.channel,
      start: session.start,
      end: session.end,
      ...(segmentStart ? { segmentStart } : {}),
      ...(request.playbackUri ? { playbackUri: request.playbackUri } : {}),
    });
    this.logger?.debug({ stream, channel: request.channel }, 'playback session opened');
    return session;
  }

  /** The source request for an active session, or null after a seek/stop. */
  requestFor(stream: string): PlaybackRequest | null {
    return this.requests.get(stream) ?? null;
  }

  async stop(stream: string): Promise<void> {
    if (!isPlaybackStream(stream)) return;
    this.sessions.delete(stream);
    this.requests.delete(stream);
    this.logger?.debug({ stream }, 'playback session removed');
  }

  async stopAll(): Promise<void> {
    for (const stream of [...this.sessions.keys()]) {
      await this.stop(stream);
    }
  }

  private pruneExpired(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [name, session] of [...this.sessions]) {
      if (Date.parse(session.createdAt) < cutoff) {
        void this.stop(name);
      }
    }
  }

  private removeStale(channel: number, keep: string): void {
    const pattern = new RegExp(`^pb_${channel}_\\d+$`);
    for (const name of [...this.sessions.keys()]) {
      if (!pattern.test(name) || name === keep) continue;
      // Drop another session on the same channel even when it is still inside
      // its TTL: this firmware supports one playback session per channel.
      this.sessions.delete(name);
      this.requests.delete(name);
    }
  }
}

export interface PlaybackSourceInput {
  channel: number;
  start: string;
  end: string;
  segmentStart?: string;
  playbackUri?: string;
}

/** Normalize and bound-check a seek's segment start against its recording. */
function segmentStartFor(
  value: string | undefined,
  startMs: number,
  endMs: number,
): string | undefined {
  if (value === undefined) return undefined;
  const segmentStartMs = Date.parse(value);
  if (
    Number.isNaN(segmentStartMs) ||
    segmentStartMs > startMs ||
    segmentStartMs >= endMs ||
    startMs - segmentStartMs > 24 * 60 * 60_000
  ) {
    throw new PlaybackError(
      'invalid_request',
      'segmentStart must be inside the recording and no more than a day before start',
    );
  }
  return new Date(segmentStartMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Build the credential-bearing RTSP URL used by ffmpeg. If the device
 * supplied a playback URI, reuse its path and time range only: the search
 * `name`/`size` parameters must not reach RTSP, where together they make the
 * device answer `401` at `OPTIONS` (verified on the reference firmware).
 */
export function playbackSourceFor(config: AppConfig, input: PlaybackSourceInput): string {
  const target = buildPlaybackTarget(config, input, false);
  const user = encodeURIComponent(config.NVR_USER);
  const pass = encodeURIComponent(config.NVR_PASS);
  return `rtsp://${user}:${pass}@${target.host}:${config.NVR_RTSP_PORT}${target.path}?${target.query.toString()}`;
}

/**
 * The uncredentialed URI the device expects in a `downloadRequest`. It keeps
 * the `name`/`size` query parameters from the search result.
 */
export function devicePlaybackUriFor(config: AppConfig, input: PlaybackSourceInput): string {
  const target = buildPlaybackTarget(config, input, true);
  return `rtsp://${target.host}:${config.NVR_RTSP_PORT}${target.path}?${target.query.toString()}`;
}

/**
 * Accept only a device playback URI for the configured NVR, with no embedded
 * credentials. Used when a client supplies the `playbackUri` of a search result
 * to the export worker.
 */
export function validatePlaybackUri(config: AppConfig, value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new PlaybackError('invalid_request', 'playbackUri is not a valid URL');
  }
  if (
    parsed.protocol !== 'rtsp:' ||
    normalizeHost(parsed.hostname) !== normalizeHost(config.NVR_HOST)
  ) {
    throw new PlaybackError('forbidden_source', 'playbackUri must target the configured NVR');
  }
  if (parsed.username || parsed.password) {
    throw new PlaybackError('invalid_request', 'playbackUri must not contain credentials');
  }
  if (parsed.port && parsed.port !== String(config.NVR_RTSP_PORT)) {
    throw new PlaybackError('forbidden_source', 'playbackUri must use the configured RTSP port');
  }
  const query = parsed.searchParams.toString();
  return `rtsp://${parsed.host}${parsed.pathname}${query ? `?${query}` : ''}`;
}

function buildPlaybackTarget(
  config: AppConfig,
  input: PlaybackSourceInput,
  forDownload: boolean,
): { host: string; path: string; query: URLSearchParams } {
  const startMs = Date.parse(input.start);
  const endMs = Date.parse(input.end);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
    throw new PlaybackError('invalid_request', 'start and end must be a valid interval');
  }

  const host = normalizeHost(config.NVR_HOST);
  let path = `/Streaming/tracks/${input.channel * 100 + 1}/`;
  const query = new URLSearchParams();

  if (input.playbackUri) {
    let parsed: URL;
    try {
      parsed = new URL(input.playbackUri);
    } catch {
      throw new PlaybackError('invalid_request', 'playbackUri is not a valid URL');
    }
    if (parsed.protocol !== 'rtsp:' || normalizeHost(parsed.hostname) !== host) {
      throw new PlaybackError('forbidden_source', 'playbackUri must target the configured NVR');
    }
    if (parsed.username || parsed.password) {
      throw new PlaybackError('invalid_request', 'playbackUri must not contain credentials');
    }
    if (parsed.port && parsed.port !== String(config.NVR_RTSP_PORT)) {
      throw new PlaybackError('forbidden_source', 'playbackUri must use the configured RTSP port');
    }
    path = parsed.pathname;
    for (const [key, value] of parsed.searchParams) {
      // `name`/`size` identify the segment file for downloads. On RTSP they
      // make the device reject the session, so drop them there.
      if (!forDownload && (key === 'name' || key === 'size')) continue;
      query.set(key, value);
    }
  }

  // Downloads ignore `starttime` while `name`/`size` are present, so a
  // download must be requested from the segment start (`segmentStart`).
  // RTSP honours the requested start directly and must never substitute
  // the segment start — a seek would silently restart at the segment head.
  query.set(
    'starttime',
    deviceTime(Date.parse(forDownload ? (input.segmentStart ?? input.start) : input.start)),
  );
  // The device does not answer tiny RTSP ranges: a 5 s window hangs with no
  // packets until the client times out (verified live 2026-12-10, while a
  // 185 s window answered in 4 s). RTSP consumers only read their first
  // frame / first `-t` seconds anyway, and the device stops at the segment
  // end regardless, so enforce a minimum window for RTSP only.
  const rtspEndMs = forDownload ? endMs : Math.max(endMs, startMs + MIN_RTSP_WINDOW_MS);
  query.set('endtime', deviceTime(rtspEndMs));
  return { host, path, query };
}

/** Remove credentials from URL-shaped text before logging or returning errors. */
export function redactRtsp(value: string): string {
  return value.replace(/rtsp:\/\/[^@/\s]+@/gi, 'rtsp://***@');
}

/**
 * The device allows exactly one recorded `/Streaming/tracks` session at a time;
 * a second `DESCRIBE` answers `453 Not Enough Bandwidth` until the first session
 * is gone. Live `/Streaming/Channels` is unaffected. Callers that preempt a
 * recorded consumer must retry through this window instead of failing.
 */
export function isRecordedSlotBusy(message: string): boolean {
  // Narrow on purpose: ffmpeg stderr also carries byte counters and generic
  // HTTP failures, so a bare `453` substring — or a bare generic `4XX`
  // rendering, which covers every 4xx verdict — would misclassify real
  // errors as slot-busy and retry them for the whole slot window. Only the
  // shapes a real slot rejection takes count: the reason phrase, the code
  // next to bandwidth/DESCRIBE wording, or the exact generic rendering
  // ffmpeg 7 gives a `453` (`Server returned 4XX Client Error, but not one
  // of 40{0,1,3,4}`, verified live in the container log 2026-12-10).
  return (
    /not enough bandwidth/i.test(message) ||
    /\b453\b[^\n]{0,40}(bandwidth|describe)/i.test(message) ||
    /server returned 4xx client error, but not one of 40\{0,1,3,4\}/i.test(message)
  );
}

/**
 * Auth-shaped recorded-open failures. Retrying these for the slot window
 * only delays an honest failure: the device rejected the credentials or
 * the stream itself, and that does not change while the slot clears.
 *
 * A bare `\b401\b` anywhere is not enough: ffmpeg stderr echoes the RTSP
 * URL (query values such as a standalone `size=401` parameter carry digit
 * sequences that are not HTTP statuses) and prints exception lists like
 * `but not one of 401, 403, 404`. Strip RTSP URLs first, then require
 * auth wording or a `401` in an HTTP-status context.
 */
export function isRecordedAuthFailure(message: string): boolean {
  const text = message.replace(/rtsp:\/\/[^\s'"]+/gi, 'rtsp://');
  return (
    /unauthorized|authorization failed|not authorized|authentication failed/i.test(text) ||
    /server returned\s+401\b/i.test(text) ||
    /\b401\s+unauthorized\b/i.test(text) ||
    /\brtsp\s+401\b/i.test(text) ||
    /\b(?:describe|options|setup|play|method|status(?:\s+code)?|http(?:\/1\.[01])?)\b[^\n]{0,40}\b401\b/i.test(
      text,
    )
  );
}

/** RTSP connect/hang shapes a zombie-held slot produces before first frame. */
export function isRecordedOpenHang(message: string): boolean {
  return /rtsp timeout|\btimeout\b|timed out|connection refused|connection reset|ECONNREFUSED|ETIMEDOUT|ECONNRESET/i.test(
    message,
  );
}

/**
 * Whether a pre-output recorded-open failure should be retried inside the
 * slot window. Default is retry: a timeout-killed open often surfaces only
 * as a downstream header error (`dimensions not set` / `Could not write
 * header ... Invalid argument`, exit 234) with no timeout wording left in
 * the retained stderr, and the device demonstrably answers a later attempt
 * (verified live). Fail fast only on a positively classified auth failure.
 * Callers must gate on pre-output state and the slot deadline, and spawn
 * `error` events (ENOENT and friends) never reach this helper: the caller
 * fails them immediately without a message-shape guess.
 */
export function isRecordedOpenRetryable(message: string): boolean {
  if (isRecordedSlotBusy(message)) return true;
  if (isRecordedAuthFailure(message)) return false;
  return true;
}

export function isPlaybackStream(name: string): boolean {
  return /^pb_\d+_\d+$/.test(name);
}

function normalizeHost(value: string): string {
  return value
    .replace(/^rtsp:\/\//i, '')
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
}
