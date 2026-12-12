import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import {
  Agent,
  fetch as undiciFetch,
  type Dispatcher,
  type RequestInit,
  type Response,
} from 'undici';
import { buildDigestAuthorization, parseDigestChallenge } from './digest.js';

/** Text XML request body. */
type IsapiBody = string | undefined;
import {
  IsapiAuthError,
  IsapiDeviceError,
  IsapiHttpError,
  IsapiLockedError,
  IsapiNetworkError,
  IsapiParseError,
  IsapiTimeoutError,
} from './errors.js';
import { NonceCache } from './nonce-cache.js';
import { child, findByLocalName, numberValue, parseXml, textValue } from './xml.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Minimal logger shape shared by pino and Fastify's request logger. */
export interface ClientLogger {
  debug: (fields: object, message?: string) => void;
  info?: (fields: object, message?: string) => void;
  warn?: (fields: object, message?: string) => void;
}

export interface RequestOptions {
  /** Milliseconds. `null` disables the timeout (binary streams). */
  timeoutMs?: number | null;
  /** Caller cancellation, combined with the timeout signal when both apply. */
  signal?: AbortSignal;
}

export interface IsapiClientOptions {
  host: string;
  port?: number;
  user: string;
  pass: string;
  logger?: ClientLogger;
  fetchImpl?: FetchLike;
  /** Overrides the default single-connection dispatcher (tests, alternate hosts). */
  dispatcher?: Dispatcher;
  nonceCache?: NonceCache;
  /** Injectable clock for the temporary-lock gate. */
  now?: () => number;
  statusTimeoutMs?: number;
  writeTimeoutMs?: number;
  /** Requests slower than this log at `warn` instead of `debug`. */
  slowRequestMs?: number;
}

export interface BinaryResponse {
  stream: Readable;
  contentType: string;
  contentLength?: number;
}

type Method = 'GET' | 'PUT' | 'POST';

interface CachedAuthorization {
  challenge: Parameters<typeof buildDigestAuthorization>[0];
  nc: number;
}

export class IsapiClient {
  private readonly baseUrl: string;
  private readonly user: string;
  private readonly pass: string;
  private readonly logger: ClientLogger | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly dispatcher: Dispatcher | undefined;
  private readonly nonceCache: NonceCache;
  private readonly now: () => number;
  private lockedUntil = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly statusTimeoutMs: number;
  private readonly writeTimeoutMs: number;
  private readonly slowRequestMs: number;
  private queueDepth = 0;

  constructor(options: IsapiClientOptions) {
    const host = options.host
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .replace(/:\d+$/, '');
    const port = options.port ?? 80;
    this.baseUrl = `http://${host}${port === 80 ? '' : `:${port}`}`;
    this.user = options.user;
    this.pass = options.pass;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? undiciFetch;
    // Hikvision binds a Digest nonce to the TCP connection that received it.
    // A single keep-alive connection keeps negotiated nonces valid even when
    // health, channels, and snapshot requests overlap.
    this.dispatcher = options.dispatcher ?? (options.fetchImpl ? undefined : sharedDispatcher());
    this.nonceCache = options.nonceCache ?? new NonceCache();
    this.now = options.now ?? Date.now;
    this.statusTimeoutMs = options.statusTimeoutMs ?? 5_000;
    this.writeTimeoutMs = options.writeTimeoutMs ?? 15_000;
    this.slowRequestMs = options.slowRequestMs ?? 2_000;
  }

  async get<T>(path: string, options: RequestOptions = {}): Promise<T> {
    return this.requestText<T>('GET', path, undefined, {
      timeoutMs: options.timeoutMs === undefined ? this.statusTimeoutMs : options.timeoutMs,
      signal: options.signal,
    });
  }

  async put<T>(path: string, body: string, options: RequestOptions = {}): Promise<T> {
    return this.requestText<T>('PUT', path, body, {
      timeoutMs: options.timeoutMs === undefined ? this.writeTimeoutMs : options.timeoutMs,
      signal: options.signal,
    });
  }

  async post<T>(path: string, body: string, options: RequestOptions = {}): Promise<T> {
    return this.requestText<T>('POST', path, body, {
      timeoutMs: options.timeoutMs === undefined ? this.writeTimeoutMs : options.timeoutMs,
      signal: options.signal,
    });
  }

