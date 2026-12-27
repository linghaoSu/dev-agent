import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createSecretRedactor, type Task } from "@ci-agent/shared";
import type { SubstrateActor, SubstrateControlClient } from "@ci-agent/runner/src/substrate/control.ts";
import type { AuthenticatedGitLabUser } from "../../http/gitlab-user-auth.ts";
import type { SubstrateInteractiveSessions, SubstrateSessionLaunchModel } from "../../session.ts";
import { isSubstrateSessionSource, SessionActionError, sameSessionOpening, type SessionOpening, type TaskStore } from "../../store.ts";
import type { ActorRunPlan, SubstrateActorService } from "./actor-service.ts";
import type { ActorRunStore } from "./actor-run-store.ts";
import { deriveSessionIngressCapability, type SessionBootIdentity } from "./session-boot-proof.ts";
import { SessionActorChannel, type SessionActorEndpoint } from "./session-actor-channel.ts";
import { SubstrateSessionProcess } from "./session-process.ts";
import { monitorSubstrateSessionIdle } from "./session-idle-monitor.ts";
import type { SubstrateSessionIdleStore } from "./session-idle-store.ts";
import type { SessionModelBinding } from "./session-model-store.ts";
import type { SessionTeardownOwner } from "./session-teardown.ts";

type Wake = NonNullable<Awaited<ReturnType<SubstrateSessionIdleStore["beginSuspendedWake"]>>>;

/** Only a confirmed volume checkpoint of this exact Session Actor can be resumed. */
export function sessionSnapshot(actor: SubstrateActor, actorUid: string): string {
  const snapshot = actor.status.snapshots?.find(item => item.generation === actor.status.lastAssignedGeneration);
  if (actor.metadata.uid !== actorUid || actor.status.state !== 4 || actor.status.workerAssignment?.workerPodUid
      || !snapshot?.uuid || snapshot.generation <= 0 || snapshot.owner !== 1 || snapshot.fidelity !== 1
      || snapshot.durableSnapshot?.state !== 2) throw new Error("Unconfirmed native Session snapshot");
  return snapshot.uuid;
}

type SessionPlan = ActorRunPlan & { sessionId: string };
type Boot = SessionBootIdentity & { bootId: string };

interface NativeSessionRuntimeDeps {
  project: { id: number; pathWithNamespace: string };
  agyTerminal?: boolean;
  secondary: ReadonlyMap<number, { project: Task["project"]; allowUpdatedReview: boolean }>;
  readEndpoint(): Promise<SessionActorEndpoint>;
  capabilitySecret: Buffer;
  sessions: Pick<TaskStore, "getTask" | "getSession" | "getMergeRequestLifecycle">;
  actors: Pick<SubstrateActorService, "openSessionActor">;
  runs: Pick<ActorRunStore, "get">;
  control: Pick<SubstrateControlClient, "getActor" | "checkpointActor">;
  idle: SubstrateSessionIdleStore;
  plan(task: Task, opening: SessionOpening, user: AuthenticatedGitLabUser, signal: AbortSignal): Promise<SessionPlan>;
  stageModel(binding: SessionModelBinding): Promise<boolean>;
  currentBoot(taskId: string, sessionId: string, actorUid: string): Promise<Boot | undefined>;
  reserveTeardown(owner: SessionTeardownOwner): Promise<boolean>;
}

export class NativeSubstrateSessionRuntime implements SubstrateInteractiveSessions {
  private readonly detached = new AbortController();
  private readonly handles = new Set<SubstrateSessionProcess>();

  constructor(private readonly deps: NativeSessionRuntimeDeps) {}

  acceptsProject(projectId: number, purpose: "terminal" | "ask" = "terminal"): boolean {
    return this.deps.project.id === projectId || (purpose === "terminal" && this.deps.secondary.has(projectId));
  }

