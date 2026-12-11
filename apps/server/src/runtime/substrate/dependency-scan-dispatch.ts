import { setTimeout as delay } from "node:timers/promises";
import type { GitLabClient } from "@ci-agent/gitlab";
import { SubstrateControlError } from "@ci-agent/runner/src/substrate/control.ts";
import type { Task } from "@ci-agent/shared";
import type { ProjectGoScanPort } from "../../modules/project-profile/dependency-scan-runner.ts";
import type { ProjectGoSymbolScan, SymbolConsumer } from "../../modules/project-profile/dependency-symbols.ts";
import { dependencyScanTaskPayload } from "../../modules/project-profile/dependency-task.ts";
import type { TaskExecutionContext } from "../../ports/task-handler.ts";
import type { ActorRun, ActorRunStore } from "./actor-run-store.ts";
import type { ActorRunPlan, SubstrateActorService } from "./actor-service.ts";
import type { SubstrateDependencyScanReceipts } from "./dependency-scan-receipt.ts";

interface DependencyScanDispatchDeps {
  project: Pick<SymbolConsumer, "id" | "pathWithNamespace">;
  gitlabBaseUrl: string;
  gitlab: Pick<GitLabClient, "getProject" | "getBranchHeadSha">;
  runs: Pick<ActorRunStore, "get">;
  actors: Pick<SubstrateActorService, "start">;
  receipts: Pick<SubstrateDependencyScanReceipts, "staged" | "stage" | "result">;
  plan(prior: ActorRun | undefined, signal: AbortSignal): Promise<Omit<ActorRunPlan, "taskId" | "runId" | "targetSha">>;
}
const retryableControlErrors = new Set([4, 8, 10, 14]);

export class SubstrateDependencyScanDispatcher implements ProjectGoScanPort {
  constructor(private readonly deps: DependencyScanDispatchDeps) {}

  supports(task: Task): boolean {
    const { project } = this.deps;
    return task.trigger === "PROFILE_DEPENDENCY_SCAN" && dependencyScanTaskPayload(task.payload)?.kind === "symbols"
      && task.project.id === project.id && task.project.pathWithNamespace === project.pathWithNamespace;
  }

  forProject(context: TaskExecutionContext, project: SymbolConsumer): ProjectGoSymbolScan {
    if (!this.supports(context.task) || context.task.project.id !== project.id
      || context.task.project.pathWithNamespace !== project.pathWithNamespace) {
      throw new Error("Project is outside the Substrate Go symbol scan admission");
    }
    const { gitlab, runs, actors, receipts } = this.deps;
    const claim = { taskId: context.task.id, runOwner: context.runOwner };
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(12 * 60_000)]);
    const repository = project.pathWithNamespace.split("/").map(encodeURIComponent).join("/");
    const repositoryUrl = `${this.deps.gitlabBaseUrl.replace(/\/$/, "")}/${repository}.git`;
    return {
      resolveHead: async () => {
        signal.throwIfAborted();
        const current = await gitlab.getProject(project.id, signal);
        if (current.id !== project.id || current.path_with_namespace !== project.pathWithNamespace
          || current.default_branch !== project.defaultBranch) throw new Error("Go scan GitLab project or default branch changed");
        const saved = await receipts.staged(claim);
        return saved?.targetSha ?? await gitlab.getBranchHeadSha(project.id, project.defaultBranch);
      },
      goRefs: async (targetSha, modules) => {
        signal.throwIfAborted();
        const staged = await receipts.stage(claim, { targetSha, repositoryUrl, modules });
        if (!staged) throw new Error("Go scan task claim or staged inputs changed");
        const { runId } = staged;
        let plan: ActorRunPlan | undefined;
        for (;;) {
          signal.throwIfAborted();
          if ((await receipts.staged(claim))?.runId !== runId) throw new Error("Go scan lost its task claim");
          const result = await receipts.result(claim, runId);
          if (result) return result.status === "completed" ? { files: result.files } : { error: "Go 符号扫描未完成" };
          const prior = await runs.get(runId);
          if (prior?.progress.state === "cleanup" || prior?.progress.state === "released") {
            throw new Error("Go scan Actor was released without a result");
          }
          if (prior?.progress.state !== "running") {
            plan ??= { ...await this.deps.plan(prior, signal), taskId: claim.taskId, runId, targetSha };
            if ((await receipts.staged(claim))?.runId !== runId) throw new Error("Go scan lost its task claim");
            try { await actors.start(plan, signal); }
            catch (error) { if (!(error instanceof SubstrateControlError) || !retryableControlErrors.has(error.code)) throw error; }
          }
          await delay(1000, undefined, { signal });
        }
      },
    };
  }
}
