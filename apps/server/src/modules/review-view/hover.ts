import { attachComponentDocs, componentDocsFetch, type ComponentDocsDeps } from "./component-docs.ts";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import type { DiffSnapshot, ReviewViewHoverIndex, ReviewViewStatus, Task } from "@ci-agent/shared";
import type { ContainerMount, ContainerRunner } from "../../ports/container-exec.ts";

import { reviewViewHoverConfig, type AppConfig, type ReviewViewHoverConfig } from "../../config.ts";
import { pnpmStoreDir, runnerImageForAgent } from "../../runner-options.ts";
import {
  findInstallRoot,
  HoverUnavailableError,
  leaseHoverCacheUnit,
  linkNodeModules,
  NodeModulesCache,
  type InstallRoot,
} from "./hover-cache.ts";
import { runGoHover } from "./hover-go.ts";
import { gitArchive } from "../../git-archive.ts";
import { HOVER_EXTRACTOR_PATH, HOVER_FALLBACK_TYPESCRIPT_DIR } from "../../runner-image-paths.ts";
import { buildCodeIndex } from "../../services/code-index/code-index-run.ts";
import { codeIndexStoreFor, type CodeIndexStore } from "../../services/code-index/code-index.ts";
import {
  buildHoverIndex,
  hoverSummaryOf,
  isGoPath,
  followUpTargets,
  fullFileOf,
  mergeExtractorResults,
  mergeFollowUpResult,
  pendingHoverSummary,
  planHoverTargets,
  referencesRequestOf,
  unavailableHoverIndex,
  type ExtractorResult,
  type HoverTarget,
} from "./hover-index.ts";
import {
  compareReviewViewsNewestFirst,
  HOVER_REVIEW_VIEW_STATUSES,
  type MergeRequestLifecycle,
  type ReviewViewRecord,
  type MergeRequestLifecycleStore,
  type ReviewViewStore,
  type TaskQueueStore,
  type TaskStore,
} from "../../store.ts";

/**
 * §18.8 (docs/design/review-view-design.md): hover types and new diagnostics
 * of a review view, computed at the MR_REVIEW_VIEW prepare stage beside the
 * agent, never delaying READY (§18.8.5):
 *
 *   1. plan the TS, Vue and Go files of the diff; write a `pending` row (「类型信息生成中」);
 *   2. export head and base with `git archive` into a scratch dir (the MR
 *      workspace and its `.git` are only read);
 *   3. TS / Vue: link a cached `node_modules` per lockfile into each side,
 *      installing it in a throwaway runner container on a miss
 *      (`modules/review-view/hover-cache.ts`), then run `docker/ci-agent-hover-ts.mjs`
 *      in another throwaway runner container without network;
 *      Go, at the same time (§18.8.11): `go mod download` into the persistent
 *      Go cache, then `ci-agent-goindex extract` without network
 *      (`modules/review-view/hover-go.ts`);
 *   4. merge both answers, keep only new diagnostics, cap, and store the index.
 *
 * `timeoutMs` is only how long the prepare stage waits: an index finished
 * within it is stored right away. Past it the row stays `pending` and the same
 * run keeps going in the background — typically a project's first cold
 * install — and writes its index into the view once done (§18.8.5「异步回填」),
 * as long as the view is still the current one (`BACKFILL_VIEW_STATUSES`):
 * hover types serve only the latest view of an OPEN lifecycle (§18.8.3), so a
 * backfill whose view turned SUPERSEDED / CLOSED meanwhile is dropped, its
 * `pending` row deleted rather than left 「生成中」. The whole run
 * is capped by `backfillTimeoutMs`, counted from its start; `unavailable` is
 * kept for real failures (install failed, disk watermark, unsupported
 * language, the cap itself).
 *
 * At most one run per view at a time (`runningHover`): a second prepare of the
 * same view (「重新生成」 on the same head) while one runs leaves it to the
 * running one. Runs live in this process only; one lost to a restart leaves a
 * `pending` row that `presentHoverSummary` reads as interrupted once it is
 * older than the cap, and 「重新生成」 computes it again (the cache is warm by then).
 */

/** Where the runner image keeps the extractor and the bundled TypeScript (docker/runner.Dockerfile). */

/** Moved to runner-image-paths.ts and git-archive.ts (1.2 M7a); re-exported for the module's callers and tests. */
export { HOVER_EXTRACTOR_PATH, HOVER_FALLBACK_TYPESCRIPT_DIR, gitArchive };
/** Scratch checkouts older than this (and than a backfill's cap) are leftovers of a crash. */
const STALE_WORK_MS = 60 * 60_000;
/**
 * What the extractor keeps back from the remaining budget for its own start,
 * the result's JSON and the container's exit, so a hover pass cut short by
 * its deadline still reports (partial) instead of being killed (timeout).
 */
const EXTRACTOR_EXIT_MARGIN_MS = 5_000;
/** Native extraction and its receipt share one deadline, even during backfill. */
const NATIVE_HOVER_CAP_MS = 300_000;

/**
 * §18.8.3 / §18.8.5: view statuses a run still writes into — the latest view
 * of an OPEN lifecycle. GENERATING is the in-budget case of a slow agent (the
 * view is not READY yet when types are); SUPERSEDED / CLOSED (historical),
 * FAILED / SKIPPED and deleted views are dropped.
 */
export const BACKFILL_VIEW_STATUSES: ReadonlySet<ReviewViewStatus> = new Set<ReviewViewStatus>(HOVER_REVIEW_VIEW_STATUSES);

/**
 * §18.8.3「只服务当前视图」: hover types and new diagnostics belong to the
 * current view of an OPEN lifecycle: GENERATING or READY, with no newer READY
 * view of the same generation. A READY view A keeps them while a newer B
 * generates, and after B fails or is skipped — A is what readers still read;
 * B may compute its own meanwhile (two eligible views for a while is fine).
 * Once B is READY, A turns SUPERSEDED and its index is deleted. Returns why
 * not, or undefined when the view is current.
 */
export function notCurrentReason(
  view: Pick<ReviewViewRecord, "id" | "status" | "generation" | "createdAt"> | undefined,
  lifecycle: Pick<MergeRequestLifecycle, "status" | "generation"> | undefined,
  newestReady: Pick<ReviewViewRecord, "id" | "createdAt"> | undefined,
): string | undefined {
  if (!view) return "视图已删除";
  if (!BACKFILL_VIEW_STATUSES.has(view.status)) return `视图已是 ${view.status}`;
  if (lifecycle?.status !== "OPEN" || lifecycle.generation !== view.generation) return "MR 已关闭";
  if (newestReady && newestReady.id !== view.id && compareReviewViewsNewestFirst(newestReady as ReviewViewRecord, view as ReviewViewRecord) < 0) {
    return "已有更新的就绪视图";
  }
  return undefined;
}

