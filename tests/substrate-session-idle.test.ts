import { describe, expect, it } from "vitest";
import {
  confirmSessionIdleClose, confirmSessionIdleSuspend, invalidateSessionIdle, observeSessionIdle, recordSessionInput,
  restoreSuspendedSessionWarning, sessionIdleGuardMatches, sessionIdleSuspendGuardMatches, sessionIdleView, startSessionIdle, warnSessionIdle,
  type SessionIdleObservation, type SessionIdleState,
} from "../apps/server/src/runtime/substrate/session-idle.ts";

const minute = 60_000;
const generation = "fixture-observer-one";
const idle = (sequence: number, inputRevision = 0, changes: Partial<SessionIdleObservation> = {}): SessionIdleObservation => ({
  generation, sequence, inputRevision, main: "idle", descendants: "idle", pendingInput: false, ...changes,
});

function quietUntil(lastMinute: number) {
  let state = startSessionIdle(generation);
  for (let i = 0; i <= lastMinute; i++) {
    state = observeSessionIdle(state, idle(i + 1), i * minute, (i + 2) * minute);
    state = warnSessionIdle(state, i * minute);
  }
  return state;
}

describe("controlled Substrate Session inactivity", () => {
  it("warns at 15 minutes, exposes one persisted deadline and requires a new check at 20", () => {
    const awaiting = quietUntil(14);
    expect(sessionIdleView(awaiting, 15 * minute - 1)).toEqual({ phase: "waiting", warnAt: 15 * minute });
    const warned = quietUntil(19);
    const fromStore = JSON.parse(JSON.stringify(warned)) as SessionIdleState;
    expect(sessionIdleView(warned, 19 * minute)).toEqual({ phase: "warning", closeAt: 20 * minute });
    expect(sessionIdleView(fromStore, 19 * minute)).toEqual(sessionIdleView(warned, 19 * minute));
    expect(confirmSessionIdleClose(warned, idle(21), 20 * minute - 1, 21 * minute).guard).toBeUndefined();
    expect(confirmSessionIdleClose(warned, idle(20), 20 * minute, 21 * minute).guard).toBeUndefined();
    const checked = confirmSessionIdleClose(warned, idle(21), 20 * minute, 21 * minute);
    expect(checked.guard).toEqual({ generation, inputRevision: 0, observationSequence: 21, warnedAt: 15 * minute });
    expect(sessionIdleGuardMatches(checked.state, checked.guard!, 20 * minute)).toBe(true);
    expect(sessionIdleGuardMatches(checked.state, checked.guard!, 21 * minute)).toBe(false);
  });

  it("gives the full five minute warning window if the warning is first delivered late", () => {
    let state = startSessionIdle(generation);
    for (let i = 0; i <= 17; i++) {
      state = observeSessionIdle(state, idle(i + 1), i * minute, (i + 2) * minute);
    }
    const warned = warnSessionIdle(state, 17 * minute);
    expect(sessionIdleView(warned, 17 * minute)).toEqual({ phase: "warning", closeAt: 22 * minute });
  });

  it.each([
    { descendants: "active" }, { descendants: "unknown" }, { main: "active" },
    { main: "unknown" }, { pendingInput: true },
  ] satisfies Array<Partial<SessionIdleObservation>>)("suppresses close when the refreshed observer reports %j", change => {
    const checked = confirmSessionIdleClose(quietUntil(19), idle(21, 0, change), 20 * minute, 21 * minute);
    expect(checked.guard).toBeUndefined();
    expect(sessionIdleView(checked.state, 20 * minute)).toEqual({ phase: "unconfirmed-or-active" });
  });

  it("invalidates a close guard as soon as user input is accepted and ignores stale snapshots", () => {
    const checked = confirmSessionIdleClose(quietUntil(19), idle(21), 20 * minute, 21 * minute);
    const input = recordSessionInput(checked.state);
    expect(sessionIdleGuardMatches(input, checked.guard!, 20 * minute)).toBe(false);
    expect(observeSessionIdle(input, idle(22), 20 * minute, 21 * minute)).toBe(input);
    const after = observeSessionIdle(input, idle(23, 1), 20 * minute, 21 * minute);
    expect(sessionIdleView(after, 20 * minute)).toEqual({ phase: "waiting", warnAt: 35 * minute });
  });

  it("reserves suspension within the original warning and preserves the same close deadline", () => {
    const warned = quietUntil(19), now = 19 * minute + 1000;
    const checked = confirmSessionIdleSuspend(warned, idle(21), now, 21 * minute);
    expect(checked.guard).toEqual({ generation, inputRevision: 0, observationSequence: 21,
      warnedAt: 15 * minute, closeAt: 20 * minute });
    expect(sessionIdleSuspendGuardMatches(checked.state, checked.guard!, now)).toBe(true);
    expect(sessionIdleSuspendGuardMatches(recordSessionInput(checked.state), checked.guard!, now)).toBe(false);
    expect(sessionIdleSuspendGuardMatches(checked.state, checked.guard!, 20 * minute)).toBe(false);
    expect(confirmSessionIdleClose(checked.state, idle(22), 20 * minute, 21 * minute).guard).toBeDefined();
    expect(confirmSessionIdleSuspend(quietUntil(14), idle(16), now, 21 * minute).guard).toBeUndefined();
    expect(confirmSessionIdleSuspend(warned, idle(20), now, 21 * minute).guard).toBeUndefined();
    expect(confirmSessionIdleSuspend(warned, idle(21, 0, { descendants: "active" }), now, 21 * minute).guard).toBeUndefined();
    expect(confirmSessionIdleSuspend(warned, idle(21, 0, { pendingInput: true }), now, 21 * minute).guard).toBeUndefined();
  });

  it("restarts counting after a missing lease, disconnect, or new runtime generation", () => {
    const warned = quietUntil(19);
    expect(sessionIdleView(warned, 21 * minute)).toEqual({ phase: "unconfirmed-or-active" });
    expect(confirmSessionIdleClose(warned, idle(21), 22 * minute, 23 * minute).guard).toBeUndefined();
    const reset = invalidateSessionIdle(warned);
    expect(sessionIdleView(reset, 19 * minute)).toEqual({ phase: "unconfirmed-or-active" });
    expect(sessionIdleView(observeSessionIdle(reset, idle(21), 20 * minute, 21 * minute), 20 * minute))
      .toEqual({ phase: "waiting", warnAt: 35 * minute });
    const restarted = startSessionIdle("fixture-observer-two", reset.inputRevision);
    expect(observeSessionIdle(restarted, idle(21), 20 * minute, 21 * minute)).toBe(restarted);
  });

  it("keeps the original deadline when a proven suspended opening recovers a fresh quiet boot", () => {
    const previous = quietUntil(19), closeAt = 20 * minute, now = closeAt - 1000, validUntil = closeAt + 1000;
    const boot = "fixture-resumed-boot";
    const fresh = idle(1, 0, { generation: boot });
    const restored = restoreSuspendedSessionWarning(previous, closeAt, boot, fresh, now, validUntil);
    expect(restored).toMatchObject({ generation: boot, inputRevision: 0, warnedAt: 15 * minute });
    expect(sessionIdleView(restored!, now)).toEqual({ phase: "warning", closeAt });
    expect(sessionIdleView(recordSessionInput(restored!), now)).toEqual({ phase: "unconfirmed-or-active" });
    expect(confirmSessionIdleClose(restored!, { ...fresh, sequence: 2 }, closeAt, validUntil).guard).toBeDefined();
    expect(restoreSuspendedSessionWarning(previous, closeAt, boot, fresh, closeAt, validUntil)).toBeUndefined();
    expect(restoreSuspendedSessionWarning(previous, closeAt + 1, boot, fresh, now, validUntil)).toBeUndefined();
    expect(restoreSuspendedSessionWarning(previous, closeAt, generation, idle(22), now, validUntil)).toBeUndefined();
    expect(restoreSuspendedSessionWarning(previous, closeAt, boot, idle(22), now, validUntil)).toBeUndefined();
    expect(restoreSuspendedSessionWarning(previous, closeAt, boot, { ...fresh, inputRevision: 1 }, now, validUntil)).toBeUndefined();
    expect(restoreSuspendedSessionWarning(previous, closeAt, boot, { ...fresh, descendants: "unknown" }, now, validUntil)).toBeUndefined();
    expect(restoreSuspendedSessionWarning(previous, closeAt, boot, { ...fresh, pendingInput: true }, now, validUntil)).toBeUndefined();
  });
});
