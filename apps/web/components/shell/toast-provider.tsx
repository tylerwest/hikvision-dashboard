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
  /** One closing stream is confirmed closed; hides the toast when none remain. */
  endStreamClose: () => void;
}

/** Auto-dismiss delay for ordinary toasts. */
export const TOAST_TIMEOUT_MS = 5_000;

export const STREAM_CLOSING_TOAST_ID = 'stream-closing';
export const STREAM_CLOSING_MESSAGE = 'Waiting for stream to close…';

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
 * transitions. Ordinary toasts dismiss after 5 s; the stream-closing toast
 * is persistent and is removed only when the close is confirmed.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef(new Map<string, number>());
  const nextIdRef = useRef(0);
  const streamCloseCountRef = useRef(0);

  const clearTimer = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const dismiss = useCallback(
    (id: string) => {
      clearTimer(id);
      if (id === STREAM_CLOSING_TOAST_ID) streamCloseCountRef.current = 0;
      setToasts((current) => current.filter((toast) => toast.id !== id));
    },
    [clearTimer],
  );

  const notify = useCallback(
    (message: string, tone: ToastTone = 'info', options: NotifyOptions = {}): string => {
      nextIdRef.current += 1;
      const id = options.id ?? `toast-${nextIdRef.current}`;
      const persistent = options.persistent ?? false;
      clearTimer(id);
      if (!persistent) {
        const timer = window.setTimeout(() => dismiss(id), TOAST_TIMEOUT_MS);
        timersRef.current.set(id, timer);
      }
      setToasts((current) => {
        const existing = current.find((toast) => toast.id === id);
        if (!existing) return [...current, { id, message, tone, persistent }];
        return current.map((toast) =>
          toast.id === id ? { ...toast, message, tone, persistent } : toast,
        );
      });
      return id;
    },
    [clearTimer, dismiss],
  );

  const beginStreamClose = useCallback(() => {
    streamCloseCountRef.current += 1;
    notify(STREAM_CLOSING_MESSAGE, 'info', { id: STREAM_CLOSING_TOAST_ID, persistent: true });
  }, [notify]);

  const endStreamClose = useCallback(() => {
    streamCloseCountRef.current = Math.max(0, streamCloseCountRef.current - 1);
    if (streamCloseCountRef.current === 0) dismiss(STREAM_CLOSING_TOAST_ID);
  }, [dismiss]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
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
              role="status"
              aria-live="polite"
            >
              <span>{toast.message}</span>
              <button
                type="button"
                className="toast-dismiss"
                onClick={() => dismiss(toast.id)}
                aria-label="Dismiss notification"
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
