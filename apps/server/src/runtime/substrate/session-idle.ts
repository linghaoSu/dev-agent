const WARNING_AFTER_MS = 15 * 60_000;
const WARNING_GRACE_MS = 5 * 60_000;

type Activity = "idle" | "active" | "unknown";

export interface SessionIdleObservation {
  /** A generation identifies one observed app-server instance and thread binding. */
  generation: string;
  sequence: number;
  /** Server input revision included when the observer checked the transport. */
  inputRevision: number;
  main: Activity;
  descendants: Activity;
  pendingInput: boolean;
}

/** Persist beside the owned Session so reconnecting clients see the same warning. */
export interface SessionIdleState {
  generation: string;
  inputRevision: number;
  observed?: { sequence: number; at: number; validUntil: number };
  idleSince?: number;
  warnedAt?: number;
}

export type SessionIdleView =
  | { phase: "unconfirmed-or-active" }
  | { phase: "waiting"; warnAt: number }
  | { phase: "warning"; closeAt: number };

export interface SessionIdleCloseGuard {
  generation: string;
  inputRevision: number;
  observationSequence: number;
  warnedAt: number;
}

export interface SessionIdleSuspendGuard extends SessionIdleCloseGuard { closeAt: number; }

export function startSessionIdle(generation: string, inputRevision = 0): SessionIdleState {
  return { generation, inputRevision };
}

/** Only a user input accepted by the server can increment the input revision. */
export function recordSessionInput(state: SessionIdleState): SessionIdleState {
  return { generation: state.generation, inputRevision: state.inputRevision + 1, observed: state.observed };
}

/** Invalidate quiet time on a broken or restarted observation stream. */
export function invalidateSessionIdle(state: SessionIdleState): SessionIdleState {
  return { generation: state.generation, inputRevision: state.inputRevision, observed: state.observed &&
    { ...state.observed, validUntil: state.observed.at } };
}

/** Times come from the server. The observation lease is supplied by the authenticated monitor. */
export function observeSessionIdle(state: SessionIdleState, observation: SessionIdleObservation, now: number, validUntil: number): SessionIdleState {
  if (observation.generation !== state.generation || observation.inputRevision !== state.inputRevision
    || !Number.isSafeInteger(observation.sequence) || observation.sequence <= (state.observed?.sequence ?? 0)
    || !Number.isSafeInteger(now) || !Number.isSafeInteger(validUntil) || validUntil <= now || now < (state.observed?.at ?? now)) return state;
  const next = { generation: state.generation, inputRevision: state.inputRevision,
    observed: { sequence: observation.sequence, at: now, validUntil } };
  if (observation.main !== "idle" || observation.descendants !== "idle" || observation.pendingInput) return next;
  if (state.observed && now <= state.observed.validUntil && state.idleSince !== undefined) {
    return { ...next, idleSince: state.idleSince, warnedAt: state.warnedAt };
  }
  return { ...next, idleSince: now };
}

export function sessionIdleView(state: SessionIdleState, now: number): SessionIdleView {
  if (!state.observed || now >= state.observed.validUntil || state.idleSince === undefined) return { phase: "unconfirmed-or-active" };
  if (state.warnedAt === undefined) return { phase: "waiting", warnAt: state.idleSince + WARNING_AFTER_MS };
  return { phase: "warning", closeAt: state.warnedAt + WARNING_GRACE_MS };
}

/** Store the first warning in the owned Session before exposing its deadline. */
export function warnSessionIdle(state: SessionIdleState, now: number): SessionIdleState {
  const view = sessionIdleView(state, now);
  return view.phase === "waiting" && now >= view.warnAt ? { ...state, warnedAt: now } : state;
}

/** Recheck after the deadline, then commit the close under this exact guard and the Session claim. */
export function confirmSessionIdleClose(state: SessionIdleState, observation: SessionIdleObservation, now: number, validUntil: number):
{ state: SessionIdleState; guard?: SessionIdleCloseGuard } {
  const next = observeSessionIdle(state, observation, now, validUntil);
  const view = sessionIdleView(next, now);
  if (next === state || !next.observed || next.warnedAt === undefined || view.phase !== "warning" || now < view.closeAt) return { state: next };
  return { state: next, guard: { generation: next.generation, inputRevision: next.inputRevision,
    observationSequence: next.observed.sequence, warnedAt: next.warnedAt } };
}

/** A detached Session may suspend only during its existing five-minute warning. */
export function confirmSessionIdleSuspend(state: SessionIdleState, observation: SessionIdleObservation, now: number, validUntil: number):
{ state: SessionIdleState; guard?: SessionIdleSuspendGuard } {
  const next = observeSessionIdle(state, observation, now, validUntil);
  const view = sessionIdleView(next, now);
  if (next === state || !next.observed || next.warnedAt === undefined || view.phase !== "warning" || now >= view.closeAt) return { state: next };
  return { state: next, guard: { generation: next.generation, inputRevision: next.inputRevision,
    observationSequence: next.observed.sequence, warnedAt: next.warnedAt, closeAt: view.closeAt } };
}

/** Compare the guard inside the same write that changes the owned Session to closing. */
export function sessionIdleGuardMatches(state: SessionIdleState, guard: SessionIdleCloseGuard, now: number): boolean {
  return sessionIdleObservationMatches(state, guard, now) && now >= guard.warnedAt + WARNING_GRACE_MS;
}

/** A fresh input, new boot, or expired warning invalidates a pending suspension. */
export function sessionIdleSuspendGuardMatches(state: SessionIdleState, guard: SessionIdleSuspendGuard, now: number): boolean {
  return sessionIdleObservationMatches(state, guard, now) && guard.closeAt === guard.warnedAt + WARNING_GRACE_MS && now < guard.closeAt;
}

/** Apply only after the waking owner verifies the stored Actor snapshot and the authenticated new boot. */
export function restoreSuspendedSessionWarning(previous: SessionIdleState, closeAt: number, generation: string,
  activity: SessionIdleObservation, now: number, validUntil: number): SessionIdleState | undefined {
  if (!generation || generation === previous.generation || previous.idleSince === undefined ||
    previous.warnedAt === undefined || closeAt !== previous.warnedAt + WARNING_GRACE_MS || now >= closeAt) return;
  const restarted = startSessionIdle(generation, previous.inputRevision);
  const current = observeSessionIdle(restarted, activity, now, validUntil);
  if (current.idleSince === undefined) return;
  return { ...current, idleSince: previous.idleSince, warnedAt: previous.warnedAt };
}

function sessionIdleObservationMatches(state: SessionIdleState, guard: SessionIdleCloseGuard, now: number): boolean {
  const observed = state.observed;
  return state.generation === guard.generation && state.inputRevision === guard.inputRevision &&
    observed !== undefined && observed.sequence === guard.observationSequence && state.warnedAt === guard.warnedAt &&
    now < observed.validUntil;
}
