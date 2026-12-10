/**
 * 审查视图生成任务（`MR_REVIEW_VIEW`）的准备段（consolidation-plan-2026-11「1.2 的 MR 拆分」M8d-2；
 * 共享笔记 phase1-1.2-m8d-rounds-interface 第 2、3 节）。
 * 由 worker.ts 原样搬来：快照要读的提交（reviewViewSnapshotShas）、prepareReviewViewTaskRun 及其调用的
 * publishReviewViewDiff / attachReviewViewLineage / precomputeReviewViewComparisons / enqueueReviewViewHover /
 * computeReviewViewHoverIn / reviewViewBaseline，再加 prepareRun 里紧随其后的代码索引与 writeReviewViewInputs，
 * 以及完成段也用的 reviewViewCodeIndex。
 * worker 的 `this.store` / `this.config` / `this.preparation.*` / `this.reviewViewTasks()` 改由 ReviewViewPrepareDeps 注入，
 * 其余逐行不变。由视图的 agent 处理器（view-agent-task.ts）的 snapshotShas / prepare 调用（M8d-3 起；M8d-2 时由 worker 内联调用）。
 */
import { DEFAULT_SYSTEM_LOCALE, type Task } from "@ci-agent/shared";

import { reviewViewConfig, reviewViewHoverConfig, type AppConfig } from "../../config.ts";
import type { TaskEnqueuePort } from "../../ports/task-enqueue.ts";
import type { AgentInputWriter } from "../../ports/task-handler.ts";
import { codeIndexStoreFor, type CodeIndex } from "../../services/code-index/code-index.ts";
import type { ReviewViewRecord, TaskStore } from "../../store.ts";
import { computeComparisonDiff, precomputedComparisons, reviewViewDiffKey } from "./commits.ts";
import { trackPreviousFindings } from "./finding-track.ts";
import { computeReviewViewHover, reviewViewHoverDepsFor, type ReviewViewHoverDeps, type ReviewViewHoverInput } from "./hover.ts";
import { planHoverTargets } from "./hover-index.ts";
import { activeReviewViewHoverTask, ensureReviewViewHoverTask } from "./hover-task.ts";
import { reviewViewHoverDiffRef, type ReviewViewHoverDiffStore } from "./hover-diff-store.ts";
import { savedRunnerRoute } from "../../runner-route.ts";
import { resolveProjectIgnoreRules } from "./ignore-rules.ts";
import { gitLineMapper } from "./incremental.ts";
import { computeReviewViewLineage, previousReviewViewWithDiff } from "./lineage.ts";
import {
  ignoredFileCount,
  prepareReviewViewRun,
  reviewResultOfLogs,
  writeReviewViewInputs,
  type PreparedReviewViewRun,
  type PrepareReviewViewRunInput,
  type ReviewViewGitLabClient,
} from "./run.ts";
import { browserRunSourceOf } from "./run-evidence.ts";
import { bindOpenStartedReviewViewTask, reviewViewTaskPayloadOf } from "./task.ts";

