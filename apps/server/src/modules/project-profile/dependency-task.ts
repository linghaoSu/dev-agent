/**
 * Project profile phase 3 (design §2.5.2, §5): `PROFILE_DEPENDENCY_SCAN`
 * tasks. They run in the hover side lane, start no agent and spend no
 * tokens; the lane handler (`dependency-scan-lane.ts`, run by the platform's `runLaneTask`) hands them to
 * `runDependencyScanTask`. One daily sweep
 * per deployment (deduplicated by date), plus manual scans of one project.
 */
import type { AgentName, Task } from "@ci-agent/shared";

import type { ProfileDependencyConfig } from "../../config.ts";
import { DEFAULT_PROFILE_DEPENDENCY_CONFIG } from "../../config.ts";
import { topLevelGroup } from "./dependency-manifest.ts";
import {
  loadCatalog,
  loadProjectsByPath,
  reresolveDependencies,
  scanProjectManifests,
  settleCatalog,
  type DependencyScanDeps,
} from "./dependency-scan.ts";
import { runScopedSweep, scanUpstreamForProject, type ScopeGitLab, type ScopeSweepResult } from "./dependency-scope.ts";
import { dueSymbolScans, scanConsumerSymbols, type SymbolScanDeps } from "./dependency-symbols.ts";
import type { TaskEnqueuePort } from "../../ports/task-enqueue.ts";
import type { TaskQueueStore } from "../../store.ts";

export const PROFILE_DEPENDENCY_SCAN_PAYLOAD_KEY = "profileDependencyScan";

export type DependencyScanKind = "manifest-sweep" | "manifest" | "symbols";

export interface DependencyScanTaskPayload {
  kind: DependencyScanKind;
  /** `manifest`: rescan even when the default branch did not move. */
  force?: boolean;
  /**
   * `symbols`: the sweep or manual scan that queued it (§2.7.7). The console
   * groups a batch under `scan:<batchTaskId>` (`taskGroupKey`).
   */
  batchTaskId?: string;
}

export function dependencyScanTaskPayload(payload: unknown): DependencyScanTaskPayload | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const value = (payload as Record<string, unknown>)[PROFILE_DEPENDENCY_SCAN_PAYLOAD_KEY];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { kind, force, batchTaskId } = value as { kind?: unknown; force?: unknown; batchTaskId?: unknown };
  if (kind !== "manifest-sweep" && kind !== "manifest" && kind !== "symbols") return undefined;
  return { kind, ...(force === true ? { force: true } : {}), ...(typeof batchTaskId === "string" && batchTaskId ? { batchTaskId } : {}) };
}

export function isDependencyScanTask(task: Pick<Task, "trigger">): boolean {
  return task.trigger === "PROFILE_DEPENDENCY_SCAN";
}

/** The deployment-wide daily sweep (not a single project's scan). */
export function isDependencySweepTask(task: Pick<Task, "trigger" | "payload">): boolean {
  return isDependencyScanTask(task) && dependencyScanTaskPayload(task.payload)?.kind === "manifest-sweep";
}

