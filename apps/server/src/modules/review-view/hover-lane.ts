/**
 * 审查视图悬停通道的车道处理器（ports/task-handler.ts 的 LaneTaskHandler；consolidation-plan-2026-11「1.2 的 MR 拆分」M8b）。
 * 一个触发类型 MR_REVIEW_VIEW_HOVER，按 payload 分三种任务，都从 worker.ts 原样搬来：
 * - 悬停计算（processReviewViewHoverTask，review-view-design §18.8.5）；
 * - 依赖预热（runHoverPrewarm，review-view-design §18.8.5 pre-warm）；
 * - 按需对比 diff（processReviewViewDiffTask，review-view-design §19.3.2）。
 * 推迟、认领、续约、开始日志、取消监视与控制台取消登记、快照释放、终态写回都由平台的 runLaneTask 做（写法与原来逐条相同）；
 * 这里只剩每种任务自己的预检、运行与清理。另有两个启动恢复用的函数（原来是 worker 的方法，M7d 起经 index.ts 注入），
 * 现在由组合根直接交给启动清理。
 */
import type { Task, TaskStatus } from "@ci-agent/shared";

import { reviewViewConfig, reviewViewHoverConfig, type AppConfig } from "../../config.ts";
import type { NativeViewDiffPort } from "../../ports/review-view-diff.ts";
import type { ModulePorts } from "../../ports/capability-module.ts";
import type { LaneTaskHandler, TaskExecutionContext, TaskPrecheck, TaskSettlement } from "../../ports/task-handler.ts";
import { savedRunnerRoute } from "../../runner-route.ts";
import type { ReviewViewRecord, TaskStore } from "../../store.ts";
import { computeComparisonDiff, isComparableSha } from "./commits.ts";
import { computeDiffSnapshot } from "./diff.ts";
import { reviewViewDiffTaskPayloadOf, type ReviewViewDiffTaskPayload } from "./diff-task.ts";
import {
  computeReviewViewHover,
  prewarmReviewViewHover,
  reviewViewHoverDepsFor,
  runningReviewViewHover,
  type ReviewViewHoverDeps,
  type ReviewViewHoverInput,
} from "./hover.ts";
import {
  activeReviewViewHoverTask,
  ensureReviewViewHoverTask,
  hasActiveReviewViewHoverTask,
  reviewViewHoverPrewarmOf,
  reviewViewHoverTaskPayloadOf,
  staleReviewViewHoverReason,
} from "./hover-task.ts";
import type { NativeViewHoverPort } from "../../ports/review-view-hover.ts";
import type { ExtractorResult } from "./hover-index.ts";
import { supportsGoHover, supportsNativeVueWorkspace } from "./hover-workload-contract.ts";
import { parseBundledHoverSnapshotResult, supportsBundledTypescriptHover } from "./hover-bundled.ts";
import { extractAxTypescriptHover, supportsAxTypescriptHover } from "./hover-ax.ts";
import { planHoverTargets } from "./hover-index.ts";
import { resolveProjectIgnoreRules } from "./ignore-rules.ts";
import { reviewViewHoverDiffRef, type ReviewViewHoverDiffStore } from "./hover-diff-store.ts";

export type { NativeViewDiffPort } from "../../ports/review-view-diff.ts";

