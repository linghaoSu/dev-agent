import { describe, expect, it, vi } from "vitest";

import { GitLabReporter } from "../apps/server/src/reporter.ts";
import { segmentPrompt } from "../apps/server/src/prompt-preview.ts";
import { buildPromptWithComposition } from "../apps/server/src/prompts.ts";
import { citedSeqs, projectProfileForTask, PROJECT_PROFILE_PAYLOAD_KEY, taskProfilePayload } from "../apps/server/src/modules/project-profile/inject.ts";
import { REVIEW_VIEW_PAYLOAD_KEY } from "../apps/server/src/modules/review-view/task.ts";
import { settingsReadPort } from "../apps/server/src/settings/read-port.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { CreateMergeRequestDiscussionRequest } from "../packages/gitlab/src/index.ts";
import { profileTriggerOf, type Task } from "../packages/shared/src/index.ts";
import type { ProfileRuleCreateInput } from "../apps/server/src/project-profile.ts";
import { goldenTask } from "./helpers/prompt-cases.ts";
import { MODULE_PROMPT_OPTIONS } from "./helpers/module-prompts.ts";

/** docs/design/project-profile-design.md §4: the `project-profile` block, its placement, and citations. */

const BLOCK = "Project review preferences:\n\n[P-1][MUST][src/api/**] 金额用 Decimal\n  接口层金额用 string";

/** Top-level block ids in the order their text appears in the prompt (`track()` order differs). */
function blockOrder(task: Task, projectProfile?: string): string[] {
  const { prompt, blockTexts } = buildPromptWithComposition(task, [], undefined, undefined, {}, [], { ...MODULE_PROMPT_OPTIONS, ...(projectProfile ? { projectProfile } : {}) });
  return segmentPrompt(prompt, blockTexts)
    .filter((segment) => segment.blockId !== null && !segment.parent)
    .map((segment) => segment.blockId!)
    .filter((id, index, all) => all.indexOf(id) === index);
}

describe("project-profile prompt block (§4.2)", () => {
  it("sits after the review methodology and before the MR context, with contract precedence still last", () => {
    const order = blockOrder(goldenTask("MR_ASSIGNED_REVIEW"), BLOCK);
    const at = (id: string) => order.indexOf(id);
    expect(at("project-profile")).toBeGreaterThan(at("review-methodology"));
    expect(at("project-profile")).toBeLessThan(at("merge-request-context"));
    expect(at("project-profile")).toBeLessThan(at("review-comment-instructions"));
    expect(order.at(-1)).toBe("contract-precedence");
    expect(blockOrder(goldenTask("MR_ASSIGNED_REVIEW"))).not.toContain("project-profile");
  });

  it.each(["SLASH_FIX", "MR_AUTO_FIX", "MR_REVIEW_FOLLOWUP", "MR_FIX_PLAN_APPROVED_IMPLEMENTATION"] as const)(
    "%s carries it right after the fix methodology",
    (trigger) => {
      const task = goldenTask(trigger, trigger === "SLASH_FIX" ? { command: { kind: "fix", instruction: "x" } as Task["command"] } : {});
      const order = blockOrder(task, BLOCK);
      expect(order[order.indexOf("fix-methodology") + 1]).toBe("project-profile");
      expect(order.at(-1)).toBe("contract-precedence");
    },
  );

  it("is not placed in a review view's planning round", () => {
    const view = goldenTask("MR_REVIEW_VIEW");
    expect(blockOrder(view, BLOCK)).toContain("project-profile");
    expect(blockOrder(view, BLOCK).indexOf("project-profile")).toBeLessThan(blockOrder(view, BLOCK).indexOf("result-contract"));
    const round = (kind: string) => ({ ...view, payload: { [REVIEW_VIEW_PAYLOAD_KEY]: { round: { kind, index: 1, total: 2 } } } }) as Task;
    expect(blockOrder(round("plan"), BLOCK)).not.toContain("project-profile");
    expect(blockOrder(round("group"), BLOCK)).toContain("project-profile");
  });

  it("maps triggers to rule kinds; issue tasks and the rebase get none", () => {
    expect(profileTriggerOf("MR_UPDATED_REVIEW")).toBe("review");
    expect(profileTriggerOf("MR_REVIEW_VIEW")).toBe("review");
    expect(profileTriggerOf("SLASH_BATCH")).toBe("fix");
    expect(profileTriggerOf("MR_FIX_PLAN_REVISED")).toBe("plan");
    expect(profileTriggerOf("CI_REBASE")).toBeUndefined();
    expect(profileTriggerOf("ISSUE_ASSIGNED_PLAN")).toBeUndefined();
    expect(profileTriggerOf("MR_REVIEW_VIEW_COMPARE")).toBeUndefined();
  });
});

