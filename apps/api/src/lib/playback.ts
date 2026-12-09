import type { AppConfig } from '../config.js';
import { deviceTime } from '../isapi/recordings.js';
import type { Go2RtcClient, Go2RtcLogger } from './go2rtc.js';

export interface PlaybackRequest {
  channel: number;
  start: string;
  end: string;
  /**
   * Start of the recording the seek belongs to. This firmware ignores
   * `starttime` when the search URI carries `name`/`size`, so the media bridge
   * downloads from here and trims `start − segmentStart` before the browser.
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
  /**
   * Same-origin MSE stream that remuxes the ISAPI download when recorded RTSP
   * is rejected. The browser plays this directly; go2rtc registration is kept
   * for firmware that supports RTSP playback.
   */
  mediaPath: string;
}

export interface PlaybackServiceOptions {
  go2rtc: Go2RtcClient;
  config: AppConfig;
  logger?: Go2RtcLogger;
  now?: () => number;
  ttlMs?: number;
  /** Concurrent playback sessions. The product has one playback surface. */
  maxTiles?: number;
}

export class PlaybackError extends Error {
  constructor(
    readonly code: 'invalid_request' | 'forbidden_source' | 'register_failed' | 'capacity_reached',
    message: string,
  ) {
    super(message);
    this.name = 'PlaybackError';
  }
}

/**
 * Registers short-lived go2rtc sources for recorded playback. Source URLs carry
 * NVR credentials and only ever exist inside go2rtc's configuration; they are
 * never returned by the API or written to logs.
 */
export class PlaybackService {
  private readonly go2rtc: Go2RtcClient;
  private readonly config: AppConfig;
  private readonly logger: Go2RtcLogger | undefined;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxTiles: number;
  private readonly sessions = new Map<string, PlaybackSession>();
  /** The validated source request behind each session, for the media route. */
  private readonly requests = new Map<string, PlaybackRequest>();

  constructor(options: PlaybackServiceOptions) {
    this.go2rtc = options.go2rtc;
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

    const source = playbackSourceFor(this.config, {
      ...request,
      ...(segmentStart ? { segmentStart } : {}),
    });
    const stream = `pb_${request.channel}_${Math.floor(startMs / 1_000)}`;

    await this.removeStale(request.channel, stream);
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
    try {
      await this.go2rtc.registerStream(stream, source);
    } catch (error) {
      throw new PlaybackError(
        'register_failed',
        error instanceof Error ? error.message : 'go2rtc registration failed',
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
    this.logger?.debug({ stream, channel: request.channel }, 'playback source registered');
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
    try {
      await this.go2rtc.deleteStream(stream);
    } catch {
      // A missing source is already stopped; do not turn teardown into an error.
    }
    this.logger?.debug({ stream }, 'playback source removed');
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

  private async removeStale(channel: number, keep: string): Promise<void> {
    const cutoff = this.now() - this.ttlMs;
    const existing = await this.go2rtc.listStreams().catch(() => ({}));
    const pattern = new RegExp(`^pb_${channel}_\\d+$`);

    for (const name of Object.keys(existing)) {
      if (!pattern.test(name) || name === keep) continue;
      const session = this.sessions.get(name);
      // Drop our own old source even when it is still inside its TTL: this
      // firmware supports one playback session per channel.
      this.sessions.delete(name);
      this.requests.delete(name);
      await this.go2rtc.deleteStream(name).catch(() => undefined);
      if (session && Date.parse(session.createdAt) < cutoff) {
        this.logger?.debug({ stream: name }, 'expired playback source removed');
      }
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
 * Build the credential-bearing RTSP URL used by go2rtc/ffmpeg. If the device
 * supplied a playback URI, reuse its path and query (name/size are required by
 * this firmware) and only replace the time range.
 */
export function playbackSourceFor(config: AppConfig, input: PlaybackSourceInput): string {
  const target = buildPlaybackTarget(config, input);
  const user = encodeURIComponent(config.NVR_USER);
  const pass = encodeURIComponent(config.NVR_PASS);
  return `rtsp://${user}:${pass}@${target.host}:${config.NVR_RTSP_PORT}${target.path}?${target.query.toString()}`;
}

/**
 * The uncredentialed URI the device expects in a `downloadRequest`. It keeps
 * the `name`/`size` query parameters from the search result.
 */
export function devicePlaybackUriFor(config: AppConfig, input: PlaybackSourceInput): string {
  const target = buildPlaybackTarget(config, input);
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
    path = parsed.pathname;
    for (const [key, value] of parsed.searchParams) {
      query.set(key, value);
    }
  }

  // The device ignores `starttime` while `name`/`size` are present, so the
  // download must be requested from the segment start; the media bridge trims
  // to the seek offset. Without `segmentStart` this is the requested start.
  query.set('starttime', deviceTime(Date.parse(input.segmentStart ?? input.start)));
  query.set('endtime', deviceTime(endMs));
  return { host, path, query };
}

/** Remove credentials from URL-shaped text before logging or returning errors. */
export function redactRtsp(value: string): string {
  return value.replace(/rtsp:\/\/[^@/\s]+@/gi, 'rtsp://***@');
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