export interface ReviewViewHoverLaneDeps {
  store: TaskStore;
  config: AppConfig;
  hoverDiffs: ReviewViewHoverDiffStore | undefined;
  nativeViewDiff?: NativeViewDiffPort;
  nativeViewHover?: NativeViewHoverPort;
  /** 悬停计算；不给即 computeReviewViewHover。用例注入替身（原来是 worker 的 preparation.reviewViewHover）。 */
  computeHover?: () => ((input: ReviewViewHoverInput, deps: ReviewViewHoverDeps) => Promise<unknown>) | undefined;
  /** 依赖预热；不给即 prewarmReviewViewHover。用例注入替身（原来是 worker 的 preparation.reviewViewHoverPrewarm）。 */
  prewarmHover?: () => typeof prewarmReviewViewHover | undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function reviewViewHoverLaneHandler(deps: ReviewViewHoverLaneDeps): LaneTaskHandler {
  const { store, config, hoverDiffs } = deps;
  const hoverDeps = (task: Pick<Task, "id" | "agent">, extra: Pick<ReviewViewHoverDeps, "signal" | "run">) =>
    reviewViewHoverDepsFor({ store, config, task }, extra);
  const compute = () => deps.computeHover?.() ?? computeReviewViewHover;
  const prewarm = () => deps.prewarmHover?.() ?? prewarmReviewViewHover;
  const saveDiffFailed = (payload: ReviewViewDiffTaskPayload, message: string) =>
    store.saveReviewViewDiff({ viewId: payload.viewId, key: payload.key, fromSha: payload.fromSha, toSha: payload.toSha, status: "FAILED", error: message }).catch(() => undefined);

  /** review-view-design §18.8.5: computes a view's hover index; resolves once the prepare budget is over (was worker.ts computeReviewViewHoverIn). */
  const computeIn = async (task: Task, input: ReviewViewHoverInput, extra: Pick<ReviewViewHoverDeps, "signal" | "run" | "scopedExtract" | "scopedFallbackWorkspace">) => {
    await compute()(input, hoverDeps(task, extra)).catch((error: unknown) =>
      store.addLog(task.id, "system", `类型信息计算失败：${messageOf(error)}`).catch(() => undefined),
    );
  };

  /**
   * review-view-design §18.5: a head the pre-warm did not index (it did not run, or lost the race) gets its index now, after the types are
   * stored — the install is cached, so this is the index build alone (was worker.ts backfillCodeIndex).
   */
  const backfillCodeIndex = async (
    task: Task,
    input: ReviewViewHoverInput,
    extra: Pick<ReviewViewHoverDeps, "signal" | "run">,
    resolveWorkspacePath: () => Promise<string>,
  ) => {
    // The index covers TS / Vue only: a Go-only diff has nothing to build it for.
    if (!input.diff.files.some((file) => !file.generated && file.newPath && /\.(?:[cm]?tsx?|vue)$/.test(file.newPath))) return;
    try {
      const built = hoverDeps(task, extra);
      if (!built.codeIndex || (await built.codeIndex.store.has(input.projectId, input.diff.headSha)) || extra.signal?.aborted) return;
      const workspacePath = await resolveWorkspacePath();
      if (extra.signal?.aborted) return;
      await prewarm()({ ...input, workspacePath, key: `index-${task.id}` }, built);
    } catch (error) {
      await store.addLog(task.id, "system", `代码索引：补建失败（${messageOf(error)}）`).catch(() => undefined);
    }
  };

  /** review-view-design §18.8.5: deletes a view's `pending` hover row when no hover task of the view is active any more. */
  const dropOrphanedHoverRow = async (viewId: string, expectedViewTaskId: string | null) => {
    const view = await store.getReviewView(viewId).catch(() => undefined);
    if (!view || (view.viewTaskId ?? null) !== expectedViewTaskId || await hasActiveReviewViewHoverTask(store, view)) return;
    const summary = await store.getReviewViewHoverSummary(viewId).catch(() => undefined);
    if (summary?.status === "pending") await store.deleteReviewViewHover(viewId, expectedViewTaskId).catch(() => undefined);
  };

  /** The commits each hover lane task reads besides its head (the hover lane's share of worker.ts reviewViewSnapshotShas). */
  const viewShas = (view: ReviewViewRecord | undefined) => (view ? [view.headSha, view.baseSha, view.startSha] : []);

  /** review-view-design §18.8.5 the pre-warm run: its own snapshot of head (and base), the diff between them, then installs and Go downloads only. */
  async function runPrewarm(
    ctx: TaskExecutionContext,
    prewarmTask: Task,
    prewarmPayload: { baseSha: string; startSha: string },
    prewarmExtra: Pick<ReviewViewHoverDeps, "signal" | "run">,
  ): Promise<TaskSettlement> {
    try {
      const native = deps.nativeViewHover;
      const hover = reviewViewHoverConfig(config);
      if (native?.supports(prewarmTask)) {
        if (!native.language || native.language === "ts") {
          return { status: "COMPLETED", log: "使用镜像内置 TypeScript，无需预热项目依赖" };
        }
        if (!hover || !native.runPrewarm) return { status: "FAILED", reason: "原生类型模板未配置依赖预热" };
        const budgetMs = Math.min(300_000, hover.installTimeoutMs);
        await ctx.markExecuting();
        const result = await native.runPrewarm(ctx, { ...prewarmPayload, budgetMs });
        if (ctx.signal.aborted) return { endedElsewhere: true };
        const log = result.cachePublished ? `Go 依赖缓存已保存（${result.preparedRoots} 处）`
          : result.status === "prewarmed" ? `包代理预热完成（${result.preparedRoots} 处）`
            : `包代理预热未全部完成（${result.preparedRoots} 处）`;
        return { status: "COMPLETED", log };
      }
      const prewarmSnapshot = await ctx.snapshotWorkspace({ shas: [prewarmPayload.baseSha, prewarmPayload.startSha], readOnly: false });
      const limits = reviewViewConfig(config);
      const prewarmDiff = await computeDiffSnapshot({
        cwd: prewarmSnapshot.path,
        baseSha: prewarmPayload.baseSha,
        startSha: prewarmPayload.startSha,
        headSha: prewarmTask.headSha!,
        maxFileLines: limits.maxFileLines,
        generatedGlobs: limits.generatedGlobs,
      });
      await ctx.markExecuting();
      const warmed = await prewarm()(
        { key: prewarmTask.id, projectId: prewarmTask.project.id, workspacePath: prewarmSnapshot.path, diff: prewarmDiff },
        hoverDeps(prewarmTask, prewarmExtra),
      ).then(
        (result) => `依赖预热完成（${result.targets} 个文件的依赖）`,
        (error: unknown) => `依赖预热未完成：${messageOf(error)}`,
      );
      if (ctx.signal.aborted) return { endedElsewhere: true };
      return { status: "COMPLETED", log: warmed };
    } catch (error) {
      if (ctx.signal.aborted) return { endedElsewhere: true };
      const message = `Task failed: ${messageOf(error)}`;
      return { status: "FAILED", reason: message, log: message };
    }
  }

  /** review-view-design §19.3.2 one on-demand comparison diff: its own snapshot of the view's head (with both ends), the diff and its line map. */
  async function runDiff(ctx: TaskExecutionContext, diffTask: Task, payload2: ReviewViewDiffTaskPayload): Promise<TaskSettlement> {
    try {
      const diffView = await store.getReviewView(payload2.viewId);
      if (!diffView?.diff) throw new Error("视图已删除或没有 diff");
      const limits = reviewViewConfig(config);
      const ignoreRules = await resolveProjectIgnoreRules(store, diffTask.project);
      const input = { fromSha: payload2.fromSha, toSha: payload2.toSha, full: diffView.diff, options: {
        maxFileLines: limits.maxFileLines, generatedGlobs: limits.generatedGlobs,
        triviaExtensions: limits.triviaExtensions, triviaMaxFileBytes: limits.triviaMaxFileBytes,
        ...(ignoreRules ? { ignoreRules } : {}),
      } };
      const currentRefs = { ...diffView.diff, lineage: undefined };
      const native = deps.nativeViewDiff;
      if (native?.supports(diffTask) && isComparableSha(currentRefs, input.fromSha) && isComparableSha(currentRefs, input.toSha)) {
        await ctx.markExecuting();
        const result = await native.run(ctx, input);
        if (ctx.signal.aborted) return { endedElsewhere: true };
        return result.status === "ready" ? { status: "COMPLETED", summary: `${result.fileCount} files` }
          : { status: "FAILED", reason: "比较差异计算失败" };
      }
      const diffSnapshot = await ctx.snapshotWorkspace({ shas: [...viewShas(diffView), payload2.fromSha, payload2.toSha], readOnly: true });
      await ctx.markExecuting();
      const computed = await computeComparisonDiff({ ...input, cwd: diffSnapshot.path });
      await store.saveReviewViewDiff({ viewId: diffView.id, key: payload2.key, fromSha: payload2.fromSha, toSha: payload2.toSha, status: "READY", diff: computed.diff, map: computed.map });
      return { status: "COMPLETED", summary: `${computed.diff.files.length} files` };
    } catch (error) {
      const message = messageOf(error);
      await saveDiffFailed(payload2, `计算对比失败：${message}`);
      return { status: "FAILED", reason: message };
    }
  }

  return {
    kind: "lane",
    triggers: ["MR_REVIEW_VIEW_HOVER"],
    // The server owns the lane. Scoped AX extraction does not use the view producer's sandbox.
    backendSupport: () => ({ status: "supported" }),
    lane: "background",
    // Hover computation and pre-warm watch for cancellation (console cancel, head change); the on-demand diff never did.
    watchCancellation: (task) => !reviewViewDiffTaskPayloadOf(task.payload) || Boolean(deps.nativeViewDiff?.supports(task)),

    async precheck(task): Promise<TaskPrecheck> {
      // review-view-design §19.3.2: a comparison diff computed on demand rides the hover lane under its own payload — checked before the
      // hover switch, as before: a diff is computed whether or not hover types are on.
      const diffPayload = reviewViewDiffTaskPayloadOf(task.payload);
      if (diffPayload) {
        const view = await store.getReviewView(diffPayload.viewId);
        if (!view?.diff) return { standDown: { status: "CANCELLED", reason: "视图已删除或没有 diff" } };
        return {};
      }
      const standDown = (status: "SUPERSEDED" | "CANCELLED", reason: string): TaskPrecheck =>
        ({ standDown: { status, reason, log: `类型信息任务未运行：${reason}` } });
      if (!reviewViewHoverConfig(config)) return standDown("CANCELLED", "类型信息已关闭（REVIEW_VIEW_HOVER_ENABLED=false）");
      const payload = reviewViewHoverTaskPayloadOf(task.payload);
      const view = payload && await store.getReviewView(payload.viewId);
      if (view && !reviewViewHoverDiffRef(view, task, payload?.handoff ? payload.viewTaskId : undefined)) return standDown("SUPERSEDED", "类型信息任务的视图绑定已变更");
      const stale = await staleReviewViewHoverReason(store, task);
      if (stale || (!payload && !reviewViewHoverPrewarmOf(task.payload))) {
        return standDown("SUPERSEDED", stale ?? "任务没有绑定视图");
      }
      if (payload?.viewTaskId && task.mergeRequest && await activeReviewViewHoverTask(store, {
        id: payload.viewId, projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid,
      }, (other, bound) => other.status === "RUNNING" && bound.viewTaskId !== payload.viewTaskId)) return { wait: true };
      return {};
    },

    async afterStandDown(task) {
      const diffPayload = reviewViewDiffTaskPayloadOf(task.payload);
      if (diffPayload) {
        // The row reads FAILED only while its view is still there (a deleted view has no row to show).
        if (await store.getReviewView(diffPayload.viewId)) await saveDiffFailed(diffPayload, "视图没有 diff");
        return;
      }
      const payload = reviewViewHoverTaskPayloadOf(task.payload);
      if (!payload) return;
      if (!(await removeHoverHandoff(store, hoverDiffs, task))) return;
      await store.deleteReviewViewHover(payload.viewId, payload.viewTaskId ?? null).catch(() => undefined);
    },

    startLog(task, { rerun }) {
      const diffPayload = reviewViewDiffTaskPayloadOf(task.payload);
      if (diffPayload) {
        return `Starting the diff ${diffPayload.fromSha.slice(0, 8)}..${diffPayload.toSha.slice(0, 8)} for review view ${diffPayload.viewId}`;
      }
      const payload = reviewViewHoverTaskPayloadOf(task.payload);
      if (!payload) {
        // The pre-warm read the claimed task's status, which is always RUNNING: its start line always carried the
        // restart suffix. Kept as it was (consolidation refactor: no behaviour change; !543); fix tracked as debt-list D-38.
        return `Starting dependency pre-warm at ${task.headSha?.slice(0, 8)} (again, after a restart)`;
      }
      return `Starting ${task.trigger} for review view ${payload.viewId}${rerun ? " (again, after a restart)" : ""}`;
    },

    async run(ctx, ports: ModulePorts): Promise<TaskSettlement> {
      const task = ctx.task;
      const diffPayload = reviewViewDiffTaskPayloadOf(task.payload);
      if (diffPayload) return runDiff(ctx, task, diffPayload);
      const containers = ports.containers.cancellable();
      ctx.signal.addEventListener("abort", () => containers.kill(), { once: true });
      const extra = { signal: ctx.signal, run: containers.run };
      const payload = reviewViewHoverTaskPayloadOf(task.payload);
      if (!payload) return runPrewarm(ctx, task, reviewViewHoverPrewarmOf(task.payload)!, extra);

      const view = await store.getReviewView(payload.viewId);
      if (view && view.viewTaskId !== payload.viewTaskId) {
        return { status: "FAILED", reason: "类型信息任务的视图绑定已变更" };
      }
      const ref = view && reviewViewHoverDiffRef(view, task, payload.handoff ? payload.viewTaskId : undefined);
      if (!view || !ref) throw new Error(`Review view ${payload.viewId} has no diff to compute hover types for`);
      const native = deps.nativeViewHover;
      const inNativeScope = native?.supports(task);
      if (inNativeScope && (view.status !== "READY" || payload.handoff !== "published" || !view.diff)) {
        return { status: "FAILED", reason: "原生类型任务需要当前视图已发布的差异" };
      }
      let diff = payload.handoff === "postgres"
        ? await hoverDiffs?.read(ref, "postgres").catch(async () => {
          await store.addLog(task.id, "system", "临时类型差异读取失败，尝试读取本轮已发布的差异").catch(() => undefined);
          return undefined;
        })
        : (view.diff ?? (payload.viewTaskId === view.viewTaskId ? await hoverDiffs?.read(ref, payload.handoff) : undefined));
      if (!diff && payload.handoff === "postgres" && ref.viewTaskId) {
        const current = await store.getReviewView(ref.viewId);
        if (current?.viewTaskId === ref.viewTaskId && current.status === "READY") diff = current.diff;
      }
      if (!diff) throw new Error(`Review view ${payload.viewId} has no diff to compute hover types for`);
      const input = { viewId: view.id, viewTaskId: payload.viewTaskId ?? null, projectId: view.projectId, diff };
      const supportsTargets = native?.language === "go" ? supportsGoHover
        : native?.language === "vue" ? supportsNativeVueWorkspace : supportsBundledTypescriptHover;
      if (native && inNativeScope) {
        if (!supportsTargets(planHoverTargets(diff).targets)) {
          return { status: "FAILED", reason: "当前原生类型模板不支持这些文件" };
        }
        const hover = reviewViewHoverConfig(config)!;
        await ctx.markExecuting();
        await computeIn(task, input, { ...extra, scopedExtract: async (targets, remainingMs) => {
          const result = await native.run(ctx, { diff, targets, maxTokensPerFile: hover.maxTokensPerFile,
            fullFileMaxLines: hover.fullFileMaxLines, budgetMs: Math.min(remainingMs, 300_000) });
          if (result.status !== "ready") throw new Error(result.status === "workspace-dependencies-required"
            ? "原生类型信息需要项目依赖" : "原生类型信息提取失败");
          return native.language === "go" || native.language === "vue" ? result.result as ExtractorResult
            : parseBundledHoverSnapshotResult(Buffer.from(JSON.stringify(result.result)), targets.some(target => target.oldPath !== null));
        } });
        if (ctx.signal.aborted) return { endedElsewhere: true };
        const final = await runningReviewViewHover(view.id, payload.viewTaskId);
        return { status: "COMPLETED", ...(final ? { summary: final.status } : {}) };
      }
      const producer = payload.handoff === "published" && payload.viewTaskId ? await store.getTask(payload.viewTaskId) : undefined;
      const fromAx = payload.handoff === "postgres" || (producer !== undefined && savedRunnerRoute(producer) === "ax");
      const run = ports.containers.scopedAxRun;
      const mergeRequest = task.mergeRequest;
      const scopedInput = fromAx && mergeRequest && supportsAxTypescriptHover(planHoverTargets(diff).targets);
      if (scopedInput && (task.headSha !== view.headSha || task.generation !== view.generation ||
          diff.headSha !== view.headSha || diff.baseSha !== view.baseSha || diff.startSha !== view.startSha ||
          ![diff.headSha, diff.baseSha].every(sha => /^[a-f0-9]{40}$/.test(sha)))) {
        return { status: "FAILED", reason: "AX 类型信息任务的差异提交或视图版本不匹配" };
      }
      let workspacePath: string | undefined;
      const prepareWorkspacePath = async () => (await ctx.snapshotWorkspace({ shas: viewShas(view), readOnly: false })).path;
      if (scopedInput && run && (ports.containers.canRunScopedAxTool?.(task.project) ?? true)) {
        const hoverConfig = reviewViewHoverConfig(config)!;
        await ctx.markExecuting();
        await computeIn(task, input, {
          ...extra,
          scopedFallbackWorkspace: async () => {
            workspacePath = await prepareWorkspacePath();
            return workspacePath;
          },
          scopedExtract: (targets, remainingMs) => {
            return extractAxTypescriptHover(run, {
              project: task.project, mergeRequest, headSha: input.diff.headSha, baseSha: input.diff.baseSha, targets,
              maxTokensPerFile: hoverConfig.maxTokensPerFile, fullFileMaxLines: hoverConfig.fullFileMaxLines,
              budgetMs: remainingMs, timeoutMs: remainingMs, signal: ctx.signal,
            });
          },
        });
      } else {
        workspacePath = await prepareWorkspacePath();
        await ctx.markExecuting();
        await computeIn(task, { ...input, workspacePath }, extra);
      }
      const final = await runningReviewViewHover(view.id, payload.viewTaskId);
      if (ctx.signal.aborted) return { endedElsewhere: true };
      await backfillCodeIndex(task, input, extra, async () => workspacePath ?? await prepareWorkspacePath());
      if (ctx.signal.aborted) return { endedElsewhere: true };
      return { status: "COMPLETED", ...(final ? { summary: final.status } : {}) };
    },

    async onSettled(task, latestStatus: TaskStatus, _ports, { settledByThisRun }) {
      const payload = reviewViewHoverTaskPayloadOf(task.payload);
      if (!payload) return;
      if (!(await removeHoverHandoff(store, hoverDiffs, task))) return;
      // Never a `pending` row without a run behind it (the deploy idle gate counts them): this run's own failure drops it.
      if (latestStatus === "FAILED" && settledByThisRun) await store.deleteReviewViewHover(payload.viewId, payload.viewTaskId ?? null).catch(() => undefined);
      // Ended without completing (cancelled while its snapshot was prepared, superseded, failed): no `pending`
      // row may outlive it — unless another hover task of the view (a regenerate) has taken the row over.
      if (latestStatus !== "COMPLETED") await dropOrphanedHoverRow(payload.viewId, payload.viewTaskId ?? null);
    },
  };
}

/** Clean the outgoing copy without relying on it to dispatch another producer. */
export async function removeHoverHandoff(
  store: TaskStore,
  hoverDiffs: Pick<ReviewViewHoverDiffStore, "remove"> | undefined,
  task: Task,
): Promise<boolean> {
  const payload = reviewViewHoverTaskPayloadOf(task.payload);
  if (!payload) return false;
  const view = await store.getReviewView(payload.viewId);
  const scope = view && reviewViewHoverDiffRef(view, task);
  if (!view || !scope) return false;
  if (!payload.handoff && view.viewTaskId !== payload.viewTaskId) return true;
  await hoverDiffs?.remove({ ...scope, ...(payload.viewTaskId ? { viewTaskId: payload.viewTaskId } : {}) }, payload.handoff)
    .catch(() => store.addLog(task.id, "system", "临时类型差异清理未完成").catch(() => undefined));
  return true;
}

/**
 * review-view-design §18.8.5 startup: a current view's `pending` row with no hover task behind it (a run lost to a restart before hover
 * became a task) gets one. True when a task is queued or already active; false when hover types are off, the view has no
 * diff, or it is not current. Was worker.ts resumeReviewViewHover, injected by index.ts since M7d.
 */
export async function resumeReviewViewHover(
  deps: { store: TaskStore; config: AppConfig },
  ports: Pick<ModulePorts, "tasks">,
  view: ReviewViewRecord,
): Promise<boolean> {
  const { store } = deps;
  if (!reviewViewHoverConfig(deps.config) || !view.diff) return false;
  const source = (view.viewTaskId ? await store.getTask(view.viewTaskId) : undefined) ?? (await store.getTask(view.reviewTaskId));
  if (!source) return false;
  const ensured = await ensureReviewViewHoverTask({ store, tasks: ports.tasks, view, diff: view.diff, sourceTask: source,
    nonce: `recover:${Date.now()}`, handoff: "published" });
  if (!ensured) return false;
  if (ensured.created) {
    await ports.tasks.enqueue(ensured.task.id);
    await store.addLog(ensured.task.id, "system", `Review view ${view.id}: 类型信息因服务重启中断，重新排队计算`).catch(() => undefined);
  }
  return true;
}