export type CurrentViewStore = Pick<ReviewViewStore, "getReviewView" | "listReviewViews"> & Pick<MergeRequestLifecycleStore, "getMergeRequestLifecycle">;

/** `notCurrentReason` read from the store; a view already read is passed as is. */
export async function currentViewCheck(store: CurrentViewStore, viewOrId: string | ReviewViewRecord, requireHead = false): Promise<string | undefined> {
  const view = typeof viewOrId === "string" ? await store.getReviewView(viewOrId) : viewOrId;
  if (!view) return notCurrentReason(undefined, undefined, undefined);
  const [lifecycle, ready] = await Promise.all([
    store.getMergeRequestLifecycle(view.projectId, view.mergeRequestIid),
    store.listReviewViews({ projectId: view.projectId, mergeRequestIid: view.mergeRequestIid, generation: view.generation, statuses: ["READY"] }),
  ]);
  if (requireHead && (lifecycle?.headSha !== view.headSha || view.diff?.headSha !== view.headSha)) return "MR 提交已更新";
  return notCurrentReason(view, lifecycle, ready[0]);
}

/** In-process runs per view producer, including backfill. */
const runningHover = new Map<string, Promise<ReviewViewHoverIndex | undefined>>();

function hoverRunKey(viewId: string, viewTaskId?: string | null): string {
  return JSON.stringify([viewId, viewTaskId]);
}

export function runningReviewViewHover(viewId: string, viewTaskId?: string | null): Promise<ReviewViewHoverIndex | undefined> | undefined {
  return runningHover.get(hoverRunKey(viewId, viewTaskId));
}

/** The cap of one run: `backfillTimeoutMs`, never below the prepare budget. */
export function hoverBackfillCapMs(config: Pick<ReviewViewHoverConfig, "timeoutMs" | "backfillTimeoutMs">): number {
  return Math.max(config.timeoutMs, config.backfillTimeoutMs);
}

export interface ReviewViewHoverInput {
  viewId: string;
  viewTaskId?: string | null;
  projectId: number;
  /** The MR workspace (a git repository holding both shas). */
  workspacePath?: string;
  diff: DiffSnapshot;
}

export interface ReviewViewHoverDeps {
  store: Pick<ReviewViewStore, "saveReviewViewHover" | "deleteReviewViewHover"> & CurrentViewStore;
  config: ReviewViewHoverConfig;
  image: string;
  /** Network for installs; extraction always runs with `none`. */
  network?: string;
  pnpmStore?: { host: string; container: string };
  run: ContainerRunner;
  /** argv of the extractor inside the container; tests point it at the repo's copy. */
  extractorCommand?: (requestPath: string) => string[];
  scopedExtract?: (targets: readonly HoverTarget[], remainingMs: number) => Promise<ExtractorResult>;
  fallbackTypescriptDir?: string;
  log?: (message: string) => unknown;
  /** Injectable for tests (git archive of one sha into `dir`). */
  exportTree?: (workspacePath: string, sha: string, dir: string) => Promise<void>;
  freePercent?: (dir: string) => Promise<number>;
  /** §18.8.11: the bot's GitLab host and token, for GOPRIVATE modules on it (Go prepare only). */
  gitlab?: { url: string; token: string };
  /** Injectable for tests: the Go cache's size (default `du`). */
  measureGoCache?: (dir: string) => Promise<number>;
  /**
   * §18.8.5 the hover task's cancellation (console cancel, head change): the
   * run stops at its next check, its result is dropped and the `pending` row
   * deleted. Killing the running containers is the caller's (its `run`).
   */
  signal?: AbortSignal;
  /**
   * §18.8.5 pre-warm: installs and Go downloads only — the run stops before
   * any extraction (no current-view check, nothing stored).
   */
  warmOnly?: boolean;
  /**
   * §18.5: a pre-warm (`warmOnly`) also builds the head's code index on the
   * same checkout (TS / Vue part only), right after the install, so the view
   * usually finds it ready. A hover run never does: the worker builds a
   * missing index with another pre-warm run once the types are stored, so an
   * index build can never hold up or time out the hover result. Absent when
   * `REVIEW_VIEW_CODE_INDEX_ENABLED=false`.
   */
  /** §18.8.21 component documentation (llms.txt); absent: not looked up. */
  componentDocs?: ComponentDocsDeps;
  codeIndex?: {
    store: CodeIndexStore;
    timeoutMs: number;
    /** argv of the index extractor inside the container; tests point it at the repo's copy. */
    extractorCommand?: (requestPath: string) => string[];
  };
}

/** Thrown at the extraction step of a `warmOnly` run: the caches are warm, nothing more to do. */
class WarmOnlyDone extends Error {}

type Stage = "export" | "install" | "extract" | "validate" | "native" | "assemble";

/**
 * Computes and stores the index. Resolves within the prepare budget with what
 * was stored: the final index, a `pending` one when the run went on as a
 * backfill, or undefined when the MR has no code to index or another run of
 * the same view is in flight.
 */
export async function computeReviewViewHover(
  input: ReviewViewHoverInput,
  deps: ReviewViewHoverDeps,
): Promise<ReviewViewHoverIndex | undefined> {
  const { diff } = input;
  const plan = planHoverTargets(diff);
  const save = async (index: ReviewViewHoverIndex) =>
    deps.store.saveReviewViewHover(input.viewId, {
      status: index.status,
      summary: hoverSummaryOf(index, diff),
      files: index.files,
      ...(index.snippets ? { snippets: index.snippets } : {}),
      ...(index.references ? { references: index.references } : {}),
      ...(index.docs ? { docs: index.docs } : {}),
    }, input.viewTaskId);
  if (plan.targets.length === 0) {
    if (!plan.unavailableReason) return undefined;
    const index = unavailableHoverIndex(diff, plan.unavailableReason);
    return (await save(index)) ? index : undefined;
  }
  const key = hoverRunKey(input.viewId, input.viewTaskId);
  if (runningHover.has(key)) {
    deps.log?.("类型信息：这个视图已有一次计算在进行（含后台回填），由它写入结果");
    return undefined;
  }
  let finished!: (index: ReviewViewHoverIndex | undefined) => void;
  const run = new Promise<ReviewViewHoverIndex | undefined>((resolve) => (finished = resolve));
  runningHover.set(key, run);
  const release = (index: ReviewViewHoverIndex | undefined) => {
    if (runningHover.get(key) === run) runningHover.delete(key);
    finished(index);
  };
  try {
    return await computeAndStore(input, deps, plan, save, release);
  } catch (error) {
    // Never leave a `pending` row without a run behind it (§18.8.5: the deploy idle gate counts them).
    await deps.store.deleteReviewViewHover(input.viewId, input.viewTaskId).catch(() => undefined);
    release(undefined);
    throw error;
  }
}