  acceptsTask(task: Task): boolean {
    if (task.agent !== "codex") {
      return task.agent === "addon-agy" && this.deps.agyTerminal === true && isSubstrateSessionSource(task) &&
        task.project.id === this.deps.project.id && task.project.pathWithNamespace === this.deps.project.pathWithNamespace;
    }
    if (task.project.id === this.deps.project.id) return task.project.pathWithNamespace === this.deps.project.pathWithNamespace;
    const route = this.deps.secondary.get(task.project.id);
    return !!route && route.project.pathWithNamespace === task.project.pathWithNamespace &&
      !task.privateReviewQuestion && (task.trigger === "SLASH_REVIEW" || task.trigger === "MR_ASSIGNED_REVIEW"
        || (task.trigger === "MR_UPDATED_REVIEW" && route.allowUpdatedReview));
  }

  async start(task: Task, opening: SessionOpening, user: AuthenticatedGitLabUser, parent: AbortSignal,
    resolveModel: () => Promise<SubstrateSessionLaunchModel>,
    holdDetached?: Parameters<SubstrateInteractiveSessions["start"]>[5]) {
    if (!this.acceptsTask(task)) {
      throw new SessionActionError("task_not_resumable", 409, "Task is outside the configured Substrate Session project");
    }
    const signal = AbortSignal.any([parent, AbortSignal.timeout(90_000)]);
    const assertOpening = () => this.assertOpen(task, opening, user);
    await assertOpening();
    const model = await resolveModel();
    if (!task.headSha || !await this.deps.stageModel({ ...model, sessionId: opening.id, taskId: task.id,
      ...(task.agent === "addon-agy" ? { agentAddon: task.agent } : {}),
      gitlabUserId: user.id, targetSha: task.headSha, authorizedUntil: new Date(user.accessTokenExpiresAt) })) {
      throw new SessionActionError("session_changed", 409, "Session model binding changed; reopen the terminal");
    }
    const plan = await this.deps.plan(task, opening, user, signal);
    if (plan.runId !== opening.id || plan.sessionId !== opening.id || plan.taskId !== task.id || plan.targetSha !== task.headSha) {
      throw new Error("Invalid native Session launch");
    }
    const session = { taskId: task.id, sessionId: opening.id, gitlabUserId: user.id, openedAt: opening.createdAt };
    const attempt: { wake?: Wake } = {};
    const assertResume = async () => {
      await assertOpening();
      const run = await this.deps.runs.get(opening.id);
      if (!run?.progress.actorUid || run.progress.state !== "running") return;
      const identity = { ...session, actorUid: run.progress.actorUid };
      const suspension = await this.deps.idle.suspension(identity);
      if (!suspension && !attempt.wake) return;
      if (!suspension || !suspension.snapshotUid) throw new Error("Session suspension is not confirmed");
      const wake = attempt.wake ??= await this.deps.idle.beginSuspendedWake({ ...identity, reservationId: suspension.reservationId }, 95_000);
      if (!wake || wake.actorUid !== identity.actorUid || !await this.deps.idle.ownsWake(wake)) {
        throw new Error("Native Session wake ownership changed");
      }
      const saved = await this.deps.control.getActor(run.actor, signal);
      if (!saved || saved.metadata.uid !== wake.actorUid ||
          (saved.status.state === 4 && sessionSnapshot(saved, wake.actorUid) !== wake.snapshotUid)) {
        throw new Error("Native Session checkpoint changed");
      }
    };
    let actor: SubstrateActor | undefined;
    let boot: Boot | undefined;
    let channel: SessionActorChannel | undefined;
    while (!actor || !boot || !channel) {
      signal.throwIfAborted();
      actor = await this.deps.actors.openSessionActor(plan, assertResume, signal);
      boot = actor && await this.deps.currentBoot(task.id, opening.id, actor.metadata.uid);
      if (actor && boot) {
        if (boot.headSha !== task.headSha || boot.gitlabUserId !== user.id) throw new Error("Substrate Session boot ownership changed");
        const candidate = await this.channel(task, opening, actor, boot, assertOpening);
        if (await candidate.output(0, signal).catch(() => undefined)) channel = candidate;
        else candidate.close();
      }
      if (!channel) await delay(750, undefined, { signal });
    }
    const { wake } = attempt;
    const owner = { ...session, actorUid: actor.metadata.uid, runOwner: wake?.wakeOwner ?? randomUUID() };
    try {
      if (wake) {
        while (!await this.deps.idle.completeSuspendedWake(wake, await channel.activity(signal), 12_000)) {
          await assertResume();
          await delay(500, undefined, { signal });
        }
      }
      while (!await this.deps.idle.claim(owner, boot.bootId, 25_000)) {
        await assertOpening();
        await delay(500, undefined, { signal });
      }
    } catch (error) { channel.close(); throw error; }
    const boundActor = actor;
    const process = new SubstrateSessionProcess({
      store: this.deps.idle, channel, owner, generation: boot.bootId,
      reserveTeardown: () => this.deps.reserveTeardown(owner),
      suspendDetached: async (handle, activity, leaseMs) => {
        const release = holdDetached?.(handle);
        if (!release) return false;
        let retired = false;
        try {
          const reserved = await this.deps.idle.reserveSuspension(owner, activity, leaseMs);
          if (!reserved) return false;
          retired = true;
          await handle.detach();
          this.handles.delete(handle);
          const saved = await this.deps.control.checkpointActor(boundActor.metadata, AbortSignal.timeout(90_000));
          const snapshotUid = sessionSnapshot(saved, owner.actorUid);
          if (!await this.deps.idle.confirmSuspension(owner, reserved.reservationId, snapshotUid)) {
            throw new Error("Native Session suspension ownership changed");
          }
          return true;
        } finally { release(retired); }
      },
      checkpointAndSuspend: async stopSignal => {
        await this.deps.control.checkpointActor(boundActor.metadata, stopSignal);
      },
    });
    try { await assertOpening(); }
    catch (error) { channel.close(); throw error; }
    this.handles.add(process);
    const forget = () => { this.handles.delete(process); };
    process.once("close", forget);
    process.once("transportError", forget);
    return { process, redactor: createSecretRedactor([]) };
  }