describe("projectProfileForTask (§4)", () => {
  const scope = { scopeKind: "project" as const, scopeRef: "7" };
  const rule = (title: string, patch: Partial<ProfileRuleCreateInput> = {}): ProfileRuleCreateInput => ({
    title,
    body: `${title}正文`,
    category: "correctness",
    strength: "must",
    pathGlobs: ["src/api/**"],
    languages: [],
    triggers: ["review", "fix"],
    examples: {},
    pinned: false,
    status: "active",
    origin: "manual",
    ...patch,
  });
  const task = (trigger: Task["trigger"] = "MR_ASSIGNED_REVIEW") => goldenTask(trigger, { mergeRequest: { iid: 12, title: "t", sourceBranch: "f", targetBranch: "main" } });

  it("selects by the MR's changed paths from the store's rules and records what it injected", async () => {
    const store = new InMemoryStore();
    await store.createProfileRule(scope, rule("金额用 Decimal"));
    await store.createProfileRule(scope, rule("视图规则", { pathGlobs: ["src/views/**"] }));
    await store.createProfileRule(scope, rule("候选", { status: "candidate", pathGlobs: [] }));
    await store.updateProfileSettings(scope, { citeFooter: false });
    const listMergeRequestDiffs = vi.fn(async () => ({
      items: [
        { old_path: "src/api/a.ts", new_path: "src/api/a.ts" },
        { old_path: "src/api/gone.ts", new_path: "src/api/gone.ts", deleted_file: true },
      ],
      truncated: false,
    }));
    const logs: string[] = [];
    const injection = await projectProfileForTask({ store, settings: settingsReadPort({ store }), listMergeRequestDiffs, log: (line) => { logs.push(line); } }, task());
    expect(listMergeRequestDiffs).toHaveBeenCalledWith(7, 12, { maxPages: 10 });
    expect(injection?.record.injected).toEqual([{ seq: 1, id: expect.any(String), version: 1 }]);
    expect(injection?.text).toContain("[P-1][MUST][src/api/**] 金额用 Decimal");
    expect(injection?.text).not.toContain("视图规则");
    expect(injection?.citeFooter).toBe(false);
    expect(logs.at(-1)).toContain("注入 P-1");
  });

  it("reads no diff when no active rule fits the task, and gives up quietly when the diff cannot be read", async () => {
    const store = new InMemoryStore();
    const listMergeRequestDiffs = vi.fn(async () => { throw new Error("404"); });
    expect(await projectProfileForTask({ store, settings: settingsReadPort({ store }), listMergeRequestDiffs }, task())).toBeUndefined();
    expect(listMergeRequestDiffs).not.toHaveBeenCalled();

    await store.createProfileRule(scope, rule("只给修复", { triggers: ["fix"] }));
    expect(await projectProfileForTask({ store, settings: settingsReadPort({ store }), listMergeRequestDiffs }, task("MR_ASSIGNED_REVIEW"))).toBeUndefined();
    expect(listMergeRequestDiffs).not.toHaveBeenCalled();

    const logs: string[] = [];
    expect(await projectProfileForTask({ store, settings: settingsReadPort({ store }), listMergeRequestDiffs, log: (line) => { logs.push(line); } }, task("SLASH_FIX"))).toBeUndefined();
    expect(logs[0]).toContain("读取 MR 改动文件失败");
    expect(await projectProfileForTask({ store, settings: settingsReadPort({ store }), listMergeRequestDiffs }, task("CI_REBASE"))).toBeUndefined();
  });

  it("keeps citations to the rules this task was given", () => {
    expect(citedSeqs(["P-3", "p-5", " P-3 ", 9, "P-x", "P-7"], [3, 5, 9])).toEqual([3, 5, 9]);
    expect(citedSeqs("P-3", [3])).toEqual([]);
    expect(taskProfilePayload({ [PROJECT_PROFILE_PAYLOAD_KEY]: { seqs: [1, "2", 0, 3], citeFooter: false } })).toEqual({ seqs: [1, 3], citeFooter: false });
    expect(taskProfilePayload({})).toBeUndefined();
  });
});

