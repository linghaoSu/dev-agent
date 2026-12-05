import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { access, lutimes, mkdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadConfig } from "../apps/server/src/config.ts";
import { applyStoredStateRetention, startStoredStateRetentionSweep } from "../apps/server/src/retention.ts";
import { createEnforceSessionManager } from "./helpers/enforce-session.ts";
import { InMemoryStore, type RetentionSweepResult, type TaskStore } from "../apps/server/src/store.ts";
import { resetWorkspaceLeasesForTests, tryAcquireWorkspaceLease } from "../apps/server/src/workspace-lease.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

afterEach(() => resetWorkspaceLeasesForTests());

const emptyRetentionResult: RetentionSweepResult = {
  terminalTasksDeleted: 0,
  closedLifecyclesDeleted: 0,
  logsDeleted: 0,
  sessionsDeleted: 0,
  skillSnapshotsDeleted: 0,
  promptBlocksDeleted: 0,
};

function retentionStore(...openLifecycles: Array<{ workspacePath?: string }>): TaskStore {
  return closedLifecycleStore({}, ...openLifecycles);
}

/** `closed` maps "<project>-mr-<iid>" to the lifecycle's closedAt. */
function closedLifecycleStore(
  closed: Record<string, string>,
  ...openLifecycles: Array<{ workspacePath?: string }>
): TaskStore {
  return {
    applyRetention: vi.fn(async () => emptyRetentionResult),
    listOpenMergeRequestLifecycles: vi.fn(async () => openLifecycles),
    getMergeRequestLifecycle: vi.fn(async (projectId: number, iid: number) => {
      const closedAt = closed[`${projectId}-mr-${iid}`];
      return closedAt ? { projectId, mergeRequestIid: iid, status: "CLOSED", closedAt } : undefined;
    }),
  } as unknown as TaskStore;
}

function workspaceRetentionConfig(root: string, ttlDays = "1") {
  return loadConfig({
    WORKSPACE_ROOT: root,
    STORE_RETENTION_WORKSPACE_DAYS: ttlDays,
    BROWSER_ARTIFACT_ROOT: path.join(root, "browser-artifacts"),
  });
}

async function createGitWorkspace(root: string, name: string, mtime: Date): Promise<string> {
  const workspace = path.join(root, name);
  await mkdir(path.join(workspace, ".git"), { recursive: true });
  await utimes(workspace, mtime, mtime);
  return workspace;
}