async function computeAndStore(
  input: ReviewViewHoverInput,
  deps: ReviewViewHoverDeps,
  plan: ReturnType<typeof planHoverTargets>,
  save: (index: ReviewViewHoverIndex) => Promise<boolean>,
  release: (index: ReviewViewHoverIndex | undefined) => void,
): Promise<ReviewViewHoverIndex | undefined> {
  const { diff } = input;
  if (!(await deps.store.saveReviewViewHover(input.viewId, { status: "pending", summary: pendingHoverSummary(diff), files: {} }, input.viewTaskId))) {
    // §18.8.3: no longer the current view by the time prepare got here.
    release(undefined);
    return undefined;
  }

  const started = Date.now();
  const configuredCap = hoverBackfillCapMs(deps.config);
  const capMs = deps.scopedExtract ? Math.min(configuredCap, NATIVE_HOVER_CAP_MS) : configuredCap;
  const deadline = started + capMs;
  const state: { stage: Stage; expired: boolean } = { stage: deps.scopedExtract ? "validate" : "export", expired: false };
  // A receipt read can be waiting on the database and ignore AbortSignal. A
  // scoped extraction owns no local checkout or install lease to drain here.
  let stopWaiting: (() => void) | undefined;
  const cancelled = deps.scopedExtract && deps.signal && new Promise<undefined>(resolve => {
    stopWaiting = () => resolve(undefined);
  });
  const onAbort = () => {
    state.expired = true;
    stopWaiting?.();
  };
  if (deps.signal?.aborted) onAbort();
  deps.signal?.addEventListener("abort", onAbort, { once: true });
  const timeoutIndex = () => {
    state.expired = true;
    const stage = deps.scopedExtract ? `（${STAGE_LABEL[state.stage]}超时）` : "";
    return unavailableHoverIndex(diff, `类型信息未能在 ${durationText(capMs)}内生成完成${stage}`, { durationMs: Date.now() - started });
  };
  const toIndex = (result: ExtractorResult, partialReasons: string[], quiet = false) =>
    buildHoverIndex({
      diff,
      plan,
      result,
      maxTokensPerFile: deps.config.maxTokensPerFile,
      maxIndexBytes: deps.config.maxIndexBytes,
      maxSnippetBytes: deps.config.maxSnippetBytes,
      maxReferenceBytes: deps.config.maxReferenceBytes,
      ...(quiet
        ? {}
        : {
            onSnippetsDropped: (dropped: number, reason: "snippet_cap" | "index_cap") =>
              deps.log?.(
                `类型信息：${dropped} 段依赖声明片段未保存（${reason === "index_cap" ? "索引超过大小上限，片段全部丢弃" : "超过片段大小上限"}），查看定义时只显示签名`,
              ),
          }),
      partialReasons,
      capMs,
      durationMs: Date.now() - started,
      ...(deps.config.fullFileMaxLines > 0 ? { fullFile: true } : {}),
    });

  // §18.8.5 incremental: what is known so far goes into the `pending` row as it arrives — per file
  // slices (byte caps and drop order as for the final index), `finalFileIds` for the files whose
  // part is done (a done file with nothing gets an empty slice). One write at a time, each behind
  // the current-view gate; none after the final write, and none once the view stopped being current.
  let incremental = Promise.resolve();
  let incrementalOver = false;
  const writePartial = (result: ExtractorResult, finalPaths: Set<string>, diffFinalPaths: Set<string>) => {
    if (incrementalOver || state.expired) return;
    incremental = incremental
      .then(async () => {
        if (incrementalOver || state.expired) return;
        if (await currentViewCheck(deps.store, input.viewId)) {
          incrementalOver = true;
          return;
        }
        const index = toIndex(result, [], true);
        if (index.status === "unavailable" && Object.keys(index.files).length === 0 && finalPaths.size === 0) return;
        // §18.8.21 the slices shown while pending carry their documentation too (the documents come from the
        // disk cache after the first write): a reader on a pending index still gets「类型 | 文档」.
        if (deps.componentDocs && !state.expired) {
          const { log: _log, ...quiet } = deps.componentDocs;
          await attachComponentDocs(index, quiet).catch(() => undefined);
        }
        const files = { ...index.files };
        const finalFileIds: string[] = [];
        const diffFinalFileIds: string[] = [];
        for (const target of plan.targets) {
          // §18.8.17 diff lines done, unchanged lines still coming: a slice (possibly empty) that may grow.
          if (!finalPaths.has(target.path)) {
            if (diffFinalPaths.has(target.path)) {
              diffFinalFileIds.push(target.fileId);
              files[target.fileId] ??= { tokens: [], diagnostics: [] };
            }
            continue;
          }
          finalFileIds.push(target.fileId);
          files[target.fileId] ??= { tokens: [], diagnostics: [] };
        }
        // Pending: the diff-lines status alone decides nothing yet, and neither does `fullFile`.
        const { reason: _reason, fullFile: _fullFile, ...summary } = hoverSummaryOf({ ...index, files }, diff);
        const stored = await deps.store.saveReviewViewHover(input.viewId, {
          status: "pending",
          summary: { ...summary, status: "pending", finalFileIds, ...(diffFinalFileIds.length > 0 ? { diffFinalFileIds } : {}) },
          files,
          ...(index.snippets ? { snippets: index.snippets } : {}),
          ...(index.docs ? { docs: index.docs } : {}),
        }, input.viewTaskId);
        if (!stored) incrementalOver = true;
      })
      .catch((error: unknown) => {
        deps.log?.(`类型信息：中途写入失败（${errorText(error)}），计算继续`);
      });
  };
  const compute = runHoverWork(input, deps, plan.targets, { budget: started + deps.config.timeoutMs, cap: deadline }, state, writePartial).then(
    async ({ result, partialReasons }) => {
      if (state.expired && deps.scopedExtract) return;
      const index = toIndex(result, partialReasons);
      // §18.8.21 component documentation: an extra, never a reason for the index to fail.
      if (deps.componentDocs && !state.expired && (!deps.scopedExtract || Date.now() + deps.componentDocs.options.timeoutMs < deadline)) {
        // A pending write may still be attaching to the same tokens: the final attach runs after it.
        await incremental.catch(() => undefined);
        await attachComponentDocs(index, deps.componentDocs).catch((error: unknown) => deps.log?.(`组件文档：失败（${errorText(error)}），类型信息照常写入`));
      }
      return index;
    },
    (error: unknown) => deps.scopedExtract && Date.now() >= deadline ? timeoutIndex() :
      unavailableHoverIndex(diff, error instanceof HoverUnavailableError ? error.message : `类型信息计算失败：${errorText(error)}`, {
        durationMs: Date.now() - started,
      }),
  );
  const work = cancelled ? Promise.race([compute, cancelled]) : compute;
  const report = (index: ReviewViewHoverIndex, backfill: boolean) =>
    deps.log?.(
      `类型信息${backfill ? "（后台回填）" : ""}：${index.status}${index.unavailableReason ? `（${index.unavailableReason}）` : ""}，` +
        `${Object.values(index.files).reduce((sum, file) => sum + file.tokens.length, 0)} 个标识符，` +
        `${Math.round((Date.now() - started) / 100) / 10} 秒` +
        (deps.scopedExtract ? `（原生计算 ${index.durationMs} 毫秒）` : ""),
    );

  // The prepare stage waits `timeoutMs` at most.
  const budget = timeout(Math.min(deps.config.timeoutMs, capMs));
  const first = await Promise.race([work, budget.promise]);
  budget.cancel();
  // Written only while the view is still current (§18.8.3); otherwise dropped with its pending row.
  const saveIfCurrent = async (index: ReviewViewHoverIndex | undefined, backfill: boolean): Promise<ReviewViewHoverIndex | undefined> => {
    deps.signal?.removeEventListener("abort", onAbort);
    // The final write replaces the incremental ones; none may land after it.
    incrementalOver = true;
    await incremental;
    if (!index || deps.signal?.aborted) {
      await dropStale(input, "类型信息任务已取消", backfill, deps);
      return undefined;
    }
    report(index, backfill);
    const stale = await currentViewCheck(deps.store, input.viewId);
    if (stale || deps.signal?.aborted) {
      await dropStale(input, stale ?? "类型信息任务已取消", backfill, deps);
      return undefined;
    }
    // saveReviewViewHover still refuses (and clears) a view that turned historical since.
    return (await save(index)) ? index : undefined;
  };
  if (first !== TIMED_OUT || (deps.scopedExtract && deps.config.timeoutMs >= capMs)) {
    const index = first === TIMED_OUT ? timeoutIndex() : first;
    return saveIfCurrent(index, false).finally(() => release(index));
  }

  // §18.8.5 异步回填: the row stays pending; the run goes on up to the cap.
  deps.log?.(
    `类型信息：${Math.round(deps.config.timeoutMs / 1000)} 秒内未完成（${STAGE_LABEL[state.stage]}），` +
      `转入后台回填，最长 ${durationText(capMs)}`,
  );
  const cap = timeout(Math.max(0, deadline - Date.now()));
  void Promise.race([work, cap.promise])
    .then(async (outcome) => {
      cap.cancel();
      const index = outcome === TIMED_OUT ? timeoutIndex() : outcome;
      // Stops the run at its next check (the install itself goes on warming the cache).
      state.expired = true;
      return saveIfCurrent(index, true);
    })
    .catch(async (error: unknown) => {
      deps.log?.(`类型信息（后台回填）失败：${errorText(error)}`);
      await deps.store.deleteReviewViewHover(input.viewId, input.viewTaskId).catch(() => undefined);
      return undefined;
    })
    .then(release);
  const { unavailableReason: _none, ...pending } = unavailableHoverIndex(diff, "");
  return { ...pending, status: "pending" };
}

