import { setTimeout as delay } from "node:timers/promises";
import type { GitLabClient } from "@ci-agent/gitlab";
import { SubstrateControlError } from "@ci-agent/runner/src/substrate/control.ts";
import type { Task } from "@ci-agent/shared";
import { reviewViewDiffTaskPayloadOf } from "../../review-view-diff-task-payload.ts";
import type { NativeViewDiffPort } from "../../ports/review-view-diff.ts";
import type { ActorRun, ActorRunStore } from "./actor-run-store.ts";
import type { ActorRunPlan, SubstrateActorService } from "./actor-service.ts";
import type { SubstrateViewDiffReceipts } from "./view-diff-receipt.ts";

const retryable = new Set([4, 8, 10, 14]);

interface DispatchDeps {
  project: { id: number; pathWithNamespace: string };
  gitlabBaseUrl: string;
  gitlab: Pick<GitLabClient, "getProject" | "getMergeRequest">;
  receipts: Pick<SubstrateViewDiffReceipts, "stage" | "active" | "outcome" | "fail">;
  actors: Pick<SubstrateActorService, "start">;
  runs: Pick<ActorRunStore, "get">;
  plan(prior: ActorRun | undefined, signal: AbortSignal): Promise<Omit<ActorRunPlan, "taskId" | "runId" | "targetSha">>;
}

export class SubstrateViewDiffDispatcher implements NativeViewDiffPort {
  constructor(private readonly deps: DispatchDeps) {}

  supports(task: Task): boolean {
    const { project } = this.deps;
    return task.trigger === "MR_REVIEW_VIEW_HOVER" && Boolean(reviewViewDiffTaskPayloadOf(task.payload))
      && Boolean(task.mergeRequest) && (!task.mergeRequest?.sourceProject || task.mergeRequest.sourceProject.id === project.id)
      && task.project.id === project.id && task.project.pathWithNamespace === project.pathWithNamespace;
  }

  async run(...[context, input]: Parameters<NativeViewDiffPort["run"]>): ReturnType<NativeViewDiffPort["run"]> {
    const { task, runOwner } = context;
    const claim = { taskId: task.id, runOwner };
    const { receipts, gitlab, project, actors, runs } = this.deps;
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(12 * 60_000)]);
    try {
      if (!this.supports(task) || !task.mergeRequest || task.headSha !== input.full.headSha) throw new Error("View diff outside admission");
      signal.throwIfAborted();
      const details = await gitlab.getMergeRequest(project.id, task.mergeRequest.iid, signal);
      const current = await gitlab.getProject(project.id, signal);
      if (details.project_id !== project.id || details.source_project_id !== project.id || details.iid !== task.mergeRequest.iid
        || current.id !== project.id || current.path_with_namespace !== project.pathWithNamespace) {
        throw new Error("View diff GitLab project changed");
      }
      const pathname = project.pathWithNamespace.split("/").map(encodeURIComponent).join("/");
      const repositoryUrl = `${this.deps.gitlabBaseUrl.replace(/\/$/, "")}/${pathname}.git`;
      const staged = await receipts.stage(claim, { ...input, repositoryUrl });
      if (!staged) throw new Error("View diff input or claim changed");
      const { runId } = staged;
      let plan: ActorRunPlan | undefined;
      for (;;) {
        signal.throwIfAborted();
        if (!await receipts.active(claim, runId)) throw new Error("View diff task or claim changed");
        const outcome = await receipts.outcome(claim, runId);
        if (outcome) return outcome;
        const prior = await runs.get(runId);
        if (prior?.progress.state === "cleanup" || prior?.progress.state === "released") throw new Error("View diff Actor released");
        if (prior?.progress.state !== "running") {
          plan ??= { ...await this.deps.plan(prior, signal), taskId: claim.taskId, runId, targetSha: staged.full.headSha };
          if (!await receipts.active(claim, runId)) throw new Error("View diff task or claim changed");
          try { await actors.start(plan, signal); }
          catch (error) { if (!(error instanceof SubstrateControlError) || !retryable.has(error.code)) throw error; }
        }
        await delay(1000, undefined, { signal });
      }
    } catch {
      if (!context.signal.aborted) await receipts.fail(claim).catch(() => undefined);
      return { status: "failed" };
    }
  }
}
