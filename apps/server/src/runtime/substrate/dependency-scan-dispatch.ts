import { setTimeout as delay } from "node:timers/promises";
import type { GitLabClient } from "@ci-agent/gitlab";
import { SubstrateControlError } from "@ci-agent/runner/src/substrate/control.ts";
import type { IndexScanAnalysis, Task } from "@ci-agent/shared";
import { dependencyScanTaskPayload } from "../../dependency-scan-task-payload.ts";
import type { ProjectGoScanPort, ProjectGoSymbolScan, ProjectIndexSymbolScan, SymbolConsumer } from "../../ports/project-symbol-scan.ts";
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
  receipts: Pick<SubstrateDependencyScanReceipts, "staged" | "stage" | "result" | "indexResult">;
  plan(prior: ActorRun | undefined, signal: AbortSignal): Promise<Omit<ActorRunPlan, "taskId" | "runId" | "targetSha">>;
  indexPlan?(analysis: IndexScanAnalysis, prior: ActorRun | undefined,
    signal: AbortSignal): Promise<Omit<ActorRunPlan, "taskId" | "runId" | "targetSha">>;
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
    const work = this.execution(context, project);
    return {
      resolveHead: work.resolveHead,
      goRefs: async (commit, modules) => {
        const result = await work.wait(commit, modules, id => this.deps.receipts.result(work.claim, id));
        return result.status === "completed" ? { files: result.files } : { error: "Go 符号扫描未完成" };
      },
    };
  }

  forIndex(context: TaskExecutionContext, project: SymbolConsumer): ProjectIndexSymbolScan | undefined {
    if (!this.deps.indexPlan) return undefined;
    const work = this.execution(context, project);
    return {
      resolveHead: work.resolveHead,
      scan: async (commit, modules, analysis) => {
        const { result, index } = await work.wait(commit, modules, id => this.deps.receipts.indexResult(work.claim, id, analysis), analysis);
        if (result.status !== "completed") return {};
        return {
          ...(result.index === "ready" && index ? { index } : {}),
          ...(result.files ? { files: result.files } : {}),
        };
      },
    };
  }

  private execution(context: TaskExecutionContext, project: SymbolConsumer) {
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
      claim,
      resolveHead: async () => {
        signal.throwIfAborted();
        const current = await gitlab.getProject(project.id, signal);
        if (current.id !== project.id || current.path_with_namespace !== project.pathWithNamespace
          || current.default_branch !== project.defaultBranch) throw new Error("Go scan GitLab project or default branch changed");
        const saved = await receipts.staged(claim);
        return saved?.targetSha ?? await gitlab.getBranchHeadSha(project.id, project.defaultBranch);
      },
      wait: async <T>(targetSha: string, modules: string[], read: (runId: string) => Promise<T | undefined>,
        analysis?: IndexScanAnalysis): Promise<T> => {
        signal.throwIfAborted();
        const staged = await receipts.stage(claim, { targetSha, repositoryUrl, modules, ...(analysis ? { analysis } : {}) });
        if (!staged) throw new Error("Dependency scan task claim or staged inputs changed");
        const { runId } = staged;
        const assertOwner = async () => {
          const current = await receipts.staged(claim);
          if (current?.runId !== runId || current.targetSha !== targetSha) throw new Error("Go scan lost its task claim");
        };
        let plan: ActorRunPlan | undefined;
        for (;;) {
          signal.throwIfAborted();
          await assertOwner();
          const result = await read(runId);
          if (result !== undefined) return result;
          const prior = await runs.get(runId);
          if (prior?.progress.state === "cleanup" || prior?.progress.state === "released") {
            throw new Error("Dependency scan Actor was released without a result");
          }
          if (prior?.progress.state !== "running") {
            if (!plan) {
              const inputs = analysis ? await this.deps.indexPlan?.(analysis, prior, signal) : await this.deps.plan(prior, signal);
              if (!inputs) throw new Error("Dependency scan analysis was disabled");
              plan = { ...inputs, taskId: claim.taskId, runId, targetSha };
            }
            try { await actors.start(plan, signal, assertOwner); }
            catch (error) { if (!(error instanceof SubstrateControlError) || !retryableControlErrors.has(error.code)) throw error; }
          }
          await delay(1000, undefined, { signal });
        }
      },
    };
  }
}
