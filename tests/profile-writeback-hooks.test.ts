// consolidation-plan-2026-11「1.2 的 MR 拆分」P3-1: the project profile's output filter and upstream impact line move from
// worker direct calls into the profile's beforeWriteback (modules/project-profile/writeback-hooks.ts), and the dispatcher
// gathers the indexes to drop and the summary lines. Pins: the same indexes / lines / link as the worker gave before,
// the cached decision reused, and every finding published when the filter is off or fails. P3-2 adds the afterWriteback
// that counts the cited rules (was the worker's recordProfileCitations).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_REVIEW_VIEW_CONFIG, type AppConfig } from "../apps/server/src/config.ts";
import { moduleReviewLifecycleHooks } from "../apps/server/src/modules/index.ts";
import { upstreamImpactSummaryLine } from "../apps/server/src/modules/project-profile/export-risk.ts";
import type { ProfileOutputFilterService } from "../apps/server/src/modules/project-profile/output-filter.ts";
import { profileFilterSummaryLine, profileWritebackHooks } from "../apps/server/src/modules/project-profile/writeback-hooks.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import type { ReviewBeforeWritebackEvent, ReviewLifecycleHooks } from "../apps/server/src/ports/review-lifecycle.ts";
import { GitLabReporter } from "../apps/server/src/reporter.ts";
import { reviewHooksBeforeWriteback } from "../apps/server/src/review-lifecycle-dispatch.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";
import { PROFILE_OUTPUT_FILTER_RESULT_KEY, type ProfileOutputFilterResult, type Task } from "../packages/shared/src/index.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import { enforceConfig, enforceWorkerDeps, seedSystemCredentials } from "./helpers/enforce-fixture.ts";

const ports = {} as ModulePorts;
const PUBLIC = "https://agent.example";
const HEAD = "h".repeat(40);
const comments = [
  { title: "建议补一条日志", body: "catch 之后补日志", category: "correctness", severity: "low", location: { path: "src/a.ts", line: 40 } },
  { title: "导出失败没有提示", body: "loading 不会结束", category: "correctness", severity: "medium", location: { path: "src/a.ts", line: 43 } },
];

function filterResult(indexes: number[]): ProfileOutputFilterResult {
  return {
    at: "2026-11-26T00:00:00.000Z",
    checked: 2,
    filteredFindings: indexes.map((index) => ({
      index, title: comments[index]!.title, body: comments[index]!.body, similarity: 0.95,
      sample: { id: "s1", text: "否决过的意见", kind: "rejected" },
    })) as never,
  };
}

function fakeFilter(impl: () => Promise<{ result: ProfileOutputFilterResult; indexes: number[] } | undefined>) {
  return { filterReview: vi.fn(impl) } as unknown as ProfileOutputFilterService & { filterReview: ReturnType<typeof vi.fn> };
}

async function reviewTask(store: InMemoryStore, trigger: Task["trigger"] = "MR_ASSIGNED_REVIEW"): Promise<Task> {
  return store.createTask({
    trigger,
    project: { id: 7, pathWithNamespace: "fe/app" },
    mergeRequest: { iid: 482, title: "feat", sourceBranch: "f", targetBranch: "main" },
    agent: "codex",
    payload: { object_kind: "merge_request" },
    headSha: HEAD,
  });
}

function eventOf(task: Task, extra: Partial<ReviewBeforeWritebackEvent> = {}): ReviewBeforeWritebackEvent {
  return {
    task,
    mergeRequest: { projectId: task.project.id, iid: task.mergeRequest!.iid, headSha: HEAD },
    extraction: { parsedBlocks: 1, parseFailed: false, comments },
    ...extra,
  };
}

