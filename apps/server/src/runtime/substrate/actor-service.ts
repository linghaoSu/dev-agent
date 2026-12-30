import { createHash } from "node:crypto";
import {
  SubstrateControlError, type SubstrateActor, type SubstrateControlClient,
  type SubstrateEgressPolicy, type SubstrateEgressRule, type SubstrateRef,
} from "@ci-agent/runner/src/substrate/control.ts";
import { ActorCacheUnavailable, type ActorRun, type ActorRunCacheSource, type ActorRunProgress, type ActorRunStore } from "./actor-run-store.ts";

type Control = Pick<SubstrateControlClient,
  "getActor" | "createActor" | "getActorEgressPolicy" | "createActorEgressPolicy" | "resumeActor" | "deleteActor">
  & Partial<Pick<SubstrateControlClient, "revertStatelessReview" | "replaceSuspendedActorEgressPolicy" | "getTag">>;

export interface ActorRunPlan {
  runId: string;
  taskId: string;
  sessionId?: string;
  reviewScope?: string;
  atespace: string;
  actorTemplate: SubstrateRef;
  templateVersion: string;
  targetSha: string;
  sourceCache?: ActorRunCacheSource;
  rules: readonly SubstrateEgressRule[];
}

const DEADLINE_EXCEEDED = 4;
const RESOURCE_EXHAUSTED = 8;
const ALREADY_EXISTS = 6;
const NOT_FOUND = 5;
const RESUMING = 1;
const RUNNING = 2;
const SUSPENDING = 3;
const SUSPENDED = 4;

function actorStateLabel(state: number): string {
  switch (state) {
    case RESUMING: return "RESUMING";
    case RUNNING: return "RUNNING";
    case SUSPENDING: return "SUSPENDING";
    case SUSPENDED: return "SUSPENDED";
    default: return `STATE_${state}`;
  }
}

type ActorStartResult = ActorRun & { capacityWait?: true };

function sameRef(left: SubstrateRef, right: SubstrateRef): boolean {
  return left.atespace === right.atespace && left.name === right.name;
}

function grpcCode(error: unknown, code: number): boolean {
  return error instanceof SubstrateControlError && error.code === code;
}

export function substrateActorName(runId: string): string {
  return `ci-agent-${digest(runId).slice(0, 40)}`;
}

