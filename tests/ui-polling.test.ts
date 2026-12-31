import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startPoller } from "../apps/web/src/hooks.ts";

// hooks.ts touches `document` for the visibility listener; a minimal stand-in
// keeps this test in the node environment like the rest of the suite.
const listeners = new Map<string, Set<() => void>>();
const fakeDocument = {
  hidden: false,
  addEventListener: (type: string, listener: () => void) => {
    listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
  },
  removeEventListener: (type: string, listener: () => void) => {
    listeners.get(type)?.delete(listener);
  },
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", fakeDocument);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  listeners.clear();
});

describe("startPoller", () => {
  it("fetches immediately when restarted while the previous request is still pending", async () => {
    // Regression: the task queue occasionally stayed on "正在加载" after the
    // first navigation. `usePolling` restarts the poller when a callback
    // identity changes (react-router hands out a new `setSearchParams` per URL
    // change, and the first `?task=` write happens right after the first
    // page). With `inFlight` shared across restarts, the restarted poller saw
    // the cancelled request as still running, skipped its first tick, and
    // nothing rendered until the 60s interval fired.
    let resolveFirst!: (value: string) => void;
    const first = new Promise<string>((resolve) => {
      resolveFirst = resolve;
    });
    const load = vi.fn<() => Promise<string>>()
      .mockImplementationOnce(() => first)
      .mockImplementation(async () => "page-2");
    const onData = vi.fn();
    const lastJson = { current: null as string | null };

    const { stop: stopFirst } = startPoller({ intervalMs: 60_000, load, onData, lastJson });
    expect(load).toHaveBeenCalledTimes(1);

    stopFirst();
    const { stop: stopSecond } = startPoller({ intervalMs: 60_000, load, onData, lastJson });
    expect(load).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(0);
    expect(onData).toHaveBeenCalledWith("page-2");

    // The stale response must not overwrite what the live poller delivered.
    resolveFirst("page-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(onData).toHaveBeenCalledTimes(1);
    stopSecond();
  });

  it("does not restore an approved plan when a slow poll finishes after a manual refresh", async () => {
    let finishPoll!: (value: string[]) => void;
    const load = vi.fn<() => Promise<string[]>>()
      .mockImplementationOnce(() => new Promise<string[]>(resolve => { finishPoll = resolve; }))
      .mockResolvedValue([]);
    const onData = vi.fn();
    const { refresh, stop } = startPoller({ intervalMs: 1_000, load, onData, lastJson: { current: null } });
    await refresh();
    expect(onData).toHaveBeenCalledWith([]);
    finishPoll(["old-plan"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onData).toHaveBeenCalledTimes(1);
    stop();
  });

  it("delivers the same plans after a read error and ignores a superseded error", async () => {
    let rejectSlow!: (error: Error) => void;
    const load = vi.fn<() => Promise<string[]>>()
      .mockResolvedValueOnce(["plan"])
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(["plan"])
      .mockImplementationOnce(() => new Promise<string[]>((_, reject) => { rejectSlow = reject; }))
      .mockResolvedValue(["plan"]);
    const onData = vi.fn(), onError = vi.fn();
    const { refresh, stop } = startPoller({ intervalMs: 1_000, load, onData, onError, lastJson: { current: null } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onData).toHaveBeenCalledTimes(2);
    expect(onData).toHaveBeenLastCalledWith(["plan"]);
    await vi.advanceTimersByTimeAsync(1_000);
    await refresh();
    rejectSlow(new Error("stale"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onData).toHaveBeenCalledTimes(3);
    stop();
  });

  it("does not overlap requests within one poller and skips ticks while hidden", async () => {
    let resolveLoad!: (value: string) => void;
    const load = vi.fn(() => new Promise<string>((resolve) => {
      resolveLoad = resolve;
    }));
    const onData = vi.fn();
    const { stop } = startPoller({ intervalMs: 1_000, load, onData, lastJson: { current: null } });

    await vi.advanceTimersByTimeAsync(2_500);
    expect(load).toHaveBeenCalledTimes(1);

    resolveLoad("a");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(onData).toHaveBeenCalledWith("a");

    resolveLoad("a");
    await vi.advanceTimersByTimeAsync(1_000);
    // Unchanged payload is not re-applied.
    expect(onData).toHaveBeenCalledTimes(1);

    const beforeHide = resolveLoad;
    const visibilityChanged = () => {
      for (const listener of listeners.get("visibilitychange") ?? []) listener();
    };
    fakeDocument.hidden = true;
    visibilityChanged();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(load).toHaveBeenCalledTimes(3);
    fakeDocument.hidden = false;
    visibilityChanged();
    visibilityChanged();
    expect(load).toHaveBeenCalledTimes(4);
    resolveLoad("new");
    await vi.advanceTimersByTimeAsync(0);
    beforeHide("old");
    await vi.advanceTimersByTimeAsync(0);
    expect(onData.mock.calls).toEqual([["a"], ["new"]]);
    stop();
  });
});
