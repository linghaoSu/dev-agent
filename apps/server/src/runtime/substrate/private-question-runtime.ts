import { setTimeout as delay } from "node:timers/promises";
import type { SubstrateControlClient } from "@ci-agent/runner/src/substrate/control.ts";
import type { ActorRun, ActorRunStore } from "./actor-run-store.ts";
import type { SubstrateActorService } from "./actor-service.ts";
import { buildPrivateQuestionActorPlan } from "./private-question-template.ts";
import type { SubstrateReviewOptions } from "./review-config.ts";
import { ensureActorTemplate, type ActorTemplateControl } from "./review-template.ts";

interface Dependencies {
  atespace: string;
  review: Pick<SubstrateReviewOptions, "workerSelector" | "resources" | "reviewOrigin" | "privateQuestion">;
  control: ActorTemplateControl & Pick<SubstrateControlClient, "getActor">;
  runs: Pick<ActorRunStore, "get">;
  actors: Pick<SubstrateActorService, "start" | "cleanup">;
  onCleanupError(runId: string): void;
}

interface Execution {
  taskId: string;
  runId: string;
  targetSha: string;
  signal: AbortSignal;
  assertLive(): Promise<void>;
  settle(): Promise<boolean>;
}

const RESUMING = 1;
const RUNNING = 2;

export function createPrivateQuestionExecutor(deps: Dependencies) {
  const { review, atespace, control, runs, actors } = deps;
  if (!review.privateQuestion) return;
  const { template, templateVersion, rules } = buildPrivateQuestionActorPlan(atespace, review, review.privateQuestion.codexImage);
  return async ({ taskId, runId, targetSha, signal, assertLive, settle }: Execution): Promise<void> => {
    signal.throwIfAborted();
    await assertLive();
    if (await runs.get(runId)) throw new Error("Private question Actor run already exists");
    const startup = AbortSignal.any([signal, AbortSignal.timeout(80_000)]);
    const actual = await ensureActorTemplate(control, template, startup);
    if (!actual.volumes?.some(volume => volume.name === "workspace" && volume.durableDir != null)) {
      throw new Error("Private question Actor requires a task-owned writable workspace");
    }

    const plan = { taskId, runId, targetSha, atespace, templateVersion, rules, actorTemplate: template.metadata };
    const owns = (run: ActorRun) => run.taskId === taskId && run.targetSha === targetSha &&
      run.actor.atespace === atespace && run.templateVersion === templateVersion && !run.sessionId && !run.reviewScope && !run.sourceCache;
    try {
      let run = await actors.start(plan, startup, assertLive);
      while (run.capacityWait) {
        if (!owns(run) || run.progress.state !== "starting" || !run.progress.actorUid) {
          throw new Error("Private question Actor capacity wait lost its reservation");
        }
        const uid = run.progress.actorUid;
        await delay(500, undefined, { signal: startup });
        run = await actors.start(plan, startup, assertLive);
        if (run.progress.actorUid !== uid) throw new Error("Private question Actor changed during startup");
      }
      if (!owns(run) || !run.progress.actorUid || !["starting", "running"].includes(run.progress.state)) {
        throw new Error("Private question Actor was not bound to this run");
      }
      let running = run.progress.state === "running";
      for (;;) {
        signal.throwIfAborted();
        if (await settle()) return;
        await assertLive();
        const actor = await control.getActor(run.actor, running ? signal : startup);
        if (actor && (actor.metadata.uid !== run.progress.actorUid || actor.metadata.name !== run.actor.name ||
            actor.metadata.atespace !== atespace || actor.actorTemplate.name !== template.metadata.name ||
            actor.actorTemplate.atespace !== atespace || actor.sourceTag)) {
          throw new Error("Private question Actor identity changed");
        }
        if (actor?.status.state === RUNNING) running = true;
        else if (!actor || running || actor.status.state !== RESUMING) {
          if (await settle()) return;
          throw new Error("Private question Actor stopped before reporting");
        }
        await delay(500, undefined, { signal: running ? signal : startup });
      }
    } finally {
      try {
        const run = await runs.get(runId);
        if (run && owns(run)) await actors.cleanup(runId, AbortSignal.timeout(12_000));
      } catch { deps.onCleanupError(runId); }
    }
  };
}
