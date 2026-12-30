import { setTimeout as delay } from "node:timers/promises";
import type { GitLabClient } from "@ci-agent/gitlab";
import { SubstrateControlError } from "@ci-agent/runner/src/substrate/control.ts";
import type { Task } from "@ci-agent/shared";
import type { NativeHoverOutcome, NativeViewHoverPort } from "../../ports/review-view-hover.ts";
import type { ActorRun, ActorRunStore } from "./actor-run-store.ts";
import type { ActorRunPlan, SubstrateActorService } from "./actor-service.ts";
import type { SubstrateViewPrewarmReceipts } from "./view-prewarm-receipt.ts";
import type { SubstrateHoverCachePublisher } from "./hover-cache-publisher.ts";
import { hoverPreparedCacheKey, type SubstrateHoverPreparedCache } from "./hover-prepared-cache.ts";
import type { HoverReceiptPartition, SubstrateViewHoverReceipts } from "./view-hover-receipt.ts";
import { reviewStoreDeliveryMs } from "./review-store-budget.ts";

const retryable = new Set([4, 8, 10, 14]);

class HoverDelivered extends Error {
  constructor(readonly result: NativeHoverOutcome) { super("Hover result delivered"); }
}

function hoverCacheOwner(task: Task) {
  // The receipt queries bind both the preparer and the view to this review.
  // A different MR can have the same base, start, head and dependency digest.
  const id = (task.payload as { reviewViewHover?: { reviewTaskId?: unknown } } | undefined)?.reviewViewHover?.reviewTaskId;
  if (typeof id !== "string" || !id) throw new Error("Missing source review for native hover cache");
  return { reviewTaskId: id };
}

interface DispatchDeps {
  project: { id: number; pathWithNamespace: string };
  language?: HoverReceiptPartition;
  partition?: HoverReceiptPartition;
  reviewStoreOnly?: boolean;
  gitlabBaseUrl: string;
  gitlab: Pick<GitLabClient, "getProject" | "getMergeRequest">;
  receipts: Pick<SubstrateViewHoverReceipts, "stage" | "read"> & Partial<Pick<SubstrateViewHoverReceipts, "preparedDependencyDigest">>;
  prewarmReceipts?: Pick<SubstrateViewPrewarmReceipts, "stage" | "read">;
  reviewWaiting?: () => Promise<boolean>;
  preparedCache?: {
    publisher: Pick<SubstrateHoverCachePublisher, "publish">;
    store?: Pick<SubstrateHoverPreparedCache, "get">;
    templateUid(signal: AbortSignal): Promise<string>;
    imageDigest: string;
    preparerDigest: string;
    networkDigest: string;
  };
  actors: Pick<SubstrateActorService, "start">;
  runs: Pick<ActorRunStore, "get">;
  plan(prior: ActorRun | undefined, signal: AbortSignal): Promise<Omit<ActorRunPlan, "taskId" | "runId" | "targetSha">>;
}

export class SubstrateViewHoverDispatcher implements NativeViewHoverPort {
  constructor(private readonly deps: DispatchDeps) {}

  get language() { return this.deps.language; }

  supports(task: Task): boolean {
    const { project } = this.deps;
    return task.trigger === "MR_REVIEW_VIEW_HOVER" && Boolean(task.mergeRequest)
      && (!task.mergeRequest?.sourceProject || task.mergeRequest.sourceProject.id === project.id)
      && task.project.id === project.id && task.project.pathWithNamespace === project.pathWithNamespace;
  }

