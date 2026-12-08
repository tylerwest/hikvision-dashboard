'use client';

import { useEffect, useState, type RefObject } from 'react';

export interface IdleVisibilityOptions {
  /** How long a hidden or offscreen tile stays attached before teardown. */
  timeoutMs?: number;
  enabled?: boolean;
}

export interface IdleVisibility {
  /** The tile intersects the viewport and the tab is visible. */
  visible: boolean;
  /** False after the tile has been hidden long enough to release its source. */
  active: boolean;
}

/**
 * Tear down a video source when its tab is hidden or its tile is offscreen for
 * the configured timeout. Playback resumes immediately when the tile returns.
 */
export function useIdleVisibility(
  ref: RefObject<Element | null>,
  options: IdleVisibilityOptions = {},
): IdleVisibility {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const enabled = options.enabled ?? true;
  const [visible, setVisible] = useState(true);
  const [active, setActive] = useState(true);

  useEffect(() => {
    if (!enabled) {
      setVisible(true);
      setActive(true);
      return;
    }

    const element = ref.current;
    let intersecting = true;
    let tabVisible = document.visibilityState === 'visible';
    let timer: number | undefined;

    const update = () => {
      const nextVisible = intersecting && tabVisible;
      setVisible(nextVisible);

      if (nextVisible) {
        if (timer !== undefined) {
          window.clearTimeout(timer);
          timer = undefined;
        }
        setActive(true);
        return;
      }

      if (timer === undefined) {
        timer = window.setTimeout(() => {
          timer = undefined;
          setActive(false);
        }, timeoutMs);
      }
    };

    const observer =
      element && typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver(
            (entries) => {
              intersecting = entries.some((entry) => entry.isIntersecting);
              update();
            },
            { threshold: 0.1 },
          )
        : undefined;
    observer?.observe(element as Element);

    const onVisibilityChange = () => {
      tabVisible = document.visibilityState === 'visible';
      update();
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    update();

    return () => {
      observer?.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [ref, timeoutMs, enabled]);

  return { visible, active };
}
