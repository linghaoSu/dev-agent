import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_REVIEW_VIEW_CONFIG, defaultReviewViewHoverConfig, type AppConfig } from "../apps/server/src/config.ts";
import { planHoverTargets } from "../apps/server/src/modules/review-view/hover-index.ts";
import { computeReviewViewHover } from "../apps/server/src/modules/review-view/hover.ts";
import type { ReviewViewHoverDeps, ReviewViewHoverInput } from "../apps/server/src/modules/review-view/hover.ts";
import { setOauthUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { registerReviewViewRoutes } from "../apps/server/src/modules/review-view/http/views.ts";
import { reconcileProcessTasks } from "../apps/server/src/reconciliation.ts";
import { GitLabReporter } from "../apps/server/src/reporter.ts";
import { recoverOrphanedReviewViewHovers } from "../apps/server/src/modules/review-view/hover.ts";
import { reviewViewDiffKey } from "../apps/server/src/modules/review-view/commits.ts";
import { ensureReviewViewDiffTask, reviewViewDiffTaskPayloadOf } from "../apps/server/src/modules/review-view/diff-task.ts";
import { createReviewViewHoverPrewarmTask, ensureReviewViewHoverTask, hasActiveReviewViewHoverTask, reviewViewHoverPrewarmOf, reviewViewHoverTaskPayloadOf } from "../apps/server/src/modules/review-view/hover-task.ts";
import { preemptStaleReviewViews, reviewViewTaskInput, reviewViewTaskPayloadOf } from "../apps/server/src/modules/review-view/task.ts";
import { isTaskGroupRow, reviewViewOwnerTaskId } from "../packages/shared/src/index.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { createEnforceWorker, type HoverPrewarmTestHook } from "./helpers/enforce-worker.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import { reviewViewHoverLaneHandler, resumeReviewViewHover } from "../apps/server/src/modules/review-view/hover-lane.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { CODE_INDEX_VERSION, codeIndexStoreFor } from "../apps/server/src/services/code-index/code-index.ts";

/**
 * The review view pipeline through the real Worker (review-view-design §2,
 * §2.4, §4.2): a review's writeback creates the row, links it in the status
 * note and queues `MR_REVIEW_VIEW`; that task resumes nothing it cannot,
 * fills the row, and never writes to GitLab.
 */

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function gitRepo(withPreviousRevision = false): { workspace: string; base: string; head: string } {
  dir = mkdtempSync(path.join(tmpdir(), "review-view-worker-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(path.join(dir, "index.go"), "package index\n\nfunc Commit() error {\n\treturn nil\n}\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  if (withPreviousRevision) {
    writeFileSync(path.join(dir, "index.go"), "package index\n\nfunc Commit() error {\n\treturn retry(2)\n}\n");
    git("add", ".");
    git("commit", "-qm", "previous review revision");
  }
  writeFileSync(path.join(dir, "index.go"), "package index\n\nfunc Commit() error {\n\treturn retry(3)\n}\n");
  git("add", ".");
  git("commit", "-qm", "head");
  return { workspace: dir, base, head: git("rev-parse", "HEAD") };
}

function agentMessage(text: string): string {
  return `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } })}\n`;
}

const reviewAnswer = JSON.stringify({
  changeSummary: "索引写入在数据库繁忙时重试",
  comments: [{ category: "issue", severity: "high", title: "重试没有上限", body: "body", path: "index.go", line: 4 }],
});

const viewAnswer = JSON.stringify({
  schemaVersion: 1,
  batch: { title: "索引写入改为重试", summary: "Commit 在失败时重试三次。" },
  units: [{
    unitId: "u1",
    title: "Commit 失败时重试",
    tier: "suggested",
    tierReason: "重试次数需要确认",
    hunkIds: ["f1.h1"],
    narrative: {
      facts: [{ text: "Commit 返回 retry(3) 的结果。", evidenceId: "e1" }],
      briefed: [{ text: "让繁忙时的写入可以重试。" }],
      explained: [{ text: "review 指出重试没有上限。", evidenceId: "e2" }],
      guided: [{ text: "确认三次是否足够。" }],
    },
    keyLines: [{ path: "index.go", line: 4, code: "", note: "重试入口" }],
    blastRadius: [],
    conflicts: [],
    suggestion: { verdict: "request_changes", items: [{ text: "给重试加上退避", evidenceIds: ["e2"], findingIndexes: [0] }] },
  }],
  evidence: [
    { id: "e1", kind: "source", label: "Source line 4", path: "index.go", startLine: 4 },
    { id: "e2", kind: "finding", label: "Review 发现 #1", findingIndex: 0 },
  ],
});

function config(): AppConfig {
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
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    reviewView: IMMEDIATE_VIEW,
  };
}

/** These cases drive the view task right after the review: no §16.2 debounce. */
const IMMEDIATE_VIEW = { ...DEFAULT_REVIEW_VIEW_CONFIG };

async function setup(
  viewExitCode = 0,
  configPatch: Partial<AppConfig> = {},
  options: {
    projectOptedIn?: boolean;
    withPreviousRevision?: boolean;
    reviewViewHover?: HoverPrewarmTestHook["reviewViewHover"];
    reviewViewHoverPrewarm?: HoverPrewarmTestHook["reviewViewHoverPrewarm"];
    /** Runs when the view agent starts, before it answers (§19.2: what the row already has). */
    onViewRun?: () => Promise<void>;
    failHoverEnqueue?: boolean;
    nativeViewHover?: HoverPrewarmTestHook["nativeViewHover"];
    substrateReview?: WorkerPreparationDependencies["substrateReview"];
    hoverDiffPostgres?: HoverPrewarmTestHook["hoverDiffPostgres"];
  } = {},
) {
  const { workspace, base, head } = gitRepo(options.withPreviousRevision);
  const store = new InMemoryStore();
  // §14: views are opt-in per project.
  if (options.projectOptedIn !== false) {
    await store.updateProjectSettings(123, { reviewViewMode: "on", reviewViewTiming: "immediate" });
  }
  const notes: string[] = [];
  const discussions: string[] = [];
  const gitlab = {
    createMergeRequestNote: vi.fn(async (request: { body: string }) => {
      notes.push(request.body);
      return { id: 500 + notes.length };
    }),
    createIssueNote: vi.fn(async () => undefined),
    updateMergeRequestNote: vi.fn(async (request: { body: string }) => {
      notes.push(request.body);
    }),
    createMergeRequestDiscussion: vi.fn(async (request: { body: string }) => {
      discussions.push(request.body);
      return { id: `disc-${discussions.length}`, notes: [{ id: 900 + discussions.length }] };
    }),
    getMergeRequest: vi.fn(async () => ({
      title: "Retry index writes",
      description: "Closes #12",
      source_branch: "feature",
      target_branch: "main",
      diff_refs: { base_sha: base, start_sha: base, head_sha: head },
      changes_count: "1",
    })),
    listMergeRequestClosesIssues: vi.fn(async () => [{ iid: 12, project_id: 123 }]),
    getIssue: vi.fn(async () => ({ iid: 12, title: "重试", description: "繁忙时重试" })),
    listIssueNotes: vi.fn(async () => []),
    createDraftMergeRequest: vi.fn(async () => { throw new Error("unexpected"); }),
  };
  const reporter = new GitLabReporter(gitlab as never, "https://agent.example");
  const reportSuccess = vi.spyOn(reporter, "reportSuccess");
  const reportFailure = vi.spyOn(reporter, "reportFailure");
  const prompts: string[] = [];
  const hooks = { onViewRun: options.onViewRun };
  const runner = {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
    checkAuth: vi.fn(async () => 0),
    executePromptInContainer: vi.fn(async (options: { prompt: string }, events: RunnerEvents) => {
      prompts.push(options.prompt);
      const viewRun = options.prompt.includes("Review view result contract");
      if (viewRun) await hooks.onViewRun?.();
      if (viewRun && viewExitCode !== 0) {
        events.onStderr?.("boom\n");
        return viewExitCode;
      }
      events.onStdout?.(agentMessage(viewRun ? viewAnswer : reviewAnswer));
      return 0;
    }),
  } as unknown as DockerAgentRunner;
  // §17.2: a review view runs in a disposable container (executePrompt); everything else in the MR's.
  (runner as unknown as { executePrompt: unknown }).executePrompt = (runner as unknown as { executePromptInContainer: unknown }).executePromptInContainer;
  const enqueued: string[] = [];
  const deps: WorkerPreparationDependencies & HoverPrewarmTestHook = {
    workspaceProvider: {
      prepareMergeRequest: vi.fn(async () => ({ workspacePath: workspace, headSha: head })),
      prepareIssue: vi.fn(async () => { throw new Error("unexpected"); }),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    },
    gitlabClient: gitlab as never,
    enqueueTask: async (taskId) => {
      enqueued.push(taskId);
      if (options.failHoverEnqueue && reviewViewHoverTaskPayloadOf((await store.getTask(taskId))?.payload)) throw new Error("queue unavailable");
    },
    ...(options.nativeViewHover ? { nativeViewHover: options.nativeViewHover } : {}),
    ...(options.substrateReview ? { substrateReview: options.substrateReview } : {}),
    ...(options.hoverDiffPostgres ? { hoverDiffPostgres: options.hoverDiffPostgres } : {}),
    ...(options.reviewViewHover ? { reviewViewHover: options.reviewViewHover } : {}),
    ...(options.reviewViewHoverPrewarm ? { reviewViewHoverPrewarm: options.reviewViewHoverPrewarm } : {}),
  };
  const worker = await createEnforceWorker(store, { ...config(), ...configPatch }, runner, reporter, deps);
  const reservation = await store.reserveMergeRequestReviewTask({
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" },
    mergeRequest: { iid: 7, title: "Retry index writes", sourceBranch: "feature", targetBranch: "main", webUrl: "https://gitlab.example/group/project/-/merge_requests/7" },
    agent: "codex",
    payload: { object_kind: "merge_request" },
    headSha: head,
  });
  const reviewTaskId = reservation.enqueueTaskId ?? reservation.task!.id;
  return { store, worker, gitlab, notes, discussions, enqueued, reviewTaskId, reportSuccess, reportFailure, prompts, head, base, workspace };
}

describe("review view through the worker", () => {
  it("does not execute a Docker view prompt when its configured native route rejects the context", async () => {
    const dispatch = vi.fn();
    const { store, worker, reviewTaskId, prompts } = await setup(0, {}, { substrateReview: {
      requiresViewTask: task => task.trigger === "MR_REVIEW_VIEW", supportsViewGeneration: () => false,
      supports: () => false, dispatch,
    } });
    await worker.processTask(reviewTaskId);
    const view = (await store.getLatestReviewView(123, 7))!;
    const before = prompts.length;
    await worker.processTask(view.viewTaskId!);
    expect(await store.getTask(view.viewTaskId!)).toMatchObject({ status: "FAILED",
      errorMessage: expect.stringContaining("原生审查视图") });
    expect(prompts).toHaveLength(before);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("links the view in the review's status note and queues the view task after the writeback", async () => {
    const { store, worker, notes, enqueued, reviewTaskId, head } = await setup();

    await worker.processTask(reviewTaskId);

    const review = await store.getTask(reviewTaskId);
    expect(review?.status).toBe("COMPLETED");
    expect(review?.reportStatus).toBe("REPORTED");
    const view = await store.getLatestReviewView(123, 7);
    expect(view).toMatchObject({ status: "GENERATING", headSha: head, reviewTaskId });
    const statusNote = notes.at(-1)!;
    expect(statusNote).toContain(
      `- 完整任务记录: https://agent.example/?task=${reviewTaskId}\n- 审查视图: https://agent.example/reviews/${view!.id}`,
    );
    expect(view?.findingDiscussions).toEqual([
      { findingIndex: 0, discussionId: "disc-1", noteUrl: "https://gitlab.example/group/project/-/merge_requests/7#note_901" },
    ]);
    expect(view?.viewTaskId).toBeDefined();
    expect(enqueued).toEqual([view!.viewTaskId]);
    const viewTask = await store.getTask(view!.viewTaskId!);
    expect(viewTask).toMatchObject({ trigger: "MR_REVIEW_VIEW", status: "PENDING", headSha: head, generation: 1 });
    expect(reviewViewTaskPayloadOf(viewTask?.payload)).toEqual({ viewId: view!.id, reviewTaskId, coldStart: false, generationTrigger: "immediate" });
  });

  it("§20.5 on open: links the view with the hint, records discussions, and queues nothing", async () => {
    const { store, worker, notes, reviewTaskId } = await setup();
    await store.updateProjectSettings(123, { reviewViewTiming: "on_open" });

    await worker.processTask(reviewTaskId);

    expect((await store.getTask(reviewTaskId))?.status).toBe("COMPLETED");
    const view = (await store.getLatestReviewView(123, 7))!;
    expect(view).toMatchObject({ status: "DEFERRED", reviewTaskId });
    expect(view.viewTaskId).toBeUndefined();
    expect(view.findingDiscussions).toHaveLength(1);
    expect(notes.at(-1)).toContain(`- 审查视图: https://agent.example/reviews/${view.id} （首次打开时生成，约需几分钟）`);
    expect((await store.listTasks()).filter((task) => task.trigger === "MR_REVIEW_VIEW")).toHaveLength(0);
  });

  it("§20.5 the worker finishes a start that stopped between creating the task and binding the row", async () => {
    const { store, worker, reviewTaskId } = await setup();
    await store.updateProjectSettings(123, { reviewViewTiming: "on_open" });
    await worker.processTask(reviewTaskId);
    const deferred = (await store.getLatestReviewView(123, 7))!;
    const review = (await store.getTask(reviewTaskId))!;
    // The recovery sweep enqueued the open-triggered task before any binding.
    const orphan = await store.tryCreateTask(reviewViewTaskInput({
      view: deferred, sourceTask: review, reviewTaskId, coldStart: false, dedupeNonce: `open:${reviewTaskId}`, generationTrigger: "open",
    }));

    await worker.processTask(orphan.task.id);

    expect((await store.getTask(orphan.task.id))?.status).toBe("COMPLETED");
    expect(await store.getReviewView(deferred.id)).toMatchObject({ status: "READY", viewTaskId: orphan.task.id, generationTrigger: "open" });
  });

  it("runs the view task to READY without writing anything to GitLab", async () => {
    const { store, worker, gitlab, notes, discussions, reviewTaskId, reportSuccess, reportFailure, prompts, workspace } = await setup();
    await worker.processTask(reviewTaskId);
    const generating = (await store.getLatestReviewView(123, 7))!;
    const notesBefore = notes.length;
    const discussionsBefore = discussions.length;
    reportSuccess.mockClear();

    await worker.processTask(generating.viewTaskId!);

    const viewTask = await store.getTask(generating.viewTaskId!);
    expect(viewTask?.status).toBe("COMPLETED");
    expect(viewTask?.reportStatus).toBeUndefined();
    expect(viewTask?.statusNoteId).toBeUndefined();
    expect(reportSuccess).not.toHaveBeenCalled();
    expect(reportFailure).not.toHaveBeenCalled();
    expect(notes).toHaveLength(notesBefore);
    expect(discussions).toHaveLength(discussionsBefore);

    const view = await store.getReviewView(generating.id);
    expect(view?.status).toBe("READY");
    expect(view?.readyAt).toBeDefined();
    expect(view?.diff?.files.map((file) => file.newPath)).toEqual(["index.go"]);
    expect(view?.view?.units.map((unit) => [unit.unitId, unit.hunkCount])).toEqual([["u1", 1]]);
    expect(view?.view?.units[0]?.keyLines[0]?.code).toBe("\treturn retry(3)");
    expect(view?.view?.evidence.map((item) => [item.id, item.verification])).toEqual([["e1", "verified"], ["e2", "verified"]]);
    expect(view?.stats).toMatchObject({ units: 1, hunks: 1, evidence: 2, unverified: 0 });

    const viewPrompt = prompts.at(-1)!;
    expect(viewPrompt).toContain(".ci-agent/review-view/diff-manifest.json");
    expect(viewPrompt).not.toContain("Return explicit JSON for CI Agent to post as MR discussions");
    expect(gitlab.listMergeRequestClosesIssues).toHaveBeenCalled();
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: workspace, encoding: "utf8" })).toBe("");
  });

  async function hoverSetup(hover: (input: ReviewViewHoverInput, deps: ReviewViewHoverDeps) => Promise<unknown>, failHoverEnqueue = false, hoverDiffPostgres?: HoverPrewarmTestHook["hoverDiffPostgres"]) {
    const root = mkdtempSync(path.join(tmpdir(), "review-view-hover-root-"));
    const env = await setup(0, {
      reviewViewHover: defaultReviewViewHoverConfig(root),
      runnerDockerNetwork: "fe-agent_default",
    }, { reviewViewHover: hover, failHoverEnqueue, hoverDiffPostgres });
    await env.worker.processTask(env.reviewTaskId);
    const generating = (await env.store.getLatestReviewView(123, 7))!;
    await env.worker.processTask(generating.viewTaskId!);
    // The review also queued a dependency pre-warm; the view's own hover task is the one bound to the view.
    const queued = await Promise.all(env.enqueued.map((id) => env.store.getTask(id)));
    const hoverTaskId = queued.find((task) => task && reviewViewHoverTaskPayloadOf(task.payload)?.viewId === generating.id)!.id;
    // The hover root (cache, diffs) is under the workspace root by default.
    return { ...env, root, hoverRoot: defaultReviewViewHoverConfig(root).root, generating, hoverTaskId };
  }

  it.each(["READY", "GENERATING"] as const)("handles a PG handoff timeout of a %s view", async (status) => {
    const read = vi.fn(async () => { throw new Error("statement timeout"); });
    const hover = vi.fn(async () => undefined);
    const { store, worker, generating: view, hoverTaskId, root } = await hoverSetup(hover, false, {
      read, write: vi.fn(async () => "stored" as const), remove: vi.fn(async () => undefined),
      retention: { key: "test", owner: "reviewView", sweep: async () => ({ removed: 0 }) },
    });
    try {
      const task = (await store.getTask(hoverTaskId))!;
      const payload = reviewViewHoverTaskPayloadOf(task.payload)!;
      await store.updateTask(task.id, { payload: { reviewViewHover: { ...payload, handoff: "postgres" } } });
      await store.updateReviewView(view.id, { status });
      await worker.processTask(task.id);
      expect(read).toHaveBeenCalledOnce();
      expect(hover).toHaveBeenCalledTimes(status === "READY" ? 1 : 0);
      expect((await store.getTask(task.id))?.status).toBe(status === "READY" ? "COMPLETED" : "FAILED");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["postgres", "published", "mismatch", "js-renamed-to-ts", "vue-renamed-to-ts", "ts-renamed-to-vue",
    "missing-index", "index-build-failure"] as const)("routes %s hover to the matching extractor", async (source) => {
    const { store, generating, hoverTaskId, root, head } = await hoverSetup(vi.fn(async () => undefined));
    try {
      const task = (await store.getTask(hoverTaskId))!;
      const view = (await store.getReviewView(generating.id))!;
      const payload = reviewViewHoverTaskPayloadOf(task.payload)!;
      const vueRename = source === "vue-renamed-to-ts" || source === "ts-renamed-to-vue";
      const diff = { ...view.diff!, files: view.diff!.files.map(file => ({ ...file,
        newPath: source === "ts-renamed-to-vue" ? "new-index.vue" : "index.ts",
        oldPath: source === "js-renamed-to-ts" ? "index.js" : source === "vue-renamed-to-ts" ? "old-index.vue" : "index.ts",
        change: source === "js-renamed-to-ts" || vueRename ? "renamed" as const : file.change,
      })) };
      const handedOff = source === "mismatch" ? { ...diff, baseSha: head } : diff;
      const read = vi.fn(async () => handedOff);
      const hoverConfig = defaultReviewViewHoverConfig(root);
      const indexMissing = source === "missing-index" || source === "index-build-failure";
      if (!indexMissing) {
        const indexFile = path.join(root, "index.json.gz");
        writeFileSync(indexFile, gzipSync(JSON.stringify({ version: CODE_INDEX_VERSION, files: {} })));
        await codeIndexStoreFor(hoverConfig)!.save(view.projectId, head, indexFile);
      }
      const snapshotWorkspace = vi.fn(async () => {
        return { path: root, release: async () => undefined };
      });
      const prewarm = vi.fn(async () => {
        if (source === "index-build-failure") throw new Error("index build failed");
        return { targets: 1 };
      });
      const computeLocal = vi.fn(async () => undefined);
      const markExecuting = vi.fn(async () => undefined);
      const docker = vi.fn(async () => { throw new Error("mock hover must not run a container"); });
      if (source === "published") {
        await store.updateReviewView(view.id, { diff });
      }
      const signal = new AbortController().signal;
      const result = await reviewViewHoverLaneHandler({
        store, config: { ...config(), reviewViewHover: hoverConfig },
        hoverDiffs: { read, write: vi.fn(), remove: vi.fn() },
        prewarmHover: () => prewarm,
        computeHover: () => computeLocal,
      }).run({
        task: { ...task, payload: { reviewViewHover: { ...payload, handoff: source === "published" ? "published" : "postgres" } } },
        runOwner: "test-owner", signal, snapshotWorkspace, markExecuting,
      }, { containers: {
        cancellable: () => ({ run: docker, kill: vi.fn() }) } } as unknown as ModulePorts);
      expect(snapshotWorkspace).toHaveBeenCalledTimes(source === "mismatch" ? 0 : 1);
      expect(prewarm).toHaveBeenCalledTimes(indexMissing ? 1 : 0);
      if (source === "missing-index") {
        expect(prewarm).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: root, projectId: view.projectId, diff }), expect.anything());
      }
      if (source === "index-build-failure") {
        expect((await store.getLogs(task.id)).map(log => log.message)).toContain("代码索引：补建失败（index build failed）");
      }
      expect(docker).not.toHaveBeenCalled();
      if (source === "mismatch") {
        expect(result).toMatchObject({ status: "FAILED" });
        expect(markExecuting).not.toHaveBeenCalled();
      } else {
        expect(result).toMatchObject({ status: "COMPLETED" });
        expect(computeLocal).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: root, diff }), expect.anything());
        expect(markExecuting).toHaveBeenCalledOnce();
      }
      expect(read).toHaveBeenCalledTimes(source === "published" ? 0 : 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("queues the normal native hover from the READY view and invokes its extractor without a file handoff", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "review-view-hover-native-"));
    try {
      const run = vi.fn(async () => ({ status: "ready" as const,
        result: { go: { version: "go1.27.1" }, head: { files: {}, diagnostics: [], unindexed: [] } } }));
      const { worker, reviewTaskId, store, enqueued } = await setup(0, { reviewViewHover: defaultReviewViewHoverConfig(root) }, {
        nativeViewHover: { language: "go", supports: task => task.trigger === "MR_REVIEW_VIEW_HOVER", run },
        reviewViewHover: async (input, deps) => {
          const { targets } = planHoverTargets(input.diff);
          await deps.scopedExtract!(targets, 30_000);
        },
      });
      await worker.processTask(reviewTaskId);
      const view = (await store.getLatestReviewView(123, 7))!;
      await worker.processTask(view.viewTaskId!);
      const tasks = await Promise.all(enqueued.map(id => store.getTask(id)));
      const hover = tasks.find(task => task && reviewViewHoverTaskPayloadOf(task.payload)?.viewId === view.id)!;
      expect(reviewViewHoverTaskPayloadOf(hover.payload)).toMatchObject({ handoff: "published", viewTaskId: view.viewTaskId });
      expect(existsSync(path.join(defaultReviewViewHoverConfig(root).root, "diffs", `${view.id}.${view.viewTaskId}.json`))).toBe(false);
      await worker.processTask(hover.id);
      expect(run).toHaveBeenCalledOnce();
      expect((await store.getTask(hover.id))?.status).toBe("COMPLETED");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["docker", "substrate"])("keeps the view ready and marks unavailable %s types failed", async backend => {
    const root = mkdtempSync(path.join(tmpdir(), "review-view-hover-unavailable-"));
    try {
      const failed = vi.fn(async () => {
        if (backend === "substrate") await new Promise(resolve => setTimeout(resolve, 30));
        throw new Error("extract failed");
      });
      const config = { ...defaultReviewViewHoverConfig(root), timeoutMs: backend === "substrate" ? 1 : 60_000 };
      const { worker, reviewTaskId, store, enqueued } = await setup(0, { reviewViewHover: config }, backend === "substrate"
        ? { nativeViewHover: { language: "go", supports: task => task.trigger === "MR_REVIEW_VIEW_HOVER", run: failed } }
        : { reviewViewHover: (input, deps) => computeReviewViewHover(input, { ...deps, scopedExtract: failed }) });
      await worker.processTask(reviewTaskId);
      const view = (await store.getLatestReviewView(123, 7))!;
      await worker.processTask(view.viewTaskId!);
      const tasks = await Promise.all(enqueued.map(id => store.getTask(id)));
      const hover = tasks.find(task => task && reviewViewHoverTaskPayloadOf(task.payload)?.viewId === view.id)!;
      await worker.processTask(hover.id);
      expect(failed).toHaveBeenCalledOnce();
      expect(await store.getTask(hover.id)).toMatchObject({ status: "FAILED", errorMessage: expect.stringContaining("未生成可用的类型信息") });
      expect(await store.getReviewViewHoverSummary(view.id)).toMatchObject({ status: "unavailable" });
      expect(await store.getReviewView(view.id)).toMatchObject({ status: "READY" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("§18.8.5 queues hover types as their own task at prepare and reaches READY without them", async () => {
    const hover = vi.fn(async () => undefined);
    const { store, generating, hoverTaskId, reviewTaskId, root, hoverRoot, head } = await hoverSetup(hover);

    expect((await store.getReviewView(generating.id))?.status).toBe("READY");
    // Nothing runs inside the view task: the hover task is queued (on its own lane, see index.ts) and PENDING.
    expect(hover).not.toHaveBeenCalled();
    const hoverTask = (await store.getTask(hoverTaskId))!;
    expect(hoverTask).toMatchObject({ trigger: "MR_REVIEW_VIEW_HOVER", status: "PENDING", headSha: head, generation: 1, agent: "codex" });
    expect(reviewViewHoverTaskPayloadOf(hoverTask.payload)).toEqual({ viewId: generating.id, reviewTaskId, viewTaskId: generating.viewTaskId, handoff: "file" });
    // The page says 「生成中」 at once, and the diff waits for the task beside the cache.
    expect(await store.listPendingReviewViewHovers()).toEqual([generating.id]);
    expect(existsSync(path.join(hoverRoot, "diffs", `${generating.id}.${generating.viewTaskId}.json`))).toBe(true);
    // The console nests it under the review, beside the view task.
    expect(reviewViewOwnerTaskId(hoverTask)).toBe(reviewTaskId);
    expect(isTaskGroupRow(hoverTask)).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  it("§18.8.5 runs the hover task in its own snapshot to the end and completes it", async () => {
    const calls: Array<{ input: ReviewViewHoverInput; deps: ReviewViewHoverDeps }> = [];
    let snapshotSeen = false;
    const hover = vi.fn(async (input: ReviewViewHoverInput, deps: ReviewViewHoverDeps) => {
      calls.push({ input, deps });
      snapshotSeen = Boolean(input.workspacePath && existsSync(input.workspacePath));
      return undefined;
    });
    const { store, worker, generating, hoverTaskId, workspace, root, hoverRoot } = await hoverSetup(hover);

    // If the view task has not published the diff yet, the lane must read the prepared file.
    const withoutDiff = await store.updateReviewView(generating.id, { diff: null });
    expect(withoutDiff).toMatchObject({ id: generating.id });
    expect(withoutDiff?.diff).toBeUndefined();

    await worker.processTask(hoverTaskId);

    expect(hover).toHaveBeenCalledTimes(1);
    expect(calls[0]!.input).toMatchObject({ viewId: generating.id, projectId: 123 });
    expect(calls[0]!.input.workspacePath).not.toBe(workspace);
    expect(calls[0]!.input.workspacePath).toContain(`/review-view/123-mr-7-${hoverTaskId}`);
    expect(snapshotSeen).toBe(true);
    // The snapshot is the task's own: gone once the task is.
    expect(existsSync(calls[0]!.input.workspacePath!)).toBe(false);
    expect(calls[0]!.input.diff.files.map((file) => file.newPath)).toEqual(["index.go"]);
    expect(calls[0]!.deps).toMatchObject({ image: "runner:latest", network: "fe-agent_default", config: { timeoutMs: 60_000 } });
    expect(calls[0]!.deps.signal).toBeInstanceOf(AbortSignal);
    expect(typeof calls[0]!.deps.run).toBe("function");
    expect((await store.getTask(hoverTaskId))?.status).toBe("COMPLETED");
    expect(existsSync(path.join(hoverRoot, "diffs", `${generating.id}.${generating.viewTaskId}.json`))).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  it("§18.5 a Go-only view's hover task builds no code index afterwards", async () => {
    const warm = vi.fn(async () => ({ targets: 1 }));
    const root = mkdtempSync(path.join(tmpdir(), "review-view-hover-root-"));
    const env = await setup(0, { reviewViewHover: defaultReviewViewHoverConfig(root) }, { reviewViewHover: vi.fn(async () => undefined), reviewViewHoverPrewarm: warm as never });
    await env.worker.processTask(env.reviewTaskId);
    const generating = (await env.store.getLatestReviewView(123, 7))!;
    await env.worker.processTask(generating.viewTaskId!);
    const queued = await Promise.all(env.enqueued.map((id) => env.store.getTask(id)));
    const hoverTaskId = queued.find((task) => task && reviewViewHoverTaskPayloadOf(task.payload)?.viewId === generating.id)!.id;
    warm.mockClear();
    await env.worker.processTask(hoverTaskId);
    expect((await env.store.getTask(hoverTaskId))?.status).toBe("COMPLETED");
    expect(warm).not.toHaveBeenCalled();
    rmSync(root, { recursive: true, force: true });
  });

  it("§18.8.3 a hover task whose view is no longer current stands down before it runs", async () => {
    const hover = vi.fn(async () => undefined);
    const { store, worker, generating, hoverTaskId, root, hoverRoot } = await hoverSetup(hover);
    await store.updateReviewView(generating.id, { status: "SUPERSEDED" });

    await worker.processTask(hoverTaskId);

    expect(hover).not.toHaveBeenCalled();
    expect(await store.getTask(hoverTaskId)).toMatchObject({ status: "SUPERSEDED", errorMessage: "视图已是 SUPERSEDED" });
    expect(await store.listPendingReviewViewHovers()).toEqual([]);
    expect(existsSync(path.join(hoverRoot, "diffs", `${generating.id}.${generating.viewTaskId}.json`))).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  it("cleans the replaced Docker hover handoff without deleting its replacement", async () => {
    const hover = vi.fn(async () => undefined);
    const { store, worker, generating: view, hoverTaskId, reviewTaskId, root, hoverRoot, enqueued } = await hoverSetup(hover);
    const oldPath = path.join(hoverRoot, "diffs", `${view.id}.${view.viewTaskId}.json`);
    try {
      const sourceTask = (await store.getTask(view.viewTaskId!))!;
      const replacement = await store.tryCreateTask(reviewViewTaskInput({
        view, sourceTask, reviewTaskId, coldStart: true, dedupeNonce: "replace-docker", generationTrigger: "regenerate",
      }));
      const replacementPath = path.join(hoverRoot, "diffs", `${view.id}.${replacement.task.id}.json`);
      await store.updateReviewView(view.id, { viewTaskId: replacement.task.id, status: "GENERATING" });
      await worker.processTask(replacement.task.id);
      expect(existsSync(oldPath)).toBe(true);
      expect(existsSync(replacementPath)).toBe(true);
      expect((await store.getTask(hoverTaskId))?.status).toBe("PENDING");

      await worker.processTask(hoverTaskId);

      expect((await store.getTask(hoverTaskId))?.status).toBe("SUPERSEDED");
      expect(hover).not.toHaveBeenCalled();
      expect(existsSync(oldPath)).toBe(false);
      expect(existsSync(replacementPath)).toBe(true);
      const queued = (await Promise.all(enqueued.map(id => store.getTask(id))))
        .find(task => reviewViewHoverTaskPayloadOf(task?.payload)?.viewTaskId === replacement.task.id);
      expect(queued).toMatchObject({ status: "PENDING", payload: { reviewViewHover: { handoff: "file" } } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves an unmarked shared file after its older producer is replaced", async () => {
    const hover = vi.fn(async () => undefined);
    const { store, worker, generating: view, hoverTaskId, root, hoverRoot } = await hoverSetup(hover);
    const old = (await store.getTask(hoverTaskId))!;
    const payload = reviewViewHoverTaskPayloadOf(old.payload)!;
    const legacyPath = path.join(hoverRoot, "diffs", `${view.id}.json`);
    try {
      writeFileSync(legacyPath, "{}");
      await store.updateTask(hoverTaskId, { payload: { reviewViewHover: { viewId: view.id, reviewTaskId: payload.reviewTaskId, viewTaskId: payload.viewTaskId } } });
      await store.updateReviewView(view.id, { viewTaskId: "replacement" });
      await worker.processTask(hoverTaskId);
      expect(await store.getTask(hoverTaskId)).toMatchObject({ status: "SUPERSEDED" });
      expect(existsSync(legacyPath)).toBe(true);
      expect(hover).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("withdraws a Docker handoff written after its producer lost the view binding", async () => {
    const { store, worker, generating: view, reviewTaskId, root, hoverRoot, enqueued } = await hoverSetup(vi.fn(async () => undefined));
    const sourceTask = (await store.getTask(view.viewTaskId!))!;
    const delayed = await store.tryCreateTask(reviewViewTaskInput({
      view, sourceTask, reviewTaskId, coldStart: true, dedupeNonce: "delayed-producer", generationTrigger: "regenerate",
    }));
    await store.updateReviewView(view.id, { viewTaskId: delayed.task.id, status: "GENERATING" });
    const delayedPath = path.join(hoverRoot, "diffs", `${view.id}.${delayed.task.id}.json`);
    const getReviewView = store.getReviewView.bind(store);
    let replacedAfterWrite = false;
    const reads = vi.spyOn(store, "getReviewView").mockImplementation(async (viewId) => {
      if (viewId === view.id && !replacedAfterWrite && existsSync(delayedPath)) {
        replacedAfterWrite = true;
        await store.updateReviewView(view.id, { viewTaskId: "replacement" }, { viewTaskId: delayed.task.id });
      }
      return getReviewView(viewId);
    });
    try {
      await worker.processTask(delayed.task.id);
      expect(replacedAfterWrite).toBe(true);
      expect((await getReviewView(view.id))?.viewTaskId).toBe("replacement");
      expect(existsSync(delayedPath)).toBe(false);
      const tasks = await Promise.all(enqueued.map(id => store.getTask(id)));
      expect(tasks.some(task => reviewViewHoverTaskPayloadOf(task?.payload)?.viewTaskId === delayed.task.id)).toBe(false);
    } finally {
      reads.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lets a replacement keep its index when an older queued hover stands down", async () => {
    const hover = vi.fn(async () => undefined);
    const { store, worker, generating: view, hoverTaskId, root } = await hoverSetup(hover);
    try {
      const summary = (await store.getReviewViewHoverSummary(view.id))!;
      await store.updateReviewView(view.id, { viewTaskId: "replacement-owner" });
      expect(await store.saveReviewViewHover(view.id, { status: "ready", summary }, "replacement-owner")).toBe(true);

      await worker.processTask(hoverTaskId);

      expect(await store.getTask(hoverTaskId)).toMatchObject({ status: "SUPERSEDED" });
      expect(hover).not.toHaveBeenCalled();
      expect(await store.getReviewViewHoverSummary(view.id)).toMatchObject({ status: "ready" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])("recovers a durably queued replacement without an old hover settlement callback (legacy: %s)", async (legacy) => {
    const hover = vi.fn(async () => undefined);
    const { store, worker, generating: view, hoverTaskId, reviewTaskId, root, enqueued } = await hoverSetup(hover);
    try {
      const sourceTask = (await store.getTask(view.viewTaskId!))!;
      const replacement = await store.tryCreateTask(reviewViewTaskInput({
        view, sourceTask, reviewTaskId, coldStart: true, dedupeNonce: "replace-hover", generationTrigger: "regenerate",
      }));
      await store.updateReviewView(view.id, { viewTaskId: replacement.task.id, status: "GENERATING", clearHoverIndex: true });
      await store.updateTask(hoverTaskId, { status: "RUNNING", ...(legacy
        ? { payload: { reviewViewHover: { viewId: view.id, reviewTaskId } } } : {}) });
      await worker.processTask(replacement.task.id);
      const queuedForReplacement = async () => (await Promise.all(enqueued.map(id => store.getTask(id))))
        .find(task => reviewViewHoverTaskPayloadOf(task?.payload)?.viewTaskId === replacement.task.id);
      const queued = (await queuedForReplacement())!;
      expect(queued).toMatchObject({ status: "PENDING" });
      expect(await store.getReviewView(view.id)).toMatchObject({ status: "READY" });
      await worker.processTask(queued.id);
      expect((await store.getTask(queued.id))?.status).toBe("PENDING");
      expect(hover).not.toHaveBeenCalled();
      // Simulate the former process committing terminal status and dying before cleanup.
      await store.updateTask(hoverTaskId, { status: "CANCELLED" });
      const enqueue = vi.fn(async () => undefined);
      await reconcileProcessTasks({ store, queue: { enqueue } as never });
      expect(enqueue).toHaveBeenCalledWith(queued.id, expect.anything());
      await worker.processTask(queued.id);
      expect((await store.getTask(queued.id))?.status).toBe("COMPLETED");
      expect(hover).toHaveBeenCalledOnce();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("deletes only the outgoing hover file if the replacement is cancelled before preparation", async () => {
    const hover = vi.fn(async () => undefined);
    const { store, worker, generating: view, hoverTaskId, reviewTaskId, root, hoverRoot } = await hoverSetup(hover);
    try {
      const prior = (await store.getTask(view.viewTaskId!))!;
      const replacement = await store.tryCreateTask(reviewViewTaskInput({
        view, sourceTask: prior, reviewTaskId, coldStart: true, dedupeNonce: "cancel-before-prepare", generationTrigger: "regenerate",
      }));
      await store.updateReviewView(view.id, { viewTaskId: replacement.task.id, status: "FAILED" });
      await store.updateTask(replacement.task.id, { status: "CANCELLED" });
      const oldPath = path.join(hoverRoot, "diffs", `${view.id}.${prior.id}.json`);
      const otherPath = path.join(hoverRoot, "diffs", `${view.id}.other-producer.json`);
      writeFileSync(otherPath, "{}");
      expect(existsSync(oldPath)).toBe(true);
      await worker.processTask(hoverTaskId);
      expect(await store.getTask(hoverTaskId)).toMatchObject({ status: "SUPERSEDED" });
      expect(existsSync(oldPath)).toBe(false);
      expect(existsSync(otherPath)).toBe(true);
      expect(hover).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("§16.7 a head change interrupts a running hover task: SUPERSEDED, run aborted, pending row gone", async () => {
    let aborted = false;
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const hover = vi.fn(async (_input: ReviewViewHoverInput, deps: ReviewViewHoverDeps) => {
      started();
      await new Promise<void>((resolve) => deps.signal!.addEventListener("abort", () => resolve(), { once: true }));
      aborted = true;
      return undefined;
    });
    const { store, worker, hoverTaskId, root } = await hoverSetup(hover);
    const run = worker.processTask(hoverTaskId);
    await running;

    const lifecycle = (await store.getMergeRequestLifecycle(123, 7))!;
    await store.upsertMergeRequestLifecycle({ ...lifecycle, headSha: "f".repeat(40) } as never);
    const stopped: string[] = [];
    const interrupted = await preemptStaleReviewViews(store, { projectId: 123, mergeRequestIid: 7 }, async (taskId) => {
      stopped.push(taskId);
      await (worker as unknown as { stopRunnerOf: (id: string, reason: string) => Promise<void> }).stopRunnerOf(taskId, "head moved");
    });
    await run;

    expect(interrupted).toContain(hoverTaskId);
    expect(stopped).toEqual([hoverTaskId]);
    expect(aborted).toBe(true);
    expect(await store.getTask(hoverTaskId)).toMatchObject({ status: "SUPERSEDED", errorMessage: "MR 已有新的提交，旧版本不再计算类型信息" });
    expect(await store.listPendingReviewViewHovers()).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  it.each([false, true])("§18.8.5 cancelling during snapshot leaves no pending index (old producer queued: %s)", async (oldQueued) => {
    const hover = vi.fn(async () => undefined);
    const { store, worker, hoverTaskId, generating: view, reviewTaskId, root, enqueued } = await hoverSetup(hover);
    let cancelledId = hoverTaskId;
    if (oldQueued) {
      const sourceTask = (await store.getTask(view.viewTaskId!))!;
      const replacement = await store.tryCreateTask(reviewViewTaskInput({
        view, sourceTask, reviewTaskId, coldStart: true, dedupeNonce: "cancel-replacement", generationTrigger: "regenerate",
      }));
      await store.updateReviewView(view.id, { viewTaskId: replacement.task.id, status: "GENERATING", clearHoverIndex: true });
      await worker.processTask(replacement.task.id);
      const target = (await Promise.all(enqueued.map(id => store.getTask(id))))
        .find(task => reviewViewHoverTaskPayloadOf(task?.payload)?.viewTaskId === replacement.task.id);
      expect(target).toMatchObject({ status: "PENDING" });
      cancelledId = target!.id;
    }
    const claim = store.claimProcessTask.bind(store);
    vi.spyOn(store, "claimProcessTask").mockImplementation(async (input) => {
      const claimed = await claim(input);
      // The console cancels it right after the claim, before the snapshot is ready.
      await store.updateTaskIfStatus(input.taskId, "RUNNING", { status: "CANCELLED", completedAt: new Date().toISOString() });
      return claimed;
    });

    await worker.processTask(cancelledId);

    expect(hover).not.toHaveBeenCalled();
    expect((await store.getTask(cancelledId))?.status).toBe("CANCELLED");
    if (oldQueued) expect((await store.getTask(hoverTaskId))?.status).toBe("PENDING");
    expect(await store.listPendingReviewViewHovers()).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  it("§18.8.5 after a restart, a RUNNING hover task with a lapsed claim is re-claimed and run again", async () => {
    const hover = vi.fn(async () => undefined);
    const { store, worker, hoverTaskId, root } = await hoverSetup(hover);
    // The process that ran it died: RUNNING, someone else's claim, long expired.
    await store.updateTask(hoverTaskId, { status: "RUNNING", runOwner: "dead-process", runClaimUntil: new Date(Date.now() - 60_000).toISOString() });
    const requeued: string[] = [];
    await reconcileProcessTasks({ store, queue: { enqueue: async (taskId: string) => void requeued.push(taskId) } as never });
    expect(requeued).toContain(hoverTaskId);

    await worker.processTask(hoverTaskId);

    expect(hover).toHaveBeenCalledTimes(1);
    expect((await store.getTask(hoverTaskId))?.status).toBe("COMPLETED");
    const logs = (await store.getLogs(hoverTaskId)).map((log) => log.message).join("\n");
    expect(logs).toContain("again, after a restart");
    rmSync(root, { recursive: true, force: true });
  });

  it("reclaims a pending hover task after initial dispatch fails, retaining its temporary diff", async () => {
    const hover = vi.fn(async () => undefined);
    const { store, worker, generating, hoverTaskId, root, hoverRoot } = await hoverSetup(hover, true);
    const handoff = path.join(hoverRoot, "diffs", `${generating.id}.${generating.viewTaskId}.json`);
    try {
      expect(await store.getTask(hoverTaskId)).toMatchObject({ status: "PENDING" });
      expect(existsSync(handoff)).toBe(true);
      await store.updateReviewView(generating.id, { diff: null });
      const enqueue = vi.fn(async () => undefined);
      await reconcileProcessTasks({ store, queue: { enqueue } as never });
      expect(enqueue).toHaveBeenCalledWith(hoverTaskId, expect.anything());

      await worker.processTask(hoverTaskId);
      expect(hover).toHaveBeenCalledOnce();
      expect(await store.getTask(hoverTaskId)).toMatchObject({ status: "COMPLETED" });
      expect(existsSync(handoff)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("startup recovers a bound pending hover even while a historical unbound task still exists", async () => {
    const hover = vi.fn(async () => undefined);
    const { store, worker, generating: view, hoverTaskId, reviewTaskId, root } = await hoverSetup(hover);
    try {
      await store.updateTask(hoverTaskId, { payload: { reviewViewHover: { viewId: view.id, reviewTaskId } } });
      const enqueued: string[] = [];
      const tasks = taskEnqueuePort({ store, enqueue: async id => { enqueued.push(id); } });
      const currentConfig = { ...config(), reviewViewHover: defaultReviewViewHoverConfig(root) };
      const recovered = await recoverOrphanedReviewViewHovers({
        store, hasCommit: async () => true,
        hasActiveTask: current => hasActiveReviewViewHoverTask(store, current),
        resume: current => resumeReviewViewHover({ store, config: currentConfig }, { tasks }, current),
      });
      expect(recovered).toEqual({ deleted: 0, resumed: 1, interrupted: 0 });
      expect(enqueued).toHaveLength(1);
      expect(await store.getTask(enqueued[0]!)).toMatchObject({ status: "PENDING",
        payload: { reviewViewHover: { viewId: view.id, viewTaskId: view.viewTaskId } } });
      await worker.processTask(hoverTaskId);
      expect(await store.getTask(hoverTaskId)).toMatchObject({ status: "SUPERSEDED" });
      expect(await store.getReviewViewHoverSummary(view.id)).toMatchObject({ status: "pending" });
      expect(hover).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("§18.8.5 one hover task per view: a second request finds the active one, and the startup recovery leaves it to the reclaim", async () => {
    const hover = vi.fn(async () => undefined);
    const { store, generating, hoverTaskId, root } = await hoverSetup(hover);
    const view = (await store.getReviewView(generating.id))!;
    const source = (await store.getTask(generating.viewTaskId!))!;

    const again = await ensureReviewViewHoverTask({ store, tasks: taskEnqueuePort({ store }), view, diff: view.diff!, sourceTask: source, nonce: "regenerate-2" });
    expect(again).toMatchObject({ created: false, task: { id: hoverTaskId } });

    const resume = vi.fn(async () => true);
    const recovered = await recoverOrphanedReviewViewHovers({
      store,
      resume,
      hasActiveTask: (pendingView) => hasActiveReviewViewHoverTask(store, pendingView),
    });
    expect(resume).not.toHaveBeenCalled();
    expect(recovered).toEqual({ deleted: 0, resumed: 0, interrupted: 0 });
    expect(await store.listPendingReviewViewHovers()).toEqual([generating.id]);
    rmSync(root, { recursive: true, force: true });
  });

  it("does not queue hover from an earlier diff before the replacement prepares its own", async () => {
    const hover = vi.fn(async () => undefined);
    const { store, worker, generating, hoverTaskId, reviewTaskId, root, enqueued } = await hoverSetup(hover);
    try {
      const outgoing = (await store.getTask(hoverTaskId))!;
      const outgoingPayload = reviewViewHoverTaskPayloadOf(outgoing.payload)!;
      await store.updateTask(hoverTaskId, { payload: { reviewViewHover: { ...outgoingPayload, handoff: "postgres" } } });
      const view = (await store.getReviewView(generating.id))!;
      const source = (await store.getTask(generating.viewTaskId!))!;
      const replacement = await store.tryCreateTask(reviewViewTaskInput({
        view, sourceTask: source, reviewTaskId, coldStart: true, dedupeNonce: "replacement", generationTrigger: "regenerate",
      }));
      await store.updateReviewView(view.id, { viewTaskId: replacement.task.id, status: "GENERATING" });

      await worker.processTask(hoverTaskId);

      expect(await store.getTask(hoverTaskId)).toMatchObject({ status: "SUPERSEDED" });
      expect(hover).not.toHaveBeenCalled();
      const queuedForReplacement = async () => (await Promise.all(enqueued.map((id) => store.getTask(id))))
        .find((task) => reviewViewHoverTaskPayloadOf(task?.payload)?.viewTaskId === replacement.task.id);
      expect(await queuedForReplacement()).toBeUndefined();

      await worker.processTask(replacement.task.id);

      expect(await queuedForReplacement()).toMatchObject({ status: "PENDING" });
      expect(await store.listPendingReviewViewHovers()).toEqual([view.id]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["assigned", "manual after push"])("§18.8.5 runs one Docker dependency pre-warm per head without extracting (%s)", async review => {
    const root = mkdtempSync(path.join(tmpdir(), "review-view-hover-root-"));
    const warm = vi.fn(async (input: { diff: { files: Array<{ newPath: string | null }> }; workspacePath: string }) => {
      expect(existsSync(input.workspacePath)).toBe(true);
      return { targets: input.diff.files.length };
    });
    const hover = vi.fn(async () => undefined);
    const { store, worker, reviewTaskId: assigned, enqueued, head, base } = await setup(0, { reviewViewHover: defaultReviewViewHoverConfig(root) }, {
      reviewViewHover: hover,
      reviewViewHoverPrewarm: warm as never,
    });
    let reviewTaskId = assigned;
    if (review === "manual after push") {
      const { project, mergeRequest, agent } = (await store.getTask(assigned))!;
      await store.cancelMergeRequestReviewTask({ taskId: assigned, completedAt: new Date().toISOString() });
      await store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest!.iid,
        generation: 1, status: "OPEN", headSha: base, lastReviewedSha: base, containerId: "", workspacePath: "" });
      reviewTaskId = (await store.createTask({ trigger: "SLASH_REVIEW", project, mergeRequest, agent,
        command: { kind: "review", scope: "diff" }, headSha: head, generation: 1, payload: {} })).id;
    }
    await worker.processTask(reviewTaskId);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect((await store.getMergeRequestLifecycle(123, 7))?.headSha).toBe(head);
    const tasks = await Promise.all(enqueued.map((id) => store.getTask(id)));
    const prewarms = tasks.filter((task) => task && reviewViewHoverPrewarmOf(task.payload));
    expect(prewarms).toHaveLength(1);
    const prewarmTask = prewarms[0]!;
    expect(prewarmTask).toMatchObject({ trigger: "MR_REVIEW_VIEW_HOVER", status: "PENDING", headSha: head });
    expect(reviewViewHoverPrewarmOf(prewarmTask.payload)).toEqual({ reviewTaskId, baseSha: base, startSha: base });
    expect(reviewViewOwnerTaskId(prewarmTask)).toBe(reviewTaskId);
    // Once per head: a second review start on the same head queues nothing more.
    expect(await createReviewViewHoverPrewarmTask({ tasks: taskEnqueuePort({ store }), review: (await store.getTask(reviewTaskId))!, baseSha: base, startSha: base })).toBeUndefined();

    await worker.processTask(prewarmTask.id);

    expect(warm).toHaveBeenCalledTimes(1);
    expect(warm.mock.calls[0]![0].diff.files.map((file) => file.newPath)).toEqual(["index.go"]);
    expect(hover).not.toHaveBeenCalled();
    expect(await store.getTask(prewarmTask.id)).toMatchObject({ status: "COMPLETED" });
    const logs = (await store.getLogs(prewarmTask.id)).map((log) => log.message).join("\n");
    expect(logs).toContain("依赖预热完成（1 个文件的依赖）");
    rmSync(root, { recursive: true, force: true });
  });

  it("§18.8.5 a /review queued without a head still queues a pre-warm, once prepare has checked the head out", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "review-view-hover-root-"));
    const { store, worker, enqueued, head } = await setup(0, { reviewViewHover: defaultReviewViewHoverConfig(root) }, { reviewViewHoverPrewarm: (async () => ({ targets: 1 })) as never });
    const slash = await store.createTask({
      trigger: "SLASH_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" },
      mergeRequest: { iid: 7, title: "Retry index writes", sourceBranch: "feature", targetBranch: "main", webUrl: "https://gitlab.example/group/project/-/merge_requests/7" },
      agent: "codex",
      payload: { object_kind: "note" },
      command: { kind: "review", scope: "full" },
    } as never);
    expect(slash.headSha).toBeUndefined();

    await worker.processTask(slash.id);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const prewarms = (await Promise.all(enqueued.map((id) => store.getTask(id)))).filter((task) => task && reviewViewHoverPrewarmOf(task.payload));
    expect(prewarms).toHaveLength(1);
    expect(prewarms[0]).toMatchObject({ headSha: head });
    expect(reviewViewHoverPrewarmOf(prewarms[0]!.payload)?.reviewTaskId).toBe(slash.id);
    rmSync(root, { recursive: true, force: true });
  });

  it("§16.7 a head change supersedes a pre-warm before it runs", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "review-view-hover-root-"));
    const warm = vi.fn(async () => ({ targets: 1 }));
    const { store, worker, reviewTaskId, enqueued } = await setup(0, { reviewViewHover: defaultReviewViewHoverConfig(root) }, { reviewViewHoverPrewarm: warm as never });
    await worker.processTask(reviewTaskId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const prewarmId = (await Promise.all(enqueued.map((id) => store.getTask(id)))).find((task) => task && reviewViewHoverPrewarmOf(task.payload))!.id;

    const lifecycle = (await store.getMergeRequestLifecycle(123, 7))!;
    await store.upsertMergeRequestLifecycle({ ...lifecycle, headSha: "f".repeat(40) } as never);
    const interrupted = await preemptStaleReviewViews(store, { projectId: 123, mergeRequestIid: 7 }, async () => undefined);
    expect(interrupted).toContain(prewarmId);
    await worker.processTask(prewarmId);
    expect(warm).not.toHaveBeenCalled();
    expect(await store.getTask(prewarmId)).toMatchObject({ status: "SUPERSEDED", errorMessage: "MR 已有新的提交，旧版本不再预热依赖" });
    rmSync(root, { recursive: true, force: true });
  });

  it("does not compute hover types when the deployment has no hover config", async () => {
    const hover = vi.fn(async () => undefined);
    const { store, worker, reviewTaskId } = await setup(0, {}, { reviewViewHover: hover });
    await worker.processTask(reviewTaskId);
    await worker.processTask((await store.getLatestReviewView(123, 7))!.viewTaskId!);
    expect(hover).not.toHaveBeenCalled();
  });

  it("applies the project's merged ignore rules (§18.2): a matching file is generated and the agent never sees it", async () => {
    const { store, worker, reviewTaskId, prompts } = await setup();
    await store.updateGroupSettings("group", { reviewViewIgnoreRules: [{ match: { kind: "glob", pattern: "*.go" }, action: "ignore", note: "生成代码" }] });
    await worker.processTask(reviewTaskId);
    const generating = (await store.getLatestReviewView(123, 7))!;
    const promptsBefore = prompts.length;

    await worker.processTask(generating.viewTaskId!);

    const view = (await store.getReviewView(generating.id))!;
    expect(view.diff?.files[0]).toMatchObject({ generated: true, ignoredBy: { rule: "glob:*.go", source: { layer: "group", groupPath: "group" } } });
    // The only file is ignored: a generated-only view, no agent run.
    expect(prompts).toHaveLength(promptsBefore);
    expect(view.status).toBe("READY");
    expect(view.view?.units.map((unit) => [unit.title, unit.tier])).toEqual([["生成文件", "static"]]);
    const logs = (await store.getLogs(generating.viewTaskId!)).map((log) => log.message).join("\n");
    expect(logs).toContain("ignore rules left 1 file to the generated files");
  });

  it("1.2 M8d-3: a generated-only view goes through the handler's skipAgent path: no runner, the task COMPLETED, the view READY", async () => {
    const { store, worker, reviewTaskId, prompts, reportSuccess, reportFailure } = await setup();
    await store.updateProjectSettings(123, { reviewViewIgnoreRules: [{ match: { kind: "glob", pattern: "*.go" }, action: "ignore", note: "生成代码" }] });
    await worker.processTask(reviewTaskId);
    const generating = (await store.getLatestReviewView(123, 7))!;
    const promptsBefore = prompts.length;
    reportSuccess.mockClear();

    await worker.processTask(generating.viewTaskId!);

    // The handler's prepare said skipAgent; its complete wrote the task's end state.
    expect(prompts).toHaveLength(promptsBefore);
    const viewTask = (await store.getTask(generating.viewTaskId!))!;
    expect(viewTask).toMatchObject({ status: "COMPLETED", trigger: "MR_REVIEW_VIEW" });
    expect(viewTask.errorMessage).toBeUndefined();
    expect(viewTask.reportStatus).toBeUndefined();
    expect(reportSuccess).not.toHaveBeenCalled();
    expect(reportFailure).not.toHaveBeenCalled();
    const view = (await store.getReviewView(generating.id))!;
    expect(view).toMatchObject({ status: "READY", viewTaskId: generating.viewTaskId });
    expect(view.diff?.files.map((file) => [file.newPath, file.generated])).toEqual([["index.go", true]]);
    expect(view.view?.units.map((unit) => [unit.title, unit.tier])).toEqual([["生成文件", "static"]]);
    const logs = (await store.getLogs(generating.viewTaskId!)).map((log) => log.message);
    expect(logs).toContain(`Review view ${generating.id}: all 1 hunks are in generated files; finishing without an agent run`);
    expect(logs.some((line) => line.startsWith(`Review view ${generating.id} is now READY`))).toBe(true);
    expect(logs.at(-1)).toBe("Task completed");
  });

  it("§19.2 publishes the diff before the agent runs, so the file view opens without units", async () => {
    let seen: { status?: string; files?: string[]; units?: number } | undefined;
    const env = await setup(0, {}, {
      onViewRun: async () => {
        const row = await env.store.getLatestReviewView(123, 7);
        seen = { status: row?.status, files: row?.diff?.files.map((file) => file.newPath ?? ""), units: row?.view?.units.length ?? 0 };
      },
    });
    await env.worker.processTask(env.reviewTaskId);
    const generating = (await env.store.getLatestReviewView(123, 7))!;
    expect(generating.diff).toBeUndefined();

    await env.worker.processTask(generating.viewTaskId!);

    expect(seen).toEqual({ status: "GENERATING", files: ["index.go"], units: 0 });
    expect((await env.store.getReviewView(generating.id))?.status).toBe("READY");
    expect((await env.store.getLogs(generating.viewTaskId!)).some((log) => log.message.includes("diff published"))).toBe(true);
  });

  it("§19.3.2 lists the MR's commits with the diff and precomputes each commit's diff", async () => {
    const { store, worker, reviewTaskId, base, head } = await setup();
    await worker.processTask(reviewTaskId);
    const generating = (await store.getLatestReviewView(123, 7))!;
    await worker.processTask(generating.viewTaskId!);
    const view = (await store.getReviewView(generating.id))!;
    expect(view.diff?.commits?.map((commit) => [commit.sha, commit.parentSha, commit.title])).toEqual([[head, base, "head"]]);
    const stored = (await store.getReviewViewDiff(view.id, reviewViewDiffKey(base, head)))!;
    expect(stored.status).toBe("READY");
    expect(stored.diff?.files.map((file) => [file.newPath, file.newSameAsHead, file.oldSameAsBase])).toEqual([["index.go", true, true]]);
    // The one commit is the whole MR: every changed line maps onto the full diff.
    expect(Object.values(stored.map!).flat().every((entry) => entry !== null)).toBe(true);
  });

  it("serves the exact old and new lines through the signed-in on-demand comparison", async () => {
    const { store, worker, reviewTaskId, workspace, head, prompts } = await setup(0, {}, { withPreviousRevision: true });
    const previousHead = execFileSync("git", ["rev-parse", "HEAD^"], { cwd: workspace, encoding: "utf8" }).trim();
    await worker.processTask(reviewTaskId);
    const generating = (await store.getLatestReviewView(123, 7))!;
    await worker.processTask(generating.viewTaskId!);
    const view = (await store.getReviewView(generating.id))!;
    const key = reviewViewDiffKey(previousHead, head);
    await store.deleteReviewViewDiff(view.id, key);
    const promptsBefore = prompts.length;
    const app = Fastify();
    app.addHook("preHandler", async request => {
      setOauthUser(request, { id: 42, username: "reader", scopes: ["read_api"],
        accessToken: "synthetic", accessTokenExpiresAt: "2099-01-01T00:00:00.000Z" });
    });
    const comparisonTasks: string[] = [];
    registerReviewViewRoutes(app, {
      store,
      tasks: taskEnqueuePort({ store }),
      config: config(),
      hasProjectAccess: async (_request, projectId, minimum) => projectId === 123 && minimum <= 20,
      enqueueTask: async id => { comparisonTasks.push(id); },
    });
    try {
      const endpoint = `/api/review-views/${view.id}/diffs`;
      const query = `?from=${previousHead}&to=${head}`;
      expect((await app.inject(endpoint + query)).statusCode).toBe(202);
      expect(comparisonTasks).toHaveLength(1);
      const comparisonTaskId = comparisonTasks[0]!;
      const queued = await store.getTask(comparisonTaskId);
      expect(reviewViewDiffTaskPayloadOf(queued?.payload)).toMatchObject({
        viewId: view.id, reviewTaskId, fromSha: previousHead, toSha: head,
      });
      await worker.processTask(comparisonTaskId);
      expect((await store.getTask(comparisonTaskId))?.status).toBe("COMPLETED");
      const comparison = await app.inject(endpoint + query);
      expect(comparison.statusCode).toBe(200);
      const body = comparison.json();
      expect(body).toMatchObject({ status: "READY", fromSha: previousHead, toSha: head });
      expect(body.diff.files).toHaveLength(1);
      const [file] = body.diff.files;
      expect(file).toMatchObject({ oldPath: "index.go", newPath: "index.go" });
      const details = await app.inject(`${endpoint}/files/${file.fileId}${query}`);
      expect(details.statusCode).toBe(200);
      expect(details.json().hunks[0].lines).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "del", oldLine: 4, text: "\treturn retry(2)" }),
        expect.objectContaining({ kind: "add", newLine: 4, text: "\treturn retry(3)" }),
      ]));
      const unrelated = await app.inject(`${endpoint}?from=${"f".repeat(40)}&to=${head}`);
      expect(unrelated.statusCode).toBe(400);
      expect(comparisonTasks).toHaveLength(1);
      expect(prompts).toHaveLength(promptsBefore);
    } finally {
      await app.close();
    }
  });

  it("§19.3.2 computes a comparison of a merged MR's view too: it only reads the view's commits (!251 review)", async () => {
    const { store, worker, reviewTaskId, base, head } = await setup();
    await worker.processTask(reviewTaskId);
    const generating = (await store.getLatestReviewView(123, 7))!;
    await worker.processTask(generating.viewTaskId!);
    const view = (await store.getReviewView(generating.id))!;
    const key = reviewViewDiffKey(base, head);
    await store.deleteReviewViewDiff(view.id, key);
    await store.closeMergeRequestLifecycle(123, 7);
    const ensured = (await ensureReviewViewDiffTask({ store, tasks: taskEnqueuePort({ store }), view, fromSha: base, toSha: head, key }))!;
    await worker.processTask(ensured.task!.id);
    expect((await store.getTask(ensured.task!.id))?.status).toBe("COMPLETED");
    expect((await store.getReviewViewDiff(view.id, key))?.status).toBe("READY");
  });

  it("marks the view FAILED, not the review, when the view run fails, and reports nothing", async () => {
    const { store, worker, notes, reviewTaskId, reportFailure } = await setup(1);
    await worker.processTask(reviewTaskId);
    const generating = (await store.getLatestReviewView(123, 7))!;
    const notesBefore = notes.length;

    await worker.processTask(generating.viewTaskId!);

    expect((await store.getTask(generating.viewTaskId!))?.status).toBe("FAILED");
    const view = await store.getReviewView(generating.id);
    expect(view?.status).toBe("FAILED");
    expect(view?.statusReason).toContain("Runner exited with code 1");
    // §19.2: the diff published at prepare stays, so the file view still opens.
    expect(view?.diff?.files.map((file) => file.newPath)).toEqual(["index.go"]);
    expect(reportFailure).not.toHaveBeenCalled();
    expect(notes).toHaveLength(notesBefore);
    expect((await store.getTask(reviewTaskId))?.status).toBe("COMPLETED");
  });

  it("lets a manual re-review on the same head run beside the queued view, which keeps its row (§16.7.1)", async () => {
    const { store, worker, notes, enqueued, reviewTaskId, head } = await setup();
    await worker.processTask(reviewTaskId);
    const first = (await store.getLatestReviewView(123, 7))!;
    const rerun = await store.createTask({
      trigger: "SLASH_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" },
      mergeRequest: { iid: 7, title: "Retry index writes", sourceBranch: "feature", targetBranch: "main", webUrl: "https://gitlab.example/group/project/-/merge_requests/7" },
      agent: "codex",
      command: { kind: "review", scope: "diff" } as never,
      payload: { object_kind: "note" },
      headSha: head,
      generation: 1,
      rerunReason: "manual_review_rerun",
    });

    await worker.processTask(rerun.id);

    expect((await store.getTask(rerun.id))?.reportStatus).toBe("REPORTED");
    // Same row (one per head), same link; the queued view task is untouched and no second one is queued.
    expect(notes.at(-1)).toContain(`- 审查视图: https://agent.example/reviews/${first.id}`);
    expect((await store.getTask(first.viewTaskId!))?.status).toBe("PENDING");
    const after = (await store.getReviewView(first.id))!;
    expect(after).toMatchObject({ status: "GENERATING", reviewTaskId: reviewTaskId, viewTaskId: first.viewTaskId });
    expect(enqueued).toEqual([first.viewTaskId]);

    await worker.processTask(first.viewTaskId!);
    expect((await store.getReviewView(first.id))?.status).toBe("READY");
  });

  it("does not generate a view for a project left at the system default_off (§14.8), and the note has no link", async () => {
    const { store, worker, notes, enqueued, reviewTaskId } = await setup(0, {}, { projectOptedIn: false });

    await worker.processTask(reviewTaskId);

    expect((await store.getTask(reviewTaskId))?.reportStatus).toBe("REPORTED");
    expect(await store.getLatestReviewView(123, 7)).toBeUndefined();
    expect(notes.at(-1)).toContain("- 完整任务记录:");
    expect(notes.at(-1)).not.toContain("- 审查视图:");
    expect(enqueued).toEqual([]);
    expect((await store.getLogs(reviewTaskId)).map((log) => log.message).join("\n"))
      .toContain("Review view not generated: review view off by default in the system settings and not turned on for this project or its groups");
  });

  it("does not generate a view when the operator forced the project off, and the note has no link", async () => {
    const { store, worker, notes, enqueued, reviewTaskId } = await setup(0, {
      reviewView: { ...IMMEDIATE_VIEW, disabledProjects: ["group/project"] },
    });

    await worker.processTask(reviewTaskId);

    expect((await store.getTask(reviewTaskId))?.reportStatus).toBe("REPORTED");
    expect(await store.getLatestReviewView(123, 7)).toBeUndefined();
    expect(notes.at(-1)).not.toContain("- 审查视图:");
    expect(enqueued).toEqual([]);
  });

  it("still generates a view for a diff larger than one organizing batch (§13.1: nothing is SKIPPED)", async () => {
    const { store, worker, notes, enqueued, reviewTaskId } = await setup(0, {
      reviewView: { ...IMMEDIATE_VIEW, batchMaxChangedLines: 1, batchMaxFiles: 1 },
    });

    await worker.processTask(reviewTaskId);

    const view = await store.getLatestReviewView(123, 7);
    expect(view?.status).toBe("GENERATING");
    expect(notes.at(-1)).toContain(`- 审查视图: https://agent.example/reviews/${view!.id}`);
    expect(enqueued).toEqual([view!.viewTaskId]);
  });

  it("finishes an MR that only touches generated files without running the agent (§13.1)", async () => {
    const { store, worker, reviewTaskId, prompts, workspace } = await setup(0, {
      reviewView: { ...IMMEDIATE_VIEW, generatedGlobs: ["index.go"] },
    });
    await worker.processTask(reviewTaskId);
    const generating = (await store.getLatestReviewView(123, 7))!;
    const promptsBefore = prompts.length;

    await worker.processTask(generating.viewTaskId!);

    expect(prompts).toHaveLength(promptsBefore);
    expect((await store.getTask(generating.viewTaskId!))?.status).toBe("COMPLETED");
    const view = await store.getReviewView(generating.id);
    expect(view?.status).toBe("READY");
    expect(view?.view?.units).toEqual([
      expect.objectContaining({ unitId: "u1", title: "生成文件", tier: "static", synthetic: true, hunkIds: ["f1.h1"], groupId: "g1" }),
    ]);
    expect(view?.view?.groups).toEqual([expect.objectContaining({ groupId: "g1", unitIds: ["u1"], hunkCount: 1, status: "ok" })]);
    expect(view?.stats).toMatchObject({ units: 1, hunks: 1, tokens: 0 });
    // No agent inputs were written for a run that never happened.
    expect(existsSync(path.join(workspace, ".ci-agent/review-view/diff-manifest.json"))).toBe(false);
  });

});