describe("stored-state retention sweep", () => {
  it("removes only expired unreferenced application workspaces", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-retention-"));
    const oldDate = new Date("2026-05-01T00:00:00.000Z");
    const freshDate = new Date("2026-05-02T12:00:00.000Z");
    const expired = await createGitWorkspace(root, "7-mr-1", oldDate);
    const expiredIssue = await createGitWorkspace(root, "7-issue-2-owner", oldDate);
    const fresh = await createGitWorkspace(root, "7-mr-3", freshDate);
    const open = await createGitWorkspace(root, "7-mr-4", oldDate);
    const mounted = await createGitWorkspace(root, "7-mr-5", oldDate);
    const asset = await createGitWorkspace(root, "plan-artifacts", oldDate);
    const ordinary = await createGitWorkspace(root, "ordinary", oldDate);
    const outside = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-outside-"));
    await writeFile(path.join(outside, "must-remain"), "outside");
    await symlink(outside, path.join(root, "7-mr-6"));
    const store = retentionStore({ workspacePath: open });

    await applyStoredStateRetention({
      store,
      config: workspaceRetentionConfig(root),
      // The server container mounts the whole root; only an exact workspace
      // source is protected, otherwise no workspace could ever expire.
      workspaceMountInspector: { listRunningContainerMountSources: async () => [root, mounted] },
      now: new Date("2026-05-03T00:00:00.000Z"),
    });

    await expect(access(expired)).rejects.toThrow();
    await expect(access(expiredIssue)).rejects.toThrow();
    for (const kept of [fresh, open, mounted, asset, ordinary, path.join(outside, "must-remain")]) {
      await expect(access(kept)).resolves.toBeUndefined();
    }
  });

  it("reclaims an expired workspace remnant whose .git was lost to an interrupted delete", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-retention-"));
    const oldDate = new Date("2026-05-01T00:00:00.000Z");
    const freshDate = new Date("2026-05-02T12:00:00.000Z");
    const remnant = path.join(root, "7-mr-1");
    await mkdir(path.join(remnant, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(remnant, "node_modules", "pkg", "index.js"), "leftover");
    await utimes(remnant, oldDate, oldDate);
    const freshRemnant = path.join(root, "7-mr-2");
    await mkdir(freshRemnant, { recursive: true });
    await utimes(freshRemnant, freshDate, freshDate);
    const errors: unknown[] = [];

    await applyStoredStateRetention({
      store: retentionStore(),
      config: workspaceRetentionConfig(root),
      workspaceMountInspector: { listRunningContainerMountSources: async () => [] },
      onError: (error) => errors.push(error),
      now: new Date("2026-05-03T00:00:00.000Z"),
    });

    await expect(access(remnant)).rejects.toThrow();
    await expect(access(freshRemnant)).resolves.toBeUndefined();
    expect(errors).toEqual([]);
  });

  it("reclaims a closed merge request's workspace a day after close, ahead of mtime-expired ones", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-retention-"));
    const now = new Date("2026-11-09T12:00:00.000Z");
    // All touched yesterday: far inside the 30-day mtime TTL.
    const recent = new Date("2026-11-08T12:00:00.000Z");
    const closedLongAgo = await createGitWorkspace(root, "7-mr-1", recent);
    const closedGeneration = await createGitWorkspace(root, "7-mr-2-g3", recent);
    const closedJustNow = await createGitWorkspace(root, "7-mr-3", recent);
    const open = await createGitWorkspace(root, "7-mr-4", recent);
    const closedButMounted = await createGitWorkspace(root, "7-mr-5", recent);
    const issue = await createGitWorkspace(root, "7-issue-1-owner", recent);
    // Named to sort first, so only the closed-first ordering keeps them.
    const mtimeExpired = await createGitWorkspace(root, "7-mr-0", new Date("2026-09-01T00:00:00.000Z"));
    const mtimeExpiredIssue = await createGitWorkspace(root, "7-issue-0-owner", new Date("2026-09-01T00:00:00.000Z"));
    const store = closedLifecycleStore(
      {
        "7-mr-1": "2026-11-07T00:00:00.000Z",
        "7-mr-2": "2026-11-07T00:00:00.000Z",
        "7-mr-3": "2026-11-09T06:00:00.000Z",
        "7-mr-5": "2026-11-01T00:00:00.000Z",
      },
      { workspacePath: open },
    );
    const config = loadConfig({
      WORKSPACE_ROOT: root,
      STORE_RETENTION_WORKSPACE_DELETES_PER_SWEEP: "2",
      STORE_RETENTION_WORKSPACE_DELETE_PAUSE_MS: "0",
    });
    config.browserArtifactRoot = undefined;

    await applyStoredStateRetention({
      store,
      config,
      workspaceMountInspector: { listRunningContainerMountSources: async () => [closedButMounted] },
      now,
    });

    // The cap of 2 is spent on the closed MRs; the mtime-expired one waits.
    await expect(access(closedLongAgo)).rejects.toThrow();
    await expect(access(closedGeneration)).rejects.toThrow();
    for (const kept of [closedJustNow, open, closedButMounted, issue, mtimeExpired, mtimeExpiredIssue]) {
      await expect(access(kept)).resolves.toBeUndefined();
    }

    // With the closed rule off, a closed MR's fresh workspace waits for the mtime TTL.
    const offRoot = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-retention-"));
    const kept = await createGitWorkspace(offRoot, "7-mr-1", recent);
    const offConfig = loadConfig({ WORKSPACE_ROOT: offRoot, STORE_RETENTION_CLOSED_WORKSPACE_HOURS: "0" });
    offConfig.browserArtifactRoot = undefined;
    await applyStoredStateRetention({
      store,
      config: offConfig,
      workspaceMountInspector: { listRunningContainerMountSources: async () => [] },
      now,
    });
    await expect(access(kept)).resolves.toBeUndefined();
  });

  it("caps workspace deletions per sweep and pauses between them", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-retention-"));
    const oldDate = new Date("2026-05-01T00:00:00.000Z");
    for (const name of ["7-mr-1", "7-mr-2", "7-mr-3", "7-mr-4"]) {
      await createGitWorkspace(root, name, oldDate);
    }
    const removedAt: number[] = [];
    const config = loadConfig({
      WORKSPACE_ROOT: root,
      STORE_RETENTION_WORKSPACE_DAYS: "1",
      STORE_RETENTION_WORKSPACE_DELETES_PER_SWEEP: "2",
      STORE_RETENTION_WORKSPACE_DELETE_PAUSE_MS: "200",
    });
    config.browserArtifactRoot = undefined;

    await applyStoredStateRetention({
      store: retentionStore(),
      config,
      workspaceMountInspector: { listRunningContainerMountSources: async () => [] },
      removeWorkspace: async () => { removedAt.push(Date.now()); },
      now: new Date("2026-05-03T00:00:00.000Z"),
    });

    // Two of four expired workspaces go this sweep; the rest wait for the next
    // one. The pause sits between deletions, not before the first.
    expect(removedAt).toHaveLength(2);
    expect(removedAt[1]! - removedAt[0]!).toBeGreaterThanOrEqual(190);
  });

  it("protects leased workspaces and continues after one deletion failure", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-retention-"));
    const oldDate = new Date("2026-05-01T00:00:00.000Z");
    const leased = await createGitWorkspace(root, "7-mr-1", oldDate);
    const failed = await createGitWorkspace(root, "7-mr-2", oldDate);
    const removable = await createGitWorkspace(root, "7-mr-3", oldDate);
    const release = tryAcquireWorkspaceLease(leased)!;
    const onError = vi.fn();

    await applyStoredStateRetention({
      store: retentionStore(),
      config: workspaceRetentionConfig(root),
      workspaceMountInspector: { listRunningContainerMountSources: async () => [] },
      removeWorkspace: async (workspacePath) => {
        if (workspacePath === failed) throw new Error("EBUSY");
        await rm(workspacePath, { recursive: true, force: true });
      },
      onError,
      now: new Date("2026-05-03T00:00:00.000Z"),
    });
    release();

    await expect(access(leased)).resolves.toBeUndefined();
    await expect(access(failed)).resolves.toBeUndefined();
    await expect(access(removable)).rejects.toThrow();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("protects an issue token session started after the Docker mount snapshot", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-retention-"));
    const workspace = await createGitWorkspace(root, "7-issue-2-owner", new Date("2026-05-01T00:00:00.000Z"));
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 7, pathWithNamespace: "group/project", defaultBranch: "main" },
      issue: { iid: 2, title: "Fix retention", state: "opened" },
      agent: "claude",
      payload: { object_kind: "issue" },
      workspacePath: workspace,
    });
    const process = new EventEmitter() as EventEmitter & { write: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> };
    process.write = vi.fn();
    process.terminate = vi.fn(async () => process.emit("close"));
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, workspaceRetentionConfig(root), runner);
    let finishSnapshot!: () => void;
    const snapshot = new Promise<void>((resolve) => { finishSnapshot = resolve; });
    let snapshotTaken!: () => void;
    const snapshotReached = new Promise<void>((resolve) => { snapshotTaken = resolve; });

    const sweep = applyStoredStateRetention({
      store,
      config: workspaceRetentionConfig(root),
      workspaceMountInspector: { listRunningContainerMountSources: async () => {
        snapshotTaken();
        await snapshot;
        return [];
      } },
      now: new Date("2026-05-03T00:00:00.000Z"),
    });
    await snapshotReached;
    await sessions.open(task);
    finishSnapshot();
    await sweep;

    await expect(access(workspace)).resolves.toBeUndefined();
    await sessions.close(task.id);
    await applyStoredStateRetention({
      store,
      config: workspaceRetentionConfig(root),
      workspaceMountInspector: { listRunningContainerMountSources: async () => [] },
      now: new Date("2026-05-03T00:00:00.000Z"),
    });
    await expect(access(workspace)).rejects.toThrow();
  });

  it("disables workspace cleanup at zero TTL and fails closed when Docker inspection fails", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-workspace-retention-"));
    const workspace = await createGitWorkspace(root, "7-mr-1", new Date("2026-05-01T00:00:00.000Z"));
    const inspector = { listRunningContainerMountSources: vi.fn(async () => { throw new Error("docker unavailable"); }) };
    const onError = vi.fn();

    await applyStoredStateRetention({
      store: retentionStore(),
      config: workspaceRetentionConfig(root, "0"),
      workspaceMountInspector: inspector,
      onError,
      now: new Date("2026-05-03T00:00:00.000Z"),
    });
    expect(inspector.listRunningContainerMountSources).not.toHaveBeenCalled();

    await applyStoredStateRetention({
      store: retentionStore(),
      config: workspaceRetentionConfig(root),
      workspaceMountInspector: inspector,
      onError,
      now: new Date("2026-05-03T00:00:00.000Z"),
    });

    await expect(access(workspace)).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "docker unavailable" }));
  });

  it("uses a fresh clock value on every scheduled sweep", async () => {
    vi.useFakeTimers();
    try {
      const result: RetentionSweepResult = {
        terminalTasksDeleted: 0,
        closedLifecyclesDeleted: 0,
        logsDeleted: 0,
        sessionsDeleted: 0,
        skillSnapshotsDeleted: 0,
      promptBlocksDeleted: 0,
      };
      const applyRetention = vi.fn(async () => result);
      const store = { applyRetention } as unknown as TaskStore;
      const config = loadConfig({
        STORE_RETENTION_TERMINAL_TASK_DAYS: "1",
        STORE_RETENTION_CLOSED_LIFECYCLE_DAYS: "2",
        STORE_RETENTION_CLOSED_SESSION_DAYS: "3",
        STORE_RETENTION_MAX_LOGS_PER_TASK: "4",
        STORE_RETENTION_PROMPT_TEXT_DAYS: "5",
        STORE_RETENTION_SWEEP_INTERVAL_MS: "1000",
      });
      config.browserArtifactRoot = undefined;

      vi.setSystemTime(new Date("2026-05-26T00:00:00.000Z"));
      const stop = startStoredStateRetentionSweep({ store, config });
      vi.setSystemTime(new Date("2026-05-27T00:00:00.000Z"));
      await vi.advanceTimersByTimeAsync(1000);
      stop();

      expect(applyRetention).toHaveBeenCalledWith({
        // The TTL is a hard retention bound — never silently extended, even
        // though a short TTL leaves the current month's task KPIs incomplete.
        terminalTaskCompletedBefore: "2026-05-26T00:00:01.000Z",
        closedLifecycleClosedBefore: "2026-05-25T00:00:01.000Z",
        // The review-view TTL (default 15) is capped at the 2-day lifecycle TTL:
        // a review view never outlives its lifecycle.
        closedReviewViewClosedBefore: "2026-05-25T00:00:01.000Z",
        closedSessionExpiredBefore: "2026-05-24T00:00:01.000Z",
        // Its own TTL, not the task's: prompt text is the most sensitive
        // record the system keeps and expires on a separate, shorter clock.
        promptTextCreatedBefore: "2026-05-22T00:00:01.000Z",
        // Measured from the token's expiresAt, not its creation, so a token
        // revoked immediately and one that ran its full TTL live equally long.
        proxyTaskTokenExpiredBefore: "2026-05-20T00:00:01.000Z",
        // project-profile-design §3.4: a fixed 365 days, no setting.
        findingOutcomeDecidedBefore: "2025-05-27T00:00:01.000Z",
        maxLogsPerTask: 4,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs module retention rules last, each on its own: one that throws goes to onError and the next still runs", async () => {
    const config = loadConfig({});
    config.browserArtifactRoot = undefined;
    const now = new Date("2026-05-31T00:00:00.000Z");
    const failure = new Error("rule failed");
    const order: string[] = [];
    const errors: unknown[] = [];
    const result = await applyStoredStateRetention({
      store: { applyRetention: async () => { order.push("store"); return emptyRetentionResult; } } as unknown as TaskStore,
      config,
      now,
      moduleRules: [
        { key: "reviewView.first", owner: "reviewView", sweep: async () => { order.push("first"); throw failure; } },
        { key: "reviewView.second", owner: "reviewView", sweep: async (at) => { order.push(`second:${at.toISOString()}`); return { removed: 1 }; } },
      ],
      onError: (error) => errors.push(error),
    });
    expect(result).toEqual(emptyRetentionResult);
    expect(order).toEqual(["store", "first", `second:${now.toISOString()}`]);
    expect(errors).toEqual([failure]);
  });

  it("deletes closed review views on their own TTL, capped at the lifecycle TTL", async () => {
    const result: RetentionSweepResult = {
      terminalTasksDeleted: 0,
      closedLifecyclesDeleted: 0,
      logsDeleted: 0,
      sessionsDeleted: 0,
      skillSnapshotsDeleted: 0,
      promptBlocksDeleted: 0,
    };
    const now = new Date("2026-05-31T00:00:00.000Z");
    const cutoffs = async (env: Record<string, string>) => {
      const applyRetention = vi.fn(async (_input: Parameters<TaskStore["applyRetention"]>[0]) => result);
      const config = loadConfig(env);
      config.browserArtifactRoot = undefined;
      await applyStoredStateRetention({ store: { applyRetention } as unknown as TaskStore, config, now });
      const input = applyRetention.mock.calls[0]![0];
      return { lifecycle: input.closedLifecycleClosedBefore, reviewView: input.closedReviewViewClosedBefore };
    };

    // Defaults: views after 15 days, lifecycles after 30.
    expect(await cutoffs({})).toEqual({
      lifecycle: "2026-05-01T00:00:00.000Z",
      reviewView: "2026-05-16T00:00:00.000Z",
    });
    expect(await cutoffs({ STORE_RETENTION_REVIEW_VIEW_DAYS: "3" })).toEqual({
      lifecycle: "2026-05-01T00:00:00.000Z",
      reviewView: "2026-05-28T00:00:00.000Z",
    });
    // Set above the lifecycle TTL, it is capped there instead of outliving it.
    expect(await cutoffs({ STORE_RETENTION_REVIEW_VIEW_DAYS: "60", STORE_RETENTION_CLOSED_LIFECYCLE_DAYS: "10" })).toEqual({
      lifecycle: "2026-05-21T00:00:00.000Z",
      reviewView: "2026-05-21T00:00:00.000Z",
    });
  });

  it("runs the first sweep immediately when asked and keeps the interval afterwards", async () => {
    vi.useFakeTimers();
    try {
      const result: RetentionSweepResult = {
        terminalTasksDeleted: 0,
        closedLifecyclesDeleted: 0,
        logsDeleted: 0,
        sessionsDeleted: 0,
        skillSnapshotsDeleted: 0,
        promptBlocksDeleted: 0,
      };
      const applyRetention = vi.fn(async () => result);
      const store = { applyRetention } as unknown as TaskStore;
      const config = loadConfig({ STORE_RETENTION_SWEEP_INTERVAL_MS: "1000" });
      config.browserArtifactRoot = undefined;

      const stop = startStoredStateRetentionSweep({ store, config, runImmediately: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(applyRetention).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(applyRetention).toHaveBeenCalledTimes(2);
      stop();

      const lazy = startStoredStateRetentionSweep({ store, config });
      await vi.advanceTimersByTimeAsync(0);
      expect(applyRetention).toHaveBeenCalledTimes(2);
      lazy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not overlap a scheduled sweep while the previous sweep is still running", async () => {
    vi.useFakeTimers();
    try {
      const result: RetentionSweepResult = {
        terminalTasksDeleted: 0,
        closedLifecyclesDeleted: 0,
        logsDeleted: 0,
        sessionsDeleted: 0,
        skillSnapshotsDeleted: 0,
      promptBlocksDeleted: 0,
      };
      let finishFirstSweep: ((value: RetentionSweepResult) => void) | undefined;
      const applyRetention = vi.fn()
        .mockImplementationOnce(async () => new Promise<RetentionSweepResult>((resolve) => {
          finishFirstSweep = resolve;
        }))
        .mockResolvedValue(result);
      const store = { applyRetention } as unknown as TaskStore;
      const config = loadConfig({
        STORE_RETENTION_TERMINAL_TASK_DAYS: "1",
        STORE_RETENTION_CLOSED_LIFECYCLE_DAYS: "2",
        STORE_RETENTION_CLOSED_SESSION_DAYS: "3",
        STORE_RETENTION_MAX_LOGS_PER_TASK: "4",
        STORE_RETENTION_SWEEP_INTERVAL_MS: "1000",
      });
      config.browserArtifactRoot = undefined;

      const stop = startStoredStateRetentionSweep({ store, config });
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(1000);

      expect(applyRetention).toHaveBeenCalledTimes(1);

      finishFirstSweep?.(result);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      stop();

      expect(applyRetention).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes expired browser artifact task directories", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-retention-"));
    const expired = path.join(root, "old-task");
    const active = path.join(root, "active-task");
    const fresh = path.join(root, "new-task");
    await mkdir(expired);
    await mkdir(path.join(active, "sessions", "session-1"), { recursive: true });
    await mkdir(fresh);
    const oldDate = new Date("2026-05-01T00:00:00.000Z");
    const activeDate = new Date("2026-05-02T12:00:00.000Z");
    vi.useFakeTimers();
    try {
      vi.setSystemTime(oldDate);
      await writeFile(path.join(active, "sessions", "session-1", "timeline.jsonl"), "{}\n");
      await utimes(expired, oldDate, oldDate);
      await utimes(active, oldDate, oldDate);
      await utimes(path.join(active, "sessions"), oldDate, oldDate);
      await utimes(path.join(active, "sessions", "session-1"), oldDate, oldDate);
      await utimes(path.join(active, "sessions", "session-1", "timeline.jsonl"), activeDate, activeDate);
      const result: RetentionSweepResult = {
        terminalTasksDeleted: 0,
        closedLifecyclesDeleted: 0,
        logsDeleted: 0,
        sessionsDeleted: 0,
        skillSnapshotsDeleted: 0,
      promptBlocksDeleted: 0,
      };
      const store = { applyRetention: vi.fn(async () => result) } as unknown as TaskStore;

      await applyStoredStateRetention({
        store,
        config: loadConfig({ BROWSER_ARTIFACT_ROOT: root, BROWSER_ARTIFACT_RETENTION_DAYS: "1" }),
        now: new Date("2026-05-03T00:00:00.000Z"),
      });

      await expect(access(expired)).rejects.toThrow();
      await expect(access(active)).resolves.toBeUndefined();
      await expect(access(fresh)).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies artifact TTL independently to merge-request-scoped task directories", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-retention-"));
    const expired = path.join(root, "mr", "7", "11", "old-task");
    const fresh = path.join(root, "mr", "7", "11", "fresh-task");
    await mkdir(expired, { recursive: true });
    await mkdir(fresh, { recursive: true });
    const oldDate = new Date("2026-05-01T00:00:00.000Z");
    const freshDate = new Date("2026-05-02T23:00:00.000Z");
    await utimes(expired, oldDate, oldDate);
    await utimes(fresh, freshDate, freshDate);
    const liveStaging = [".playwright-egress", ".playwright-preview"].map(name => path.join(root, name));
    for (const directory of liveStaging) {
      await mkdir(directory);
      await utimes(directory, oldDate, oldDate);
    }
    const result: RetentionSweepResult = {
      terminalTasksDeleted: 0,
      closedLifecyclesDeleted: 0,
      logsDeleted: 0,
      sessionsDeleted: 0,
      skillSnapshotsDeleted: 0,
    promptBlocksDeleted: 0,
    };
    const store = { applyRetention: vi.fn(async () => result) } as unknown as TaskStore;

    await applyStoredStateRetention({
      store,
      config: loadConfig({ BROWSER_ARTIFACT_ROOT: root, BROWSER_ARTIFACT_RETENTION_DAYS: "1" }),
      now: new Date("2026-05-03T00:00:00.000Z"),
    });

    await expect(access(expired)).rejects.toThrow();
    await expect(access(fresh)).resolves.toBeUndefined();
    for (const directory of liveStaging) {
      await expect(access(directory)).resolves.toBeUndefined();
    }
  });

  it("does not follow runner-created symlinks while measuring artifact age", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-retention-"));
    const expired = path.join(root, "old-task");
    const outside = path.join(root, "outside-target");
    const loop = path.join(expired, "loop");
    await mkdir(expired);
    await mkdir(outside);
    await writeFile(path.join(outside, "must-remain.txt"), "outside");
    await symlink(".", loop);
    const oldDate = new Date("2026-05-01T00:00:00.000Z");
    await lutimes(loop, oldDate, oldDate);
    await utimes(expired, oldDate, oldDate);
    const result: RetentionSweepResult = {
      terminalTasksDeleted: 0,
      closedLifecyclesDeleted: 0,
      logsDeleted: 0,
      sessionsDeleted: 0,
      skillSnapshotsDeleted: 0,
    promptBlocksDeleted: 0,
    };
    const store = { applyRetention: vi.fn(async () => result) } as unknown as TaskStore;

    await applyStoredStateRetention({
      store,
      config: loadConfig({ BROWSER_ARTIFACT_ROOT: root, BROWSER_ARTIFACT_RETENTION_DAYS: "1" }),
      now: new Date("2026-05-03T00:00:00.000Z"),
    });

    await expect(access(expired)).rejects.toThrow();
    await expect(access(path.join(outside, "must-remain.txt"))).resolves.toBeUndefined();
  });

  it("removes expired browser videos by closed lifecycle age and old orphan temp videos", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-video-retention-"));
    const taskDir = path.join(root, "task-1");
    const video = path.join(taskDir, "sessions", "session-1", "videos", "session.mp4");
    const screenshot = path.join(taskDir, "sessions", "session-1", "screenshots", "op.png");
    const tempOld = path.join(root, ".videos", "old.mp4");
    const tempFresh = path.join(root, ".videos", "fresh.mp4");
    await mkdir(path.dirname(video), { recursive: true });
    await mkdir(path.dirname(screenshot), { recursive: true });
    await mkdir(path.dirname(tempOld), { recursive: true });
    await writeFile(video, "video");
    await writeFile(screenshot, "screenshot");
    await writeFile(tempOld, "old");
    await writeFile(tempFresh, "fresh");
    const oldDate = new Date("2026-05-01T00:00:00.000Z");
    const freshDate = new Date("2026-05-02T23:00:00.000Z");
    await utimes(tempOld, oldDate, oldDate);
    await utimes(tempFresh, freshDate, freshDate);
    const result: RetentionSweepResult = {
      terminalTasksDeleted: 0,
      closedLifecyclesDeleted: 0,
      logsDeleted: 0,
      sessionsDeleted: 0,
      skillSnapshotsDeleted: 0,
    promptBlocksDeleted: 0,
    };
    const store = {
      applyRetention: vi.fn(async () => result),
      getTask: vi.fn(async () => ({
        id: "task-1",
        project: { id: 1, pathWithNamespace: "group/project" },
        mergeRequest: { iid: 2 },
      })),
      getMergeRequestLifecycle: vi.fn(async () => ({
        status: "CLOSED",
        closedAt: "2026-05-01T00:00:00.000Z",
      })),
    } as unknown as TaskStore;

    await applyStoredStateRetention({
      store,
      config: loadConfig({
        BROWSER_ARTIFACT_ROOT: root,
        BROWSER_VIDEO_RETENTION_DAYS: "1",
      }),
      now: new Date("2026-05-03T00:00:00.000Z"),
    });

    await expect(access(video)).rejects.toThrow();
    await expect(access(tempOld)).rejects.toThrow();
    await expect(access(screenshot)).resolves.toBeUndefined();
    await expect(access(tempFresh)).resolves.toBeUndefined();
  });

  it("keeps merge request videos while the lifecycle is still open", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-video-retention-"));
    const video = path.join(root, "task-1", "sessions", "session-1", "videos", "session.mp4");
    await mkdir(path.dirname(video), { recursive: true });
    await writeFile(video, "video");
    const result: RetentionSweepResult = {
      terminalTasksDeleted: 0,
      closedLifecyclesDeleted: 0,
      logsDeleted: 0,
      sessionsDeleted: 0,
      skillSnapshotsDeleted: 0,
    promptBlocksDeleted: 0,
    };
    const store = {
      applyRetention: vi.fn(async () => result),
      getTask: vi.fn(async () => ({
        id: "task-1",
        completedAt: "2026-05-01T00:00:00.000Z",
        project: { id: 1, pathWithNamespace: "group/project" },
        mergeRequest: { iid: 2 },
      })),
      getMergeRequestLifecycle: vi.fn(async () => ({ status: "OPEN" })),
    } as unknown as TaskStore;

    await applyStoredStateRetention({
      store,
      config: loadConfig({
        BROWSER_ARTIFACT_ROOT: root,
        BROWSER_VIDEO_RETENTION_DAYS: "1",
      }),
      now: new Date("2026-05-03T00:00:00.000Z"),
    });

    await expect(access(video)).resolves.toBeUndefined();
  });

  it("removes videos from a merge-request-scoped task directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-video-retention-"));
    const video = path.join(root, "mr", "7", "11", "task-1", "sessions", "session-1", "videos", "session.mp4");
    const screenshot = path.join(root, "mr", "7", "11", "task-1", "sessions", "session-1", "screenshots", "op.png");
    await mkdir(path.dirname(video), { recursive: true });
    await mkdir(path.dirname(screenshot), { recursive: true });
    await writeFile(video, "video");
    await writeFile(screenshot, "screenshot");
    const result: RetentionSweepResult = {
      terminalTasksDeleted: 0,
      closedLifecyclesDeleted: 0,
      logsDeleted: 0,
      sessionsDeleted: 0,
      skillSnapshotsDeleted: 0,
    promptBlocksDeleted: 0,
    };
    const getTask = vi.fn(async () => ({
      id: "task-1",
      project: { id: 7, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 11 },
    }));
    const store = {
      applyRetention: vi.fn(async () => result),
      getTask,
      getMergeRequestLifecycle: vi.fn(async () => ({
        status: "CLOSED",
        closedAt: "2026-05-01T00:00:00.000Z",
      })),
    } as unknown as TaskStore;

    await applyStoredStateRetention({
      store,
      config: loadConfig({
        BROWSER_ARTIFACT_ROOT: root,
        BROWSER_VIDEO_RETENTION_DAYS: "1",
      }),
      now: new Date("2026-05-03T00:00:00.000Z"),
    });

    expect(getTask).toHaveBeenCalledWith("task-1");
    expect(getTask).not.toHaveBeenCalledWith("mr");
    await expect(access(video)).rejects.toThrow();
    await expect(access(screenshot)).resolves.toBeUndefined();
  });
});