describe("the profile's beforeWriteback (P3-1)", () => {
  it("gives nothing when the filter is off and no change set touches downstream", async () => {
    const store = new InMemoryStore();
    const task = await reviewTask(store);
    const hooks = profileWritebackHooks({ store, config: { publicBaseUrl: PUBLIC }, outputFilter: () => undefined });
    expect(await hooks.beforeWriteback!(eventOf(task), ports)).toBeUndefined();
  });

  it("drops the filtered indexes, links the entry link (else the task console) and persists the decision for a retry", async () => {
    const store = new InMemoryStore();
    const task = await reviewTask(store);
    const filter = fakeFilter(async () => ({ result: filterResult([0]), indexes: [0] }));
    const hooks = profileWritebackHooks({ store, config: { publicBaseUrl: `${PUBLIC}/` }, outputFilter: () => filter });
    const snippet = () => "snippet";

    const linked = await hooks.beforeWriteback!(eventOf(task, { entryLink: { url: "https://view/1" }, diffSnippet: snippet }), ports);
    expect(linked).toEqual({ dropCommentIndexes: [0], summaryLines: [profileFilterSummaryLine(1, "https://view/1")] });
    expect(filter.filterReview).toHaveBeenCalledTimes(1);
    expect(filter.filterReview.mock.calls[0]![0]).toMatchObject({ comments, diffSnippet: snippet });
    expect((await store.getTask(task.id))?.payload).toMatchObject({ object_kind: "merge_request", [PROFILE_OUTPUT_FILTER_RESULT_KEY]: filterResult([0]) });

    // A report retry reuses the saved decision: no second embedding call, same indexes; no entry link → the console link.
    const retried = await hooks.beforeWriteback!(eventOf(task, { extraction: { parsedBlocks: 1, parseFailed: false, comments: [] } }), ports);
    expect(filter.filterReview).toHaveBeenCalledTimes(1);
    expect(retried).toEqual({ dropCommentIndexes: [0], summaryLines: [profileFilterSummaryLine(1, `${PUBLIC}/?task=${task.id}`)] });
  });

  it("does not ask the filter without comments, and gives nothing when it keeps everything", async () => {
    const store = new InMemoryStore();
    const task = await reviewTask(store);
    const filter = fakeFilter(async () => ({ result: filterResult([]), indexes: [] }));
    const hooks = profileWritebackHooks({ store, config: { publicBaseUrl: PUBLIC }, outputFilter: () => filter });
    expect(await hooks.beforeWriteback!(eventOf(task, { extraction: { parsedBlocks: 0, parseFailed: false, comments: [] } }), ports)).toBeUndefined();
    expect(filter.filterReview).not.toHaveBeenCalled();
    expect(await hooks.beforeWriteback!(eventOf(task), ports)).toBeUndefined();
    expect(filter.filterReview).toHaveBeenCalledTimes(1);
  });

  it("publishes everything and logs the same warning when the filter fails", async () => {
    const store = new InMemoryStore();
    const task = await reviewTask(store);
    const filter = fakeFilter(async () => { throw new Error("embedding down"); });
    const hooks = profileWritebackHooks({ store, config: { publicBaseUrl: PUBLIC }, outputFilter: () => filter });
    expect(await hooks.beforeWriteback!(eventOf(task), ports)).toBeUndefined();
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain("warning: 项目画像输出侧过滤未生效，全部意见照常发布：embedding down");
  });

  it("adds the upstream impact line after the filter's line, for review triggers and this head only", async () => {
    const store = new InMemoryStore();
    const task = await reviewTask(store);
    const impact = { projects: 2, references: 5, byLanguage: { ts: { projects: 2, references: 5 }, go: { projects: 0, references: 0 } }, consumers: [], goConsumers: [] };
    const set = {
      headSha: HEAD,
      items: [{ changeId: "c1", exportName: "User.email", change: "removed", effect: "deploy", declPath: "api/user.proto", declLine: 6 }],
      impact: { c1: impact },
    };
    const listExportChangeSets = vi.spyOn(store, "listExportChangeSets").mockResolvedValue([{ ...set, headSha: "older" } as never, set as never]);
    const line = upstreamImpactSummaryLine(set as never, "https://view/1");
    expect(line).toContain("User.email");

    const filter = fakeFilter(async () => ({ result: filterResult([1]), indexes: [1] }));
    const hooks = profileWritebackHooks({ store, config: { publicBaseUrl: PUBLIC }, outputFilter: () => filter });
    const contribution = await hooks.beforeWriteback!(eventOf(task, { entryLink: { url: "https://view/1" } }), ports);
    expect(contribution).toEqual({ dropCommentIndexes: [1], summaryLines: [profileFilterSummaryLine(1, "https://view/1"), line] });
    expect(listExportChangeSets).toHaveBeenCalledWith({ projectId: 7, mergeRequestIid: 482 });

    // Not a review trigger: no line, and the change sets are not read.
    listExportChangeSets.mockClear();
    const fix = await reviewTask(store, "SLASH_FIX");
    const noFilter = profileWritebackHooks({ store, config: { publicBaseUrl: PUBLIC }, outputFilter: () => undefined });
    expect(await noFilter.beforeWriteback!(eventOf(fix), ports)).toBeUndefined();
    expect(listExportChangeSets).not.toHaveBeenCalled();
    // A store error drops the line only.
    listExportChangeSets.mockRejectedValue(new Error("db down"));
    expect(await noFilter.beforeWriteback!(eventOf(task), ports)).toBeUndefined();
  });
});

