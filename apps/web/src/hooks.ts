import { useCallback, useEffect, useRef, useState } from "react";

export const AUTO_FOLLOW_BOTTOM_THRESHOLD = 24;

export type ThemeMode = "light" | "dark";

const THEME_STORAGE_KEY = "ci-agent.theme";

export function readInitialTheme(): ThemeMode {
  const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
  if (stored === "light" || stored === "dark") {
    return stored;
  }
  // Dark-first by design; the system preference does not override it.
  return "dark";
}

export function useTheme(): [ThemeMode, () => void] {
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((current) => (current === "dark" ? "light" : "dark"));
  }, []);

  return [theme, toggleTheme];
}

export function useAutoFollowScroll(enabled: boolean, tailKey: string | number | undefined) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [following, setFollowing] = useState(true);

  useEffect(() => {
    if (!enabled || !following) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      const node = ref.current;
      if (node) {
        node.scrollTop = node.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [enabled, following, tailKey]);

  const onScroll = useCallback(() => {
    if (!enabled || !ref.current) {
      return;
    }
    const node = ref.current;
    const distanceFromBottom = node.scrollHeight - node.scrollTop - node.clientHeight;
    setFollowing(distanceFromBottom <= AUTO_FOLLOW_BOTTOM_THRESHOLD);
  }, [enabled]);

  return { following, onScroll, ref };
}

export interface PollerOptions<T> {
  intervalMs: number;
  load: () => Promise<T>;
  onData: (data: T) => void;
  onError?: (error: unknown) => void;
  /** Skip ticks while the page is not visible. Defaults to `document.hidden`. */
  isHidden?: () => boolean;
  /** Last delivered payload, shared across restarts so an unchanged response is not re-applied. */
  lastJson: { current: string | null };
}

/**
 * One polling lifetime: immediate tick, interval, resume on visibility.
 *
 * `inFlight` is local to the poller on purpose. `usePolling` restarts the
 * poller whenever a callback identity changes, which can happen while the
 * previous request is still pending. The old poller is stopped (its response
 * is dropped), so if the new one also treated that request as "in flight" it
 * would skip its own first tick and the view would sit on its loading state
 * until the next interval — 60s for the task queue.
 */
export function startPoller<T>({ intervalMs, load, onData, onError, isHidden, lastJson }: PollerOptions<T>) {
  let inFlight: symbol | undefined;
  const hidden = isHidden ?? (() => document.hidden);

  const tick = async (manual = false) => {
    if (!manual && (hidden() || inFlight)) {
      return;
    }
    // A manual refresh supersedes a slower poll, including its error and cache writes.
    const request = Symbol();
    inFlight = request;
    try {
      const next = await load();
      if (inFlight !== request) return;
      const nextJson = JSON.stringify(next);
      if (manual || nextJson !== lastJson.current) {
        lastJson.current = nextJson;
        onData(next);
      }
    } catch (error) {
      if (inFlight === request) {
        // Recovery must clear the error even when the next snapshot is identical.
        lastJson.current = null;
        onError?.(error);
      }
    } finally {
      if (inFlight === request) inFlight = undefined;
    }
  };

  const onVisibilityChange = () => {
    if (hidden()) {
      // A pre-hide read must not block or overwrite the snapshot on return.
      inFlight = undefined;
    } else {
      void tick();
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  document.addEventListener("visibilitychange", onVisibilityChange);
  const stop = () => {
    inFlight = undefined;
    lastJson.current = null;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
  return { stop, refresh: () => tick(true) };
}

export function usePolling<T>({
  enabled = true,
  intervalMs,
  load,
  onData,
  onError,
}: {
  enabled?: boolean;
  intervalMs: number;
  load: () => Promise<T>;
  onData: (data: T) => void;
  onError?: (error: unknown) => void;
}) {
  const lastJson = useRef<string | null>(null);
  const refresh = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const poller = startPoller({ intervalMs, load, onData, onError, lastJson });
    refresh.current = poller.refresh;
    return () => {
      refresh.current = null;
      poller.stop();
    };
  }, [enabled, intervalMs, load, onData, onError]);
  return useCallback(() => refresh.current?.(), []);
}