  async getBinary(path: string, signal?: AbortSignal): Promise<BinaryResponse> {
    return this.binary('GET', path, undefined, signal);
  }

  /**
   * POST that returns a large body, used by `ContentMgmt/download`. The body is
   * a small XML request; the response can be hundreds of megabytes, so it is
   * streamed and the timeout is disabled.
   */
  async postBinary(path: string, body: string, signal?: AbortSignal): Promise<BinaryResponse> {
    return this.binary('POST', path, body, signal);
  }

  private async binary(
    method: 'GET' | 'POST',
    path: string,
    body: IsapiBody,
    signal?: AbortSignal,
  ): Promise<BinaryResponse> {
    const response = await this.authorizedRequest(method, path, body, null, signal);
    if (!response.ok) {
      const text = await response.text();
      throw this.errorFromResponse(response.status, path, text);
    }
    if (!response.body) {
      throw new IsapiParseError(path);
    }
    const length = Number(response.headers.get('content-length'));
    return {
      stream: Readable.fromWeb(response.body as unknown as NodeReadableStream),
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      ...(Number.isFinite(length) && length > 0 ? { contentLength: length } : {}),
    };
  }

  private async requestText<T>(
    method: Method,
    path: string,
    body: IsapiBody,
    options: { timeoutMs: number | null; signal?: AbortSignal },
  ): Promise<T> {
    const response = await this.authorizedRequest(
      method,
      path,
      body,
      options.timeoutMs,
      options.signal,
    );
    const text = await response.text();

    if (!response.ok) {
      throw this.errorFromResponse(response.status, path, text);
    }

    if (text.trim() === '') {
      return {} as T;
    }

    const parsed = parseXml(text, path);
    this.assertSuccess(parsed, path);
    return parsed as T;
  }