  async runPrewarm(...[context, input]: Parameters<NonNullable<NativeViewHoverPort["runPrewarm"]>>) {
    const { task, runOwner } = context;
    const { gitlab, project, actors, runs, language, prewarmReceipts, preparedCache } = this.deps;
    if (!this.supports(task) || (language !== "go" && language !== "vue") || !prewarmReceipts || !task.mergeRequest || !task.headSha) {
      throw new Error("Prewarm task is outside native scope");
    }
    const deliveryMs = this.deps.reviewStoreOnly ? reviewStoreDeliveryMs : 0;
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(input.budgetMs + deliveryMs)]);
    const claim = { taskId: task.id, runOwner };
    const [mr, current] = await Promise.all([
      gitlab.getMergeRequest(project.id, task.mergeRequest.iid, signal), gitlab.getProject(project.id, signal),
    ]);
    const refs = mr.diff_refs;
    if (mr.state !== "opened" || mr.project_id !== project.id || mr.source_project_id !== project.id || !refs
      || mr.iid !== task.mergeRequest.iid || refs.head_sha !== task.headSha || refs.base_sha !== input.baseSha
      || (refs.start_sha ?? refs.base_sha) !== input.startSha
      || current.id !== project.id || current.path_with_namespace !== project.pathWithNamespace) {
      throw new Error("Prewarm GitLab project or merge request snapshot changed");
    }
    const pathname = project.pathWithNamespace.split("/").map(encodeURIComponent).join("/");
    const repositoryUrl = `${this.deps.gitlabBaseUrl.replace(/\/$/, "")}/${pathname}.git`;
    signal.throwIfAborted();
    const staged = await prewarmReceipts.stage(claim, { ...input, language, repositoryUrl, headSha: task.headSha },
      this.deps.reviewStoreOnly ? "reviewVue" : this.deps.partition ? language : undefined);
    if (!staged) throw new Error("Prewarm claim or source review changed");
    const { runId } = staged;
    let plan: ActorRunPlan | undefined;
    let templateUid: string | undefined;
    for (;;) {
      signal.throwIfAborted();
      const latest = await prewarmReceipts.read(claim, runId);
      if (!latest) throw new Error("Prewarm claim or source review changed");
      const prior = await runs.get(runId);
      signal.throwIfAborted();
      if (latest.result && (!latest.result.dependencyDigest || !preparedCache)) return latest.result;
      if (latest.result && !prior) throw new Error("Prepared cache producer is no longer active");
      if (latest.result?.dependencyDigest && preparedCache && prior?.progress.state === "running") {
        const { imageDigest, preparerDigest, networkDigest, publisher } = preparedCache;
        const dependencyDigest = latest.result.dependencyDigest;
        templateUid ??= await preparedCache.templateUid(signal);
        const source = await publisher.publish({
          producer: prior, runOwner, templateUid, expiresAt: new Date(Date.now() + 60 * 60_000),
          scope: { projectId: project.id, projectPath: project.pathWithNamespace, language,
            ...(!this.deps.reviewStoreOnly && hoverCacheOwner(task)),
            headSha: staged.headSha, baseSha: staged.baseSha, startSha: staged.startSha,
            dependencyDigest, imageDigest, preparerDigest, networkDigest },
          verifyPreparedClaim: async () => (await prewarmReceipts.read(claim, runId))?.result?.dependencyDigest === dependencyDigest,
        }, signal);
        signal.throwIfAborted();
        if (source) return { ...latest.result, cachePublished: true as const };
      } else if (prior?.progress.state !== "running") {
        if (prior?.progress.state === "cleanup" || prior?.progress.state === "released") throw new Error("Prewarm Actor released before publication");
        plan ??= { ...await this.deps.plan(prior, signal), taskId: claim.taskId, runId, targetSha: staged.headSha };
        const current = await prewarmReceipts.read(claim, runId);
        if (!current) throw new Error("Prewarm claim changed");
        // A receipt can beat the first RUNNING poll. Reconcile it without launching the producer again.
        try { await actors.start(plan, signal, undefined, current.result ? async () => true : this.deps.reviewWaiting); }
        catch (error) { if (!(error instanceof SubstrateControlError) || !retryable.has(error.code)) throw error; }
      }
      await delay(1000, undefined, { signal });
    }
  }

  async run(...[context, input]: Parameters<NativeViewHoverPort["run"]>): ReturnType<NativeViewHoverPort["run"]> {
    if (this.deps.reviewStoreOnly) throw new Error("A review store cannot run hover extraction");
    const { task, runOwner } = context;
    const claim = { taskId: task.id, runOwner };
    const { receipts, gitlab, project, actors, runs, preparedCache, language } = this.deps;
    const { diff, targets, budgetMs, ...options } = input;
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(budgetMs)]);
    if (!this.supports(task) || !task.mergeRequest || task.headSha !== diff.headSha) throw new Error("Hover task is outside native scope");
    const [mergeRequest, current] = await Promise.all([
      gitlab.getMergeRequest(project.id, task.mergeRequest.iid, signal), gitlab.getProject(project.id, signal),
    ]);
    if (mergeRequest.state !== "opened" || mergeRequest.project_id !== project.id || mergeRequest.source_project_id !== project.id
      || mergeRequest.iid !== task.mergeRequest.iid || (mergeRequest.sha ?? mergeRequest.diff_refs?.head_sha) !== diff.headSha
      || current.id !== project.id || current.path_with_namespace !== project.pathWithNamespace) {
      throw new Error("Hover source commit or GitLab project changed");
    }
    const pathname = project.pathWithNamespace.split("/").map(encodeURIComponent).join("/");
    const repositoryUrl = `${this.deps.gitlabBaseUrl.replace(/\/$/, "")}/${pathname}.git`;
    // The Actor starts its own timer after startup and intake. Leave room
    // inside the dispatch cap for startup, timeout cleanup and receipt delivery.
    const actorBudgetMs = language === "vue" ? budgetMs - Math.min(15_000, Math.floor(budgetMs / 10)) : budgetMs;
    const staged = await receipts.stage(claim, { ...options, targets: [...targets], budgetMs: actorBudgetMs,
      repositoryUrl, headSha: diff.headSha, baseSha: diff.baseSha }, diff, this.deps.partition);
    if (!staged) throw new Error("Hover claim or published diff changed");
    const { runId } = staged;
    const readResult = async () => {
      const current = await receipts.read(claim, runId);
      signal.throwIfAborted();
      if (!current) throw new Error("Hover claim or published diff changed");
      return current.result;
    };
    // ActorService checks ownership before allocation and before retrying a
    // timed-out Resume on the same Worker. A delivered receipt ends both.
    const assertOwner = async () => {
      const result = await readResult();
      if (result) throw new HoverDelivered(result);
    };
    let plan: ActorRunPlan | undefined;
    for (;;) {
      signal.throwIfAborted();
      const result = await readResult();
      if (result) return result;
      const prior = await runs.get(runId);
      if (prior?.progress.state === "cleanup" || prior?.progress.state === "released") throw new Error("Hover Actor released without a result");
      if (prior?.progress.state !== "running") {
        if (!plan) {
          const refs = mergeRequest.diff_refs;
          let sourceCache = prior?.sourceCache;
          if (!prior && (language === "go" || language === "vue") && preparedCache?.store && refs?.head_sha === diff.headSha && refs.base_sha === diff.baseSha
            && (refs.start_sha ?? refs.base_sha) === diff.startSha) {
            const dependencyDigest = await receipts.preparedDependencyDigest?.(claim, runId, language, diff);
            if (dependencyDigest) {
              const { imageDigest, preparerDigest, networkDigest } = preparedCache;
              const key = hoverPreparedCacheKey({ projectId: project.id, projectPath: project.pathWithNamespace,
                ...hoverCacheOwner(task),
                language, baseSha: diff.baseSha, startSha: diff.startSha, headSha: diff.headSha,
                dependencyDigest, imageDigest, preparerDigest, networkDigest });
              sourceCache = await preparedCache.store.get(key, await preparedCache.templateUid(signal));
            }
          }
          const configured = await this.deps.plan(prior, signal);
          // A restored worker only needs the authenticated intake and repository rules.
          plan = { ...configured, taskId: claim.taskId, runId, targetSha: diff.headSha,
            ...(sourceCache && { sourceCache, rules: configured.rules.filter(rule => rule.https?.effects) }) };
        }
        try { await actors.start(plan, signal, assertOwner); }
        catch (error) {
          if (error instanceof HoverDelivered) return error.result;
          if (!(error instanceof SubstrateControlError) || !retryable.has(error.code)) throw error;
        }
      }
      await delay(1000, undefined, { signal });
    }
  }
}
