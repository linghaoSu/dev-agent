import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { MANUAL_REVIEW_RERUN_REASON } from "../packages/shared/src/index.ts";

import { DEFAULT_REVIEW_VIEW_CONFIG, type AppConfig } from "../apps/server/src/config.ts";
import { GitLabReporter } from "../apps/server/src/reporter.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import { moduleLifecycleHooks } from "../apps/server/src/modules/index.ts";
import { resetWorkspaceLeasesForTests, tryAcquireMergeRequestLease } from "../apps/server/src/workspace-lease.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";

/**
 * review-view-design §16.7 / §17.2 through the real Worker and a real git
 * workspace. Replays 2026-11-09 (a view on the old head kept the new head's
 * review waiting) and the old-head regression (a view on the CURRENT head kept /review
 * and /fix waiting 6–20 minutes): a review view now holds no MR lease and runs
 * in its own snapshot, runs beside every other task on its head, and ends
 * early only when the MR head moves past it (2026-11-11: same head never
 * interrupts the view). Also the busy-lease wait itself between ordinary
 * tasks: backoff, and one status note per holder instead of one per retry.
 */

let dir: string | undefined;
afterEach(() => {
  resetWorkspaceLeasesForTests();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function gitRepo() {
  dir = mkdtempSync(path.join(tmpdir(), "review-view-preempt-worker-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const lines = ["package index", ...Array.from({ length: 39 }, (_, index) => `// line ${index + 2}`)];
  const write = (content: string[]) => writeFileSync(path.join(dir!, "index.go"), `${content.join("\n")}\n`);
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  write(lines);
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  lines[29] = "\treturn retry(3)";
  write(lines);
  git("commit", "-qam", "head1");
  const head1 = git("rev-parse", "HEAD");
  lines.splice(1, 0, "import \"errors\"");
  write(lines);
  git("commit", "-qam", "head2");
  const head2 = git("rev-parse", "HEAD");
  return { workspace: dir, base, head1, head2 };
}

function frame(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

const reviewAnswer = JSON.stringify({
  changeSummary: "写入失败时重试",
  comments: [{ category: "suggestion", severity: "low", title: "重试次数写死", body: "body", path: "index.go", line: 30 }],
});

const viewAnswer = JSON.stringify({
  schemaVersion: 1,
  batch: { title: "写入失败时重试", summary: "写入失败时重试三次。" },
  units: [{
    unitId: "u1",
    title: "写入失败时重试",
    tier: "suggested",
    tierReason: "重试次数需要确认",
    hunkIds: ["f1.h1"],
    narrative: {
      facts: [{ text: "第 30 行改为 retry(3)。", evidenceId: "e1" }],
      briefed: [{ text: "写入失败时可以重试。" }],
      explained: [{ text: "review 指出重试次数写死。", evidenceId: "e2" }],
      guided: [{ text: "确认三次是否足够。" }],
    },
    keyLines: [{ path: "index.go", line: 30, code: "", note: "重试入口" }],
    blastRadius: [],
    conflicts: [],
    suggestion: { verdict: "request_changes", items: [{ text: "重试次数改成可配置", evidenceIds: ["e2"], findingIndexes: [0] }] },
  }],
  evidence: [
    { id: "e1", kind: "source", label: "Source line 30", path: "index.go", startLine: 30 },
    { id: "e2", kind: "finding", label: "Review 发现 #1", findingIndex: 0 },
  ],
});

function config(reviewView: Partial<AppConfig["reviewView"] & object> = {}): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "bot",
    agentGitUserEmail: "bot@example.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: path.join(tmpdir(), "ci-agent-preempt-worker"),
    defaultBranch: "main",
    reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, ...reviewView },
  };
}

const PROJECT = { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" };
const MERGE_REQUEST = { iid: 7, title: "Retry writes", sourceBranch: "feature", targetBranch: "main", webUrl: "https://gitlab.example/group/project/-/merge_requests/7" };

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function setup(
  reviewView: Partial<AppConfig["reviewView"] & object> = {},
  /** M8c-1: wraps the composition root's lifecycle hooks, to see each head-moved call (or to make one throw). */
  onHeadMoved?: (mergeRequest: { projectId: number; mergeRequestIid: number }) => void,
) {
  const repo = gitRepo();
  /** `head`: what GitLab reports; `workspaceHead`: what preparing the MR workspace checks out (defaults to `head`). */
  const current: { head: string; workspaceHead?: string } = { head: repo.head1 };
  const store = new InMemoryStore();
  await store.updateProjectSettings(PROJECT.id, { reviewViewMode: "on", reviewViewTiming: "immediate" });
  const gitlab = {
    createMergeRequestNote: vi.fn(async () => ({ id: 501 })),
    createIssueNote: vi.fn(async () => undefined),
    updateMergeRequestNote: vi.fn(async (_input: { noteId: string; body: string }) => undefined),
    createMergeRequestDiscussion: vi.fn(async () => ({ id: "disc", notes: [{ id: 901 }] })),
    getMergeRequest: vi.fn(async () => ({
      title: MERGE_REQUEST.title,
      description: "",
      source_branch: "feature",
      target_branch: "main",
      diff_refs: { base_sha: repo.base, start_sha: repo.base, head_sha: current.head },
      changes_count: "1",
    })),
    listMergeRequestClosesIssues: vi.fn(async () => []),
    getIssue: vi.fn(async () => undefined),
    listIssueNotes: vi.fn(async () => []),
    createDraftMergeRequest: vi.fn(async () => { throw new Error("unexpected"); }),
  };
  const reporter = new GitLabReporter(gitlab as never, "https://agent.example");
  /** While true, a review view run spends some tokens and then hangs until its runner is aborted. */
  const hang = { views: true };
  const viewStarted = { count: 0 };
  const cancelTask = vi.fn(async (_taskId: string, _reason?: string) => undefined);
  const viewRuns: Array<{ workspaceHostPath?: string; workspaceContainerPath?: string; containerName?: string }> = [];
  const agentRun = async (
    options: { prompt: string; abortSignal?: AbortSignal; workspaceHostPath?: string; workspaceContainerPath?: string; containerName?: string },
    events: RunnerEvents,
  ): Promise<number> => {
    if (options.prompt.includes("Review view result contract")) {
      viewRuns.push({ workspaceHostPath: options.workspaceHostPath, workspaceContainerPath: options.workspaceContainerPath, containerName: options.containerName });
      if (hang.views) {
        viewStarted.count += 1;
        events.onStdout?.(frame({ type: "thread.started", thread_id: "view-thread" }));
        events.onStdout?.(frame({
          type: "turn.completed",
          usage: { input_tokens: 900, output_tokens: 100, cached_input_tokens: 0, total_tokens: 1_000 },
        }));
        await new Promise<void>((resolve) => {
          if (options.abortSignal?.aborted || !hang.views) return resolve();
          releaseViews.push(resolve);
          options.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        if (options.abortSignal?.aborted) return 137;
      }
      events.onStdout?.(frame({ type: "item.completed", item: { type: "agent_message", text: viewAnswer } }));
      return 0;
    }
    events.onStdout?.(frame({ type: "item.completed", item: { type: "agent_message", text: reviewAnswer } }));
    return 0;
  };
  const releaseViews: Array<() => void> = [];
  const runner = {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
    // §17.2: only the review view runs in a disposable container.
    executePrompt: vi.fn(agentRun),
    checkAuth: vi.fn(async () => 0),
    cancelTask,
    executePromptInContainer: vi.fn(agentRun),
  } as unknown as DockerAgentRunner;
  const enqueued: Array<{ taskId: string; delayMs?: number }> = [];
  const deps: WorkerPreparationDependencies = {
    workspaceProvider: {
      prepareMergeRequest: vi.fn(async () => ({ workspacePath: repo.workspace, headSha: current.workspaceHead ?? current.head })),
      prepareIssue: vi.fn(async () => { throw new Error("unexpected"); }),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    },
    gitlabClient: gitlab as never,
    enqueueTask: async (taskId, options) => {
      enqueued.push({ taskId, ...(options?.delayMs !== undefined ? { delayMs: options.delayMs } : {}) });
    },
    ...(onHeadMoved
      ? {
        // Only a hook that hears of a moved head is wrapped: the profile's hooks (P2-6) have no onHeadMoved.
        moduleLifecycleHooks: moduleLifecycleHooks({ store, config: config(reviewView), tasks: () => ({ create: async () => { throw new Error("unexpected"); }, enqueue: async () => undefined }) }).map((hook) => {
          const headMoved = hook.onHeadMoved;
          return headMoved
            ? {
              ...hook,
              onHeadMoved: async (mergeRequest: { projectId: number; mergeRequestIid: number }, stopRunner: (taskId: string, reason: string) => Promise<void>) => {
                onHeadMoved(mergeRequest);
                await headMoved(mergeRequest, stopRunner);
              },
            }
            : hook;
        }),
      }
      : {}),
  };
  const worker = await createEnforceWorker(store, config(reviewView), runner, reporter, deps);
  const reserve = async (head: string, trigger: "MR_ASSIGNED_REVIEW" | "MR_UPDATED_REVIEW") => {
    current.head = head;
    const reservation = await store.reserveMergeRequestReviewTask({
      trigger, project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: { object_kind: "merge_request" }, headSha: head,
    });
    return reservation.enqueueTaskId ?? reservation.task!.id;
  };
  /** The first push: review head1 to its writeback, then start its view, which hangs mid-run. */
  const startHangingView = async () => {
    const reviewId = await reserve(repo.head1, "MR_ASSIGNED_REVIEW");
    await worker.processTask(reviewId);
    expect((await store.getTask(reviewId))?.status).toBe("COMPLETED");
    const view = (await store.getLatestReviewView(PROJECT.id, MERGE_REQUEST.iid))!;
    const viewRun = worker.processTask(view.viewTaskId!);
    await waitFor(() => viewStarted.count > 0);
    return { view, viewRun };
  };
  const noteBodies = () => gitlab.updateMergeRequestNote.mock.calls.map(([input]) => input.body);
  return { store, worker, repo, current, enqueued, reserve, startHangingView, cancelTask, noteBodies, hang, viewRuns, releaseViews };
}

describe("a review view never blocks another task (§17.2), and only a head change interrupts it (§16.7)", () => {
  it("runs the view in its own snapshot and a disposable container at the MR's container path", async () => {
    const { store, startHangingView, viewRuns, hang, releaseViews, repo } = await setup();
    const { view, viewRun } = await startHangingView();
    const viewTask = (await store.getTask(view.viewTaskId!))!;

    expect(viewRuns).toHaveLength(1);
    const run = viewRuns[0]!;
    expect(run.containerName).toBeUndefined();
    expect(run.workspaceContainerPath).toBe("/work-123-mr-7");
    expect(run.workspaceHostPath).not.toBe(repo.workspace);
    expect(run.workspaceHostPath).toContain(`/review-view/123-mr-7-${viewTask.id}`);
    expect(viewTask.workspacePath).toBe(run.workspaceHostPath);
    expect(viewTask.containerId).toBeUndefined();
    // Pinned at the view's head; the agent's inputs are in the snapshot, not in the MR workspace.
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: run.workspaceHostPath!, encoding: "utf8" }).trim()).toBe(repo.head1);
    expect(existsSync(path.join(run.workspaceHostPath!, ".ci-agent/review-view/diff-manifest.json"))).toBe(true);
    expect(existsSync(path.join(repo.workspace, ".ci-agent/review-view/diff-manifest.json"))).toBe(false);

    hang.views = false;
    releaseViews.splice(0).forEach((resolve) => resolve());
    await viewRun;
    expect((await store.getReviewView(view.id))?.status).toBe("READY");
    // The snapshot is gone once the task ends.
    expect(existsSync(run.workspaceHostPath!)).toBe(false);
  });

  it.each([
    ["SLASH_REVIEW", { kind: "review", scope: "full" }],
    ["SLASH_FIX", { kind: "fix", instruction: "修复重试次数" }],
  ] as const)("%s on the view's own head starts at once and runs beside the view, which still reaches READY", async (trigger, command) => {
    const { store, worker, repo, enqueued, startHangingView, cancelTask, hang, releaseViews } = await setup();
    const { view, viewRun } = await startHangingView();
    const task = await store.createTask({
      trigger,
      project: PROJECT,
      mergeRequest: MERGE_REQUEST,
      agent: "codex",
      payload: {},
      command: command as never,
      headSha: repo.head1,
      // A /review of a head already reviewed runs as a manual rerun, as the slash handler queues it.
      ...(trigger === "SLASH_REVIEW" ? { rerunReason: MANUAL_REVIEW_RERUN_REASON } : {}),
    });

    const started = Date.now();
    await worker.processTask(task.id);
    const elapsed = Date.now() - started;

    // Never sent back to the queue to wait for the view.
    expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
    expect(elapsed).toBeLessThan(1_500);
    expect(enqueued.filter((job) => job.taskId === task.id)).toEqual([]);
    expect((await store.getLogs(task.id)).map((log) => log.message).some((message) => message.includes("Workspace is busy"))).toBe(false);

    // Same head: the view was not touched and goes on to READY.
    expect((await store.getTask(view.viewTaskId!))?.status).toBe("RUNNING");
    expect(cancelTask).not.toHaveBeenCalled();
    hang.views = false;
    releaseViews.splice(0).forEach((resolve) => resolve());
    await viewRun;
    expect((await store.getTask(view.viewTaskId!))?.status).toBe("COMPLETED");
    expect((await store.getReviewView(view.id))?.status).toBe("READY");
  });

  it("generates the view again when a re-review of the same head finds it interrupted, on the same row", async () => {
    const { store, worker, repo, startHangingView, hang, releaseViews } = await setup();
    const { view, viewRun } = await startHangingView();
    // The view ended without finishing (e.g. a head change that was later undone).
    await store.updateTask(view.viewTaskId!, { status: "SUPERSEDED", completedAt: new Date().toISOString(), runOwner: undefined });
    await store.updateReviewView(view.id, { status: "SUPERSEDED", statusReason: "interrupted" });
    hang.views = false;
    releaseViews.splice(0).forEach((resolve) => resolve());
    await viewRun;
    const slash = await store.createTask({
      trigger: "SLASH_REVIEW", project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: {},
      command: { kind: "review", scope: "full" }, headSha: repo.head1, rerunReason: MANUAL_REVIEW_RERUN_REASON,
    });
    await worker.processTask(slash.id);
    const taken = (await store.getReviewView(view.id))!;
    expect(taken).toMatchObject({ status: "GENERATING", reviewTaskId: slash.id });
    expect(taken.viewTaskId).not.toBe(view.viewTaskId);

    await worker.processTask(taken.viewTaskId!);

    expect((await store.getTask(taken.viewTaskId!))?.status).toBe("COMPLETED");
    expect(await store.getReviewView(view.id)).toMatchObject({ status: "READY", reviewTaskId: slash.id });
  });

  it("interrupts a view on an old head when the new head's automatic review starts (the 2026-11-09 case)", async () => {
    const { store, worker, repo, reserve, startHangingView, noteBodies } = await setup();
    const { view, viewRun } = await startHangingView();
    const reviewId = await reserve(repo.head2, "MR_UPDATED_REVIEW");
    await store.updateTask(reviewId, { statusNoteId: "854070", statusNoteState: "CREATED" });

    await worker.processTask(reviewId);
    await viewRun;

    expect((await store.getTask(reviewId))?.status).toBe("COMPLETED");
    const bodies = noteBodies().filter((body) => body.includes("`MR_UPDATED_REVIEW`"));
    expect(bodies.filter((body) => body.includes("任务运行中"))).toHaveLength(1);
    expect(bodies.some((body) => body.includes("等待工作区"))).toBe(false);
    expect((await store.getTask(view.viewTaskId!))?.status).toBe("SUPERSEDED");
    expect((await store.getReviewView(view.id))?.status).toBe("SUPERSEDED");
  });

  it("leaves a queued view of the same head alone when a /review starts", async () => {
    const { store, worker, repo, reserve, cancelTask } = await setup();
    const reviewId = await reserve(repo.head1, "MR_ASSIGNED_REVIEW");
    await worker.processTask(reviewId);
    const view = (await store.getLatestReviewView(PROJECT.id, MERGE_REQUEST.iid))!;
    expect((await store.getTask(view.viewTaskId!))?.status).toBe("PENDING");
    const slash = await store.createTask({
      trigger: "SLASH_REVIEW", project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: {},
      command: { kind: "review", scope: "full" }, headSha: repo.head1, rerunReason: MANUAL_REVIEW_RERUN_REASON,
    });

    await worker.processTask(slash.id);

    expect((await store.getTask(slash.id))?.status).toBe("COMPLETED");
    expect((await store.getTask(view.viewTaskId!))?.status).toBe("PENDING");
    expect((await store.getReviewView(view.id))?.status).toBe("GENERATING");
    expect(cancelTask).not.toHaveBeenCalled();
  });

  it("lets a task that is neither a review nor a fix run beside the view, which then reaches READY", async () => {
    const { store, worker, repo, startHangingView, cancelTask, hang, releaseViews } = await setup();
    const { view, viewRun } = await startHangingView();
    // GitLab still reports head1: the rebase pushed nothing.
    const rebase = await store.createTask({
      trigger: "CI_REBASE", project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: {},
      command: { kind: "ci-rebase" } as never, headSha: repo.head1,
    });

    await worker.processTask(rebase.id);

    expect((await store.getTask(rebase.id))?.status).toBe("COMPLETED");
    expect((await store.getTask(view.viewTaskId!))?.status).toBe("RUNNING");
    expect(cancelTask).not.toHaveBeenCalled();
    hang.views = false;
    releaseViews.splice(0).forEach((resolve) => resolve());
    await viewRun;
    expect((await store.getReviewView(view.id))?.status).toBe("READY");
  });

  it("advances the lifecycle head after a bot push and cancels the view of the old head (the old-head regression)", async () => {
    const { store, worker, repo, startHangingView, cancelTask, current } = await setup();
    const { view, viewRun } = await startHangingView();
    expect((await store.getMergeRequestLifecycle(PROJECT.id, MERGE_REQUEST.iid))?.headSha).toBe(repo.head1);
    const rebase = await store.createTask({
      trigger: "CI_REBASE", project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: {},
      command: { kind: "ci-rebase" } as never, headSha: repo.head1,
    });
    // The task prepares at head1, then pushes head2 as the bot: GitLab knows it, but no webhook will tell us.
    current.workspaceHead = repo.head1;
    current.head = repo.head2;

    await worker.processTask(rebase.id);
    await viewRun;

    expect((await store.getTask(rebase.id))?.status).toBe("COMPLETED");
    expect((await store.getMergeRequestLifecycle(PROJECT.id, MERGE_REQUEST.iid))?.headSha).toBe(repo.head2);
    expect((await store.getTask(view.viewTaskId!))?.status).toBe("SUPERSEDED");
    const row = (await store.getReviewView(view.id))!;
    expect(row.statusReason).toContain("有新提交，已取消");
    expect(row.statusReason).toContain(repo.head2.slice(0, 8));
    expect(cancelTask).toHaveBeenCalledWith(view.viewTaskId, expect.stringContaining("有新提交，已取消"));
  });

  it("a fix's bot push interrupts a /review on the old head and replaces the queued automatic review (head change, 2026-11-11)", async () => {
    const { store, worker, repo, reserve, current, enqueued, cancelTask } = await setup();
    // An automatic review of head1 queued behind the fix, and a /review of head1 waiting too.
    const queuedReview = await reserve(repo.head1, "MR_ASSIGNED_REVIEW");
    const slash = await store.createTask({
      trigger: "SLASH_REVIEW", project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: {},
      command: { kind: "review", scope: "full" }, headSha: repo.head1, rerunReason: MANUAL_REVIEW_RERUN_REASON, generation: 1,
    });
    const fix = await store.createTask({
      trigger: "SLASH_FIX", project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: {},
      command: { kind: "fix", instruction: "修复重试次数" } as never, headSha: repo.head1, generation: 1,
    });
    // The fix prepares at head1 and pushes head2 as the bot: no webhook will tell us.
    current.workspaceHead = repo.head1;
    current.head = repo.head2;

    await worker.processTask(fix.id);

    expect((await store.getTask(fix.id))?.status).toBe("COMPLETED");
    expect(await store.getTask(slash.id)).toMatchObject({ status: "SUPERSEDED", errorMessage: "Superseded by newer merge request head" });
    expect(await store.getTask(queuedReview)).toMatchObject({ status: "SUPERSEDED" });
    const lifecycle = (await store.getMergeRequestLifecycle(PROJECT.id, MERGE_REQUEST.iid))!;
    expect(lifecycle.headSha).toBe(repo.head2);
    expect(lifecycle.activeHeadSha).toBe(repo.head2);
    const replacement = (await store.getTask(lifecycle.activeTaskId!))!;
    expect(replacement).toMatchObject({ trigger: "MR_UPDATED_REVIEW", headSha: repo.head2, status: "PENDING" });
    expect(enqueued.map((job) => job.taskId)).toContain(replacement.id);
    // Nothing was running, so no runner had to be stopped.
    expect(cancelTask).not.toHaveBeenCalledWith(slash.id, expect.anything());
  });

  it("tells the modules the head moved when a review starts, through their lifecycle hooks (M8c-1)", async () => {
    const headMoved = vi.fn();
    const { worker, repo, reserve, startHangingView } = await setup({}, headMoved);
    const { viewRun } = await startHangingView();
    headMoved.mockClear();
    const reviewId = await reserve(repo.head2, "MR_UPDATED_REVIEW");

    await worker.processTask(reviewId);
    await viewRun;

    expect(headMoved.mock.calls).toEqual([[{ projectId: PROJECT.id, mergeRequestIid: MERGE_REQUEST.iid }]]);
  });

  it("tells the modules the head moved again after a bot push, through their lifecycle hooks (M8c-1)", async () => {
    const headMoved = vi.fn();
    const { store, worker, repo, startHangingView, current } = await setup({}, headMoved);
    const { viewRun } = await startHangingView();
    headMoved.mockClear();
    const rebase = await store.createTask({
      trigger: "CI_REBASE", project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: {},
      command: { kind: "ci-rebase" } as never, headSha: repo.head1,
    });
    current.workspaceHead = repo.head1;
    current.head = repo.head2;

    await worker.processTask(rebase.id);
    await viewRun;

    // A rebase is no review or fix (head-change.ts): only its push moved the head.
    expect(headMoved.mock.calls).toEqual([[{ projectId: PROJECT.id, mergeRequestIid: MERGE_REQUEST.iid }]]);
  });

  it("swallows a hook's error when a review starts, and logs it after a bot push, as the direct calls did (M8c-1)", async () => {
    const { store, worker, repo, current, reserve } = await setup({}, () => {
      throw new Error("hook exploded");
    });
    const reviewId = await reserve(repo.head1, "MR_ASSIGNED_REVIEW");
    await worker.processTask(reviewId);
    expect((await store.getTask(reviewId))?.status).toBe("COMPLETED");
    expect((await store.getLogs(reviewId)).some((log) => log.message.includes("hook exploded"))).toBe(false);

    const rebase = await store.createTask({
      trigger: "CI_REBASE", project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: {},
      command: { kind: "ci-rebase" } as never, headSha: repo.head1,
    });
    current.workspaceHead = repo.head1;
    current.head = repo.head2;

    await worker.processTask(rebase.id);

    expect((await store.getTask(rebase.id))?.status).toBe("COMPLETED");
    const logs = (await store.getLogs(rebase.id)).map((log) => log.message);
    expect(logs).toContain("Advancing the merge request head after push failed: hook exploded");
  });

  it("does not touch another MR's view", async () => {
    const { store, worker, startHangingView, cancelTask } = await setup();
    const { view, viewRun } = await startHangingView();
    const otherMr = { ...MERGE_REQUEST, iid: 8, webUrl: "https://gitlab.example/group/project/-/merge_requests/8" };
    const other = await store.reserveMergeRequestReviewTask({
      trigger: "MR_ASSIGNED_REVIEW", project: PROJECT, mergeRequest: otherMr, agent: "codex", payload: { object_kind: "merge_request" }, headSha: "f".repeat(40),
    });
    const otherId = other.enqueueTaskId!;
    const otherDir = mkdtempSync(path.join(tmpdir(), "review-view-preempt-other-"));
    try {
      await store.updateTask(otherId, { workspacePath: otherDir });
      await worker.processTask(otherId);
      expect((await store.getTask(otherId))?.status).toBe("COMPLETED");
      expect((await store.getTask(view.viewTaskId!))?.status).toBe("RUNNING");
      expect(cancelTask).not.toHaveBeenCalled();
    } finally {
      await store.updateTask(view.viewTaskId!, { status: "CANCELLED", completedAt: new Date().toISOString() });
      await viewRun;
      rmSync(otherDir, { recursive: true, force: true });
    }
  });
});

describe("waiting for a busy MR lease", () => {
  it("writes the waiting note once per holder and RUNNING once when the wait ends", async () => {
    const { store, worker, repo, enqueued, reserve, noteBodies } = await setup();
    const reviewId = await reserve(repo.head1, "MR_ASSIGNED_REVIEW");
    await store.updateTask(reviewId, { statusNoteId: "854070", statusNoteState: "CREATED" });
    const release = tryAcquireMergeRequestLease(PROJECT.id, MERGE_REQUEST.iid, undefined, { taskId: "fix-task-1", trigger: "MR_FIX" })!;

    await worker.processTask(reviewId);
    await worker.processTask(reviewId);
    await worker.processTask(reviewId);

    expect((await store.getTask(reviewId))?.status).toBe("PENDING");
    const waiting = noteBodies().filter((body) => body.includes("等待工作区"));
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toContain("被 `MR_FIX` 任务占用，[占用任务](https://agent.example/?task=fix-task-1)");
    expect(noteBodies().some((body) => body.includes("任务运行中"))).toBe(false);
    // Backoff: each retry waits about twice as long as the last.
    const delays = enqueued.filter((job) => job.taskId === reviewId).map((job) => job.delayMs!);
    expect(delays).toHaveLength(3);
    expect(delays[0]).toBeGreaterThanOrEqual(1_600);
    expect(delays[1]).toBeGreaterThanOrEqual(3_200);
    expect(delays[2]).toBeGreaterThanOrEqual(6_400);
    // One "Starting" and one busy line for the whole wait, not one per attempt.
    const logs = (await store.getLogs(reviewId)).map((log) => log.message);
    expect(logs.filter((message) => message.startsWith("Starting "))).toHaveLength(1);
    expect(logs.filter((message) => message.includes("Workspace is busy"))).toHaveLength(1);

    release();
    await worker.processTask(reviewId);

    expect((await store.getTask(reviewId))?.status).toBe("COMPLETED");
    expect(noteBodies().filter((body) => body.includes("等待工作区"))).toHaveLength(1);
    expect(noteBodies().filter((body) => body.includes("任务运行中"))).toHaveLength(1);
    expect((await store.getLogs(reviewId)).map((log) => log.message)).toContainEqual(expect.stringMatching(/^Workspace acquired after waiting \d+s \(3 retries\)$/));
  });

  it("fails the task with the holder named once the wait exceeds the limit", async () => {
    const { store, repo, reserve } = await setup();
    const reviewId = await reserve(repo.head1, "MR_ASSIGNED_REVIEW");
    const release = tryAcquireMergeRequestLease(PROJECT.id, MERGE_REQUEST.iid, undefined, { taskId: "fix-task-1", trigger: "MR_FIX" })!;
    const clock = { now: Date.now() };
    const spy = vi.spyOn(Date, "now").mockImplementation(() => clock.now);
    try {
      const worker = await createEnforceWorker(store, { ...config(), workspaceBusy: { retryInitialMs: 2_000, retryMaxMs: 30_000, maxWaitMs: 60_000 } }, {
        executePromptInContainer: vi.fn(async () => 0),
        ensurePersistentContainer: vi.fn(async () => "c"),
        checkAuth: vi.fn(async () => 0),
      } as unknown as DockerAgentRunner, undefined, { enqueueTask: async () => undefined });
      await worker.processTask(reviewId);
      expect((await store.getTask(reviewId))?.status).toBe("PENDING");
      clock.now += 61_000;
      await worker.processTask(reviewId);
    } finally {
      spy.mockRestore();
      release();
    }
    const task = (await store.getTask(reviewId))!;
    expect(task.status).toBe("FAILED");
    expect(task.errorMessage).toBe("等待工作区超时：已等待 1m1s（重试 1 次），工作区被 MR_FIX task fix-task-1 占用");
  });
});

describe("the lifecycle head is the head the workspace checked out (the old-head regression)", () => {
  it("writes the prepared workspace's head, not the head the task was queued for", async () => {
    const { store, worker, repo, current } = await setup();
    current.head = repo.head1;
    // Lifecycle exists at head1; the /review was queued for head1, but the branch moved to head2 before it prepared.
    const reviewId = (await store.reserveMergeRequestReviewTask({
      trigger: "MR_ASSIGNED_REVIEW", project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: { object_kind: "merge_request" }, headSha: repo.head1,
    })).enqueueTaskId!;
    await worker.processTask(reviewId);
    current.workspaceHead = repo.head2;
    const slash = await store.createTask({
      trigger: "SLASH_REVIEW", project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: {},
      command: { kind: "review", scope: "full" }, headSha: repo.head1, rerunReason: MANUAL_REVIEW_RERUN_REASON,
    });
    expect((await store.getMergeRequestLifecycle(PROJECT.id, MERGE_REQUEST.iid))?.headSha).toBe(repo.head1);

    await worker.processTask(slash.id);

    expect((await store.getMergeRequestLifecycle(PROJECT.id, MERGE_REQUEST.iid))?.headSha).toBe(repo.head2);
  });
});