  /**
   * Send a request, negotiate Digest on 401, and retry exactly once. Requests
   * are serialized through one connection because the device binds a nonce to
   * the connection that received it, and so a detected account lock stops the
   * requests already queued behind the failing one.
   */
  private authorizedRequest(
    method: Method,
    path: string,
    body: IsapiBody,
    timeoutMs: number | null,
    signal?: AbortSignal,
  ): Promise<Response> {
    const queuedAt = Date.now();
    const depth = ++this.queueDepth;
    let started = false;
    const run = () => {
      // No await between this flag and the fetch invocation inside
      // `authorizedRequestOnce`, so an abort after `started` is in flight.
      started = true;
      return this.authorizedRequestOnce(method, path, body, timeoutMs, queuedAt, depth, signal);
    };
    const next = this.queue.then(run, run).finally(() => {
      this.queueDepth -= 1;
    });
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    if (!signal) return next;
    // Reject promptly when the caller aborts while this request is still
    // queued behind its predecessor. The underlying run still settles the
    // queue chain (and decrements the depth once, above); when it finally
    // starts it sees the aborted signal in `authorizedRequestOnce` and
    // skips dispatch entirely.
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(abortTimeoutError(path, timeoutMs, started));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      void next.then(cleanup, cleanup);
    });
    return Promise.race([next, aborted]);
  }

  private async authorizedRequestOnce(
    method: Method,
    path: string,
    body: IsapiBody,
    timeoutMs: number | null,
    queuedAt: number,
    queueDepth: number,
    signal?: AbortSignal,
  ): Promise<Response> {
    // Aborted while queued (or before starting): never dispatch.
    if (signal?.aborted) throw abortTimeoutError(path, timeoutMs, false);
    if (this.lockedUntil !== 0 && this.lockedUntil <= this.now()) {
      this.lockedUntil = 0;
      this.logger?.info?.({ path }, 'device lock cleared');
    }
    if (this.lockedUntil > this.now()) {
      throw new IsapiLockedError(Math.ceil((this.lockedUntil - this.now()) / 1_000));
    }

    let authorization = this.authorizationFor(method, path);

    let response = await this.dispatch(
      method,
      path,
      body,
      timeoutMs,
      authorization,
      queuedAt,
      queueDepth,
      signal,
    );
    if (response.status !== 401) return response;

    const challenge = parseDigestChallenge(response.headers.get('www-authenticate'));
    await this.discard(response);

    if (!challenge) {
      this.logger?.warn?.({ method, path, status: 401, code: 'auth_failed' }, 'isapi auth failed');
      throw new IsapiAuthError('The device returned 401 without a Digest challenge');
    }
    this.logger?.debug({ method, path, attempt: 2 }, 'isapi digest challenge retry');

    // Retry with the challenge from this exact response. Looking it up in the
    // process-wide cache would race when two requests negotiate at once: the
    // later challenge could overwrite the earlier one, and this device binds a
    // nonce to the connection that received it. Cache it afterwards so later
    // sequential requests can still authenticate preemptively.
    this.nonceCache.set(challenge);
    const negotiated = this.nonceCache.next(challenge.realm);
    authorization = buildDigestAuthorization(challenge, {
      method,
      uri: path,
      user: this.user,
      pass: this.pass,
      nc: negotiated?.nc ?? 1,
    });

    response = await this.dispatch(
      method,
      path,
      body,
      timeoutMs,
      authorization,
      queuedAt,
      queueDepth,
      signal,
    );
    if (response.status === 401) {
      const lock = parseLock(await response.text().catch(() => ''));
      if (lock) {
        // Repeated failed Digests extend Hikvision's lockout. Stop talking to
        // the device until its advertised unlock time.
        this.lockedUntil = this.now() + lock.unlockSeconds * 1_000;
        this.logger?.warn?.(
          { path, code: 'device_locked', retryAfterSeconds: lock.unlockSeconds },
          'device account locked',
        );
        throw new IsapiLockedError(lock.unlockSeconds);
      }
      this.logger?.warn?.({ method, path, status: 401, code: 'auth_failed' }, 'isapi auth failed');
      throw new IsapiAuthError('The device rejected the Digest credentials');
    }
    return response;
  }

  private authorizationFor(method: Method, path: string): string | undefined {
    const cached: CachedAuthorization | undefined = this.nonceCache.next();
    if (!cached) return undefined;
    return buildDigestAuthorization(cached.challenge, {
      method,
      uri: path,
      user: this.user,
      pass: this.pass,
      nc: cached.nc,
    });
  }

  private async dispatch(
    method: Method,
    path: string,
    body: IsapiBody,
    timeoutMs: number | null,
    authorization: string | undefined,
    queuedAt: number,
    queueDepth: number,
    signal?: AbortSignal,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: 'application/xml, text/xml, */*',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/xml';
    }
    if (authorization) {
      headers.Authorization = authorization;
    }

    const startedAt = Date.now();
    const queueWaitMs = Math.max(0, startedAt - queuedAt);
    const fetchSignal = requestSignal(timeoutMs, signal);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body,
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
        ...(fetchSignal ? { signal: fetchSignal } : {}),
      });
      const durationMs = Date.now() - startedAt;
      const fields = {
        method,
        path,
        status: response.status,
        durationMs,
        queueWaitMs,
        queueDepth,
        timeoutMs,
      };
      if (durationMs >= this.slowRequestMs || queueWaitMs >= this.slowRequestMs) {
        this.logger?.warn?.(fields, 'isapi request slow');
      } else {
        this.logger?.debug(fields, 'isapi request');
      }
      return response;
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      if (isAbortError(error)) {
        this.logger?.warn?.(
          { method, path, code: 'timeout', durationMs, queueWaitMs, queueDepth, timeoutMs },
          'isapi request timed out',
        );
        // A timeout is unconfirmed: the request may have been dispatched
        // and the device may be acting on it (e.g. rebooting) underneath.
        throw abortTimeoutError(path, timeoutMs, true);
      }
      const causeCode = networkCauseCode(error);
      this.logger?.warn?.(
        {
          method,
          path,
          code: 'network_error',
          durationMs,
          queueWaitMs,
          queueDepth,
          timeoutMs,
          causeCode,
        },
        'isapi request failed',
      );
      throw new IsapiNetworkError(path, error, {
        causeCode,
        requestDispatched: dispatchHeuristic(causeCode, error),
      });
    }
  }

  private async discard(response: Response): Promise<void> {
    try {
      await response.body?.cancel();
    } catch {
      // The challenge body is irrelevant; ignore cancellation failures.
    }
  }

  private assertSuccess(parsed: unknown, path: string): void {
    const status = findByLocalName(parsed, 'ResponseStatus');
    if (!status) return;
    const statusCode = numberValue(child(status, 'statusCode'));
    if (statusCode === undefined || statusCode === 1) return;
    throw deviceError(status, path);
  }

  private errorFromResponse(status: number, path: string, body: string): Error {
    if (body.trim() !== '') {
      try {
        const parsed = parseXml(body, path);
        const responseStatus = findByLocalName(parsed, 'ResponseStatus');
        if (responseStatus) {
          const statusCode = numberValue(child(responseStatus, 'statusCode'));
          if (statusCode !== undefined && statusCode !== 1) {
            return deviceError(responseStatus, path);
          }
        }
      } catch {
        // Not XML; fall through to a plain HTTP error.
      }
    }
    return new IsapiHttpError(status, path);
  }
}

