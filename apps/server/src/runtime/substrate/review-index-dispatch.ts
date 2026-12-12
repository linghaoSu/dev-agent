import { setTimeout as delay } from "node:timers/promises";
import { SubstrateControlError } from "@ci-agent/runner/src/substrate/control.ts";
import type { ReviewIndexFailureStage, SubstrateReviewIndexResult, Task } from "@ci-agent/shared";
import type { ActorRun, ActorRunStore } from "./actor-run-store.ts";
import type { ActorRunPlan, SubstrateActorService } from "./actor-service.ts";
import type { SubstrateReviewIndexReceipts } from "./review-index-receipt.ts";

interface ReviewIndexDependencies {
  project: Pick<Task["project"], "id" | "pathWithNamespace">;
  gitlabBaseUrl: string;
  runs: Pick<ActorRunStore, "get">;
  actors: Pick<SubstrateActorService, "start" | "cleanup">;
  receipts: Pick<SubstrateReviewIndexReceipts, "stage" | "result" | "abandon" | "ownsActiveRun">;
  plan(prior: ActorRun | undefined, signal: AbortSignal): Promise<Omit<ActorRunPlan, "taskId" | "runId" | "targetSha">>;
}
const retryableControlErrors = new Set([4, 8, 10, 14]);

function completedIndexes(result: SubstrateReviewIndexResult | undefined): Map<string, Buffer> | undefined {
  return result?.status === "completed"
    ? new Map(result.indexes.map(({ sha, gzip }) => [sha, Buffer.from(gzip, "base64")])) : undefined;
}

export class SubstrateReviewIndexDispatcher {
  constructor(private readonly deps: ReviewIndexDependencies) {}

  async build(task: Task, runOwner: string, previousHeadSha: string, commits: readonly string[], signal: AbortSignal,
    onFailure?: (stage: ReviewIndexFailureStage) => Promise<void>) {
    const { actors, gitlabBaseUrl, project, receipts, runs } = this.deps;
    if (task.project.id !== project.id || task.project.pathWithNamespace !== project.pathWithNamespace
      || task.trigger !== "MR_UPDATED_REVIEW" || !task.headSha || !task.mergeRequest) return undefined;
    const scope = AbortSignal.any([signal, AbortSignal.timeout(150_000)]);
    const repo = project.pathWithNamespace.split("/").map(encodeURIComponent).join("/");
    const claim = { taskId: task.id, runOwner };
    const input = await receipts.stage(claim, {
      headSha: task.headSha, previousHeadSha, commits: [...commits], repositoryUrl: gitlabBaseUrl.replace(/\/$/, "") + "/" + repo + ".git",
    });
    if (!input) return undefined;
    const lostClaim = new Error("Review index lost its task claim");
    const assertOwner = async () => {
      if (!await receipts.ownsActiveRun(claim, input)) throw lostClaim;
    };
    let plan: ActorRunPlan | undefined;
    try {
      for (;;) {
        scope.throwIfAborted();
        const result = await receipts.result(claim, input);
        if (result) {
          await actors.cleanup(input.runId, AbortSignal.timeout(12_000)).catch(() => undefined);
          if (result.status === "failed" && result.stage) await onFailure?.(result.stage);
          return completedIndexes(result);
        }
        const run = await runs.get(input.runId);
        if (run?.progress.state === "released" || run?.progress.state === "cleanup") return undefined;
        if (run?.progress.state !== "running") {
          plan ??= { ...await this.deps.plan(run, scope), taskId: task.id, runId: input.runId, targetSha: input.headSha };
          try { await actors.start(plan, scope, assertOwner); }
          catch (error) { if (!(error instanceof SubstrateControlError) || !retryableControlErrors.has(error.code)) throw error; }
        } else await assertOwner();
        await delay(500, undefined, { signal: scope });
      }
    } catch (error) {
      if (error === lostClaim) {
        const result = await receipts.result(claim, input);
        if (result) await actors.cleanup(input.runId, AbortSignal.timeout(12_000)).catch(() => undefined);
        return completedIndexes(result);
      }
      if (await receipts.abandon(claim, input.runId).catch(() => false)) {
        await actors.cleanup(input.runId, AbortSignal.timeout(12_000)).catch(() => undefined);
      }
      throw error;
    }
  }
}