/** 准备段从平台拿的东西（原来是 worker 的字段与方法）。 */
export interface ReviewViewPrepareDeps {
  store: TaskStore;
  config: AppConfig;
  /** 原 `this.preparation.gitlabClient`。 */
  gitlabClient?: ReviewViewGitLabClient | undefined;
  /** 原 `this.reviewViewTasks()`：只建任务不入队。 */
  tasks: TaskEnqueuePort;
  runHoverContainer: ReviewViewHoverDeps["run"];
  hoverDiffs: ReviewViewHoverDiffStore | undefined;
  /** 原 `this.preparation.enqueueTask`。 */
  enqueueTask?: ((taskId: string) => Promise<void>) | undefined;
  /** 原 `this.preparation.reviewViewHover`（测试注入用），没给时用 computeReviewViewHover。 */
  computeHover?: ((input: ReviewViewHoverInput, deps: ReviewViewHoverDeps) => Promise<unknown>) | undefined;
  /** 阶段二 2.3-4：agent 输入文件的写入器（任务上下文的 agentInputs）；必填，漏接时在类型检查阶段暴露。 */
  inputs: AgentInputWriter;
  /**
   * 阶段二 2.3-5a：服务端用 git 读取的工作区（prepare 入参的 workspacePath），不读 task.workspacePath。
   * 缺失时由 prepareReviewViewRun 照旧拒绝（「no prepared merge request workspace」），不回落到任务上的路径。
   */
  workspacePath: string | undefined;
}

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The commits a view or comparison reads besides its head: base, start, the head it is compared with. */
export async function reviewViewSnapshotShas(store: TaskStore, task: Task): Promise<string[]> {
  const shas: string[] = [];
  const addView = (view: ReviewViewRecord | undefined) => {
    if (!view) return;
    shas.push(view.headSha, view.baseSha, view.startSha);
  };
  const viewId = reviewViewTaskPayloadOf(task.payload)?.viewId;
  if (viewId) {
    const view = await store.getReviewView(viewId);
    addView(view);
    if (view) {
      // review-view-design §19.5.1: the previous view with a diff, whose head the lineage maps lines from.
      addView(await previousReviewViewWithDiff(store, view));
      // review-view-design §16.3: the previous READY view an incremental run maps lines from.
      const [baseline] = await store.listReviewViews({
        projectId: view.projectId,
        mergeRequestIid: view.mergeRequestIid,
        generation: view.generation,
        statuses: ["READY"],
        excludeHeadSha: view.headSha,
      });
      addView(baseline);
    }
  }
  // The hover lane's tasks (hover, pre-warm, on-demand diff) name their commits in modules/review-view/hover-lane.ts (1.2 M8b),
  // a comparison in its agent handler's snapshotShas (modules/review-view/compare-agent-task.ts, 1.2 M8c-2).
  return [...new Set(shas.filter((sha): sha is string => Boolean(sha)))];
}

/**
 * Prepare half of an `MR_REVIEW_VIEW` run (review-view-design §2): the row
 * must still be waiting for THIS task, then the diff snapshot, findings and
 * linked issues are gathered and written into the workspace for the agent.
 * Then (was worker prepareRun, right after) review-view-design §18.5 ②③: the head's code index,
 * for the planning hints and the graph evidence checks.
 */
export async function prepareReviewViewTask(deps: ReviewViewPrepareDeps, task: Task): Promise<PreparedReviewViewRun> {
  const reviewViewRun = await prepareReviewViewTaskRun(deps, task);
  if (!reviewViewRun.generatedOnly) {
    const codeIndex = await reviewViewCodeIndex(deps, task, reviewViewRun, "规划与证据核实");
    if (codeIndex) {
      reviewViewRun.codeIndex = codeIndex;
      // review-view-design §18.15: a single round learns the hunk links and entry hints from its manifest; prepare wrote it without them.
      if (!reviewViewRun.batched) await writeReviewViewInputs(reviewViewRun.inputs, reviewViewRun.diff, reviewViewRun.context, codeIndex);
    }
  }
  return reviewViewRun;
}