describe("cited rules in review findings (§4.4)", () => {
  const review = (comments: unknown[]) => JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: ["```json", JSON.stringify({ changeSummary: "s", comments }), "```"].join("\n") },
  }) + "\n";
  const reviewTask = (payload: Record<string, unknown>): Task => ({
    id: "task-1",
    trigger: "MR_ASSIGNED_REVIEW",
    status: "COMPLETED",
    project: { id: 1, pathWithNamespace: "group/project" },
    mergeRequest: { iid: 7, title: "t", sourceBranch: "f", targetBranch: "main" },
    agent: "codex",
    dedupeKey: "d",
    payload,
    createdAt: new Date(0).toISOString(),
  });

  async function report(payload: Record<string, unknown>) {
    const discussions: CreateMergeRequestDiscussionRequest[] = [];
    const reporter = new GitLabReporter({
      createMergeRequestNote: async () => undefined,
      createIssueNote: async () => undefined,
      createMergeRequestDiscussion: async (request: CreateMergeRequestDiscussionRequest) => {
        discussions.push(request);
        return { id: `d${discussions.length}` };
      },
    }, "https://bot.example/tasks/task-1");
    const outcome = await reporter.reportSuccess(reviewTask(payload), [review([
      { category: "issue", severity: "high", title: "金额用了 number", body: "会有浮点误差", profileRuleIds: ["P-1", "P-9"] },
      { category: "suggestion", title: "命名", body: "可以更清楚" },
    ])]);
    return { discussions, outcome };
  }

  it("closes a citing finding with the footer and reports the injected rules it cites", async () => {
    const { discussions, outcome } = await report({ [PROJECT_PROFILE_PAYLOAD_KEY]: { seqs: [1, 2], citeFooter: true } });
    expect(discussions[0]!.body).toContain("<sub>依据项目约定 P-1</sub>");
    expect(discussions[0]!.body).not.toContain("P-9");
    expect(discussions[1]!.body).not.toContain("依据项目约定");
    expect(outcome?.profileCitedSeqs).toEqual([1]);
  });

  it("does not count a citation whose comment never reached the MR", async () => {
    const reporter = new GitLabReporter({
      createMergeRequestNote: async () => undefined,
      createIssueNote: async () => undefined,
      createMergeRequestDiscussion: async () => { throw new Error("GitLab request failed 500"); },
    }, "https://bot.example/tasks/task-1");
    const outcome = await reporter.reportSuccess(reviewTask({ [PROJECT_PROFILE_PAYLOAD_KEY]: { seqs: [1], citeFooter: true } }), [review([
      { category: "issue", title: "金额用了 number", body: "x", profileRuleIds: ["P-1"] },
    ])]);
    expect(outcome?.profileCitedSeqs).toBeUndefined();
  });

  it("counts citations without the footer when it is turned off, and ignores them with no profile", async () => {
    const off = await report({ [PROJECT_PROFILE_PAYLOAD_KEY]: { seqs: [1], citeFooter: false } });
    expect(off.discussions[0]!.body).not.toContain("依据项目约定");
    expect(off.outcome?.profileCitedSeqs).toEqual([1]);
    const none = await report({});
    expect(none.discussions[0]!.body).not.toContain("依据项目约定");
    expect(none.outcome?.profileCitedSeqs).toBeUndefined();
  });
});