function emptyExtractorResult(): ExtractorResult {
  return { head: { files: {}, diagnostics: [], unindexed: [] } };
}

/**
 * §18.8.5 pre-warm (at review start, before any view exists): the
 * dependency installs and Go module downloads the view's hover run will need,
 * for both sides of `diff`, into the shared cache — same cache cap, disk
 * watermark, install timeout and in-flight join (`NodeModulesCache.ensure`,
 * the Go cache lease) as that run. No extraction, nothing stored. Resolves
 * once done; throws the first failure when every part failed (a watermark
 * refusal, an install error).
 */
export async function prewarmReviewViewHover(
  input: Omit<ReviewViewHoverInput, "viewId"> & { key: string },
  deps: ReviewViewHoverDeps,
): Promise<{ targets: number }> {
  const plan = planHoverTargets(input.diff);
  if (plan.targets.length === 0) return { targets: 0 };
  const state: { stage: Stage; expired: boolean } = { stage: "export", expired: Boolean(deps.signal?.aborted) };
  const onAbort = () => {
    state.expired = true;
  };
  deps.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const started = Date.now();
    const cap = started + hoverBackfillCapMs(deps.config);
    await runHoverWork({ ...input, viewId: `prewarm-${input.key}` }, { ...deps, warmOnly: true }, plan.targets, { budget: cap, cap }, state);
    return { targets: plan.targets.length };
  } finally {
    deps.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * The view stopped being current before extraction: the run ends there. Its
 * `unavailable` index is never stored — `saveIfCurrent` drops it.
 */
class StaleViewError extends HoverUnavailableError {
  constructor(reason: string) {
    super(`${reason}，不再提取类型`);
  }
}

/**
 * §18.8.5: a run whose view is no longer current drops its result and
 * the view's `pending` row, so neither the page nor the deploy idle gate
 * (`scripts/deploy-wait-idle.sh` counts `pending` rows) waits on it.
 */
async function dropStale(input: ReviewViewHoverInput, reason: string, backfill: boolean, deps: ReviewViewHoverDeps): Promise<void> {
  deps.log?.(`类型信息${backfill ? "（后台回填）" : ""}：${reason}，不写入，清除生成中状态`);
  await deps.store.deleteReviewViewHover(input.viewId, input.viewTaskId);
}

const STAGE_LABEL: Record<Stage, string> = {
  export: "导出代码", install: "准备依赖", extract: "提取类型",
  validate: "核对视图", native: "等待原生类型回执", assemble: "整理类型信息",
};

const TIMED_OUT = Symbol("timed out");

function timeout(ms: number): { promise: Promise<typeof TIMED_OUT>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    timer.unref?.();
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

async function runHoverWork(
  input: ReviewViewHoverInput,
  deps: ReviewViewHoverDeps,
  targets: HoverTarget[],
  deadlines: { budget: number; cap: number },
  state: { stage: Stage; expired: boolean },
  /**
   * §18.8.5 incremental: everything known so far, all parts merged, each
   * time a part reports progress or finishes; `finalPaths` are the target
   * paths of the parts already done.
   */
  onPartial?: (merged: ExtractorResult, finalPaths: Set<string>, diffFinalPaths: Set<string>) => void,
): Promise<{ result: ExtractorResult; partialReasons: string[] }> {
  const { config } = deps;
  if (deps.scopedExtract) {
    if (state.expired) throw new HoverUnavailableError("超时");
    const stale = await currentViewCheck(deps.store, input.viewId);
    if (stale) throw new StaleViewError(stale);
    const remaining = deadlines.cap - Date.now();
    if (remaining <= 0 || state.expired) throw new HoverUnavailableError("超时");
    state.stage = "native";
    const result = await deps.scopedExtract(targets, remaining);
    state.stage = "assemble";
    return { result, partialReasons: [] };
  }
  if (!input.workspacePath) throw new Error("Review view hover workspace is unavailable");
  const workRoot = path.join(config.root, "work");
  await mkdir(workRoot, { recursive: true });
  await sweepStaleWork(workRoot, Math.max(STALE_WORK_MS, hoverBackfillCapMs(config) + 10 * 60_000));
  const workDir = path.join(workRoot, `${input.viewId}-${randomUUID().slice(0, 8)}`);
  const headDir = path.join(workDir, "head");
  const baseDir = path.join(workDir, "base");
  const needsBase = targets.some((target) => target.oldPath);
  const cacheLeases: Array<() => void> = [];
  try {
    const exportTree = deps.exportTree ?? gitArchive;
    await exportTree(input.workspacePath, input.diff.headSha, headDir);
    if (needsBase) await exportTree(input.workspacePath, input.diff.baseSha, baseDir);

    state.stage = "install";
    const sides = { workDir, headDir, cacheLeases, ...(needsBase ? { baseDir } : {}) };
    // §18.8.11: the TS / Vue part and the Go part run side by side, each in its own containers.
    type PartRun = (onProgress?: (partial: ExtractorResult) => void) => Promise<{ result: ExtractorResult; partialReasons: string[] }>;
    const parts: Array<{ targets: HoverTarget[]; run: PartRun }> = [];
    const tsTargets = targets.filter((target) => !isGoPath(target.path));
    const goTargets = targets.filter((target) => isGoPath(target.path));
    if (tsTargets.length > 0) {
      parts.push({ targets: tsTargets, run: (onProgress) => runTypescriptPart(input, deps, tsTargets, sides, deadlines, state, onProgress) });
    }
    if (goTargets.length > 0) {
      parts.push({
        targets: goTargets,
        run: async () => ({
          result: await runGoHover(
            {
              ...sides,
              targets: goTargets,
              deadline: deadlines.cap,
              isExpired: () => state.expired,
              // §18.8.5: same rule as the TS part — downloads warm the cache, extraction only for a current view.
              beforeExtract: async () => {
                if (deps.warmOnly) throw new WarmOnlyDone();
                const stale = await currentViewCheck(deps.store, input.viewId);
                if (stale) throw new StaleViewError(stale);
              },
            },
            {
              config,
              image: deps.image,
              ...(deps.network ? { network: deps.network } : {}),
              ...(deps.gitlab ? { gitlab: deps.gitlab } : {}),
              run: deps.run,
              ...(deps.log ? { log: (message: string) => void deps.log?.(message) } : {}),
              ...(deps.freePercent ? { freePercent: deps.freePercent } : {}),
              ...(deps.measureGoCache ? { measure: deps.measureGoCache } : {}),
            },
          ),
          partialReasons: [],
        }),
      });
    }
    const partials = new Map<number, ExtractorResult>();
    const finalPaths = new Set<string>();
    // §18.8.17 a part's `diff` progress: every diff line of its files is done, the unchanged lines still run.
    const diffFinalPaths = new Set<string>();
    const emit = () => onPartial?.(mergeExtractorResults([...partials.values()]), new Set(finalPaths), new Set(diffFinalPaths));
    const settled = await Promise.allSettled(parts.map((part, index) =>
      part.run(onPartial ? (partial) => {
        partials.set(index, partial);
        if (partial.progress?.pass === "diff") for (const target of part.targets) diffFinalPaths.add(target.path);
        if (partial.progress?.pass === "follow-up") for (const target of part.targets) diffFinalPaths.delete(target.path);
        emit();
      } : undefined).then((out) => {
        if (onPartial) {
          partials.set(index, out.result);
          for (const target of part.targets) finalPaths.add(target.path);
          emit();
        }
        return out;
      }).catch((error: unknown) => {
        if (error instanceof WarmOnlyDone) return { result: emptyExtractorResult(), partialReasons: [] };
        throw error;
      }),
    ));
    if (state.expired) throw new HoverUnavailableError("超时");
    const failures = settled.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason as unknown] : []));
    const staleFailure = failures.find((failure) => failure instanceof StaleViewError);
    if (staleFailure) throw staleFailure;
    if (failures.length === settled.length) throw failures[0];
    const results: ExtractorResult[] = [];
    const partialReasons: string[] = [];
    settled.forEach((outcome, position) => {
      if (outcome.status === "fulfilled") {
        results.push(outcome.value.result);
        partialReasons.push(...outcome.value.partialReasons);
        return;
      }
      // One language failed, the other has types: its files are listed without them.
      const reason = outcome.reason instanceof HoverUnavailableError ? outcome.reason.message : `类型信息计算失败：${errorText(outcome.reason)}`;
      deps.log?.(`类型信息：${parts[position]!.targets.length} 个文件没有类型信息（${reason}）`);
      results.push({ head: { files: {}, diagnostics: [], unindexed: parts[position]!.targets.map((target) => ({ path: target.path, reason })) } });
    });
    return { result: mergeExtractorResults(results), partialReasons };
  } finally {
    for (const release of cacheLeases) release();
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The TS / Vue part: cached node_modules per lockfile, then the extractor without network. */
async function runTypescriptPart(
  input: ReviewViewHoverInput,
  deps: ReviewViewHoverDeps,
  targets: HoverTarget[],
  sides: { workDir: string; headDir: string; baseDir?: string; cacheLeases: Array<() => void> },
  deadlines: { budget: number; cap: number },
  state: { stage: Stage; expired: boolean },
  onProgress?: (partial: ExtractorResult) => void,
): Promise<{ result: ExtractorResult; partialReasons: string[] }> {
  const { config } = deps;
  const run = deps.run;
  const { workDir, headDir, baseDir } = sides;
  const needsBase = Boolean(baseDir) && targets.some((target) => target.oldPath);
  const cache = new NodeModulesCache({
    cacheRoot: path.join(config.root, "cache"),
    maxBytes: config.cacheMaxBytes,
    minFreePercent: config.minFreePercent,
    installTimeoutMs: config.installTimeoutMs,
    image: deps.image,
    ...(deps.network ? { network: deps.network } : {}),
    ...(deps.pnpmStore ? { pnpmStore: deps.pnpmStore } : {}),
    run,
    ...(deps.signal ? { signal: deps.signal } : {}),
    ...(deps.log ? { log: (message: string) => void deps.log?.(message) } : {}),
    ...(deps.freePercent ? { freePercent: deps.freePercent } : {}),
  });
  const workStarted = Date.now();
  const partialReasons: string[] = [];
  const entries: string[] = [];
  const sideList = [{ dir: headDir, paths: targets.map((target) => target.path) }];
  if (needsBase && baseDir) sideList.push({ dir: baseDir, paths: targets.flatMap((target) => (target.oldPath ? [target.oldPath] : [])) });
  for (const side of sideList) {
    const roots = await installRootsOf(side.dir, side.paths);
    if (roots.missingLockfile) partialReasons.push("没有锁文件，未安装依赖，第三方库的类型缺失");
    for (const root of roots.roots) {
      // A miss installs (possibly past the budget, to warm the cache); the
      // race in computeAndStore decides whether this view still waits for it.
      sides.cacheLeases.push(leaseHoverCacheUnit(cache.entryDir(input.projectId, root)));
      const ensured = await cache.ensure(input.projectId, side.dir, root);
      if (state.expired) throw new HoverUnavailableError("超时");
      await linkNodeModules(ensured.dir, path.join(side.dir, root.dir));
      entries.push(ensured.dir);
    }
  }

  // §18.5: the code index of the head, on this checkout (pre-warm only). Best effort: never fails the run.
  const indexHead = async (): Promise<void> => {
    if (!deps.codeIndex || state.expired) return;
    await buildCodeIndex(
      {
        projectId: input.projectId,
        headSha: input.diff.headSha,
        headDir,
        workDir,
        ...(entries.length > 0 ? { nodeCacheDir: path.join(config.root, "cache", "node") } : {}),
      },
      {
        store: deps.codeIndex.store,
        image: deps.image,
        run,
        timeoutMs: Math.min(deps.codeIndex.timeoutMs, Math.max(1_000, deadlines.cap - Date.now())),
        fallbackTypescriptDir: deps.fallbackTypescriptDir ?? HOVER_FALLBACK_TYPESCRIPT_DIR,
        ...(deps.codeIndex.extractorCommand ? { extractorCommand: deps.codeIndex.extractorCommand } : {}),
        ...(deps.log ? { log: (message: string) => void deps.log?.(message) } : {}),
      },
    );
  };

  // §18.8.5 pre-warm: the caches are what it was for (and, §18.5, the head's code index for the view to come).
  if (deps.warmOnly) {
    await indexHead();
    return { result: emptyExtractorResult(), partialReasons };
  }

  // §18.8.5: the install warmed the cache either way; skip extraction for a view no longer current.
  const stale = await currentViewCheck(deps.store, input.viewId);
  if (stale) throw new StaleViewError(stale);

  state.stage = "extract";
  const extractStarted = Date.now();
  const remaining = deadlines.cap - Date.now();
  if (remaining <= 0 || state.expired) throw new HoverUnavailableError("超时");
  // §18.8.5 full coverage: the prepare budget only decides whether the view waits; the extractor gets the whole cap.
  const soft = remaining;
  const common = {
    maxTokensPerFile: config.maxTokensPerFile,
    rewrite: entries.map((entry) => ({ from: entry, to: "" })),
    // §18.8.14: dependency defs record where they sit in the cache, for the peek's whole-file read.
    cacheRoot: path.join(config.root, "cache"),
    fallbackTypescript: deps.fallbackTypescriptDir ?? HOVER_FALLBACK_TYPESCRIPT_DIR,
  };
  const extractor = (name: string, request: object, timeoutMs: number, progress?: (partial: ExtractorResult) => void) =>
    runExtractor(deps, run, {
      workDir,
      requestPath: path.join(workDir, `${name}.json`),
      request,
      timeoutMs,
      mountCache: entries.length > 0,
      ...(progress ? { onProgress: progress } : {}),
    });
  const first = await extractor("request", {
    // §18.8.17 `full`: every line of the file, the unchanged ones after the deleted lines.
    head: { dir: headDir, files: targets.map((target) => ({ path: target.path, lines: target.lines, added: target.addedLines, ...fullFileOf(config) })) },
    ...(needsBase
      ? {
          base: {
            dir: baseDir,
            // §18.8.15 `lines`: the deleted lines, hovered on base after the head's added and context lines.
            files: targets.flatMap((target) =>
              target.oldPath ? [{ path: target.oldPath, as: target.path, ...(target.deletedLines.length > 0 ? { lines: target.deletedLines } : {}) }] : [],
            ),
          },
        }
      : {}),
    ...common,
    ...(config.fullFileMaxLines > 0 ? { fullMaxLines: config.fullFileMaxLines } : {}),
    // §18.8.8 risk 6: hovers on added lines first, then context lines, then (§18.8.15) deleted lines, until the cap.
    budgetMs: softToHoverBudget(soft),
    ...referencesRequestOf(config),
  }, remaining, onProgress);
  if (first.timedOut) throw new HoverUnavailableError("超时");
  logExtractorRun(deps, "", first.result, softToHoverBudget(soft), extractStarted - workStarted);
  let result = first.result;

  // §18.8.5 follow-up pass: what the first run's deadline left is asked again, hovers only, with what the
  // cap has left — once. Rare since the first run gets the whole cap; it covers a run cut short anyway.
  const asked = followUpTargets(result, targets);
  const capLeft = deadlines.cap - Date.now() - FOLLOW_UP_RESERVE_MS;
  if (asked && !state.expired) {
    // §18.8.5 incremental: the first run's whole answer (deleted lines included) shows while the follow-up runs.
    // §18.8.17 `follow-up`: diff lines may still grow, so they are not final any more.
    onProgress?.({ ...result, progress: { pass: "follow-up" } });
    const firstResult = result;
    const needed = (result.timing?.loadMs ?? 0) + FOLLOW_UP_MIN_MS;
    if (capLeft < needed) {
      deps.log?.(`类型信息：截止时间内未补全的标识符不再补全（距上限只剩 ${seconds(capLeft)}，补全一次至少需要 ${seconds(needed)}）`);
    } else {
      const stale = await currentViewCheck(deps.store, input.viewId);
      if (stale) throw new StaleViewError(stale);
      const budgetMs = softToHoverBudget(capLeft);
      const second = await extractor("follow-up", {
        head: { dir: headDir, files: asked.head },
        ...(asked.base.length > 0 ? { base: { dir: baseDir, files: asked.base } } : {}),
        ...common,
        diagnostics: false,
        symbolIdPrefix: "f",
        budgetMs,
        // §18.8.18 only the definitions the first run has no set for.
        ...referencesRequestOf(config, Object.keys(firstResult.head.references ?? {})),
      }, capLeft, onProgress ? (partial) => onProgress(mergeFollowUpResult(firstResult, partial, asked, config.maxTokensPerFile)) : undefined)
        .catch((error: unknown) => ({ failed: error instanceof Error ? error.message : String(error) }));
      if ("failed" in second) {
        deps.log?.(`类型信息：补全未完成的标识符失败（${second.failed.slice(0, 200)}），保留第一次的结果`);
      } else if (second.timedOut) {
        deps.log?.("类型信息：补全未完成的标识符超时，保留第一次的结果");
      } else {
        logExtractorRun(deps, "补全", second.result, budgetMs);
        result = mergeFollowUpResult(result, second.result, asked, config.maxTokensPerFile);
      }
    }
  }
  return { result, partialReasons };
}

/**
 * §18.8.5 follow-up pass: never started with less than this (plus the first
 * run's load time) before the cap — it loads the project again.
 */
const FOLLOW_UP_MIN_MS = 30_000;
/** Kept back from the cap by the follow-up container, so the first run's result is still written when it is killed. */
const FOLLOW_UP_RESERVE_MS = 5_000;

/** The extractor's own hover deadline: the soft budget less what it needs to report and exit. */
function softToHoverBudget(soft: number): number {
  return Math.max(1_000, soft - Math.min(EXTRACTOR_EXIT_MARGIN_MS, soft / 4));
}

/** One extractor container; a parse failure or non-zero exit throws, a hard timeout is returned. */
async function runExtractor(
  deps: ReviewViewHoverDeps,
  run: ContainerRunner,
  options: {
    workDir: string;
    requestPath: string;
    request: object;
    timeoutMs: number;
    mountCache: boolean;
    /** §18.8.5 incremental: the extractor's result so far, after each hover pass. */
    onProgress?: (partial: ExtractorResult) => void;
  },
): Promise<{ timedOut: true } | { timedOut: false; result: ExtractorResult }> {
  const { config } = deps;
  await writeFile(options.requestPath, JSON.stringify(options.onProgress ? { ...options.request, progress: true } : options.request));
  let pending = "";
  const onStdout = options.onProgress
    ? (chunk: string) => {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith('{"progress":')) continue;
          try {
            options.onProgress!((JSON.parse(line) as { result: ExtractorResult }).result);
          } catch {
            // A malformed progress line only costs that update.
          }
        }
      }
    : undefined;
  const mounts: ContainerMount[] = [{ source: options.workDir, destination: options.workDir, readOnly: true }];
  if (options.mountCache) {
    const nodeCache = path.join(config.root, "cache", "node");
    mounts.push({ source: nodeCache, destination: nodeCache, readOnly: true });
  }
  const outcome = await run({
    name: `ci-agent-hover-${randomUUID().slice(0, 12)}`,
    image: deps.image,
    command: (deps.extractorCommand ?? defaultExtractorCommand)(options.requestPath),
    mounts,
    network: "none",
    timeoutMs: options.timeoutMs,
    ...(onStdout ? { onStdout } : {}),
  });
  if (outcome.timedOut) return { timedOut: true };
  let parsed: ExtractorResult | undefined;
  try {
    // The result is the last line; progress lines come before it.
    parsed = JSON.parse(outcome.stdout.trimEnd().split("\n").at(-1) ?? "") as ExtractorResult;
  } catch {
    parsed = undefined;
  }
  if (!parsed || parsed.error || outcome.exitCode !== 0) {
    throw new HoverUnavailableError(extractorFailure(parsed?.error, outcome.stderr));
  }
  return { timedOut: false, result: parsed };
}

