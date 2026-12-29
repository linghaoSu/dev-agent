import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { SubstrateControlClient } from "@ci-agent/runner/src/substrate/control.ts";
import type { SubstrateActorService } from "./actor-service.ts";
import { plannotatorChannel, plannotatorTemplate, type PlanActorRequest, type PlanActorResponse } from "./plannotator-channel.ts";
import { PLAN_STARTUP_MS, planActorKey, renewPlanEditor, reservePlanEditor, type PlanActorScope } from "./plannotator-lease.ts";
import { ensureActorTemplate, type ActorTemplateControl } from "./review-template.ts";
import type { SessionActorEndpoint } from "./session-actor-channel.ts";

export type { PlanActorScope };
export interface NativePlanHandle {
  readonly actorUid: string;
  request(input: PlanActorRequest): Promise<PlanActorResponse>;
  stop(): Promise<void>;
}
export interface NativePlanActors {
  project: { id: number; pathWithNamespace: string };
  ensure(input: PlanActorScope & { markdown: string },
    wait?: { resumeId?: string; onPending(id: string): void }): Promise<NativePlanHandle>;
  get(input: PlanActorScope): Promise<NativePlanHandle | undefined>;
  close(): Promise<void>;
}

interface Dependencies {
  project: NativePlanActors["project"];
  atespace: string;
  image: string;
  workerSelector: Record<string, string>;
  db: Parameters<typeof reservePlanEditor>[0];
  control: ActorTemplateControl & Pick<SubstrateControlClient, "getActor">;
  actors: Pick<SubstrateActorService, "start" | "cleanup">;
  readEndpoint(): Promise<SessionActorEndpoint>;
  onCleanupError(runId: string): void;
}

