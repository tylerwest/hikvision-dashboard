import type { AppConfig } from '../config.js';

export interface Go2RtcLogger {
  debug: (fields: object, message?: string) => void;
  info: (fields: object, message?: string) => void;
  warn: (fields: object, message?: string) => void;
}

export interface Go2RtcStreamInfo {
  producers?: unknown[];
  consumers?: unknown[];
}

/** Counts only. Producer entries carry credential-bearing source URLs. */
export interface Go2RtcStreamSummary {
  name: string;
  producers: number;
  consumers: number;
}

export function summarizeStreams(streams: Record<string, Go2RtcStreamInfo>): Go2RtcStreamSummary[] {
  return Object.entries(streams)
    .map(([name, info]) => ({
      name,
      producers: Array.isArray(info?.producers) ? info.producers.length : 0,
      consumers: Array.isArray(info?.consumers) ? info.consumers.length : 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface Go2RtcSyncResult {
  added: string[];
  removed: string[];
  existing: string[];
}

export interface Go2RtcSyncOptions {
  /** Only names matching this pattern may be removed as stale. */
  managedPattern?: RegExp;
}

export interface Go2RtcClientOptions {
  url: string;
  fetchImpl?: typeof fetch;
  logger?: Go2RtcLogger;
  timeoutMs?: number;
}

/**
 * Small go2rtc API client. It deliberately does not log source URLs because
 * they contain NVR credentials. Only stream names and status codes are logged.
 */
export class Go2RtcClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Go2RtcLogger | undefined;
  private readonly timeoutMs: number;

  constructor(options: Go2RtcClientOptions) {
    this.baseUrl = options.url.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logger = options.logger;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  /**
   * Cheap reachability probe for the shell. A 404 still means go2rtc is up:
   * older builds answer an empty stream list that way.
   */
  async isReachable(timeoutMs = 1_500): Promise<boolean> {
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/streams`, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      });
      return response.ok || response.status === 404;
    } catch {
      return false;
    }
  }

  /** Reachability plus per-stream counts, for the health document. */
  async probeStreams(
    timeoutMs?: number,
  ): Promise<{ reachable: boolean; streams?: Go2RtcStreamSummary[] }> {
    try {
      const streams = await this.listStreams(timeoutMs);
      return { reachable: true, streams: summarizeStreams(streams) };
    } catch {
      return { reachable: false };
    }
  }

  async listStreams(timeoutMs?: number): Promise<Record<string, Go2RtcStreamInfo>> {
    const response = await this.request('/api/streams', 'GET', timeoutMs);
    if (response.status === 404) {
      // Older go2rtc builds answer an empty stream list with 404.
      return {};
    }
    if (!response.ok) {
      throw new Go2RtcError('list_streams', response.status);
    }
    const payload: unknown = await response.json().catch(() => ({}));
    return isRecord(payload) ? (payload as Record<string, Go2RtcStreamInfo>) : {};
  }

  async registerStream(name: string, source: string): Promise<void> {
    const query = new URLSearchParams({ name, src: source });
    const response = await this.request(`/api/streams?${query.toString()}`, 'PUT');
    if (!response.ok) {
      throw new Go2RtcError('register_stream', response.status, name);
    }
    this.logger?.debug({ stream: name }, 'go2rtc stream registered');
  }

  async deleteStream(name: string): Promise<void> {
    const query = new URLSearchParams({ src: name });
    const response = await this.request(`/api/streams?${query.toString()}`, 'DELETE');
    if (!response.ok && response.status !== 404) {
      throw new Go2RtcError('delete_stream', response.status, name);
    }
    this.logger?.debug({ stream: name }, 'go2rtc stream removed');
  }

  /**
   * Drop and re-register managed sources so go2rtc opens fresh connections.
   *
   * go2rtc can hold a producer socket open across an NVR reboot: the consumer
   * stays attached to a producer that will never receive another packet, so
   * every viewer shows a frozen frame and no error. Removing the source closes
   * that producer; the caller then syncs it back.
   */
  async restartStreams(
    desired: Record<string, string>,
    options: Go2RtcSyncOptions = {},
  ): Promise<Go2RtcSyncResult> {
    const managedPattern = options.managedPattern ?? /^ch\d+_(main|sub)$/;
    const existing = await this.listStreams();
    const added: string[] = [];
    const removed: string[] = [];

    // Only cycle the names the device reports right now. A channel that is
    // still waking up after the reboot is left registered: pruning here would
    // blank it until the next full sync.
    for (const [name, source] of Object.entries(desired)) {
      if (!managedPattern.test(name)) continue;
      if (name in existing) {
        await this.deleteStream(name);
        removed.push(name);
      }
      await this.registerStream(name, source);
      added.push(name);
    }

    return { added, removed, existing: Object.keys(existing) };
  }

  /**
   * Add missing streams and remove only stale names that match the managed
   * pattern. Other go2rtc streams (future playback sources, user-defined
   * cameras) are left untouched.
   */
  async syncStreams(
    desired: Record<string, string>,
    options: Go2RtcSyncOptions = {},
  ): Promise<Go2RtcSyncResult> {
    const managedPattern = options.managedPattern ?? /^ch\d+_(main|sub)$/;
    const existing = await this.listStreams();
    const desiredNames = new Set(Object.keys(desired));

    const added: string[] = [];
    for (const [name, source] of Object.entries(desired)) {
      if (name in existing) continue;
      await this.registerStream(name, source);
      added.push(name);
    }

    // An empty desired set means the channel list was empty or the device was
    // unreachable at startup, not that every camera disappeared. Removing the
    // managed streams here would blank live view until the next successful
    // sync, so keep them; the following non-empty sync prunes genuinely gone
    // channels.
    const removed: string[] = [];
    if (desiredNames.size > 0) {
      for (const name of Object.keys(existing)) {
        if (desiredNames.has(name) || !managedPattern.test(name)) continue;
        await this.deleteStream(name);
        removed.push(name);
      }
    }

    const result = { added, removed, existing: Object.keys(existing) };
    if (added.length > 0 || removed.length > 0) {
      this.logger?.info({ added, removed }, 'go2rtc streams synchronised');
    }
    return result;
  }

  private request(
    path: string,
    method: 'GET' | 'PUT' | 'DELETE' = 'GET',
    timeoutMs?: number,
  ): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      signal: AbortSignal.timeout(timeoutMs ?? this.timeoutMs),
    });
  }
}

export class Go2RtcError extends Error {
  constructor(
    readonly operation: 'list_streams' | 'register_stream' | 'delete_stream',
    readonly status: number,
    readonly stream?: string,
  ) {
    super(
      stream
        ? `go2rtc ${operation} failed for ${stream} (HTTP ${status})`
        : `go2rtc ${operation} failed (HTTP ${status})`,
    );
    this.name = 'Go2RtcError';
  }
}

export function rtspUrl(config: AppConfig, streamId: number): string {
  const host = config.NVR_HOST.replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
  const user = encodeURIComponent(config.NVR_USER);
  const pass = encodeURIComponent(config.NVR_PASS);
  return `rtsp://${user}:${pass}@${host}:${config.NVR_RTSP_PORT}/Streaming/Channels/${streamId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
