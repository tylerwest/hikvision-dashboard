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

/** Text XML or binary (G.711 audio) request body. */
type IsapiBody = string | Uint8Array | undefined;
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
}

export interface RequestOptions {
  /** Milliseconds. `null` disables the timeout (binary streams). */
  timeoutMs?: number | null;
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
  }

  async get<T>(path: string, options: RequestOptions = {}): Promise<T> {
    return this.requestText<T>('GET', path, undefined, {
      timeoutMs: options.timeoutMs === undefined ? this.statusTimeoutMs : options.timeoutMs,
    });
  }

  async put<T>(path: string, body: string, options: RequestOptions = {}): Promise<T> {
    return this.requestText<T>('PUT', path, body, {
      timeoutMs: options.timeoutMs === undefined ? this.writeTimeoutMs : options.timeoutMs,
    });
  }

  async post<T>(path: string, body: string, options: RequestOptions = {}): Promise<T> {
    return this.requestText<T>('POST', path, body, {
      timeoutMs: options.timeoutMs === undefined ? this.writeTimeoutMs : options.timeoutMs,
    });
  }

  async getBinary(path: string): Promise<BinaryResponse> {
    return this.binary('GET', path, undefined);
  }

  /**
   * PUT/POST a binary body (for example G.711 audio frames). The device
   * acknowledges with a small XML status, which is parsed like any other
   * request so device errors surface normally.
   */
  async putRaw(path: string, body: string | Uint8Array, contentType: string): Promise<void> {
    await this.requestRaw('PUT', path, body, contentType);
  }

  async postRaw(path: string, body: string | Uint8Array, contentType: string): Promise<void> {
    await this.requestRaw('POST', path, body, contentType);
  }

  private async requestRaw(
    method: 'PUT' | 'POST',
    path: string,
    body: string | Uint8Array,
    contentType: string,
  ): Promise<void> {
    const response = await this.authorizedRequest(
      method,
      path,
      body,
      this.writeTimeoutMs,
      contentType,
    );
    const text = await response.text();
    if (!response.ok) {
      throw this.errorFromResponse(response.status, path, text);
    }
    if (text.trim() !== '') {
      this.assertSuccess(parseXml(text, path), path);
    }
  }

  /**
   * POST that returns a large body, used by `ContentMgmt/download`. The body is
   * a small XML request; the response can be hundreds of megabytes, so it is
   * streamed and the timeout is disabled.
   */
  async postBinary(path: string, body: string): Promise<BinaryResponse> {
    return this.binary('POST', path, body);
  }

  private async binary(
    method: 'GET' | 'POST',
    path: string,
    body: IsapiBody,
  ): Promise<BinaryResponse> {
    const response = await this.authorizedRequest(method, path, body, null);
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
    options: { timeoutMs: number | null },
  ): Promise<T> {
    const response = await this.authorizedRequest(method, path, body, options.timeoutMs);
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
    contentType?: string,
  ): Promise<Response> {
    const next = this.queue.then(
      () => this.authorizedRequestOnce(method, path, body, timeoutMs, contentType),
      () => this.authorizedRequestOnce(method, path, body, timeoutMs, contentType),
    );
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async authorizedRequestOnce(
    method: Method,
    path: string,
    body: IsapiBody,
    timeoutMs: number | null,
    contentType?: string,
  ): Promise<Response> {
    if (this.lockedUntil > this.now()) {
      throw new IsapiLockedError(Math.ceil((this.lockedUntil - this.now()) / 1_000));
    }

    let authorization = this.authorizationFor(method, path);

    let response = await this.dispatch(method, path, body, timeoutMs, authorization, contentType);
    if (response.status !== 401) return response;

    const challenge = parseDigestChallenge(response.headers.get('www-authenticate'));
    await this.discard(response);

    if (!challenge) {
      throw new IsapiAuthError('The device returned 401 without a Digest challenge');
    }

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

    response = await this.dispatch(method, path, body, timeoutMs, authorization, contentType);
    if (response.status === 401) {
      const lock = parseLock(await response.text().catch(() => ''));
      if (lock) {
        // Repeated failed Digests extend Hikvision's lockout. Stop talking to
        // the device until its advertised unlock time.
        this.lockedUntil = this.now() + lock.unlockSeconds * 1_000;
        throw new IsapiLockedError(lock.unlockSeconds);
      }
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
    contentType?: string,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: 'application/xml, text/xml, */*',
    };
    if (body !== undefined) {
      headers['Content-Type'] =
        contentType ??
        (body instanceof Uint8Array ? 'application/octet-stream' : 'application/xml');
    }
    if (authorization) {
      headers.Authorization = authorization;
    }

    const startedAt = Date.now();
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body,
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
        ...(timeoutMs === null ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
      });
      this.logger?.debug(
        { method, path, status: response.status, durationMs: Date.now() - startedAt },
        'isapi request',
      );
      return response;
    } catch (error) {
      if (isAbortError(error)) {
        throw new IsapiTimeoutError(path, timeoutMs ?? 0);
      }
      this.logger?.debug(
        { method, path, durationMs: Date.now() - startedAt },
        'isapi network error',
      );
      throw new IsapiNetworkError(path, error);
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
