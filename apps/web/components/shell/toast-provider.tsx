'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export type ToastTone = 'info' | 'error';

export interface ToastItem {
  id: string;
  message: string;
  tone: ToastTone;
  persistent: boolean;
}

export interface NotifyOptions {
  id?: string;
  /** Persistent toasts stay until dismissed explicitly (stream closing). */
  persistent?: boolean;
}

export interface ToastContextValue {
  notify: (message: string, tone?: ToastTone, options?: NotifyOptions) => string;
  dismiss: (id: string) => void;
  /** Mark one more stream as closing; shows the shared closing toast. */
  beginStreamClose: () => void;
  /** One closing stream is confirmed closed; the toast hides when none remain. */
  endStreamClose: () => void;
}

/** Auto-dismiss delay for ordinary toasts. */
export const TOAST_TIMEOUT_MS = 5_000;

export const STREAM_CLOSING_TOAST_ID = 'stream-closing';
export const STREAM_CLOSING_MESSAGE = 'Waiting for stream to close…';
export const STREAM_CLOSED_MESSAGE = 'Stream closed.';

/** Maximum ordinary toasts kept on screen; the oldest info toast drops first. */
const MAX_TOASTS = 3;
/** Identical ordinary notifications inside this window collapse to one. */
const DEDUPE_WINDOW_MS = 1_000;

const ToastContext = createContext<ToastContextValue | null>(null);

const NOOP_CONTEXT: ToastContextValue = {
  notify: () => '',
  dismiss: () => undefined,
  beginStreamClose: () => undefined,
  endStreamClose: () => undefined,
};

/**
 * Optional outside a provider so stream hooks stay usable in isolation;
 * the root layout always mounts the provider.
 */
export function useToast(): ToastContextValue {
  return useContext(ToastContext) ?? NOOP_CONTEXT;
}

