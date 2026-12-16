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
  | 'visibility'
  | 'heartbeat'
  | 'page.view'
  | 'page.leave'
  | 'playback.select'
  | 'playback.seek'
  | 'playback.download'
  | 'playback.stop'
  | 'playback.snapshot'
  | 'ui.click';

export interface ClientEventInput {
  type: ClientEventType;
  transport?: Transport;
  message?: string;
  durationMs?: number;
  at?: number;
  data?: Record<string, string | number | boolean>;
}

const MAX_QUEUE = 100;
/** The API caps one client-events request at 20 events. */
const FLUSH_BATCH_SIZE = 20;
const FLUSH_DEBOUNCE_MS = 500;
/** Flush at most this long after the first queued event, debounce aside. */
const FLUSH_MAX_WAIT_MS = 2_000;
/** Identical error events inside this window collapse into one count. */
const DEDUPE_WINDOW_MS = 1_000;
/** Live-page liveness signal; the API expires a silent viewer after 90 s. */
const HEARTBEAT_INTERVAL_MS = 30_000;

let queue: ClientEventInput[] = [];
let timer: number | undefined;
let maxWaitTimer: number | undefined;
let firstQueuedAt: number | null = null;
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

function clearFlushTimers(): void {
  if (timer !== undefined) window.clearTimeout(timer);
  timer = undefined;
  if (maxWaitTimer !== undefined) window.clearTimeout(maxWaitTimer);
  maxWaitTimer = undefined;
}

function scheduleFlush(): void {
  const now = Date.now();
  if (firstQueuedAt === null) firstQueuedAt = now;
  if (timer !== undefined) window.clearTimeout(timer);
  timer = window.setTimeout(() => void flushClientEvents(), FLUSH_DEBOUNCE_MS);
  if (maxWaitTimer === undefined) {
    const waitMs = Math.max(0, firstQueuedAt + FLUSH_MAX_WAIT_MS - now);
    maxWaitTimer = window.setTimeout(() => void flushClientEvents(), waitMs);
  }
}

/** Queue a browser-side event for the API's bounded client-event log. Never throws. */
export function reportClientEvent(event: ClientEventInput): void {
  if (typeof window === 'undefined') return;
  const scrubbed = scrubEvent(event);
  // A repeating page error should not flood the queue: fold repeats of the
  // same error inside the window into the queued event with a count.
  if (scrubbed.type === 'web.error' || scrubbed.type === 'web.unhandledrejection') {
    const now = scrubbed.at ?? Date.now();
    const existing = [...queue]
      .reverse()
      .find(
        (queued) =>
          queued.type === scrubbed.type &&
          queued.message === scrubbed.message &&
          now - (queued.at ?? now) <= DEDUPE_WINDOW_MS,
      );
    if (existing) {
      const count = typeof existing.data?.count === 'number' ? existing.data.count : 1;
      existing.data = { ...existing.data, count: count + 1 };
      existing.at = now;
      scheduleFlush();
      return;
    }
  }
  queue.push(scrubbed);
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
  scheduleFlush();
}

async function csrfToken(): Promise<string | undefined> {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAtMs > now + 60_000) return cachedToken.token;
  try {
    const session = await apiFetch<SessionDocument>('/api/session', {
      allowUnauthorized: true,
      // A cold token fetch must survive pagehide too: keepalive keeps the
      // request (and the flush it unblocks) alive while the tab unloads.
      keepalive: true,
    });
    cachedToken = { token: session.csrfToken, expiresAtMs: Date.parse(session.expiresAt) };
    return session.csrfToken;
  } catch {
    return undefined;
  }
}

async function flushClientEvents(): Promise<void> {
  clearFlushTimers();
  if (flushing || queue.length === 0) {
    if (!flushing) firstQueuedAt = null;
    return;
  }
  flushing = true;
  firstQueuedAt = null;
  try {
    const token = await csrfToken();
    // Drain loop: events queued while a batch is in flight (e.g. a
    // page.leave from pagehide mid-flush) are picked up by this same flush
    // invocation instead of waiting for a debounce timer that may never
    // fire on an unloading tab.
    while (queue.length > 0) {
      const pending = queue;
      queue = [];
      // Sequential batches of at most 20, oldest first, matching the API cap.
      for (let offset = 0; offset < pending.length; offset += FLUSH_BATCH_SIZE) {
        await apiFetch('/api/client-events', {
          method: 'POST',
          body: JSON.stringify({ events: pending.slice(offset, offset + FLUSH_BATCH_SIZE) }),
          ...(token ? { csrfToken: token } : {}),
          keepalive: true,
          // Telemetry is best-effort: a 401 here must not dispatch the global
          // unauthorized redirect and tear down the page mid-playback.
          allowUnauthorized: true,
        });
      }
    }
  } catch {
    // Telemetry must never break the dashboard. Breaking out of the drain
    // loop drops the failed batch's unsent remainder rather than spinning
    // against a dead API; anything queued during the failed flush is
    // rescheduled once by the finally below.
    cachedToken = undefined;
  } finally {
    flushing = false;
    if (queue.length > 0) {
      scheduleFlush();
    } else {
      firstQueuedAt = null;
      clearFlushTimers();
    }
  }
}

/** Report page errors, rejected promises, connectivity changes, and button clicks. Idempotent. */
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
  const onPageLeave = () => {
    reportClientEvent({ type: 'page.leave' });
    // Flush now instead of waiting out the debounce: on a real tab close
    // the 500ms timer never fires and keepalive is inert until a fetch
    // starts. If a flush is already in flight, its drain loop picks this
    // event up; otherwise this call starts the token fetch → POST with
    // keepalive immediately.
    void flushClientEvents();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    // A bfcache restore re-emits nothing on its own: the page.view from the
    // original load is the only navigation evidence, so re-report it.
    if (event.persisted === true) {
      reportClientEvent({
        type: 'page.view',
        data: { path: window.location.pathname },
      });
    }
  };
  // Generic button-click path (which control, on which page). Capture phase
  // so the click is recorded even if a handler stops propagation; the
  // explicit playback.* events carry the structured playback context.
  const onClick = (event: MouseEvent) => {
    try {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const button = target.closest('button');
      if (!button) return;
      const label = (
        button.getAttribute('aria-label') ||
        button.getAttribute('data-testid') ||
        button.textContent ||
        ''
      )
        .trim()
        .slice(0, 40);
      reportClientEvent({
        type: 'ui.click',
        data: { path: window.location.pathname, ...(label ? { label } : {}) },
      });
    } catch {
      // Telemetry must never break a click.
    }
  };

  const heartbeatTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible' && window.location.pathname === '/') {
      reportClientEvent({ type: 'heartbeat' });
    }
  }, HEARTBEAT_INTERVAL_MS);

  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageLeave);
  window.addEventListener('pageshow', onPageShow);
  document.addEventListener('click', onClick, true);
  // Visibility is otherwise assumed until the first visibilitychange: a
  // tab restored hidden (or opened in the background) would read as live
  // until something changes. Report the current state once at install.
  reportClientEvent({ type: 'visibility', message: document.visibilityState });

  return () => {
    installed = false;
    window.clearInterval(heartbeatTimer);
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onUnhandledRejection);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageLeave);
    window.removeEventListener('pageshow', onPageShow);
    document.removeEventListener('click', onClick, true);
  };
}