async function prepareReviewViewTaskRun(deps: ReviewViewPrepareDeps, task: Task): Promise<PreparedReviewViewRun> {
  const payload = reviewViewTaskPayloadOf(task.payload);
  if (!payload) {
    throw new Error("Review view task payload is missing");
  }
  let view = await deps.store.getReviewView(payload.viewId);
  if (view?.status === "DEFERRED" && !view.viewTaskId && payload.generationTrigger === "open") {
    // review-view-design §20.5: a start that stopped between creating this task and binding it;
    // the recovery sweep enqueued the task first. Finish the start here.
    view = (await bindOpenStartedReviewViewTask(deps.store, view, { id: task.id, reviewTaskId: payload.reviewTaskId })) ?? (await deps.store.getReviewView(payload.viewId));
    if (view?.viewTaskId === task.id) {
      await deps.store.addLog(task.id, "system", `Review view ${payload.viewId} bound to this task (its first open was interrupted before binding)`);
    }
  }
  if (!view || view.status !== "GENERATING" || view.viewTaskId !== task.id) {
    throw new Error(`Review view ${payload.viewId} is no longer waiting for this task`);
  }
  const reviewLogs = await deps.store.getLogs(payload.reviewTaskId);
  if (reviewLogs.length === 0) {
    await deps.store.addLog(task.id, "system", `Review task ${payload.reviewTaskId} has no logs; the view gets no review findings`);
  }
  const baseline = await reviewViewBaseline(deps, view, payload.coldStart, task.outputLocale);
  // review-view-design §18.2.3: read once here; the snapshot keeps what each file matched.
  const ignoreRules = await resolveProjectIgnoreRules(deps.store, task.project);
  const browserRuns = task.mergeRequest
    ? browserRunSourceOf({ store: deps.store, config: deps.config, projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid })
    : undefined;
  const prepared = await prepareReviewViewRun({
    task,
    view,
    inputs: deps.inputs,
    workspacePath: deps.workspacePath,
    reviewLogs,
    ignoreRules,
    config: deps.config,
    client: deps.gitlabClient,
    log: (message) => deps.store.addLog(task.id, "system", message),
    ...baseline,
    ...(browserRuns ? { browserRuns } : {}),
  });
  const ignored = ignoredFileCount(prepared.diff);
  if (ignored > 0) {
    await deps.store.addLog(task.id, "system", `Review view ${view.id}: ignore rules left ${ignored} file${ignored === 1 ? "" : "s"} to the generated files`);
  }
  if (prepared.incremental?.kind === "full" && !prepared.incremental.silent) {
    await deps.store.addLog(task.id, "system", `Review view ${view.id}: full recompute, ${prepared.incremental.reason}`);
  }
  await publishReviewViewDiff(deps, task, prepared);
  await enqueueReviewViewHover(deps, task, prepared);
  const hunks = prepared.diff.files.reduce((sum, file) => sum + file.hunks.length, 0);
  await deps.store.addLog(
    task.id,
    "system",
    prepared.generatedOnly
      ? `Review view ${view.id}: all ${hunks} hunks are in generated files; finishing without an agent run`
      : prepared.batched
        ? `Review view ${view.id}: ${prepared.diff.files.length} files, ${hunks} hunks exceed one round ` +
          `(${prepared.budget.maxChangedLines} lines / ${prepared.budget.maxFiles} files); organizing in batches, ` +
          `${prepared.findings.length} findings, ${prepared.context.issues.length} linked issues`
        : `Review view ${view.id} inputs written: ${prepared.diff.files.length} files, ${hunks} hunks, ` +
          `${prepared.findings.length} findings, ${prepared.context.issues.length} linked issues`,
  );
  return prepared;
}

/**
 * review-view-design §19.2: the diff goes on the row before any agent round, so the file view
 * opens while the units are still being organized (and stays readable if
 * they fail). Only while the row still waits for this task; a failed write
 * is logged and the run goes on — READY writes the diff again.
 */
async function publishReviewViewDiff(deps: ReviewViewPrepareDeps, task: Task, prepared: PreparedReviewViewRun): Promise<void> {
  await attachReviewViewLineage(deps, task, prepared);
  try {
    const written = await deps.store.updateReviewView(
      prepared.view.id,
      { diff: prepared.diff },
      { statuses: ["GENERATING"], viewTaskId: task.id },
    );
    if (written) {
      await deps.store.addLog(task.id, "system", `Review view ${prepared.view.id}: diff published; the file view is available`);
    }
  } catch (error) {
    await deps.store.addLog(task.id, "system", `Review view ${prepared.view.id}: publishing the diff early failed: ${messageFromError(error)}`).catch(() => undefined);
  }
  await precomputeReviewViewComparisons(deps, task, prepared);
}

/**
 * review-view-design §19.5.1: the diff's lineage against the MR's previous view with a diff, so
 * a reader's 已看 can follow them here. Line overlaps need the previous head
 * in the snapshot; without it only same-content hunks are paired. Never
 * fails the view.
 */
async function attachReviewViewLineage(deps: ReviewViewPrepareDeps, task: Task, prepared: PreparedReviewViewRun): Promise<void> {
  try {
    const previous = await previousReviewViewWithDiff(deps.store, prepared.view);
    if (!previous?.diff) return;
    const mapper = await gitLineMapper(prepared.workspacePath, previous.headSha, prepared.view.headSha).catch(async (error: unknown) => {
      await deps.store.addLog(task.id, "system", `Review view ${prepared.view.id}: previous head ${previous.headSha.slice(0, 8)} unreadable, lineage by content only: ${messageFromError(error)}`).catch(() => undefined);
      return undefined;
    });
    prepared.diff.lineage = computeReviewViewLineage(prepared.diff, { viewId: previous.id, diff: previous.diff }, mapper);
    // review-view-design §19.6.1: the previous review's findings, judged against this head (no token spent).
    if (previous.reviewTaskId !== prepared.view.reviewTaskId) {
      const previousFindings = reviewResultOfLogs(await deps.store.getLogs(previous.reviewTaskId)).findings;
      if (previousFindings.some((finding) => finding.location)) {
        prepared.diff.findingTrack = trackPreviousFindings({
          previous: {
            viewId: previous.id,
            headSha: previous.headSha,
            findings: previousFindings,
            noteUrls: new Map((previous.findingDiscussions ?? []).map((entry) => [entry.findingIndex, entry.noteUrl])),
          },
          current: prepared.findings,
          mapper,
        });
      }
    }
  } catch (error) {
    await deps.store.addLog(task.id, "system", `Review view ${prepared.view.id}: lineage failed: ${messageFromError(error)}`).catch(() => undefined);
  }
}