/**
 * Global toasts live in the root provider, so they survive client-side page
 * transitions. Ordinary toasts dismiss after 5 s. The stream-closing toast
 * shows from close initiation, stays for at least 5 s so fast closes are
 * still visible, and stays beyond that until the close is confirmed.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastsRef = useRef<ToastItem[]>([]);
  toastsRef.current = toasts;
  const timersRef = useRef(new Map<string, number>());
  const nextIdRef = useRef(0);
  const lastNotifyRef = useRef<{ message: string; tone: ToastTone; at: number; id: string } | null>(
    null,
  );
  const streamCloseCountRef = useRef(0);
  const streamCloseStartedAtRef = useRef<number | null>(null);
  const streamCloseTimerRef = useRef<number | undefined>(undefined);

  const clearTimer = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const clearStreamCloseTimer = useCallback(() => {
    if (streamCloseTimerRef.current !== undefined) {
      window.clearTimeout(streamCloseTimerRef.current);
      streamCloseTimerRef.current = undefined;
    }
  }, []);

  const dismiss = useCallback(
    (id: string) => {
      clearTimer(id);
      if (id === STREAM_CLOSING_TOAST_ID) {
        clearStreamCloseTimer();
        streamCloseCountRef.current = 0;
        streamCloseStartedAtRef.current = null;
      }
      setToasts((current) => current.filter((toast) => toast.id !== id));
    },
    [clearStreamCloseTimer, clearTimer],
  );

  const notify = useCallback(
    (message: string, tone: ToastTone = 'info', options: NotifyOptions = {}): string => {
      const persistent = options.persistent ?? false;
      // Collapse an identical ordinary notification repeated right away
      // (for example a wall of tiles reporting the same failure).
      if (!options.id && !persistent) {
        const last = lastNotifyRef.current;
        if (
          last &&
          last.message === message &&
          last.tone === tone &&
          Date.now() - last.at <= DEDUPE_WINDOW_MS &&
          toastsRef.current.some((toast) => toast.id === last.id)
        ) {
          last.at = Date.now();
          clearTimer(last.id);
          const timer = window.setTimeout(() => dismiss(last.id), TOAST_TIMEOUT_MS);
          timersRef.current.set(last.id, timer);
          return last.id;
        }
      }
      nextIdRef.current += 1;
      const id = options.id ?? `toast-${nextIdRef.current}`;
      if (!options.id) lastNotifyRef.current = { message, tone, at: Date.now(), id };
      clearTimer(id);
      if (!persistent) {
        const timer = window.setTimeout(() => dismiss(id), TOAST_TIMEOUT_MS);
        timersRef.current.set(id, timer);
      }
      const current = toastsRef.current;
      const existing = current.find((toast) => toast.id === id);
      let next = existing
        ? current.map((toast) =>
            toast.id === id ? { ...toast, message, tone, persistent } : toast,
          )
        : [...current, { id, message, tone, persistent }];
      // Cap the stack: drop the oldest ordinary info toast first. Errors
      // and the persistent stream-closing toast are never dropped here.
      while (next.length > MAX_TOASTS) {
        const dropIndex = next.findIndex(
          (toast) => toast.tone === 'info' && !toast.persistent && toast.id !== id,
        );
        if (dropIndex < 0) break;
        clearTimer(next[dropIndex]!.id);
        next = next.filter((_, index) => index !== dropIndex);
      }
      toastsRef.current = next;
      setToasts(next);
      return id;
    },
    [clearTimer, dismiss],
  );

  const beginStreamClose = useCallback(() => {
    // A new close during the previous one's minimum-display tail cancels
    // the pending dismissal and starts a fresh episode.
    clearStreamCloseTimer();
    if (streamCloseCountRef.current === 0) {
      streamCloseStartedAtRef.current = Date.now();
    }
    streamCloseCountRef.current += 1;
    notify(STREAM_CLOSING_MESSAGE, 'info', { id: STREAM_CLOSING_TOAST_ID, persistent: true });
  }, [clearStreamCloseTimer, notify]);

  const endStreamClose = useCallback(() => {
    streamCloseCountRef.current = Math.max(0, streamCloseCountRef.current - 1);
    if (streamCloseCountRef.current > 0) return;
    const startedAt = streamCloseStartedAtRef.current;
    if (startedAt === null) {
      dismiss(STREAM_CLOSING_TOAST_ID);
      return;
    }
    // Confirmed closed. If the minimum display already elapsed, dismiss
    // now; otherwise hold the tail showing the outcome instead of the
    // stale "waiting" message.
    const remainingMs = TOAST_TIMEOUT_MS - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      dismiss(STREAM_CLOSING_TOAST_ID);
      return;
    }
    clearStreamCloseTimer();
    setToasts((current) =>
      current.map((toast) =>
        toast.id === STREAM_CLOSING_TOAST_ID
          ? { ...toast, message: STREAM_CLOSED_MESSAGE, persistent: false }
          : toast,
      ),
    );
    streamCloseTimerRef.current = window.setTimeout(() => {
      streamCloseTimerRef.current = undefined;
      dismiss(STREAM_CLOSING_TOAST_ID);
    }, remainingMs);
  }, [clearStreamCloseTimer, dismiss]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
      if (streamCloseTimerRef.current !== undefined) {
        window.clearTimeout(streamCloseTimerRef.current);
        streamCloseTimerRef.current = undefined;
      }
    };
  }, []);

  return (
    <ToastContext.Provider value={{ notify, dismiss, beginStreamClose, endStreamClose }}>
      {children}
      {toasts.length > 0 ? (
        <div className="toast-stack">
          {toasts.map((toast) => (
            <div
              key={toast.id}
              className={`toast toast-${toast.tone}`}
              role={toast.tone === 'error' ? 'alert' : 'status'}
              aria-live={toast.tone === 'error' ? 'assertive' : 'polite'}
            >
              <span>{toast.message}</span>
              <button
                type="button"
                className="toast-dismiss"
                onClick={() => dismiss(toast.id)}
                aria-label={`Dismiss notification: ${toast.message}`}
              >
                Dismiss
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </ToastContext.Provider>
  );
}