  /** Recover activity reads only. No WebTTY transport, user identity or model grant is created. */
  private async observeDetached(atespace: string, owner: Awaited<ReturnType<SubstrateSessionIdleStore["detachedObservers"]>>[number]) {
    const signal = AbortSignal.any([this.detached.signal, AbortSignal.timeout(5000)]);
    const actor = await this.deps.control.getActor({ atespace, name: owner.actorName }, signal);
    if (actor?.status.state !== 2 || actor.metadata.uid !== owner.actorUid) return;
    const [boot, task] = await Promise.all([
      this.deps.currentBoot(owner.taskId, owner.sessionId, owner.actorUid), this.deps.sessions.getTask(owner.taskId),
    ]);
    if (!boot || boot.gitlabUserId !== owner.gitlabUserId || !task || !this.acceptsTask(task) ||
        boot.headSha !== task.headSha) return;
    const opening = { id: owner.sessionId, createdAt: owner.openedAt };
    const channel = await this.channel(task, opening, actor, boot, async () => {
      const current = await this.deps.sessions.getSession(owner.taskId);
      if (!current || current.status !== "OPEN" || !sameSessionOpening(current, opening) ||
          current.gitlabUserId !== owner.gitlabUserId) throw new Error("Detached Session changed");
    });
    let started = false;
    try {
      const activity = await channel.activity(signal);
      const recovered = await this.deps.idle.recoverObserver(owner, activity);
      if (!recovered) return;
      started = true;
      void monitorSubstrateSessionIdle({
        store: this.deps.idle, owner: recovered, generation: boot.bootId, signal: this.detached.signal,
        readActivity: pulse => channel.activity(pulse), publish: () => {},
        prepareIdleClose: () => this.deps.reserveTeardown(recovered),
        finishIdleClose: async () => {
          const stop = AbortSignal.timeout(90_000);
          await channel.stop(stop);
          await this.deps.control.checkpointActor(actor.metadata, stop);
        },
      }).catch(() => { /* Expired leases are reclaimed on the next sweep. */ }).finally(() => channel.close());
    } finally { if (!started) channel.close(); }
  }