/**
 * review-view-design §19.3.2: the newest commits' diffs, while the view's snapshot is at hand —
 * a reader picking one of them in the version switch rarely waits. A few
 * seconds of git; a failure only costs the reader a wait later.
 */
async function precomputeReviewViewComparisons(deps: ReviewViewPrepareDeps, task: Task, prepared: PreparedReviewViewRun): Promise<void> {
  // review-view-design §19.5.2: also「自上次查看以来」from each earlier version's head.
  const pairs = [
    ...precomputedComparisons(prepared.diff),
    ...(prepared.diff.lineage?.heads ?? []).slice(0, 5).filter((sha) => sha !== prepared.diff.headSha).map((sha) => ({ fromSha: sha, toSha: prepared.diff.headSha })),
  ];
  let done = 0;
  for (const { fromSha, toSha } of pairs) {
    const key = reviewViewDiffKey(fromSha, toSha);
    try {
      if ((await deps.store.getReviewViewDiff(prepared.view.id, key))?.status === "READY") continue;
      const computed = await computeComparisonDiff({
        cwd: prepared.workspacePath,
        fromSha,
        toSha,
        full: prepared.diff,
        ...(prepared.diffOptions ? { options: prepared.diffOptions } : {}),
      });
      const saved = await deps.store.saveReviewViewDiff({ viewId: prepared.view.id, key, fromSha, toSha, status: "READY", diff: computed.diff, map: computed.map });
      if (!saved) return;
      done += 1;
    } catch (error) {
      await deps.store.addLog(task.id, "system", `Review view ${prepared.view.id}: commit ${toSha.slice(0, 8)} diff failed: ${messageFromError(error)}`).catch(() => undefined);
    }
  }
  if (pairs.length > 0) {
    await deps.store.addLog(task.id, "system", `Review view ${prepared.view.id}: ${done} of ${pairs.length} commit diffs precomputed`).catch(() => undefined);
  }
}

/**
 * review-view-design §18.8.5: hover types and new diagnostics run in their own queued task
 * (`MR_REVIEW_VIEW_HOVER`) beside the agent and never delay READY; a result
 * that lands after READY shows on the next refresh. A view with nothing to
 * hover but an `unavailable` verdict (another language) gets it inline —
 * no container runs for that. Never fails the view task.
 */
async function enqueueReviewViewHover(deps: ReviewViewPrepareDeps, task: Task, prepared: PreparedReviewViewRun): Promise<void> {
  const { hoverDiffs } = deps;
  if (!hoverDiffs) return;
  const log = (message: string) => deps.store.addLog(task.id, "system", message).catch(() => undefined);
  try {
    if (planHoverTargets(prepared.diff).targets.length === 0) {
      await computeReviewViewHoverIn(deps, task, { viewId: prepared.view.id, viewTaskId: task.id, projectId: prepared.view.projectId, workspacePath: prepared.workspacePath, diff: prepared.diff });
      return;
    }
    const ref = reviewViewHoverDiffRef(prepared.view, task, task.id);
    if (!ref) return;
    const usePostgres = savedRunnerRoute(task) === "ax";
    const active = await activeReviewViewHoverTask(deps.store, prepared.view, (_task, payload) => payload.viewTaskId === task.id);
    if (active) return;
    const backend = await hoverDiffs.write(ref, prepared.diff, usePostgres);
    if (!backend) {
      await log(`Review view ${prepared.view.id}: hover handoff unavailable; optional hover skipped`);
      return;
    }
    if ((await deps.store.getReviewView(ref.viewId))?.viewTaskId !== task.id) {
      await hoverDiffs.remove(ref, backend);
      return;
    }
    const ensured = await ensureReviewViewHoverTask({ store: deps.store, tasks: deps.tasks, view: prepared.view, diff: prepared.diff,
      sourceTask: task, nonce: task.id, handoff: backend });
    if (!ensured) {
      await hoverDiffs.remove(ref, backend);
      return;
    }
    // A failed dispatch leaves both the PENDING task and its handoff for the normal process reclaim sweep.
    if (ensured.created) await deps.enqueueTask?.(ensured.task.id);
    await log(`Review view ${prepared.view.id}: hover types ${ensured.created ? "queued as" : "already in"} task ${ensured.task.id}`);
  } catch (error) {
    await log(`类型信息任务创建失败：${messageFromError(error)}`);
  }
}