export function createPlanActors(deps: Dependencies): NativePlanActors {
  const { atespace, project, db, actors, control } = deps;
  const { template, version } = plannotatorTemplate(atespace, deps.workerSelector, deps.image);
  type Current = NativePlanHandle & { verify(): Promise<void> };
  type Opening = { id: string; pending: Promise<Current>; ready?: Current };
  const openings = new Map<string, Opening>();
  const shutdown = new AbortController();

  async function cleanup(runId: string) {
    try { await actors.cleanup(runId, AbortSignal.timeout(8000)); }
    catch { deps.onCleanupError(runId); } // The independent DB reaper retains the intent.
  }

  async function launch(scope: PlanActorScope, markdown: string, forget: () => void) {
    const startup = AbortSignal.any([shutdown.signal, AbortSignal.timeout(PLAN_STARTUP_MS)]);
    const actual = await ensureActorTemplate(control, template, startup);
    if (!actual.volumes?.every(volume => volume.systemInfo != null)) throw new Error("Writable plan editor volume");
    startup.throwIfAborted();
    const { plan, retired } = await reservePlanEditor(db, scope, template.metadata, version);
    const lifetime = new AbortController();
    let channel: ReturnType<typeof plannotatorChannel> | undefined;
    let idle: NodeJS.Timeout | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let stopping: Promise<void> | undefined;
    function stop(): Promise<void> {
      return stopping ??= (async () => {
        lifetime.abort();
        clearTimeout(idle);
        clearInterval(heartbeat);
        try { await channel?.stop(); } catch { /* DeleteActor is authoritative. */ }
        channel?.close();
        await cleanup(plan.runId);
        forget();
      })();
    }

    try {
      await Promise.all(retired.map(cleanup));
      startup.throwIfAborted();
      const run = await actors.start(plan, startup);
      const actorUid = run.progress.actorUid;
      if (run.capacityWait || !actorUid || !run.progress.policyUid || !["starting", "running"].includes(run.progress.state) ||
          run.taskId !== plan.taskId || run.runId !== plan.runId || run.templateVersion !== version || run.sourceCache ||
          run.actor.atespace !== atespace || run.targetSha !== scope.planHash || run.sessionId || run.reviewScope) {
        throw new Error("Plan editor unavailable");
      }
      for (;;) {
        const actor = await control.getActor(run.actor, startup);
        if (!actor || actor.metadata.uid !== actorUid || actor.metadata.atespace !== atespace ||
            actor.metadata.name !== run.actor.name || actor.actorTemplate.name !== template.metadata.name ||
            actor.actorTemplate.atespace !== atespace || actor.sourceTag || actor.metadata.deleteTime) {
          throw new Error("Plan editor identity changed");
        }
        if (actor.status.state === 2) break;
        if (actor.status.state !== 1) throw new Error("Plan editor stopped");
        await delay(300, undefined, { signal: startup });
      }
      const live = AbortSignal.any([lifetime.signal, shutdown.signal]);
      const renew = async () => {
        live.throwIfAborted();
        if (!await renewPlanEditor(db, plan, actorUid)) throw new Error("Expired plan editor");
        live.throwIfAborted();
      };
      await renew();
      let pending = false;
      heartbeat = setInterval(() => {
        if (pending) return;
        pending = true;
        void renew().catch(stop).finally(() => { pending = false; });
      }, 10_000).unref();
      const connection = plannotatorChannel(await deps.readEndpoint(), {
        atespace, actorName: run.actor.name, actorUid, artifactId: scope.artifactId, planHash: scope.planHash,
      });
      channel = connection;
      await connection.open(markdown, AbortSignal.any([live, startup]));
      live.throwIfAborted();
      const touch = () => {
        clearTimeout(idle);
        idle = setTimeout(() => { void stop(); }, 300_000).unref();
      };
      touch();
      let root: Promise<PlanActorResponse> | undefined;
      return {
        actorUid, stop,
        async verify() { try { await renew(); } catch (error) { await stop(); throw error; } },
        async request(input: PlanActorRequest) {
          input.signal?.throwIfAborted();
          const signal = input.signal ? AbortSignal.any([input.signal, live]) : live;
          try {
            await renew();
            touch();
            // One CLI page embeds over 20 MiB of assets. Coalesce only this immutable
            // shell within this exact opening, independently of individual tab aborts.
            const result = input.method === "GET" && input.path === "/" && input.body === undefined
              ? await (root ??= connection.request({ method: "GET", path: "/", signal: live })
                .finally(() => { root = undefined; }))
              : await connection.request({ ...input, signal });
            signal.throwIfAborted();
            return result;
          } catch (error) {
            if (!input.signal?.aborted) await stop();
            throw error;
          }
        },
      };
    } catch (error) {
      await stop();
      throw error;
    }
  }

  return {
    project,
    async ensure(scope, wait) {
      shutdown.signal.throwIfAborted();
      if (scope.projectId !== project.id || !scope.markdown || Buffer.byteLength(scope.markdown) > 1_048_576 ||
          createHash("sha256").update(scope.markdown).digest("hex") !== scope.planHash) throw new Error("Invalid plan document");
      const key = planActorKey(atespace, scope);
      const active = openings.get(key);
      // A browser continuation may only join the original opening. Never
      // create or adopt a replacement after failure, shutdown or exit.
      if (wait?.resumeId !== undefined && wait.resumeId !== active?.id) throw new Error("Expired plan opening");
      const id = active?.id ?? randomUUID();
      if (!active?.ready) wait?.onPending(id);
      if (active) { const handle = await active.pending; await handle.verify(); return handle; }
      const forget = (): void => { if (openings.get(key)?.pending === opened) openings.delete(key); };
      const { markdown, ...identity } = scope;
      const opened: Promise<Current> = launch(identity, markdown, forget).catch(error => { forget(); throw error; });
      const entry: Opening = { id, pending: opened };
      openings.set(key, entry);
      entry.ready = await opened;
      return entry.ready;
    },
    async get(scope) {
      if (scope.projectId !== project.id || shutdown.signal.aborted) return;
      // API requests belong to a page already served. Never queue a stale
      // approval or feedback behind the next cold start.
      const handle = openings.get(planActorKey(atespace, scope))?.ready;
      await handle?.verify();
      return handle;
    },
    async close() {
      shutdown.abort();
      await Promise.allSettled([...openings.values()].map(async ({ pending }) => (await pending).stop()));
    },
  };
}