describe("worker carries the profile block (§4)", () => {
  it("injects the matching rules into an MR review's prompt and records them", async () => {
    const { createEnforceWorker } = await import("./helpers/enforce-worker.ts");
    const store = new InMemoryStore();
    const scope = { scopeKind: "project" as const, scopeRef: "123" };
    await store.createProfileRule(scope, {
      title: "金额用 Decimal", body: "接口层金额用 string", category: "correctness", strength: "must",
      pathGlobs: ["src/api/**"], languages: [], triggers: ["review"], examples: {}, pinned: false, status: "active", origin: "manual",
    });
    await store.createProfileRule(scope, {
      title: "视图规则", body: "x", category: "style", strength: "should",
      pathGlobs: ["src/views/**"], languages: [], triggers: ["review"], examples: {}, pinned: false, status: "active", origin: "manual",
    });
    const task = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, title: "feat", sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: { object_kind: "merge_request" },
    });
    const prompts: string[] = [];
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      executePromptInContainer: vi.fn(async (options: { prompt: string }) => { prompts.push(options.prompt); return 0; }),
      executePrompt: vi.fn(async (options: { prompt: string }) => { prompts.push(options.prompt); return 0; }),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const listMergeRequestDiffs = vi.fn(async () => ({ items: [{ old_path: "src/api/invoice.ts", new_path: "src/api/invoice.ts" }], truncated: false }));
    const worker = await createEnforceWorker(store, testConfig(), runner as never, undefined, {
      workspaceProvider: {
        prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/123-mr-45", headSha: "sha-1" })),
        prepareIssue: vi.fn(),
        isWorkspaceDirty: vi.fn(async () => false),
        discardIssueWorkspace: vi.fn(async () => undefined),
      },
      gitlabClient: { createDraftMergeRequest: vi.fn(), listMergeRequestDiffs } as never,
    });
    await worker.processTask(task.id);

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("[P-1][MUST][src/api/**] 金额用 Decimal");
    expect(prompts[0]).not.toContain("视图规则");
    expect(prompts[0]!.indexOf("[P-1]")).toBeLessThan(prompts[0]!.lastIndexOf("Contract precedence:"));
    const saved = await store.getTask(task.id);
    expect(saved?.promptComposition?.profile).toMatchObject({ injected: [{ seq: 1, version: 1 }], omitted: [] });
    expect(saved?.promptComposition?.blocks.map((block) => block.id)).toContain("project-profile");
    expect(taskProfilePayload(saved?.payload)).toEqual({ seqs: [1], citeFooter: true });
    const [rule] = await store.listProfileRules(scope);
    expect(rule).toMatchObject({ injectCount: 1 });
    expect((await store.getLogs(task.id)).map((log) => log.message)).toEqual(expect.arrayContaining([expect.stringContaining("项目画像：注入 P-1")]));
  });
});

function testConfig() {
  return {
    port: 8787,
    publicBaseUrl: "https://ci-agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    retention: {
      workspaceTtlDays: 30, terminalTaskTtlDays: 30, closedLifecycleTtlDays: 30, closedSessionTtlDays: 7, maxLogsPerTask: 1000,
      promptTextTtlDays: 7, sweepIntervalMs: 21_600_000, browserArtifactTtlDays: 30, browserVideoTtlDays: 7,
      workspaceDeletesPerSweep: 5, workspaceDeletePauseMs: 5_000,
    },
  } as never;
}