function deviceError(status: Record<string, unknown>, path: string): IsapiDeviceError {
  return new IsapiDeviceError({
    statusCode: numberValue(child(status, 'statusCode')) ?? 0,
    subStatusCode: textValue(child(status, 'subStatusCode')),
    statusString: textValue(child(status, 'statusString')),
    requestURL: textValue(child(status, 'requestURL')),
    path,
  });
}

/** OS-level failure code (ECONNREFUSED, ETIMEDOUT, …) without the message. */
function networkCauseCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== null && typeof cause === 'object') {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

/**
 * Dispatch heuristic for network failures. Pre-dispatch failures (DNS
 * lookup, connect refused) mean nothing was sent; post-dispatch failures
 * (reset, hangup, premature close) mean the request reached the device
 * and its answer was lost. Anything else stays undefined — "unconfirmed",
 * never a claimed success.
 */
function dispatchHeuristic(causeCode: string | undefined, error: unknown): boolean | undefined {
  if (causeCode !== undefined) {
    if (PRE_DISPATCH_CAUSE_CODES.has(causeCode)) return false;
    if (POST_DISPATCH_CAUSE_CODES.has(causeCode)) return true;
    return undefined;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/socket hang up|premature close|connection reset/i.test(message)) return true;
  return undefined;
}

const PRE_DISPATCH_CAUSE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
const POST_DISPATCH_CAUSE_CODES = new Set(['ECONNRESET', 'EPIPE']);

/**
 * The signal for one dispatch: the caller's alone when no timeout applies
 * (binary streams), otherwise timeout and caller combined. A caller abort
 * of a queued fetch surfaces through `isAbortError` below as a timeout.
 */
function requestSignal(timeoutMs: number | null, signal?: AbortSignal): AbortSignal | undefined {
  if (timeoutMs === null) return signal;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  return typeof AbortSignal.any === 'function'
    ? AbortSignal.any([timeoutSignal, signal])
    : timeoutSignal;
}

/**
 * The timeout error both abort paths surface: a dispatched request aborted
 * in flight (`requestDispatched: true`) and a queued request aborted before
 * dispatch (`false`, nothing was sent).
 */
function abortTimeoutError(
  path: string,
  timeoutMs: number | null,
  requestDispatched: boolean,
): IsapiTimeoutError {
  return new IsapiTimeoutError(path, timeoutMs ?? 0, { requestDispatched });
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError' || error.name === 'AbortSignal')
  );
}

let dispatcher: Agent | undefined;

/** One HTTP/1.1 keep-alive socket shared by every ISAPI request in the process. */
function sharedDispatcher(): Dispatcher {
  dispatcher ??= new Agent({ connections: 1, pipelining: 0 });
  return dispatcher;
}

/**
 * Hikvision returns `<lockStatus>lock</lockStatus>` and an `unlockTime` in
 * seconds after too many failed Digest attempts. The body is tiny; parse it so
 * the dashboard can back off instead of extending the lockout.
 */
function parseLock(body: string): { unlockSeconds: number } | null {
  if (!/<lockStatus>\s*lock\s*<\/lockStatus>/i.test(body)) return null;
  const match = /<unlockTime>\s*(\d+)\s*<\/unlockTime>/i.exec(body);
  const seconds = match ? Number(match[1]) : Number.NaN;
  return {
    unlockSeconds: Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 86_400) : 60,
  };
}
