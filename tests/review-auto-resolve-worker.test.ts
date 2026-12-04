import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_REVIEW_VIEW_CONFIG, type AppConfig } from "../apps/server/src/config.ts";
import { GitLabReporter } from "../apps/server/src/reporter.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { Worker, type WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";
import { enforceConfig, enforceWorkerDeps, seedSystemCredentials } from "./helpers/enforce-fixture.ts";

/**
 * Auto-resolve through the real Worker: a re-review on a new head is handed
 * the bot's open review threads, and after the writeback the ones the agent
 * verified are replied to and resolved; the switch gates all of it.
 */

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const BOT = "labmate";
const PROJECT = { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" };
const MERGE_REQUEST = { iid: 7, title: "Fix writes", sourceBranch: "feature", targetBranch: "main", webUrl: "https://gitlab.example/group/project/-/merge_requests/7" };

// Enforce, the only credential mode left after consolidation (enforce-fixture.ts).
function config(): AppConfig {
  return enforceConfig<AppConfig>({
    port: 8787,
    publicBaseUrl: "https://agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: BOT,
    agentGitUserName: "bot",
    agentGitUserEmail: "bot@example.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG },
  });
}

const reviewNote = (id: number, title: string) => ({
  id,
  body: `<!-- ci-agent:comment-kind=review trigger=MR_ASSIGNED_REVIEW -->\n\n**${title}**\n\nbody\n\n[完整任务记录](https://agent.example/tasks/old)`,
  author: { username: BOT },
  resolvable: true,
  resolved: false,
  position: { new_path: "index.go", new_line: 30 },
});

function agentMessage(text: string): string {
  return `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } })}\n`;
}

async function setup() {
  dir = mkdtempSync(path.join(tmpdir(), "review-auto-resolve-worker-"));
  const store = new InMemoryStore();
  await seedSystemCredentials(store);
  const discussions = [
    { id: "fixed", notes: [reviewNote(11, "重试次数写死")] },
    { id: "declined", notes: [reviewNote(21, "缺少日志"), { id: 22, body: "这个不改，日志在上层打", author: { username: "alice" }, resolvable: true, resolved: false }] },
    { id: "done", notes: [{ ...reviewNote(31, "已处理"), resolved: true }] },
  ];
  const gitlab = {
    createMergeRequestNote: vi.fn(async () => ({ id: 501 })),
    createIssueNote: vi.fn(async () => undefined),
    updateMergeRequestNote: vi.fn(async () => undefined),
    createMergeRequestDiscussion: vi.fn(async () => ({ id: "new", notes: [{ id: 901 }] })),
    createMergeRequestDiscussionNote: vi.fn(async () => ({ id: 902 })),
    resolveMergeRequestDiscussion: vi.fn(async () => undefined),
    listAllMergeRequestDiscussions: vi.fn(async () => discussions),
    getMergeRequest: vi.fn(async () => ({
      title: MERGE_REQUEST.title,
      description: "",
      source_branch: "feature",
      target_branch: "main",
      diff_refs: { base_sha: "base", start_sha: "base", head_sha: "head2" },
    })),
    createDraftMergeRequest: vi.fn(async () => { throw new Error("unexpected"); }),
  };
  const reporter = new GitLabReporter(gitlab as never, "https://agent.example");
  const prompts: string[] = [];
  const answer = JSON.stringify({
    changeSummary: "改为可配置重试",
    comments: [],
    // The agent lists the declined one too; the server still only resolves candidates it was handed.
    resolvedDiscussions: [
      { discussionId: "fixed", evidence: "index.go:30 已改为读取配置 retryTimes" },
      { discussionId: "unknown", evidence: "x" },
    ],
  });
  const runner = {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
    checkAuth: vi.fn(async () => 0),
    executePromptInContainer: vi.fn(async (options: { prompt: string }, events: RunnerEvents) => {
      prompts.push(options.prompt);
      events.onStdout?.(agentMessage(answer));
      return 0;
    }),
  } as unknown as DockerAgentRunner;
  const deps: WorkerPreparationDependencies = {
    workspaceProvider: {
      prepareMergeRequest: vi.fn(async () => ({ workspacePath: dir!, headSha: "head2" })),
      prepareIssue: vi.fn(async () => { throw new Error("unexpected"); }),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    },
    gitlabClient: gitlab as never,
    enqueueTask: async () => undefined,
    ...enforceWorkerDeps(store, config()),
  };
  const worker = new Worker(store, config(), runner, reporter, deps);
  const review = async (trigger: "MR_ASSIGNED_REVIEW" | "MR_UPDATED_REVIEW") => {
    const reservation = await store.reserveMergeRequestReviewTask({
      trigger, project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: { object_kind: "merge_request" }, headSha: "head2",
    });
    const taskId = reservation.enqueueTaskId ?? reservation.task!.id;
    await worker.processTask(taskId);
    const task = (await store.getTask(taskId))!;
    expect(task.status).toBe("COMPLETED");
    return task;
  };
  return { store, gitlab, prompts, review };
}

describe("review auto-resolve through the worker", () => {
  it("hands the open bot threads to the re-review and resolves the verified one", async () => {
    const { store, gitlab, prompts, review } = await setup();
    await store.updateProjectSettings(PROJECT.id, { reviewAutoResolveMode: "on" });

    const task = await review("MR_UPDATED_REVIEW");

    const prompt = prompts.at(-1)!;
    expect(prompt).toContain("Open review threads");
    expect(prompt).toContain("discussionId fixed (index.go:30)");
    expect(prompt).toContain("reply by alice: 这个不改，日志在上层打");
    expect(prompt).not.toContain("discussionId done");
    expect(task.payload).toMatchObject({
      reviewAutoResolve: { headSha: "head2", candidates: [{ discussionId: "fixed", noteIds: ["11"] }, { discussionId: "declined", noteIds: ["21", "22"] }] },
    });

    expect(gitlab.resolveMergeRequestDiscussion).toHaveBeenCalledTimes(1);
    expect(gitlab.resolveMergeRequestDiscussion).toHaveBeenCalledWith(PROJECT.id, MERGE_REQUEST.iid, "fixed", true);
    const reply = gitlab.createMergeRequestDiscussionNote.mock.calls.find((call) => (call as unknown as [{ discussionId: string }])[0].discussionId === "fixed");
    expect((reply as unknown as [{ body: string }])[0].body).toContain("index.go:30 已改为读取配置 retryTimes");
    const logs = (await store.getLogs(task.id)).map((log) => log.message);
    expect(logs.some((message) => message.includes("已 resolve 1 条") && message.includes("不是本次重审交给 agent 的讨论"))).toBe(true);
  });

  it("does nothing while the switch is off (the default)", async () => {
    const { gitlab, prompts, review } = await setup();
    await review("MR_UPDATED_REVIEW");
    expect(prompts.at(-1)).not.toContain("Open review threads");
    expect(gitlab.listAllMergeRequestDiscussions).not.toHaveBeenCalled();
    expect(gitlab.resolveMergeRequestDiscussion).not.toHaveBeenCalled();
  });

  it("is only for a re-review on a new commit, not the first review", async () => {
    const { store, gitlab, prompts, review } = await setup();
    await store.updateProjectSettings(PROJECT.id, { reviewAutoResolveMode: "on" });
    await review("MR_ASSIGNED_REVIEW");
    expect(prompts.at(-1)).not.toContain("Open review threads");
    expect(gitlab.resolveMergeRequestDiscussion).not.toHaveBeenCalled();
  });
});