/** §18.8.5: one log line per extractor run, with its timing, so a slow case can be read from the server log. */
function logExtractorRun(deps: ReviewViewHoverDeps, label: string, parsed: ExtractorResult, budgetMs: number, prepareMs?: number): void {
  const timing = parsed.timing ?? {};
  const skipped = parsed.head.skipped;
  const deleted = parsed.base?.skipped?.deleted ?? 0;
  deps.log?.(
    `类型信息${label ? `（${label}）` : ""}：TypeScript ${parsed.typescript?.version ?? "?"}（${parsed.typescript?.from === "repo" ? "仓库自带" : "兜底"}）` +
      `${parsed.vue ? `，@vue/language-core ${parsed.vue.version}` : ""}，` +
      `${prepareMs !== undefined ? `导出与依赖 ${seconds(prepareMs)}，` : ""}悬停预算 ${seconds(budgetMs)}，` +
      `加载 ${seconds(timing.loadMs)}，基线诊断 ${seconds(timing.baseDiagnosticsMs)}，` +
      `诊断 ${seconds(timing.headDiagnosticsMs)}，规划 ${seconds(timing.planMs)}，悬停 ${seconds(timing.hoverMs)}` +
      `（新增行 ${seconds(timing.hoverAddedMs)}，上下文 ${seconds(timing.hoverContextMs)}，删除行 ${seconds(timing.hoverDeletedMs)}，` +
      `未改动行 ${seconds(timing.hoverUnchangedMs)}），` +
      `合计 ${seconds(timing.totalMs)}；` +
      `诊断 ${parsed.head.diagnostics.length} 条，基线 ${parsed.base?.diagnostics.length ?? 0} 条` +
      (skipped || deleted > 0
        ? `；未补全：新增行 ${skipped?.added ?? 0}，上下文 ${skipped?.context ?? 0}，删除行 ${deleted}，未改动行 ${skipped?.unchanged ?? 0}`
        : ""),
  );
}