/** review-view-design §18.8.5: computes a view's hover index; resolves once the prepare budget is over. False when hover types are off. */
async function computeReviewViewHoverIn(
  deps: ReviewViewPrepareDeps,
  task: Task,
  input: ReviewViewHoverInput,
): Promise<boolean> {
  const hoverConfig = reviewViewHoverConfig(deps.config);
  if (!hoverConfig) return false;
  const compute = deps.computeHover ?? computeReviewViewHover;
  await compute(input, reviewViewHoverDepsFor({ store: deps.store, config: deps.config, task }, { run: deps.runHoverContainer })).catch((error: unknown) =>
    deps.store.addLog(task.id, "system", `类型信息计算失败：${error instanceof Error ? error.message : String(error)}`).catch(() => undefined),
  );
  return true;
}

/**
 * review-view-design §16.3: the lifecycle's latest READY view on another head, which an
 * incremental run starts from, with the logs of the review it was built
 * for (its findings are matched to this review's).
 */
async function reviewViewBaseline(
  deps: ReviewViewPrepareDeps,
  view: ReviewViewRecord,
  coldStart: boolean,
  outputLocale: Task["outputLocale"],
): Promise<Pick<PrepareReviewViewRunInput, "baseline" | "noBaselineReason" | "compareBaseline">> {
  const [candidate] = await deps.store.listReviewViews({
    projectId: view.projectId,
    mergeRequestIid: view.mergeRequestIid,
    generation: view.generation,
    statuses: ["READY"],
    excludeHeadSha: view.headSha,
  });
  if (!candidate) {
    return {};
  }
  // review-view-design §15.3: the same baseline is compared against whatever the incremental settings say.
  const baseline = { view: candidate, reviewLogs: await deps.store.getLogs(candidate.reviewTaskId) };
  if (!reviewViewConfig(deps.config).incrementalEnabled) {
    return { noBaselineReason: "增量重算已关闭（REVIEW_VIEW_INCREMENTAL_ENABLED=false）", compareBaseline: baseline };
  }
  if (coldStart) {
    return { noBaselineReason: "手动重新生成总是整份重新整理", compareBaseline: baseline };
  }
  const baselineTask = candidate.viewTaskId ? await deps.store.getTask(candidate.viewTaskId) : undefined;
  if ((baselineTask?.outputLocale ?? DEFAULT_SYSTEM_LOCALE) !== (outputLocale ?? DEFAULT_SYSTEM_LOCALE)) {
    return { noBaselineReason: "语言已切换，整份重新整理", compareBaseline: baseline };
  }
  return { baseline, compareBaseline: baseline };
}

/**
 * review-view-design §18.5 ②: the view head's code index, when the hover pre-warm (or an
 * earlier hover run) built it; undefined otherwise — the view then keeps
 * the agent's dependencies. Never waits for a build in progress.
 */
export async function reviewViewCodeIndex(
  deps: Pick<ReviewViewPrepareDeps, "store" | "config">,
  task: Task,
  prepared: PreparedReviewViewRun,
  purpose: string,
): Promise<CodeIndex | undefined> {
  const store = codeIndexStoreFor(reviewViewHoverConfig(deps.config));
  if (!store) return undefined;
  const index = await store.load(prepared.view.projectId, prepared.diff.headSha).catch(() => undefined);
  await deps.store.addLog(
    task.id,
    "system",
    index ? `代码索引（${purpose}）：使用 head ${prepared.diff.headSha.slice(0, 8)} 的索引` : `代码索引（${purpose}）：head ${prepared.diff.headSha.slice(0, 8)} 还没有索引，沿用 agent 声明的依赖`,
  ).catch(() => undefined);
  return index;
}