describe("the profile's afterWriteback (P3-2)", () => {
  it("counts the cited rules in the project's scope, and does nothing without citations", async () => {
    const store = new InMemoryStore();
    const task = await reviewTask(store);
    const record = vi.spyOn(store, "recordProfileRuleUsage").mockResolvedValue(undefined);
    const hooks = profileWritebackHooks({ store, config: { publicBaseUrl: PUBLIC }, outputFilter: () => undefined });
    const context = { task, mergeRequest: { projectId: 7, iid: 482, headSha: HEAD } };
    await hooks.afterWriteback!({ ...context, outcome: {} }, ports);
    await hooks.afterWriteback!({ ...context, outcome: { citedSeqs: [] } }, ports);
    expect(record).not.toHaveBeenCalled();
    await hooks.afterWriteback!({ ...context, outcome: { citedSeqs: [2, 5] } }, ports);
    expect(record).toHaveBeenCalledWith({ scopeKind: "project", scopeRef: "7" }, { citedSeqs: [2, 5], at: expect.any(String) });
  });

  it("only logs the same line when counting fails, and does not throw", async () => {
    const store = new InMemoryStore();
    const task = await reviewTask(store);
    vi.spyOn(store, "recordProfileRuleUsage").mockRejectedValue(new Error("db down"));
    const hooks = profileWritebackHooks({ store, config: { publicBaseUrl: PUBLIC }, outputFilter: () => undefined });
    await expect(hooks.afterWriteback!({ task, mergeRequest: { projectId: 7, iid: 482, headSha: HEAD }, outcome: { citedSeqs: [1] } }, ports)).resolves.toBeUndefined();
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain("项目画像：记录引用次数失败：db down");
  });
});

describe("beforeWriteback dispatch gathers drops and summary lines (P3-1)", () => {
  it("unions the indexes in registration order, each once, and keeps the lines in order", async () => {
    const store = new InMemoryStore();
    const task = await reviewTask(store);
    const hooks: ReviewLifecycleHooks[] = [
      { beforeWriteback: async () => ({ entryLink: { url: "https://view/1" }, summaryLines: ["first"] }) },
      { beforeWriteback: async () => ({ dropCommentIndexes: [2, 0], summaryLines: ["second", "third"] }) },
      { beforeWriteback: async () => ({ dropCommentIndexes: [0, 1] }) },
    ];
    const before = await reviewHooksBeforeWriteback({ hooks, ports }, task, { parsedBlocks: 1, parseFailed: false, comments: [] }, async () => undefined);
    expect(before).toMatchObject({ dropCommentIndexes: [2, 0, 1], summaryLines: ["first", "second", "third"], entryLink: { url: "https://view/1" } });
    const none = await reviewHooksBeforeWriteback({ hooks: [{ beforeWriteback: async () => undefined }], ports }, task, { parsedBlocks: 0, parseFailed: false, comments: [] }, async () => undefined);
    expect(none).toEqual({ states: [undefined] });
  });

  it("registers the profile after the review view in the composition root", () => {
    const hooks = moduleReviewLifecycleHooks({
      store: new InMemoryStore(),
      config: {} as AppConfig,
      mergeRequestClient: () => undefined,
      profileOutputFilter: () => undefined,
    });
    expect(hooks).toHaveLength(2);
    expect(Boolean(hooks[0]!.onReviewStarted)).toBe(true);
    expect(Boolean(hooks[1]!.onReviewStarted)).toBe(false);
    expect(Boolean(hooks[1]!.beforeWriteback)).toBe(true);
    expect(Boolean(hooks[1]!.afterWriteback)).toBe(true);
  });
});

