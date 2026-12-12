import { setTimeout as delay } from "node:timers/promises";
import type { SessionIdleObservation, SessionIdleView } from "./session-idle.ts";
import type { SubstrateIdleOwner, SubstrateSessionIdleStore } from "./session-idle-store.ts";

type IdleStore = Pick<SubstrateSessionIdleStore, "claim" | "view" | "observe" | "invalidate" | "closeWhenIdle">;

interface MonitorInput {
  store: IdleStore;
  owner: SubstrateIdleOwner;
  generation: string;
  signal: AbortSignal;
  /** The authenticated Actor peer responds after checking its PTY input queue. */
  readActivity(signal: AbortSignal): Promise<SessionIdleObservation>;
  publish(view: SessionIdleView, inputRevision?: number): void;
  /** Finalizes the original Actor after the durable close revokes all attachments. */
  finishIdleClose(): Promise<void>;
  prepareIdleClose?(): Promise<boolean>;
  suspendDetached?(activity: SessionIdleObservation, leaseMs: number): Promise<boolean>;
}

const pulseMs = 5_000;
const observationLeaseMs = 12_000;
const ownershipLeaseMs = 25_000;
const unavailable: SessionIdleView = { phase: "unconfirmed-or-active" };

function changed(previous: SessionIdleView, next: SessionIdleView): boolean {
  if (previous.phase !== next.phase) return true;
  if (previous.phase === "warning" && next.phase === "warning") return previous.closeAt !== next.closeAt;
  if (previous.phase === "waiting" && next.phase === "waiting") return previous.warnAt !== next.warnAt;
  return false;
}

/** Keep display, fresh Actor census and durable close under one runtime owner. */
export async function monitorSubstrateSessionIdle(input: MonitorInput): Promise<void> {
  const { store, owner, generation, signal } = input;
  let view: SessionIdleView = unavailable;
  const publish = (next: SessionIdleView, inputRevision?: number) => {
    if (changed(view, next)) input.publish(next, inputRevision);
    view = next;
  };

  while (!signal.aborted) {
    if (!await store.claim(owner, generation, ownershipLeaseMs)) {
      publish(unavailable);
      return;
    }
    const observationSignal = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    const activity = await input.readActivity(observationSignal).catch(() => undefined);
    if (signal.aborted) break;
    if (!activity || observationSignal.aborted || activity.generation !== generation) {
      await store.invalidate(owner);
      publish(unavailable);
    } else {
      const now = Date.now();
      const current = await store.view(owner);
      if (current?.phase === "warning" && current.closeAt > now &&
          await input.suspendDetached?.(activity, observationLeaseMs)) return;
      if (current?.phase === "warning" && current.closeAt <= now &&
        (!input.prepareIdleClose || await input.prepareIdleClose())) {
        const closed = await store.closeWhenIdle(owner, activity, observationLeaseMs);
        if (closed === undefined) {
          publish(unavailable);
          return;
        }
        if (closed) {
          await input.finishIdleClose();
          return;
        }
        publish(await store.view(owner) ?? unavailable, activity.inputRevision);
      } else {
        const next = await store.observe(owner, activity, observationLeaseMs);
        if (next === undefined) {
          publish(unavailable);
          return;
        }
        publish(next, activity.inputRevision);
      }
    }
    await delay(pulseMs, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
  }

  publish(unavailable);
  await store.invalidate(owner);
}