  /** Reconcile a lost suspend acknowledgement without issuing another stop or resume. */
  async reconcileSuspensions(atespace: string): Promise<void> {
    const orphans = await this.deps.idle.detachedObservers(atespace);
    await Promise.allSettled(orphans.map(owner => this.observeDetached(atespace, owner)));
    const pending = await this.deps.idle.pendingSuspensions(atespace);
    await Promise.all(pending.map(async owner => {
      if (!owner.snapshotUid) {
        const actor = await this.deps.control.getActor({ atespace, name: owner.actorName }, AbortSignal.timeout(3000));
        if (!actor || actor.status.state !== 4) return;
        const snapshot = sessionSnapshot(actor, owner.actorUid);
        if (!await this.deps.idle.confirmSuspension(owner, owner.reservationId, snapshot)) return;
      }
      await this.deps.idle.closeSuspended(owner);
    }));
  }

  async prepareClose(taskId: string, opening: SessionOpening): Promise<void> {
    const [run, current] = await Promise.all([this.deps.runs.get(opening.id), this.deps.sessions.getSession(taskId)]);
    if (run?.taskId === taskId && run.sessionId === opening.id && run.progress.actorUid &&
        current?.gitlabUserId && sameSessionOpening(current, opening)) {
      await this.deps.reserveTeardown({ taskId, sessionId: opening.id, openedAt: opening.createdAt,
        actorUid: run.progress.actorUid, gitlabUserId: current.gitlabUserId });
    }
  }

  async close(taskId: string, opening: SessionOpening): Promise<void> {
    const run = await this.deps.runs.get(opening.id);
    if (run?.taskId !== taskId || run.sessionId !== opening.id || !run.progress.actorUid) return;
    const signal = AbortSignal.timeout(90_000);
    const actor = await this.deps.control.getActor(run.actor, signal);
    if (!actor || actor.metadata.uid !== run.progress.actorUid) return;
    if (actor.status.state === 4) {
      await this.deps.control.checkpointActor(actor.metadata, signal);
      return;
    }
    const [boot, task] = await Promise.all([
      this.deps.currentBoot(taskId, opening.id, actor.metadata.uid), this.deps.sessions.getTask(taskId),
    ]);
    if (!boot || !task) throw new Error("Could not verify the Session Actor before closing");
    const channel = await this.channel(task, opening, actor, boot, async () => { throw new Error("Session has closed"); });
    try {
      await channel.stop(signal);
      await this.deps.control.checkpointActor(actor.metadata, signal);
    } finally { channel.close(); }
  }

  async detachAll(): Promise<void> {
    this.detached.abort();
    await Promise.all([...this.handles].map(process => process.detach()));
    this.handles.clear();
  }

  private async channel(task: Task, opening: SessionOpening, actor: SubstrateActor, boot: Boot, assertOpening: () => Promise<void>) {
    const { uid: actorUid, atespace, name: actorName } = actor.metadata;
    return new SessionActorChannel({ endpoint: await this.deps.readEndpoint(),
      binding: { atespace, actorName, actorUid, sessionId: opening.id, generation: boot.bootId,
        capability: deriveSessionIngressCapability(this.deps.capabilitySecret, boot, boot.bootId) },
      assertAccess: async operation => {
        if (operation !== "stop") await assertOpening();
        const current = await this.deps.currentBoot(task.id, opening.id, actorUid);
        if (current?.bootId !== boot.bootId || current?.gitlabUserId !== boot.gitlabUserId) {
          throw new Error("Substrate Session generation changed");
        }
      },
    });
  }

  private async assertOpen(task: Task, opening: SessionOpening, user: AuthenticatedGitLabUser): Promise<void> {
    const [current, lifecycle] = await Promise.all([
      this.deps.sessions.getSession(task.id),
      task.mergeRequest && this.deps.sessions.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid),
    ]);
    if (!current || current.status !== "OPEN" || !sameSessionOpening(current, opening) || current.gitlabUserId !== user.id
      || (task.agent === "addon-agy" && (current.agent !== task.agent || lifecycle?.headSha !== task.headSha))
      || Date.parse(current.expiresAt) <= Date.now() || Date.parse(user.accessTokenExpiresAt) <= Date.now()
      || (lifecycle && (lifecycle.status !== "OPEN" || lifecycle.generation !== (task.generation ?? 1)))) {
      throw new SessionActionError("session_changed", 409, "Session changed; refresh the task");
    }
  }
}
