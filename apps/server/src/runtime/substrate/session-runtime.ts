import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createSecretRedactor, type Task } from "@ci-agent/shared";
import type { SubstrateActor, SubstrateControlClient } from "@ci-agent/runner/src/substrate/control.ts";
import type { AuthenticatedGitLabUser } from "../../http/gitlab-user-auth.ts";
import type { SubstrateInteractiveSessions, SubstrateSessionLaunchModel } from "../../session.ts";
import { SessionActionError, sameSessionOpening, type SessionOpening, type TaskStore } from "../../store.ts";
import type { ActorRunPlan, SubstrateActorService } from "./actor-service.ts";
import type { ActorRunStore } from "./actor-run-store.ts";
import { deriveSessionIngressCapability, type SessionBootIdentity } from "./session-boot-proof.ts";
import { SessionActorChannel, type SessionActorEndpoint } from "./session-actor-channel.ts";
import { SubstrateSessionProcess } from "./session-process.ts";
import type { SubstrateSessionIdleStore } from "./session-idle-store.ts";
import type { SessionModelBinding } from "./session-model-store.ts";
import type { SessionTeardownOwner } from "./session-teardown.ts";

type SessionPlan = ActorRunPlan & { sessionId: string };
type Boot = SessionBootIdentity & { bootId: string };

interface NativeSessionRuntimeDeps {
  project: { id: number; pathWithNamespace: string };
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
  private readonly handles = new Set<SubstrateSessionProcess>();

  constructor(private readonly deps: NativeSessionRuntimeDeps) {}

  acceptsProject(projectId: number): boolean { return projectId === this.deps.project.id; }

  async start(task: Task, opening: SessionOpening, user: AuthenticatedGitLabUser, parent: AbortSignal,
    resolveModel: () => Promise<SubstrateSessionLaunchModel>) {
    if (task.project.id !== this.deps.project.id || task.project.pathWithNamespace !== this.deps.project.pathWithNamespace) {
      throw new SessionActionError("task_not_resumable", 409, "Task is outside the configured Substrate Session project");
    }
    const signal = AbortSignal.any([parent, AbortSignal.timeout(90_000)]);
    const assertOpening = () => this.assertOpen(task, opening, user);
    await assertOpening();
    const model = await resolveModel();
    if (!task.headSha || !await this.deps.stageModel({ ...model, sessionId: opening.id, taskId: task.id,
      gitlabUserId: user.id, targetSha: task.headSha, authorizedUntil: new Date(user.accessTokenExpiresAt) })) {
      throw new SessionActionError("session_changed", 409, "Session model binding changed; reopen the terminal");
    }
    const plan = await this.deps.plan(task, opening, user, signal);
    if (plan.runId !== opening.id || plan.sessionId !== opening.id || plan.taskId !== task.id || plan.targetSha !== task.headSha) {
      throw new Error("Invalid native Session launch");
    }
    let actor: SubstrateActor | undefined;
    let boot: Boot | undefined;
    let channel: SessionActorChannel | undefined;
    while (!actor || !boot || !channel) {
      signal.throwIfAborted();
      actor = await this.deps.actors.openSessionActor(plan, assertOpening, signal);
      boot = actor && await this.deps.currentBoot(task.id, opening.id, actor.metadata.uid);
      if (actor && boot) {
        if (boot.headSha !== task.headSha || boot.gitlabUserId !== user.id) throw new Error("Substrate Session boot ownership changed");
        const candidate = await this.channel(task, opening, actor, boot, assertOpening);
        if (await candidate.output(0, signal).catch(() => undefined)) channel = candidate;
        else candidate.close();
      }
      if (!channel) await delay(750, undefined, { signal });
    }
    const owner = { taskId: task.id, sessionId: opening.id, gitlabUserId: user.id, openedAt: opening.createdAt,
      actorUid: actor.metadata.uid, runOwner: randomUUID() };
    try {
      while (!await this.deps.idle.claim(owner, boot.bootId, 25_000)) {
        await assertOpening();
        await delay(500, undefined, { signal });
      }
    } catch (error) { channel.close(); throw error; }
    const boundActor = actor;
    const process = new SubstrateSessionProcess({
      store: this.deps.idle, channel, owner, generation: boot.bootId,
      reserveTeardown: () => this.deps.reserveTeardown(owner),
      checkpointAndSuspend: async stopSignal => {
        await this.deps.control.checkpointActor(boundActor.metadata, stopSignal);
      },
    });
    try { await assertOpening(); }
    catch (error) { channel.close(); throw error; }
    this.handles.add(process);
    process.once("close", () => this.handles.delete(process));
    process.once("transportError", () => this.handles.delete(process));
    return { process, redactor: createSecretRedactor([]) };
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
      || Date.parse(current.expiresAt) <= Date.now() || Date.parse(user.accessTokenExpiresAt) <= Date.now()
      || (lifecycle && (lifecycle.status !== "OPEN" || lifecycle.generation !== (task.generation ?? 1)))) {
      throw new SessionActionError("session_changed", 409, "Session changed; refresh the task");
    }
  }
}
