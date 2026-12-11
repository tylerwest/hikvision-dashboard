import { apiFetch } from './api';
import type { SessionDocument } from './types';
import type { Transport } from './streams';

export type ClientEventType =
  | 'player.transport'
  | 'player.stall'
  | 'player.error'
  | 'web.error'
  | 'web.unhandledrejection'
  | 'network'
  | 'visibility';

export interface ClientEventInput {
  type: ClientEventType;
  transport?: Transport;
  message?: string;
  durationMs?: number;
  at?: number;
  data?: Record<string, string | number | boolean>;
}

const MAX_QUEUE = 100;
const FLUSH_DEBOUNCE_MS = 500;

let queue: ClientEventInput[] = [];
let timer: number | undefined;
let flushing = false;
let installed = false;
let cachedToken: { token: string; expiresAtMs: number } | undefined;

function scrub(text: string): string {
  return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]').slice(0, 300);
}

function scrubEvent(event: ClientEventInput): ClientEventInput {
  return {
    ...event,
    at: Date.now(),
    ...(event.message ? { message: scrub(event.message) } : {}),
    ...(event.data
      ? {
          data: Object.fromEntries(
            Object.entries(event.data).map(([key, value]) => [
              key,
              typeof value === 'string' ? scrub(value).slice(0, 100) : value,
            ]),
          ),
        }
      : {}),
  };
}

/** Queue a browser-side event for the API's bounded client-event log. Never throws. */
export function reportClientEvent(event: ClientEventInput): void {
  if (typeof window === 'undefined') return;
  queue.push(scrubEvent(event));
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
  if (timer !== undefined) window.clearTimeout(timer);
  timer = window.setTimeout(() => void flushClientEvents(), FLUSH_DEBOUNCE_MS);
}

async function csrfToken(): Promise<string | undefined> {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAtMs > now + 60_000) return cachedToken.token;
  try {
    const session = await apiFetch<SessionDocument>('/api/session', {
      allowUnauthorized: true,
    });
    cachedToken = { token: session.csrfToken, expiresAtMs: Date.parse(session.expiresAt) };
    return session.csrfToken;
  } catch {
    return undefined;
  }
}

async function flushClientEvents(): Promise<void> {
  timer = undefined;
  if (flushing || queue.length === 0) return;
  flushing = true;
  const batch = queue;
  queue = [];
  try {
    const token = await csrfToken();
    await apiFetch('/api/client-events', {
      method: 'POST',
      body: JSON.stringify({ events: batch }),
      ...(token ? { csrfToken: token } : {}),
      keepalive: true,
    });
  } catch {
    // Telemetry must never break the dashboard. The batch is dropped rather
    // than retried in a loop against a dead API.
    cachedToken = undefined;
  } finally {
    flushing = false;
    if (queue.length > 0) {
      timer = window.setTimeout(() => void flushClientEvents(), FLUSH_DEBOUNCE_MS);
    }
  }
}

/** Report page errors, rejected promises, and connectivity changes. Idempotent. */
export function installClientErrorReporting(): () => void {
  if (installed || typeof window === 'undefined') return () => undefined;
  installed = true;

  const onError = (event: ErrorEvent) => {
    reportClientEvent({
      type: 'web.error',
      message: event.message || 'Unknown error',
      data: { line: event.lineno, column: event.colno },
    });
  };
  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    reportClientEvent({
      type: 'web.unhandledrejection',
      message: reason instanceof Error ? reason.message : String(reason ?? 'Unknown rejection'),
    });
  };
  const onOnline = () => reportClientEvent({ type: 'network', message: 'online' });
  const onOffline = () => reportClientEvent({ type: 'network', message: 'offline' });
  const onVisibility = () =>
    reportClientEvent({
      type: 'visibility',
      message: document.visibilityState,
    });

  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);
  document.addEventListener('visibilitychange', onVisibility);

  return () => {
    installed = false;
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onUnhandledRejection);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