function defaultExtractorCommand(requestPath: string): string[] {
  return ["node", "--max-old-space-size=3072", HOVER_EXTRACTOR_PATH, requestPath];
}

function extractorFailure(error: string | undefined, stderr: string): string {
  if (/Cannot find module .*ci-agent-hover-ts/.test(stderr)) return "runner 镜像缺少类型提取器，需要更新 runner 镜像";
  if (error === "找不到 typescript") return "找不到 TypeScript";
  if (/heap out of memory|ENOMEM/i.test(stderr)) return "类型提取内存不足";
  const detail = (error ?? stderr.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "").slice(0, 200);
  return detail ? `类型提取失败：${detail}` : "类型提取失败";
}

/** Install roots of `paths` inside `checkout`, and whether some file has a package.json but no lockfile. */
export async function installRootsOf(checkout: string, paths: string[]): Promise<{ roots: InstallRoot[]; missingLockfile: boolean }> {
  const roots = new Map<string, InstallRoot>();
  let missingLockfile = false;
  for (const dir of new Set(paths.map((file) => path.posix.dirname(file)).map((dir) => (dir === "." ? "" : dir)))) {
    const root = await findInstallRoot(checkout, dir);
    if (root) roots.set(root.dir, root);
    else if (await stat(path.join(checkout, "package.json")).then(() => true, () => false)) missingLockfile = true;
  }
  return { roots: [...roots.values()], missingLockfile };
}