function digest(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

// The API fills missing HTTP(S) ports and proto-loader emits default
// fields. Compare effective policies using the supported wire fields.
function policyKey(rules: readonly SubstrateEgressRule[]): string {
  const keys = rules.map(rule => {
    if (rule.https?.tlsEffects) throw new Error("Substrate Actor egress policy contains unexpected TLS credentials");
    const http = rule.http ?? rule.https;
    const target = http ?? rule.tlsPassthrough;
    if (!target) throw new Error("Substrate egress rule has no protocol");
    const protocol = rule.http ? "http" : rule.https ? "https" : "tls_passthrough";
    const ports = target.ports?.all ? "*" : target.ports
      ? [...(target.ports.numbers ?? [])].sort((a, b) => a - b)
      : http ? [protocol === "http" ? 80 : 443] : [];
    const headers = (http?.effects?.replaceHeaders ?? []).map(header => JSON.stringify([
      header.header.toLowerCase(), header.prefix ?? "", header.credentialUri ?? "",
      header.actorJwt ? [[...header.actorJwt.audiences].sort(), header.actorJwt.expirationSeconds ?? "0"] : null,
    ])).sort();
    return JSON.stringify([protocol, [...target.hostnames].sort(), ports, headers]);
  });
  return JSON.stringify(keys.sort());
}

function workerAssignmentKey(actor: SubstrateActor): string | undefined {
  const { workerAssignment, assignedNode, lastAssignedGeneration } = actor.status;
  if (!workerAssignment?.worker?.name || !workerAssignment.workerPodUid || !workerAssignment.workerPod ||
      !workerAssignment.workerNamespace || !workerAssignment.workerPool || !assignedNode) return;
  return JSON.stringify([workerAssignment.worker.name, workerAssignment.workerNamespace, workerAssignment.workerPool,
    workerAssignment.workerPod, workerAssignment.workerPodUid, assignedNode, lastAssignedGeneration]);
}

function assertActor(run: ActorRun, actor: SubstrateActor): void {
  if (!actor.metadata.uid || !sameRef(run.actor, actor.metadata) ||
    !sameRef(run.actorTemplate, actor.actorTemplate) ||
    (run.sourceCache && (!actor.sourceTag || !sameRef(run.sourceCache, actor.sourceTag))) ||
    (run.progress.actorUid && run.progress.actorUid !== actor.metadata.uid)) {
    throw new Error("Substrate Actor identity conflicts with the saved run");
  }
}

function assertPolicy(run: ActorRun, policy: SubstrateEgressPolicy, expectedRules: string): void {
  const identity = policy.metadata;
  if (!identity?.uid || identity.name !== "default" || identity.atespace !== run.actor.atespace ||
    (run.progress.policyUid && run.progress.policyUid !== identity.uid) || policyKey(policy.rules) !== expectedRules) {
    throw new Error("Substrate Actor egress policy conflicts with the saved run");
  }
}

export class SubstrateActorService {
  constructor(private readonly store: ActorRunStore, private readonly control: Control) {}

  async start(plan: ActorRunPlan & { checkCacheBeforeReserve?: boolean }, signal?: AbortSignal, assertOwner?: () => Promise<void>,
    deferResume?: () => Promise<boolean>): Promise<ActorStartResult> {
    signal?.throwIfAborted();
    if (plan.sessionId && !assertOwner) throw new Error("An owned Substrate Session opening is required");
    await assertOwner?.();
    const { atespace, rules, checkCacheBeforeReserve, ...input } = plan;
    // A new review can still fall back to a cold start before reserve pins the template.
    if (checkCacheBeforeReserve && input.sourceCache) await this.checkSource(input.sourceCache, signal);
    // A fresh name is allocated unless the store atomically transfers a parked review.
    const actor = { atespace, name: substrateActorName(input.runId) };
    const expectedRules = policyKey(rules);
    let run = await this.store.reserve({ ...input, actor, planHash: digest(expectedRules) });
    if (run.progress.state === "planned") {
      run = await this.advance(run, { state: "creating" });
    }
    if (run.progress.state === "creating") {
      // Retry only an active run, using the same unique remote name after a
      // missing read. CreateActor uses insert semantics and never replaces it.
      let created = await this.control.getActor(run.actor, signal);
      if (!created) {
        const latest = await this.requireRun(run.runId);
        if (latest.revision !== run.revision) return latest;
        await assertOwner?.();
        if (!checkCacheBeforeReserve && run.sourceCache) await this.checkSource(run.sourceCache, signal);
        created = await this.createActor(run, signal);
      }
      assertActor(run, created);
      run = await this.advance(run, { state: "policy", actorUid: created.metadata.uid });
    }
    if (run.progress.state === "policy") {
      const current = await this.requireActor(run, signal);
      const latest = await this.requireRun(run.runId);
      if (latest.revision !== run.revision) return latest;
      await assertOwner?.();
      const policy = await this.ensurePolicy(run, rules, signal);
      assertPolicy(run, policy, expectedRules);
      run = await this.advance(run, { state: "starting", actorUid: current.metadata.uid, policyUid: policy.metadata.uid });
    }
    if (run.progress.state === "rotating") {
      if (!assertOwner || !run.reviewScope || !this.control.replaceSuspendedActorEgressPolicy) {
        throw new Error("Substrate review handoff requires a current task owner");
      }
      const actor = await this.requireActor(run, signal);
      if (actor.status.state !== SUSPENDED || actor.sourceTag || actor.status.workerAssignment ||
          actor.status.assignedNode || actor.status.snapshots?.length || actor.status.lastAssignedGeneration) {
        throw new Error("Substrate review handoff requires an empty suspended Actor");
      }
      let policy = await this.control.getActorEgressPolicy(run.actor, signal);
      if (!policy || policy.metadata.uid !== run.progress.policyUid) throw new Error("Substrate handoff policy changed");
      await assertOwner();
      // The previous response may have been lost after the new audience was committed.
      if (policyKey(policy.rules) !== expectedRules) {
        policy = await this.control.replaceSuspendedActorEgressPolicy(actor.metadata, policy.metadata, rules, signal);
      }
      assertPolicy(run, policy, expectedRules);
      run = await this.advance(run, { ...run.progress, state: "starting" });
    }
    if (run.progress.state === "starting") {
      run = await this.resume(run, expectedRules, signal, assertOwner, deferResume);
    }
    return run;
  }

  async resumeExistingReview(plan: ActorRunPlan, original: ActorRun, signal: AbortSignal,
    assertOwner: () => Promise<void>): Promise<ActorStartResult> {
    signal.throwIfAborted();
    await assertOwner();
    const run = await this.requireRun(plan.runId);
    const rules = policyKey(plan.rules);
    if (!plan.reviewScope || run.reviewScope !== plan.reviewScope || run.sessionId || run.sourceCache ||
        run.taskId !== plan.taskId || run.targetSha !== plan.targetSha || run.planHash !== digest(rules) ||
        run.actor.atespace !== plan.atespace || !sameRef(run.actor, original.actor) ||
        !sameRef(run.actorTemplate, plan.actorTemplate) || run.templateVersion !== plan.templateVersion ||
        !run.progress.actorUid || run.progress.actorUid !== original.progress.actorUid ||
        !run.progress.policyUid || run.progress.policyUid !== original.progress.policyUid) {
      throw new Error("Substrate review no longer matches its original Actor reservation");
    }
    return run.progress.state === "starting" ? this.resume(run, rules, signal, assertOwner) : run;
  }

  /** A session opening may repeatedly attach to its one Actor, including after native suspend. */
  async openSessionActor(plan: ActorRunPlan & { sessionId: string }, assertOwner: () => Promise<void>,
    signal?: AbortSignal): Promise<SubstrateActor | undefined> {
    signal?.throwIfAborted();
    let run = await this.start(plan, signal, assertOwner);
    if (run.sessionId !== plan.sessionId || run.progress.state === "cleanup" || run.progress.state === "released") {
      throw new Error("Substrate Session Actor opening changed");
    }
    if (run.progress.state !== "running") return;
    run = await this.resume(run, policyKey(plan.rules), signal, assertOwner);
    if (run.progress.state !== "running") return;
    const actor = await this.requireActor(run, signal);
    if (actor.status.state !== RUNNING) return;
    await assertOwner();
    return actor;
  }

  async parkReview(runId: string, signal: AbortSignal): Promise<void> {
    const run = await this.requireRun(runId);
    if (!run.reviewScope || run.sessionId || run.progress.state !== "parking" || !run.progress.actorUid ||
        !run.progress.policyUid || !this.control.revertStatelessReview) throw new Error("Invalid review parking claim");
    const current = await this.requireActor(run, signal);
    await this.control.revertStatelessReview(current.metadata, run.actorTemplate, signal);
    await this.advance(run, { ...run.progress, state: "parked" });
  }

  async cleanup(runId: string, signal?: AbortSignal): Promise<ActorRun | undefined> {
    let run = await this.store.get(runId);
    if (!run || run.progress.state === "released") return run;
    if (run.progress.state === "planned") {
      run = await this.advance(run, { state: "released" });
      if (run.progress.state === "released") return run;
    }
    if (run.progress.state !== "cleanup") run = await this.advance(run, { ...run.progress, state: "cleanup" });
    if (run.progress.state !== "cleanup") return run;
    const existing = await this.control.getActor(run.actor, signal);
    // An absent name is inconclusive when creation was sent without a saved UID.
    if (!existing) return run.progress.actorUid ? this.advance(run, { ...run.progress, state: "released" }) : run;
    assertActor(run, existing);
    if (!run.progress.actorUid) {
      run = await this.advance(run, { ...run.progress, actorUid: existing.metadata.uid });
      if (run.progress.state !== "cleanup" || run.progress.actorUid !== existing.metadata.uid) return run;
    }
    try {
      const deleted = await this.control.deleteActor(existing.metadata, signal);
      assertActor(run, deleted);
    } catch (error) {
      if (!grpcCode(error, NOT_FOUND)) throw error;
    }
    const remaining = await this.control.getActor(run.actor, signal);
    if (!remaining) return this.advance(run, { ...run.progress, state: "released" });
    assertActor(run, remaining);
    return run;
  }

  private async checkSource(source: ActorRunCacheSource, signal?: AbortSignal) {
    const tag = await this.control.getTag?.(source, signal);
    if (!tag && this.control.getTag) throw new ActorCacheUnavailable();
    const snapshot = tag?.status?.snapshot;
    if (!tag || !sameRef(source, tag.metadata) || tag.metadata.uid !== source.uid || tag.metadata.deleteTime || tag.scope !== 1
      || snapshot?.fidelity !== 1 || snapshot.owner !== 2 || snapshot.durableSnapshot?.state !== 2) {
      throw new Error("Native dependency cache Tag changed before Actor creation");
    }
  }

  private async createActor(run: ActorRun, signal?: AbortSignal): Promise<SubstrateActor> {
    const source = run.sourceCache;
    try {
      return await this.control.createActor({ metadata: run.actor, actorTemplate: run.actorTemplate,
        ...(source ? { sourceTag: source } : {}) }, signal);
    } catch (error) {
      if (!grpcCode(error, ALREADY_EXISTS)) throw error;
      return this.requireActor(run, signal);
    }
  }

  private async ensurePolicy(run: ActorRun, rules: readonly SubstrateEgressRule[], signal?: AbortSignal): Promise<SubstrateEgressPolicy> {
    const existing = await this.control.getActorEgressPolicy(run.actor, signal);
    if (existing) return existing;
    try {
      return await this.control.createActorEgressPolicy(run.actor, rules, signal);
    } catch (error) {
      if (!grpcCode(error, ALREADY_EXISTS)) throw error;
      const committed = await this.control.getActorEgressPolicy(run.actor, signal);
      if (!committed) throw error;
      return committed;
    }
  }

  private async requireActor(run: ActorRun, signal?: AbortSignal): Promise<SubstrateActor> {
    const actor = await this.control.getActor(run.actor, signal);
    if (!actor) throw new Error("Substrate Actor was not found for the saved run");
    assertActor(run, actor);
    return actor;
  }

  private async resume(run: ActorRun, expectedRules: string, signal?: AbortSignal,
    assertOwner?: () => Promise<void>, deferResume?: () => Promise<boolean>): Promise<ActorStartResult> {
    const current = await this.requireActor(run, signal);
    await this.requirePolicy(run, expectedRules, signal);
    if (current.status.state === RUNNING) return run.progress.state === "running" ? run
      : this.advance(run, { ...run.progress, state: "running" });
    if (current.status.state === RESUMING || (run.sessionId && current.status.state === SUSPENDING)) return run;
    if (current.status.state !== SUSPENDED) throw new Error("Substrate Actor cannot be started from its current state");
    // Only a suspended Actor needs a new Worker. Keep observing in-flight resumes above.
    if (await deferResume?.()) return { ...run, capacityWait: true };
    const latest = await this.requireRun(run.runId);
    if (latest.revision !== run.revision) return latest;
    await assertOwner?.();
    let actor: SubstrateActor;
    try {
      signal?.throwIfAborted();
      actor = (await this.control.resumeActor(run.actor, signal)).actor;
    } catch (error) {
      // Capacity is a queue wait, so the original Actor and policy remain bound.
      if (grpcCode(error, RESOURCE_EXHAUSTED)) return { ...run, capacityWait: true };
      if (!assertOwner || !grpcCode(error, DEADLINE_EXCEEDED)) throw error;
      return this.reconcileResumeDeadline(run, expectedRules, error, assertOwner, signal);
    }
    return this.recordResumed(run, actor);
  }

  private async reconcileResumeDeadline(run: ActorRun, expectedRules: string, error: unknown,
    assertOwner: () => Promise<void>, signal?: AbortSignal): Promise<ActorRun> {
    signal?.throwIfAborted();
    await assertOwner();
    const active = await this.requireRun(run.runId);
    if (active.revision !== run.revision) return active;
    const assigned = await this.requireActor(run, signal);
    if (assigned.status.state === RUNNING) {
      await this.requirePolicy(run, expectedRules, signal);
      await assertOwner();
      signal?.throwIfAborted();
      return this.recordResumed(run, assigned);
    }
    const assignment = workerAssignmentKey(assigned);
    if (assigned.status.state !== RESUMING || !assignment) throw error;

    // Only a caller that timed out sending Resume can claim this retry. Ordinary
    // RESUMING polls leave the in-flight operation alone.
    const claimed = await this.store.compareAndSet(run.runId, run.revision, run.progress);
    if (!claimed) return this.requireRun(run.runId);
    await this.requirePolicy(claimed, expectedRules, signal);
    const current = await this.requireActor(claimed, signal);
    if (workerAssignmentKey(current) !== assignment) throw error;
    await assertOwner();
    const latest = await this.requireRun(run.runId);
    if (latest.revision !== claimed.revision) return latest;
    signal?.throwIfAborted();
    if (current.status.state === RUNNING) return this.recordResumed(claimed, current);
    if (current.status.state !== RESUMING || current.metadata.version !== assigned.metadata.version) throw error;

    // We retry by name. Check the assignment again after the native resume lease is released.
    let recovered: SubstrateActor;
    try {
      recovered = (await this.control.resumeActor(claimed.actor, signal)).actor;
    } catch (retryError) {
      signal?.throwIfAborted();
      if (!grpcCode(retryError, DEADLINE_EXCEEDED)) throw retryError;
      throw new Error("Substrate Actor did not finish starting after one recovery attempt", { cause: retryError });
    }
    if (workerAssignmentKey(recovered) !== assignment) throw error;
    await assertOwner();
    signal?.throwIfAborted();
    return this.recordResumed(claimed, recovered);
  }

  private async requirePolicy(run: ActorRun, expectedRules: string, signal?: AbortSignal): Promise<void> {
    const policy = await this.control.getActorEgressPolicy(run.actor, signal);
    if (!policy) throw new Error("Saved Substrate Actor egress policy was not found");
    assertPolicy(run, policy, expectedRules);
  }

  private recordResumed(run: ActorRun, actor: SubstrateActor): Promise<ActorRun> {
    assertActor(run, actor);
    return actor.status.state === RUNNING && run.progress.state !== "running"
      ? this.advance(run, { ...run.progress, state: "running" }) : Promise.resolve(run);
  }

  private async advance(run: ActorRun, next: ActorRunProgress): Promise<ActorRun> {
    return await this.store.compareAndSet(run.runId, run.revision, next) ?? this.requireRun(run.runId);
  }

  private async requireRun(runId: string): Promise<ActorRun> {
    const current = await this.store.get(runId);
    if (!current) throw new Error("Substrate Actor run disappeared while reconciling");
    return current;
  }

  /**
   * Probes the Substrate control plane to verify that an Actor recorded as
   * running is still alive. Returns `{ alive: false, reason }` if the Actor was
   * deleted, evicted, OOM-killed, or transitioned out of RUNNING/RESUMING.
   */
  async checkRunning(
    run: ActorRun,
    signal?: AbortSignal,
  ): Promise<{ alive: true } | { alive: false; reason: string }> {
    const actor = await this.control.getActor(run.actor, signal);
    if (!actor) return { alive: false, reason: "Actor 已不存在或被回收" };
    if (actor.metadata.deleteTime) return { alive: false, reason: "Actor 已被删除" };
    if (run.progress.actorUid && actor.metadata.uid !== run.progress.actorUid) {
      return { alive: false, reason: "Actor UID 已变化" };
    }
    if (actor.status.state !== RUNNING && actor.status.state !== RESUMING) {
      return { alive: false, reason: `Actor 状态变为 ${actorStateLabel(actor.status.state)}` };
    }
    return { alive: true };
  }
}
