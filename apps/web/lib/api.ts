export const AUTH_UNAUTHORIZED_EVENT = 'hikvision-dashboard:unauthorized';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message ?? code);
    this.name = 'ApiError';
  }
}

export interface ApiFetchOptions extends RequestInit {
  /** Value for the `x-csrf-token` header on authenticated mutations. */
  csrfToken?: string;
  /** Login and session probes expect 401 and must not trigger a redirect. */
  allowUnauthorized?: boolean;
}

/**
 * Fetch a same-origin API route. In development Next.js rewrites `/api/*` to
 * the Fastify service, so the browser never needs CORS and the session cookie
 * stays on one origin.
 */
export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const { csrfToken, allowUnauthorized, headers: inputHeaders, ...init } = options;
  const headers = new Headers(inputHeaders);

  if (csrfToken) headers.set('x-csrf-token', csrfToken);
  if (typeof init.body === 'string' && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  const response = await fetch(path, {
    ...init,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
  });

  if (response.status === 401 && !allowUnauthorized) {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event(AUTH_UNAUTHORIZED_EVENT));
    }
    throw new ApiError(401, 'unauthenticated');
  }

  if (!response.ok) {
    const payload = await readPayload(response);
    const code =
      isRecord(payload) && typeof payload.error === 'string'
        ? payload.error
        : `http_${response.status}`;
    const message =
      isRecord(payload) && typeof payload.message === 'string' ? payload.message : code;
    const retryAfterSeconds = isRecord(payload)
      ? (numericValue(payload.retryAfterSeconds) ??
        numericValue(response.headers.get('retry-after')))
      : numericValue(response.headers.get('retry-after'));
    throw new ApiError(response.status, code, message, retryAfterSeconds);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await readPayload(response)) as T;
}

async function readPayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function numericValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}