/** Local `YYYY-MM-DD`: the sweep's dedupe key (one per day). */
export function localDateKey(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export interface EnqueueDependencyScanDeps {
  store: Pick<TaskQueueStore, "listProjectTasksByTrigger" | "findTaskByDedupeKey">;
  /** Creates and queues through the module task port (consolidation-plan-2026-11 phase 2 2.0 E2b-1). */
  tasks: Pick<TaskEnqueuePort, "create" | "enqueue">;
  defaultAgent: AgentName;
}

/**
 * Creates a scan task. The sweep belongs to a project only for bookkeeping
 * (tasks need one): the project given, normally the first scan group's first
 * project. Deduplicate sweeps by day, manual scans by project and hour,
 * and symbol scans by project, day and scanned manifest revision.
 */
export async function enqueueDependencyScan(
  deps: EnqueueDependencyScanDeps,
  input: {
    project: { id: number; pathWithNamespace: string; webUrl?: string; defaultBranch?: string };
    payload: DependencyScanTaskPayload;
    symbolManifestSha?: string;
    now: Date;
    actor?: Task["triggerActor"];
  },
): Promise<{ task: Task; created: boolean }> {
  const revisionSuffix = input.symbolManifestSha ? `:${input.symbolManifestSha}` : "";
  const suffix = input.payload.kind === "manifest-sweep"
    ? `sweep:${localDateKey(input.now)}`
    : input.payload.kind === "symbols"
      ? `symbols:${localDateKey(input.now)}${revisionSuffix}`
      : `manifest:${input.now.toISOString().slice(0, 13)}`;
  // The store's dedupe only spans live tasks: a finished scan also counts. The sweep's
  // key has no project (it may be filed under another project tomorrow), the others are per project.
  const dedupeKey = suffix.startsWith("sweep:") ? `profile-dependency-scan:${suffix}` : `${input.project.id}:profile-dependency-scan:${suffix}`;
  const existing = await deps.store.findTaskByDedupeKey(dedupeKey);
  // A failed or cancelled single-project scan may be asked for again at once;
  // the sweep keeps its once-a-day key so the scheduler does not retry it every tick.
  const retryable = existing && !suffix.startsWith("sweep:") && (existing.status === "FAILED" || existing.status === "CANCELLED");
  if (existing && !retryable) return { task: existing, created: false };
  const result = await deps.tasks.create({
    trigger: "PROFILE_DEPENDENCY_SCAN",
    project: {
      id: input.project.id,
      pathWithNamespace: input.project.pathWithNamespace,
      ...(input.project.webUrl ? { webUrl: input.project.webUrl } : {}),
      ...(input.project.defaultBranch ? { defaultBranch: input.project.defaultBranch } : {}),
    },
    agent: deps.defaultAgent,
    payload: { [PROFILE_DEPENDENCY_SCAN_PAYLOAD_KEY]: input.payload },
    ...(input.actor ? { triggerActor: input.actor } : {}),
    dedupeKey: suffix,
  });
  // A lane task runs in the server and is never routed, so the port does not refuse it (phase 2 2.0 E2b-2); if it did, a creation failure.
  if ("refused" in result) throw new Error(`依赖扫描任务未能创建：${result.refused}`);
  if (!result.created) return { task: result.existing, created: false };
  await deps.tasks.enqueue(result.task.id);
  return { task: result.task, created: true };
}

/** Moved to the kernel's gitlab-rate-limit.ts (P2-4); re-exported for the module's callers and tests. */
export { createRateLimiter } from "../../gitlab-rate-limit.ts";

export interface DependencyScanRunDeps {
  /** The dependency catalog the scan functions take, plus the integrated-project list. */
  store: DependencyScanDeps["store"] & Pick<TaskQueueStore, "listIntegratedProjectIds">;
  gitlab: ScopeGitLab;
  config?: ProfileDependencyConfig;
  /** True once the task was cancelled; scans stop before their next project or write. */
  shouldStop?: () => Promise<boolean>;
  /** The GitLab host (from GITLAB_URL): `replace` targets on it resolve by project path. */
  gitlabHost?: string;
  /** §2.5.3 symbol scans; absent (code index off) = no symbol-level counts. */
  symbols?: SymbolScanDeps;
  /** Queues a `symbols` task for a consumer (after a sweep or a manual "重扫下游引用"), in the batch of `batchTaskId`. */
  enqueueSymbolScan?(projectId: number, batchTaskId: string): Promise<boolean>;
  now?: () => Date;
  log?: (message: string) => void;
}

let scanChain: Promise<unknown> = Promise.resolve();

/**
 * Runs one scan task; returns a one-line summary for the task log. Scan tasks
 * of this process run one at a time: a sweep and a manual scan never
 * interleave their reads and writes of the catalog. The
 * store-level version checks still guard writes across processes.
 */
export function runDependencyScanTask(deps: DependencyScanRunDeps, task: Task): Promise<string> {
  // Symbol scans touch no catalog and run long (a container each): they do not queue behind the chain.
  if (dependencyScanTaskPayload(task.payload)?.kind === "symbols") return runDependencyScanTaskNow(deps, task);
  scansInFlight += 1;
  const run = scanChain.then(() => runDependencyScanTaskNow(deps, task)).finally(() => {
    scansInFlight -= 1;
  });
  scanChain = run.catch(() => undefined);
  return run;
}

let scansInFlight = 0;

/**
 * Whether a scan task should wait as PENDING instead of taking a worker slot
 * now: another scan of this process is running, and a claimed one would only
 * sit in the chain, holding a slot the review view's hover work shares
 *. The worker re-enqueues it with a delay.
 */
export function dependencyScanShouldWait(task: Pick<Task, "payload">): boolean {
  if (dependencyScanTaskPayload(task.payload)?.kind === "symbols") return false;
  return scansInFlight > 0;
}

async function runDependencyScanTaskNow(deps: DependencyScanRunDeps, task: Task): Promise<string> {
  const payload = dependencyScanTaskPayload(task.payload);
  if (!payload) throw new Error("任务缺少依赖扫描参数");
  const config = deps.config ?? DEFAULT_PROFILE_DEPENDENCY_CONFIG;
  const scanDeps = {
    gitlab: deps.gitlab,
    store: deps.store,
    limits: { maxProjects: config.maxProjects, maxManifests: config.maxManifests },
    ...(deps.shouldStop ? { shouldStop: deps.shouldStop } : {}),
    ...(deps.gitlabHost ? { gitlabHost: deps.gitlabHost } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.log ? { log: deps.log } : {}),
  };
  if (payload.kind === "symbols") {
    if (!deps.symbols) return "代码索引未开启（REVIEW_VIEW_HOVER_ENABLED / REVIEW_VIEW_CODE_INDEX_ENABLED），跳过符号扫描";
    const scan = await deps.store.getDependencyScanProject(task.project.id);
    const defaultBranch = scan?.defaultBranch ?? task.project.defaultBranch;
    // No branch to index, but counts left behind are still cleared: scanConsumerSymbols does that
    // before any checkout when the project has no internal dependency.
    const internal = (await deps.store.listProjectDependencies({ consumerProjectId: task.project.id })).some((dep) => dep.ecosystem === "npm");
    if (!defaultBranch && internal) return "项目没有默认分支，跳过符号扫描";
    const outcome = await scanConsumerSymbols(
      { ...deps.symbols, ...(deps.shouldStop ? { shouldStop: deps.shouldStop } : {}) },
      { id: task.project.id, pathWithNamespace: task.project.pathWithNamespace, defaultBranch: defaultBranch ?? "" },
    );
    if (outcome.status === "failed") throw new Error(`符号扫描失败：${outcome.reason}`);
    return outcome.status === "skipped" ? `跳过：${outcome.reason}` : `${outcome.usages} 个被引用的上游导出${outcome.reused ? "（复用已有代码索引）" : ""}`;
  }
  if (payload.kind === "manifest-sweep") {
    // §2.7.1: integrated projects (any task besides the profile's own) and their one-hop upstream.
    const integrated = await deps.store.listIntegratedProjectIds();
    const result = await runScopedSweep(scanDeps, integrated);
    const queued = await queueSymbolScans(deps, config, task.id, result.dependencyChanged);
    return `${sweepSummary(result)}；符号扫描入队 ${queued}`;
  }
  const integrated = await deps.store.listIntegratedProjectIds();
  // §2.7.4: only an integrated project is scanned on demand; the API refuses the others first.
  if (!integrated.includes(task.project.id)) return "该项目未集成，依赖只在每日巡扫时作为上游更新";
  const project = await deps.gitlab.getProject(task.project.id);
  const group = topLevelGroup(project.path_with_namespace);
  const result = await scanProjectManifests(scanDeps, project, group, { catalog: await loadCatalog(deps.store), projectsByPath: await loadProjectsByPath(deps.store, deps.gitlabHost), force: payload.force ?? true });
  if (result.manifests) {
    await settleCatalog(scanDeps, {
      projects: new Map([[project.id, project]]),
      goModules: new Map([[project.id, { ...(result.manifests.rootGoModule ? { root: result.manifests.rootGoModule } : {}), nested: result.manifests.nestedGoModules }]]),
    });
  }
  // A failed read leaves the task FAILED, not "completed"; the stored row says why.
  if (result.outcome === "error") throw new Error(`项目 ${project.path_with_namespace} 的清单读取失败，可稍后重新发起扫描`);
  // §2.7.4: its upstream (one hop) is located and scanned too; nothing is deleted outside the daily sweep.
  const upstream = await scanUpstreamForProject(scanDeps, project.id, integrated);
  const changed = await reresolveDependencies(scanDeps, new Set(integrated));
  // A manual scan of a provider also refreshes its consumers' references (§2.5.2 trigger 3).
  const consumers = [...new Set((await deps.store.listProjectDependencies({ providerProjectId: project.id })).map((dep) => dep.consumerProjectId))];
  const targets = [...changed, ...consumers, project.id];
  const queued = await queueSymbolScans(deps, config, task.id, targets, MANUAL_DOWNSTREAM_LIMIT, targets);
  return `项目 ${project.path_with_namespace}：${OUTCOME_NAMES[result.outcome]}；上游 ${upstream.upstream} 个${upstream.incomplete ? "（部分未能定位，下次巡扫再试）" : ""}；${changed.length} 个项目的内部依赖有变化；符号扫描入队 ${queued}`;
}

/** §2.5.2 trigger 3: a manual scan refreshes at most this many consumers. */
const MANUAL_DOWNSTREAM_LIMIT = 200;

/**
 * PROFILE_SYMBOL_SCAN_DAILY_LIMIT is one budget per day for the sweep and manual scans together
 *. Kept in process: scan tasks of this process already run one at a time, and a
 * restart at worst grants one more day's budget.
 */
const symbolBudget = { day: "", used: 0 };

async function queueSymbolScans(
  deps: DependencyScanRunDeps,
  config: ProfileDependencyConfig,
  batchTaskId: string,
  changed: readonly number[],
  cap?: number,
  scope?: readonly number[],
): Promise<number> {
  if (!deps.symbols || !deps.enqueueSymbolScan) return 0;
  const now = deps.now?.() ?? new Date();
  const day = localDay(now);
  if (symbolBudget.day !== day) Object.assign(symbolBudget, { day, used: 0 });
  const left = Math.max(0, config.symbolScanDailyLimit - symbolBudget.used);
  if (left === 0) return 0;
  // Every due candidate in order, until the budget is spent by tasks actually queued: one already
  // queued today (deduplicated) costs nothing and does not stop the ones after it.
  const due = await dueSymbolScans(deps.store, {
    dependencyChanged: changed,
    now,
    limit: cap ?? Number.MAX_SAFE_INTEGER,
    ...(scope ? { scope } : {}),
  });
  let queued = 0;
  for (const projectId of due) {
    if (queued >= left) break;
    if (await deps.enqueueSymbolScan(projectId, batchTaskId).catch(() => false)) queued += 1;
  }
  symbolBudget.used += queued;
  return queued;
}

function localDay(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/** Tests: a fresh daily budget. */
export function resetSymbolScanBudgetForTests(): void {
  Object.assign(symbolBudget, { day: "", used: 0 });
}

const OUTCOME_NAMES = { scanned: "已扫描", unchanged: "默认分支未变，跳过", no_access: "bot 无读权限，已跳过", empty: "没有清单", error: "扫描失败" } as const;

function sweepSummary(result: ScopeSweepResult): string {
  const { outcomes } = result;
  return [
    // Counts only: the task is filed under one project whose Reporters read this log.
    `范围：已集成 ${result.integrated} 个 + 上游 ${result.upstream} 个（含镜像 ${result.mirrors}）${result.truncated ? "（已截断）" : ""}`,
    `扫描 ${outcomes.scanned}、未变 ${outcomes.unchanged}、无权限 ${outcomes.no_access}、无清单 ${outcomes.empty}、失败 ${outcomes.error}`,
    `名称搜索 ${result.searches} 次、新定位 ${result.located} 个；清理范围外 ${result.pruned} 个项目；依赖有变化 ${result.dependencyChanged.length}`,
  ].join("；");
}

export interface DependencySchedulerDeps extends EnqueueDependencyScanDeps {
  config?: ProfileDependencyConfig;
  /** A project to file the daily sweep task under (any project the bot can read). */
  sweepProject(): Promise<{ id: number; pathWithNamespace: string; webUrl?: string; defaultBranch?: string } | undefined>;
  now?: () => Date;
  log?: (message: string) => void;
  /** Check interval; default 10 minutes. */
  intervalMs?: number;
}

/** One scheduler tick: enqueue today's sweep once the configured hour has come (§2.5.2 trigger 1). */
export async function runDependencySchedulerTick(deps: DependencySchedulerDeps): Promise<Task | undefined> {
  const config = deps.config ?? DEFAULT_PROFILE_DEPENDENCY_CONFIG;
  if (!config.schedulerEnabled) return undefined;
  const now = deps.now?.() ?? new Date();
  if (now.getHours() < config.sweepHour) return undefined;
  const project = await deps.sweepProject();
  if (!project) return undefined;
  const { task, created } = await enqueueDependencyScan(deps, { project, payload: { kind: "manifest-sweep" }, now });
  return created ? task : undefined;
}

/** Starts the in-process scheduler (same shape as retention / harvest); returns its stop function. */
export function startProfileDependencyScheduler(deps: DependencySchedulerDeps): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const task = await runDependencySchedulerTick(deps);
      if (task) deps.log?.(`Profile dependency sweep queued: task ${task.id}`);
    } catch (error) {
      deps.log?.(`Profile dependency scheduler failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), deps.intervalMs ?? 10 * 60 * 1000);
  timer.unref?.();
  void tick();
  return () => clearInterval(timer);
}
