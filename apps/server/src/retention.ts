import type { CodexGatewayHistory } from "./runtime/docker/codex-gateway-history.ts";
import type { Dirent } from "node:fs";
import { lstat, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import {
  DEFAULT_CLOSED_WORKSPACE_TTL_HOURS,
  DEFAULT_PROXY_TASK_TOKEN_TTL_DAYS,
  DEFAULT_RETENTION_CONFIG,
  effectiveReviewViewTtlDays,
  type AppConfig,
  type StoredStateRetentionConfig,
} from "./config.ts";
import type { RetentionRule } from "./ports/settings-retention.ts";
import type { MergeRequestLifecycleStore, RetentionSweepResult, TaskStore } from "./store.ts";
import { tryAcquireWorkspaceLease } from "./workspace-lease.ts";

export interface WorkspaceMountInspector {
  listRunningContainerMountSources(): Promise<string[]>;
}

/**
 * Retires remote AX sandboxes of terminal tasks older than the task TTL, with the
 * sweep's existing delete budget. Only the AX backend supplies it; without it
 * retention runs exactly as before.
 */
export type RetireRemoteSandboxes = (input: { completedBefore: Date; maxDeletes: number; pauseMs: number }) => Promise<void>;

export interface ApplyStoredStateRetentionInput {
  retireRemoteSandboxes?: RetireRemoteSandboxes;
  /**
   * 能力模块声明的保留规则（ports/settings-retention.ts），在每轮清扫的最后依次执行；
   * 一条抛错交给 onError，不影响其余规则。index.ts 经组合根取得并总是交入；规则是否需要本地 runner
   * 由规则自己看 hasLocalRunner 决定（如审查视图的孤儿快照规则在 AX 下不返回）。
   */
  moduleRules?: readonly RetentionRule[];
  store: TaskStore;
  config: AppConfig;
  workspaceMountInspector?: WorkspaceMountInspector;
  codexGatewayHistory?: CodexGatewayHistory;
  removeWorkspace?: (workspacePath: string) => Promise<void>;
  onError?: (error: unknown) => void;
  now?: Date;
}

export interface StartStoredStateRetentionSweepInput {
  retireRemoteSandboxes?: RetireRemoteSandboxes;
  /**
   * 能力模块声明的保留规则（ports/settings-retention.ts），在每轮清扫的最后依次执行；
   * 一条抛错交给 onError，不影响其余规则。index.ts 经组合根取得并总是交入；规则是否需要本地 runner
   * 由规则自己看 hasLocalRunner 决定（如审查视图的孤儿快照规则在 AX 下不返回）。
   */
  moduleRules?: readonly RetentionRule[];
  store: TaskStore;
  config: AppConfig;
  workspaceMountInspector?: WorkspaceMountInspector;
  codexGatewayHistory?: CodexGatewayHistory;
  onError?: (error: unknown) => void;
  /**
   * Kick off the first sweep as soon as the timer is armed instead of waiting
   * one full interval. Callers start this after the HTTP listener is up: the
   * sweep deletes whole workspaces (node_modules included) and on a slow disk
   * a single one can take many minutes, so it must never sit in front of
   * `listen()` — that is what kept the test environment returning 502 for the
   * entire duration of the cleanup on 2026-09-08.
   */
  runImmediately?: boolean;
}

interface BrowserTaskArtifactDirectory {
  taskId: string;
  directory: string;
}

/** How long a `FindingOutcome` is kept (project-profile-design §3.4). */
export const FINDING_OUTCOME_TTL_DAYS = 365;

export async function applyStoredStateRetention({
  store,
  config,
  workspaceMountInspector,
  codexGatewayHistory,
  retireRemoteSandboxes,
  moduleRules = [],
  removeWorkspace,
  onError,
  now = new Date(),
}: ApplyStoredStateRetentionInput): Promise<RetentionSweepResult> {
  const retention = config.retention ?? DEFAULT_RETENTION_CONFIG;
  await deleteExpiredWorkspaces({
    store,
    workspaceRoot: config.workspaceRoot,
    mountInspector: workspaceMountInspector,
    removeWorkspace,
    now,
    ttlDays: retention.workspaceTtlDays,
    closedTtlHours: retention.closedWorkspaceTtlHours ?? DEFAULT_CLOSED_WORKSPACE_TTL_HOURS,
    maxDeletes: retention.workspaceDeletesPerSweep,
    pauseMs: retention.workspaceDeletePauseMs,
    onError,
  });
  await deleteExpiredBrowserVideos({ store, config, now, ttlDays: retention.browserVideoTtlDays });
  // AX tasks keep their row (store.applyRetention skips any task that still
  // records an AX route) until this retirement deletes the remote sandbox.
  await retireRemoteSandboxes?.({ completedBefore: subtractDays(now, retention.terminalTaskTtlDays),
    maxDeletes: retention.workspaceDeletesPerSweep, pauseMs: retention.workspaceDeletePauseMs });
  // The TTL is a hard upper bound on task data retention (tasks carry project,
  // actor, and execution context). Operations KPIs are derived from live Task
  // rows, so a TTL shorter than the current month yields incomplete monthly
  // task stats — accepted trade-off; token totals survive independently in
  // TokenUsageEvent, which has no FK and its own lifecycle.
  const result = await store.applyRetention({
    terminalTaskCompletedBefore: subtractDays(now, retention.terminalTaskTtlDays).toISOString(),
    closedLifecycleClosedBefore: subtractDays(now, retention.closedLifecycleTtlDays).toISOString(),
    // Its own, shorter TTL (default 15 days), capped at the lifecycle TTL so a
    // review view never outlives the lifecycle it belongs to
    // (review-view-design §5.2).
    closedReviewViewClosedBefore: subtractDays(now, effectiveReviewViewTtlDays(retention)).toISOString(),
    closedSessionExpiredBefore: subtractDays(now, retention.closedSessionTtlDays).toISOString(),
    promptTextCreatedBefore: subtractDays(now, retention.promptTextTtlDays).toISOString(),
    proxyTaskTokenExpiredBefore: subtractDays(
      now,
      retention.proxyTaskTokenTtlDays ?? DEFAULT_PROXY_TASK_TOKEN_TTL_DAYS,
    ).toISOString(),
    // project-profile-design §3.4: a fixed year, long enough for the 90-day
    // false-positive windows and the year-over-year view, with no setting of its own.
    findingOutcomeDecidedBefore: subtractDays(now, FINDING_OUTCOME_TTL_DAYS).toISOString(),
    maxLogsPerTask: retention.maxLogsPerTask,
  });
  await deleteExpiredBrowserArtifacts(config.browserArtifactRoot, now, retention.browserArtifactTtlDays);
  if (workspaceMountInspector && codexGatewayHistory) {
    try {
      await codexGatewayHistory.retire(subtractDays(now, retention.terminalTaskTtlDays),
        () => workspaceMountInspector.listRunningContainerMountSources(), retention.workspaceDeletesPerSweep);
    } catch (error) { onError?.(error); }
  }
  // Module retention rules (e.g. the review view's orphan snapshots, review-view-design §17.2):
  // here, not at startup — after listen() and capped like the workspace deletes above
  // (the !113 constraint). index.ts always passes them; a rule that needs the local runner
  // checks hasLocalRunner itself (the review view's orphan snapshots are not returned on AX).
  for (const rule of moduleRules) {
    try {
      // 保留清扫没有 info 日志通道（只有 onError），规则的 log 暂不输出；现有规则（审查视图的孤儿快照）不写日志。
      await rule.sweep(now, { log: () => undefined });
    } catch (error: unknown) {
      onError?.(error);
    }
  }
  return result;
}

export function startStoredStateRetentionSweep({
  store,
  config,
  workspaceMountInspector,
  codexGatewayHistory,
  retireRemoteSandboxes,
  moduleRules,
  onError,
  runImmediately = false,
}: StartStoredStateRetentionSweepInput): () => Promise<void> {
  const retention = config.retention ?? DEFAULT_RETENTION_CONFIG;
  let stopped = false;
  let pending: Promise<void> | undefined;
  const runSweep = (): Promise<void> => {
    if (stopped || pending) {
      return pending ?? Promise.resolve();
    }
    pending = (async () => {
      try {
        await applyStoredStateRetention({ store, config, workspaceMountInspector, codexGatewayHistory, retireRemoteSandboxes, ...(moduleRules ? { moduleRules } : {}), onError });
      } catch (error: unknown) {
        onError?.(error);
      }
    })().finally(() => { pending = undefined; });
    return pending;
  };
  const timer = setInterval(() => {
    void runSweep();
  }, retention.sweepIntervalMs);
  timer.unref?.();
  if (runImmediately) {
    void runSweep();
  }
  return () => {
    stopped = true;
    clearInterval(timer);
    return pending ?? Promise.resolve();
  };
}

async function deleteExpiredWorkspaces({
  store,
  workspaceRoot,
  mountInspector,
  removeWorkspace = (workspacePath) => rm(workspacePath, { recursive: true, force: true }),
  now,
  ttlDays,
  closedTtlHours,
  maxDeletes,
  pauseMs,
  onError,
}: {
  store: MergeRequestLifecycleStore;
  workspaceRoot: string;
  mountInspector?: WorkspaceMountInspector;
  removeWorkspace?: (workspacePath: string) => Promise<void>;
  now: Date;
  ttlDays: number;
  closedTtlHours: number;
  maxDeletes: number;
  pauseMs: number;
  onError?: (error: unknown) => void;
}): Promise<void> {
  if (ttlDays === 0 || !mountInspector) return;

  let mountSources: string[];
  try {
    mountSources = await mountInspector.listRunningContainerMountSources();
  } catch (error) {
    onError?.(error);
    return;
  }

  const root = path.resolve(workspaceRoot);
  const protectedPaths = new Set([
    ...(await store.listOpenMergeRequestLifecycles())
      .map((lifecycle) => lifecycle.workspacePath)
      .filter((workspacePath): workspacePath is string => Boolean(workspacePath)),
    ...mountSources,
  ].map((workspacePath) => path.resolve(workspacePath)));
  const cutoff = subtractDays(now, ttlDays).getTime();
  const closedCutoff = now.getTime() - closedTtlHours * 60 * 60 * 1000;
  let deleted = 0;

  // A workspace whose merge request closed more than `closedTtlHours` ago is
  // dead weight whatever its mtime: a reopened MR flips its lifecycle back to
  // OPEN (protected above) and a later task re-clones. These go first, so the
  // per-sweep cap is spent where the space is.
  const closed: Dirent[] = [];
  const rest: Dirent[] = [];
  for (const entry of await readDirectories(root)) {
    if (!isWorkspaceDirectoryName(entry.name)) continue;
    if (protectedPaths.has(path.join(root, entry.name))) continue;
    const closedAt = closedTtlHours > 0 ? await closedMergeRequestTime(store, entry.name, onError) : undefined;
    if (closedAt !== undefined && closedAt < closedCutoff) closed.push(entry);
    else rest.push(entry);
  }
  const closedNames = new Set(closed.map((entry) => entry.name));

  for (const entry of [...closed, ...rest]) {
    if (deleted >= maxDeletes) break;
    const candidate = path.join(root, entry.name);

    const release = tryAcquireWorkspaceLease(candidate);
    if (!release) continue;
    try {
      const candidateInfo = await lstat(candidate);
      if (!candidateInfo.isDirectory() || candidateInfo.isSymbolicLink()) continue;
      const gitInfo = await lstat(path.join(candidate, ".git")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      // A workspace-named directory with no `.git` is what an interrupted
      // `rm -rf` leaves behind (the sweep itself, or a deploy restarting the
      // process mid-delete). Nothing can reuse it — preparation re-clones
      // over it — so reclaim it like any other expired workspace instead of
      // logging the missing `.git` on every sweep forever.
      const isRemnant = gitInfo === undefined;
      const isRepository = gitInfo !== undefined && gitInfo.isDirectory() && !gitInfo.isSymbolicLink();
      const expired = closedNames.has(entry.name) || candidateInfo.mtime.getTime() < cutoff;
      if ((isRemnant || isRepository) && expired) {
        if (deleted > 0 && pauseMs > 0) {
          await sleep(pauseMs);
        }
        await removeWorkspace(candidate);
        deleted += 1;
      }
    } catch (error) {
      onError?.(error);
    } finally {
      release();
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** When the merge request owning a `<project>-mr-<iid>[-g<n>]` workspace closed, if it has. */
async function closedMergeRequestTime(
  store: MergeRequestLifecycleStore,
  name: string,
  onError?: (error: unknown) => void,
): Promise<number | undefined> {
  const match = /^(\d+)-mr-(\d+)(?:-g\d+)?(?:-impl-[a-f0-9]{64})?$/.exec(name);
  if (!match) return undefined;
  try {
    const lifecycle = await store.getMergeRequestLifecycle(Number(match[1]), Number(match[2]));
    if (lifecycle?.status !== "CLOSED" || !lifecycle.closedAt) return undefined;
    const closedAt = Date.parse(lifecycle.closedAt);
    return Number.isNaN(closedAt) ? undefined : closedAt;
  } catch (error) {
    onError?.(error);
    return undefined;
  }
}

function isWorkspaceDirectoryName(name: string): boolean {
  return /^.+-(?:mr-\d+(?:-g\d+)?(?:-impl-[a-f0-9]{64})?|issue-\d+-.+)$/.test(name);
}

function subtractDays(date: Date, days: StoredStateRetentionConfig["terminalTaskTtlDays"]): Date {
  return new Date(date.getTime() - days * 24 * 60 * 60 * 1000);
}

async function deleteExpiredBrowserArtifacts(root: string | undefined, now: Date, ttlDays: number): Promise<void> {
  if (!root) {
    return;
  }
  const taskDirectories = await listBrowserTaskArtifactDirectories(root);
  const cutoff = subtractDays(now, ttlDays).getTime();
  await Promise.all(taskDirectories.map(async ({ directory }) => {
    try {
      const latestMtime = await latestTreeMtime(directory);
      if (latestMtime < cutoff) {
        await rm(directory, { recursive: true, force: true });
      }
    } catch {
      // Ignore one bad task artifact directory so the rest of the sweep can finish.
    }
  }));
}

async function deleteExpiredBrowserVideos({
  store,
  config,
  now,
  ttlDays,
}: {
  store: TaskStore;
  config: AppConfig;
  now: Date;
  ttlDays: number;
}): Promise<void> {
  const root = config.browserArtifactRoot;
  if (!root) {
    return;
  }
  const taskDirectories = await listBrowserTaskArtifactDirectories(root);
  const cutoff = subtractDays(now, ttlDays).getTime();
  await Promise.all([
    ...taskDirectories.map(async ({ taskId, directory }) => {
      try {
        if (!await shouldDeleteTaskVideos(store, taskId, cutoff)) {
          return;
        }
        await deleteVideosUnder(path.join(directory, "sessions"));
      } catch {
        // Ignore one bad task artifact directory so the rest of the sweep can finish.
      }
    }),
    deleteOrphanTempVideos(path.join(root, ".videos"), cutoff),
  ]);
}

async function listBrowserTaskArtifactDirectories(root: string): Promise<BrowserTaskArtifactDirectory[]> {
  const rootEntries = await readDirectories(root);
  const taskDirectories = rootEntries
    // The live publishers own their staging directories and clean up each run.
    .filter((entry) => ![".videos", ".playwright-egress", ".playwright-preview", "mr"].includes(entry.name))
    .map((entry) => ({
      taskId: entry.name,
      directory: path.join(root, entry.name),
    }));
  const mrRoot = path.join(root, "mr");
  const projects = await readDirectories(mrRoot);
  for (const project of projects) {
    const projectRoot = path.join(mrRoot, project.name);
    const mergeRequests = await readDirectories(projectRoot);
    for (const mergeRequest of mergeRequests) {
      const mergeRequestRoot = path.join(projectRoot, mergeRequest.name);
      const tasks = await readDirectories(mergeRequestRoot);
      taskDirectories.push(...tasks.map((task) => ({
        taskId: task.name,
        directory: path.join(mergeRequestRoot, task.name),
      })));
    }
  }
  return taskDirectories;
}

async function readDirectories(directory: string): Promise<Dirent<string>[]> {
  try {
    return (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }
}

async function shouldDeleteTaskVideos(store: TaskStore, taskId: string, cutoff: number): Promise<boolean> {
  const task = await store.getTask(taskId);
  if (!task) {
    return false;
  }
  if (task.mergeRequest) {
    const lifecycle = await store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    const closedAt = lifecycle?.status === "CLOSED" ? Date.parse(lifecycle.closedAt ?? "") : NaN;
    if (Number.isFinite(closedAt)) {
      return closedAt < cutoff;
    }
    if (lifecycle) {
      return false;
    }
  }
  const completedAt = Date.parse(task.completedAt ?? "");
  return Number.isFinite(completedAt) && completedAt < cutoff;
}

async function deleteVideosUnder(sessionsRoot: string): Promise<void> {
  let sessions: Dirent<string>[];
  try {
    sessions = await readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(sessions.filter((entry) => entry.isDirectory()).map(async (entry) => {
    const videosDir = path.join(sessionsRoot, entry.name, "videos");
    let videos: Dirent<string>[];
    try {
      videos = await readdir(videosDir, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(videos.filter((video) => video.isFile()).map((video) =>
      rm(path.join(videosDir, video.name), { force: true })
    ));
  }));
}

async function deleteOrphanTempVideos(videoDir: string, cutoff: number): Promise<void> {
  let videos: Dirent<string>[];
  try {
    videos = await readdir(videoDir, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(videos.filter((video) => video.isFile() && video.name.endsWith(".mp4")).map(async (video) => {
    const filePath = path.join(videoDir, video.name);
    try {
      const info = await stat(filePath);
      if (info.mtime.getTime() < cutoff) {
        await rm(filePath, { force: true });
      }
    } catch {
      // Ignore one bad temp video so the rest of the sweep can finish.
    }
  }));
}

async function latestTreeMtime(filePath: string): Promise<number> {
  // Browser artifact trees are runner-writable. Never follow symlinks here:
  // they could escape the task tree, form a cycle, or make a sweep traverse an
  // arbitrarily large host directory.
  const info = await lstat(filePath);
  if (info.isSymbolicLink()) {
    return info.mtime.getTime();
  }
  if (!info.isDirectory()) {
    return info.mtime.getTime();
  }
  let latest = info.mtime.getTime();
  const entries = await readdir(filePath, { withFileTypes: true });
  for (const entry of entries) {
    latest = Math.max(latest, await latestTreeMtime(path.join(filePath, entry.name)));
  }
  return latest;
}