async function sweepStaleWork(workRoot: string, staleMs: number): Promise<void> {
  for (const name of await readdir(workRoot).catch(() => [] as string[])) {
    const full = path.join(workRoot, name);
    const info = await stat(full).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > staleMs) await rm(full, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The reason a lost run is stored with when it cannot be picked up again (§18.8.5). */
export const HOVER_INTERRUPTED_REASON = "类型信息生成已中断（服务重启），点「重新生成」可获得类型信息";

export interface RecoverOrphanedHoverDeps {
  store: Pick<TaskQueueStore, "getTask"> & Pick<ReviewViewStore, "listPendingReviewViewHovers" | "deleteReviewViewHover" | "saveReviewViewHover"> & CurrentViewStore;
  /** Starts the computation again from `workspacePath`; false when nothing ran (hover types off, view task gone). */
  resume: (view: ReviewViewRecord, workspacePath: string) => Promise<boolean>;
  /** Whether the workspace still has `sha` (git cat-file); injectable for tests. */
  hasCommit?: (workspacePath: string, sha: string) => Promise<boolean>;
  /** §18.8.5: whether a hover task is still PENDING or RUNNING for the view — the reclaim runs it, nothing to recover. */
  hasActiveTask?: (view: ReviewViewRecord) => Promise<boolean>;
  log?: (message: string) => unknown;
}

/**
 * §18.8.5 startup, after `listen`: a `pending` row whose run was lost to a
 * restart is picked up instead of holding the page at 「生成中」 and the deploy
 * idle gate busy (`scripts/deploy-wait-idle.sh` counts `pending` rows):
 *
 *   - the view is no longer current (§18.8.3) or has no diff → the row is deleted;
 *   - the MR's workspace (or else the view task's) still has head (and base) → computed again
 *     (the cache is warm by now; the backfill takes over past the budget);
 *   - otherwise → stored `unavailable`, 「类型信息生成已中断」, so 「重新生成」 fixes it.
 *
 * One view at a time; a view whose run is already in flight is left to it.
 */
export async function recoverOrphanedReviewViewHovers(deps: RecoverOrphanedHoverDeps): Promise<{ deleted: number; resumed: number; interrupted: number }> {
  const counts = { deleted: 0, resumed: 0, interrupted: 0 };
  const hasCommit = deps.hasCommit ?? gitHasCommit;
  for (const viewId of await deps.store.listPendingReviewViewHovers()) {
    const view = await deps.store.getReviewView(viewId);
    if (runningReviewViewHover(viewId, view?.viewTaskId)) continue;
    // A task-backed row: the reclaim re-runs its task (§18.8.5); only rows of the in-process era are recovered here.
    if (view && (await deps.hasActiveTask?.(view))) continue;
    const stale = await currentViewCheck(deps.store, view ?? viewId);
    if (stale || !view?.diff) {
      await deps.store.deleteReviewViewHover(viewId, view?.viewTaskId ?? null);
      counts.deleted += 1;
      deps.log?.(`类型信息：视图 ${viewId} 的生成中状态已失效（${stale ?? "视图没有 diff"}），已删除`);
      continue;
    }
    const diff = view.diff;
    // §17.2: a view task's own `workspacePath` is its snapshot, which went
    // with the process (or is about to be swept); the MR's workspace has the
    // same objects and outlives it, so it goes first.
    const task = view.viewTaskId ? await deps.store.getTask(view.viewTaskId) : undefined;
    const lifecycle = await deps.store.getMergeRequestLifecycle(view.projectId, view.mergeRequestIid);
    let workspacePath: string | undefined;
    for (const candidate of [lifecycle?.workspacePath, task?.workspacePath]) {
      if (candidate && (await hasCommit(candidate, diff.headSha)) && (await hasCommit(candidate, diff.baseSha))) {
        workspacePath = candidate;
        break;
      }
    }
    if (workspacePath !== undefined && (await deps.resume(view, workspacePath))) {
      counts.resumed += 1;
      continue;
    }
    const index = unavailableHoverIndex(diff, HOVER_INTERRUPTED_REASON);
    await deps.store.saveReviewViewHover(viewId, {
      status: index.status,
      summary: hoverSummaryOf(index, diff),
      files: index.files,
      ...(index.snippets ? { snippets: index.snippets } : {}),
    }, view.viewTaskId ?? null);
    counts.interrupted += 1;
  }
  return counts;
}

async function gitHasCommit(workspacePath: string, sha: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-C", workspacePath, "cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

/** Rows per batch of `purgeHistoricalReviewViewHovers`. */
export const HISTORICAL_HOVER_PURGE_BATCH = 200;

/**
 * §18.8.3 one-time cleanup, run in the background after `listen`: deletes the
 * hover indexes of views already SUPERSEDED or CLOSED, in batches until none
 * is left. Idempotent — every later start finds nothing, or only what a
 * transition's own delete left behind when the process stopped halfway.
 * Database rows only; the shared dependency cache is not touched.
 */
export async function purgeHistoricalReviewViewHovers(
  store: Pick<ReviewViewStore, "deleteHistoricalReviewViewHovers">,
  batch = HISTORICAL_HOVER_PURGE_BATCH,
): Promise<number> {
  let total = 0;
  for (;;) {
    const deleted = await store.deleteHistoricalReviewViewHovers(batch);
    total += deleted;
    if (deleted < batch) return total;
  }
}

/** 「15 分钟」 / 「45 秒」 */
function durationText(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.round(ms / 1000)} 秒`;
}

function seconds(ms: number | undefined): string {
  return ms === undefined ? "-" : `${Math.round(ms / 100) / 10} 秒`;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/**
 * The hover deps of a task's runs (`computeReviewViewHover`, `prewarmReviewViewHover`): moved from worker.ts's `hoverDeps`
 * (consolidation-plan-2026-11「1.2 的 MR 拆分」M8b), unchanged — the hover lane (hover-lane.ts) and, until M8c, the worker's
 * view task build them here. The image follows the task's own agent, as before (not the deployment default).
 */
export function reviewViewHoverDepsFor(
  input: { store: TaskStore; config: AppConfig; task: Pick<Task, "id" | "agent"> },
  extra: Pick<ReviewViewHoverDeps, "signal" | "run">,
): ReviewViewHoverDeps {
  const { store, config, task } = input;
  const hoverConfig = reviewViewHoverConfig(config)!;
  const codeIndexStore = codeIndexStoreFor(hoverConfig);
  return {
    store,
    config: hoverConfig,
    ...(codeIndexStore ? { codeIndex: { store: codeIndexStore, timeoutMs: hoverConfig.codeIndexTimeoutMs } } : {}),
    image: runnerImageForAgent(config, task.agent),
    ...(config.runnerDockerNetwork ? { network: config.runnerDockerNetwork } : {}),
    ...(config.pnpmStoreHost ? { pnpmStore: { host: config.pnpmStoreHost, container: pnpmStoreDir(config) } } : {}),
    ...(config.gitlabToken ? { gitlab: { url: config.gitlabUrl, token: config.gitlabToken } } : {}),
    ...(hoverConfig.componentDocs?.enabled
      ? {
          componentDocs: {
            options: hoverConfig.componentDocs,
            cacheRoot: path.join(hoverConfig.root, "cache"),
            docsDir: path.join(hoverConfig.root, "cache", "docs"),
            fetch: componentDocsFetch,
            log: (message: string) => store.addLog(task.id, "system", message).catch(() => undefined),
          },
        }
      : {}),
    ...extra,
    log: (message: string) => store.addLog(task.id, "system", message).catch(() => undefined),
  };
}