describe("a review through the real worker and reporter (P3-1)", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function config(): AppConfig {
    return enforceConfig<AppConfig>({
      port: 8787,
      publicBaseUrl: PUBLIC,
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
      reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG },
    });
  }

  async function runReview(
    profileOutputFilter: ProfileOutputFilterService | undefined,
    options: { seed?: (store: InMemoryStore) => Promise<void>; comments?: readonly object[] } = {},
  ) {
    dir = mkdtempSync(path.join(tmpdir(), "profile-writeback-hooks-"));
    const store = new InMemoryStore();
    // enforceConfig marks the config as setting up its own credentials (createEnforceWorker then builds exactly what
    // it is given), so seed the system credential and pass the gate as tests/review-auto-resolve-worker.test.ts does.
    await seedSystemCredentials(store);
    await options.seed?.(store);
    const workerConfig = config();
    const gitlab = {
      createMergeRequestNote: vi.fn(async (_request: unknown) => ({ id: 501 })),
      createIssueNote: vi.fn(async () => undefined),
      updateMergeRequestNote: vi.fn(async (_request: unknown) => undefined),
      createMergeRequestDiscussion: vi.fn(async (_request: unknown) => ({ id: "new", notes: [{ id: 901 }] })),
      listAllMergeRequestDiscussions: vi.fn(async () => []),
      getMergeRequest: vi.fn(async () => ({
        title: "feat", description: "", source_branch: "f", target_branch: "main",
        diff_refs: { base_sha: "base", start_sha: "base", head_sha: HEAD },
      })),
      createDraftMergeRequest: vi.fn(async () => { throw new Error("unexpected"); }),
      // The changed files the profile picks its rules by (project-profile-design §4).
      listMergeRequestDiffs: vi.fn(async () => ({ items: [{ old_path: "src/a.ts", new_path: "src/a.ts" }], truncated: false })),
    };
    const reporter = new GitLabReporter(gitlab as never, PUBLIC);
    const answer = ["```json", JSON.stringify({ changeSummary: "导出", comments: options.comments ?? comments }), "```"].join("\n");
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-7-482"),
      checkAuth: vi.fn(async () => 0),
      executePromptInContainer: vi.fn(async (_options: unknown, events: RunnerEvents) => {
        events.onStdout?.(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } })}\n`);
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, workerConfig, runner, reporter, {
      workspaceProvider: {
        prepareMergeRequest: vi.fn(async () => ({ workspacePath: dir!, headSha: HEAD })),
        prepareIssue: vi.fn(async () => { throw new Error("unexpected"); }),
        isWorkspaceDirty: vi.fn(async () => false),
        discardIssueWorkspace: vi.fn(async () => undefined),
      },
      gitlabClient: gitlab as never,
      enqueueTask: async () => undefined,
      ...enforceWorkerDeps(store, workerConfig),
      profileOutputFilter,
    });
    const reservation = await store.reserveMergeRequestReviewTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 7, pathWithNamespace: "fe/app", defaultBranch: "main" },
      mergeRequest: { iid: 482, title: "feat", sourceBranch: "f", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
      headSha: HEAD,
    });
    const taskId = reservation.enqueueTaskId ?? reservation.task!.id;
    await worker.processTask(taskId);
    const task = (await store.getTask(taskId))!;
    // On failure, say why right in the CI output: the task's error and its last log lines.
    const tail = (await store.getLogs(taskId)).slice(-8).map((log) => log.message).join(" | ");
    expect(task.status, `${task.errorMessage ?? "(no errorMessage)"} — ${tail}`).toBe("COMPLETED");
    const published = gitlab.createMergeRequestDiscussion.mock.calls.map(([request]) => (request as { body: string }).body);
    // The summary is either a new note or the task's status note rewritten in place.
    const summary = [...gitlab.createMergeRequestNote.mock.calls, ...gitlab.updateMergeRequestNote.mock.calls]
      .map(([request]) => (request as { body?: string } | undefined)?.body ?? "")
      .join("\n");
    const logs = (await store.getLogs(taskId)).map((log) => log.message);
    return { task, published, summary, logs, store };
  }

  it("publishes every finding when the filter is off", async () => {
    const { published, summary } = await runReview(undefined);
    expect(published).toHaveLength(2);
    expect(summary).not.toContain("条意见因与本项目已否决的意见相似而未发布");
  });

  it("keeps the filtered finding off GitLab and ends the summary with the count line", async () => {
    const filter = fakeFilter(async () => ({ result: filterResult([0]), indexes: [0] }));
    const { task, published, summary } = await runReview(filter);
    expect(filter.filterReview).toHaveBeenCalledTimes(1);
    expect(published).toHaveLength(1);
    expect(published[0]).toContain("导出失败没有提示");
    expect(summary).not.toContain("建议补一条日志");
    expect(summary).toContain("另有 1 条意见因与本项目已否决的意见相似而未发布，[在控制台查看](");
    expect(task.payload).toMatchObject({ [PROFILE_OUTPUT_FILTER_RESULT_KEY]: filterResult([0]) });
  });

  it("publishes every finding and logs the warning when the filter fails", async () => {
    const filter = fakeFilter(async () => { throw new Error("embedding down"); });
    const { published, summary, logs } = await runReview(filter);
    expect(published).toHaveLength(2);
    expect(summary).not.toContain("条意见因与本项目已否决的意见相似而未发布");
    expect(logs).toContain("warning: 项目画像输出侧过滤未生效，全部意见照常发布：embedding down");
  });

  it("counts the rule a published finding cites once the writeback is done (P3-2: the profile's afterWriteback)", async () => {
    const scope = { scopeKind: "project" as const, scopeRef: "7" };
    const { store, published } = await runReview(undefined, {
      seed: async (seeded) => {
        await seeded.createProfileRule(scope, {
          title: "金额用 Decimal", body: "接口层金额用 string", category: "correctness", strength: "must",
          pathGlobs: ["src/**"], languages: [], triggers: ["review"], examples: {}, pinned: false, status: "active", origin: "manual",
        });
      },
      comments: [{ ...comments[0]!, profileRuleIds: ["P-1"] }, comments[1]!],
    });
    expect(published).toHaveLength(2);
    const [rule] = await store.listProfileRules(scope);
    expect(rule).toMatchObject({ injectCount: 1, citeCount: 1 });
    expect(rule?.lastCitedAt).toBeDefined();
  });
});
