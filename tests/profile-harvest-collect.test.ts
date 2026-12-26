import { describe, expect, it, vi } from "vitest";

import type {
  GitLabBlameRange,
  GitLabCommit,
  GitLabFileDiff,
  GitLabMergeRequestDetails,
  GitLabMergeRequestDiscussion,
} from "../packages/gitlab/src/index.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import {
  collectProfileHarvest,
  harvestNeedsAgent,
  isBotCommit,
  isTrivialNote,
  listEndedMergeRequestsAfter,
  type ProfileHarvestGitLab,
} from "../apps/server/src/modules/project-profile/harvest-collect.ts";
import { addedLines, anchorChanged, extractResolutionDiff, parseUnifiedDiff } from "../apps/server/src/modules/project-profile/harvest-diff.ts";

/** docs/design/project-profile-design.md §2.2.1, §2.2.3, §2.2.4, §2.2.9 (phase 1). */

const NOW = new Date("2026-11-17T03:00:00.000Z");
const PROJECT = { id: 2048, pathWithNamespace: "fe/app", webUrl: "https://gitlab.example/fe/app" };
const BOT = "dev-agent-bot";
const CONFIG = { botUsername: BOT, ignoredUsers: ["renovate"], agentGitUserName: "CI Agent", agentGitUserEmail: "ci-agent@example.com" };
const mrUrl = (iid: number) => `https://gitlab.example/fe/app/-/merge_requests/${iid}`;

function mergeRequest(iid: number, mergedAt: string, overrides: Partial<GitLabMergeRequestDetails> = {}): GitLabMergeRequestDetails {
  return { iid, title: `MR ${iid}`, state: "merged", merged_at: mergedAt, updated_at: mergedAt, web_url: mrUrl(iid), sha: `head${iid}`, ...overrides };
}

interface FakeGitLabInput {
  merged?: GitLabMergeRequestDetails[];
  closed?: GitLabMergeRequestDetails[];
  discussions?: Record<number, GitLabMergeRequestDiscussion[]>;
  commits?: Record<number, GitLabCommit[]>;
  commitDiffs?: Record<string, GitLabFileDiff[]>;
  blame?: Record<string, GitLabBlameRange[]>;
  blameDefault?: (path: string) => GitLabBlameRange[];
  compare?: GitLabFileDiff[];
  files?: Record<string, string>;
}

function fakeGitLab(input: FakeGitLabInput): ProfileHarvestGitLab & { [K in keyof ProfileHarvestGitLab]: ReturnType<typeof vi.fn> } {
  return {
    listEndedMergeRequests: vi.fn(async (_project: number | string, options: { state: "merged" | "closed" }) => ({
      items: (options.state === "merged" ? input.merged : input.closed) ?? [],
      truncated: false,
    })),
    listAllMergeRequestDiscussions: vi.fn(async (_project: number | string, iid: number) => input.discussions?.[iid] ?? []),
    listMergeRequestCommits: vi.fn(async (_project: number | string, iid: number) => input.commits?.[iid] ?? []),
    getCommitDiff: vi.fn(async (_project: number | string, sha: string) => input.commitDiffs?.[sha] ?? []),
    getFileBlame: vi.fn(async (_project: number | string, path: string) => input.blame?.[path] ?? input.blameDefault?.(path) ?? []),
    compareRefs: vi.fn(async () => ({ diffs: input.compare ?? [] })),
    getProjectFileRaw: vi.fn(async (_project: number | string, path: string) => {
      const text = input.files?.[path];
      if (text === undefined) throw new Error("404");
      return text;
    }),
    listRepositoryTree: vi.fn(async () => ({ items: [], truncated: false })),
    getProject: vi.fn(async () => ({ id: PROJECT.id, path_with_namespace: PROJECT.pathWithNamespace })),
  } as never;
}

const STATE = { cursorAt: "2026-11-10T00:00:00.000Z", cursorIid: 5, runInputTokenCap: 60_000 };

async function collect(gitlab: ProfileHarvestGitLab, options: { store?: InMemoryStore; state?: Partial<typeof STATE>; rules?: Parameters<typeof collectProfileHarvest>[1]["rules"] } = {}) {
  return collectProfileHarvest(
    { store: options.store ?? new InMemoryStore(), gitlab, config: CONFIG },
    { task: { id: "harvest-1", project: PROJECT }, state: { ...STATE, ...options.state }, rules: options.rules ?? [], now: NOW },
  );
}

const human = (id: number, body: string, extra: Record<string, unknown> = {}) => ({ id, body, author: { username: "li.wei" }, created_at: "2026-11-12T00:00:00.000Z", ...extra });

describe("listEndedMergeRequestsAfter (§2.2.3)", () => {
  it("compares merged_at / closed_at and the iid with the cursor, never updated_at", async () => {
    const gitlab = fakeGitLab({
      merged: [
        mergeRequest(4, "2026-11-10T00:00:00.000Z"), // same time, lower iid: already processed
        mergeRequest(6, "2026-11-10T00:00:00.000Z"), // same time, higher iid: new
        mergeRequest(3, "2026-11-09T00:00:00.000Z", { updated_at: "2026-11-16T00:00:00.000Z" }), // edited later, ended before
        mergeRequest(8, "2026-11-12T00:00:00.000Z"),
      ],
      closed: [{ iid: 7, state: "closed", closed_at: "2026-11-11T00:00:00.000Z", updated_at: "2026-11-11T00:00:00.000Z", web_url: mrUrl(7) }],
    });
    const result = await listEndedMergeRequestsAfter(gitlab, PROJECT.id, { at: "2026-11-10T00:00:00.000Z", iid: 5 }, NOW);
    expect(result.items.map((item) => [item.iid, item.state])).toEqual([[6, "merged"], [7, "closed"], [8, "merged"]]);
    expect(gitlab.listEndedMergeRequests).toHaveBeenCalledWith(PROJECT.id, expect.objectContaining({ state: "merged", updatedAfter: "2026-11-09T00:00:00.000Z" }));
  });

  it("looks back 30 days on the first run", async () => {
    const gitlab = fakeGitLab({ merged: [mergeRequest(1, "2026-10-01T00:00:00.000Z"), mergeRequest(2, "2026-11-01T00:00:00.000Z")] });
    const result = await listEndedMergeRequestsAfter(gitlab, PROJECT.id, {}, NOW);
    expect(result.items.map((item) => item.iid)).toEqual([2]);
  });
});

describe("source A: human review comments", () => {
  it("keeps substantive human notes with their anchored code and drops bot, slash, short and known ones", async () => {
    const gitlab = fakeGitLab({
      merged: [mergeRequest(12, "2026-11-16T08:00:00.000Z")],
      discussions: {
        12: [
          { id: "d1", notes: [human(9912, "接口层的金额字段一律用 string 传输，不要用 number，避免精度丢失", { position: { new_path: "src/api/order.ts", new_line: 12, head_sha: "head12" } })] },
          { id: "d2", notes: [human(9913, "/review --scope full")] },
          { id: "d3", notes: [human(9914, "LGTM")] },
          { id: "d4", notes: [{ ...human(9915, "这里的命名请统一改成 camelCase，和其他模块保持一致"), author: { username: BOT } }] },
          { id: "d5", notes: [{ ...human(9916, "依赖升级说明：本次只升级补丁版本，不涉及接口变化"), author: { username: "renovate" } }] },
          { id: "d6", notes: [human(9917, "已经被规则引用过的评论内容，这条应该被预过滤掉")] },
          { id: "d7", notes: [{ ...human(9918, "merged"), system: true }] },
        ],
      },
      files: { "src/api/order.ts": Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n") },
    });
    const rules = [{
      id: "r1", scopeKind: "project" as const, scopeRef: "2048", seq: 1, status: "active" as const, origin: "harvest_comment" as const,
      title: "t", body: "b", category: "style" as const, strength: "should" as const, pathGlobs: [], languages: [], triggers: ["review" as const], examples: {}, pinned: false,
      version: 1, injectCount: 0, citeCount: 0, acceptCount: 0, rejectCount: 0,
      evidence: [{ id: "e1", kind: "mr_note" as const, url: `${mrUrl(12)}#note_9917`, observedAt: "2026-11-12T00:00:00.000Z" }],
      createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
    }];

    const result = await collect(gitlab, { rules });

    expect(result.input.comments).toEqual([expect.objectContaining({
      key: "note:12:9912",
      mergeRequestIid: 12,
      author: "li.wei",
      path: "src/api/order.ts",
      line: 12,
      body: "接口层的金额字段一律用 string 传输，不要用 number，避免精度丢失",
    })]);
    const snippet = result.input.comments[0]!.snippet!.split("\n");
    expect(snippet[0]).toBe("2: line 2");
    expect(snippet.at(-1)).toBe("22: line 22");
    expect(result.evidence["note:12:9912"]).toMatchObject({ kind: "mr_note", url: `${mrUrl(12)}#note_9912`, authorUsername: "li.wei" });
    expect(result.input.rules).toEqual([{ seq: 1, title: "t", category: "style", strength: "should", status: "active", globs: [] }]);
    expect(result.cursor).toEqual({ at: "2026-11-16T08:00:00.000Z", iid: 12 });
    expect(harvestNeedsAgent(result.input)).toBe(true);
  });

  it("attaches resolutionDiff once per discussion when a merged MR edited code after an inline comment", async () => {
    const gitlab = fakeGitLab({
      merged: [mergeRequest(15, "2026-11-16T08:00:00.000Z", { sha: "final15" })],
      discussions: {
        15: [{
          id: "d1",
          notes: [
            human(101, "接口层的金额字段一律用 string 传输，不要用 number，避免精度丢失", { position: { new_path: "src/api/order.ts", new_line: 12, head_sha: "comment15" } }),
            human(102, "已按要求改成 string 类型，并且补了对应的单测覆盖", { position: { new_path: "src/api/order.ts", new_line: 12, head_sha: "comment15" } }),
          ],
        }],
      },
      compare: [{
        old_path: "src/api/order.ts",
        new_path: "src/api/order.ts",
        diff: "@@ -10,5 +10,5 @@\n const id = 1;\n-const amount: number = 100;\n+const amount: string = \"100\";\n return { id, amount };\n@@ -80,3 +80,3 @@\n-const far = 1;\n+const far = 2;\n",
      }],
      files: { "src/api/order.ts": Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n") },
    });
    const result = await collect(gitlab);
    expect(gitlab.compareRefs).toHaveBeenCalledWith(PROJECT.id, "comment15", "final15");
    expect(result.input.comments).toHaveLength(2);
    expect(result.input.comments[0]!.resolutionDiff).toContain("-const amount: number = 100;");
    expect(result.input.comments[0]!.resolutionDiff).toContain("+const amount: string = \"100\";");
    expect(result.input.comments[0]!.resolutionDiff).not.toContain("const far");
    // Only the first anchored comment in the discussion carries resolutionDiff.
    expect(result.input.comments[1]!.resolutionDiff).toBeUndefined();
  });

  it("reads a deleted line at the base and never learns a fix from the same number on the head", async () => {
    const gitlab = fakeGitLab({
      merged: [mergeRequest(15, "2026-11-16T08:00:00.000Z", { sha: "final15" })],
      discussions: { 15: [{ id: "old", notes: [
        human(111, "重命名时请保留这个字段，仍有调用方读取它。", {
          position: { old_path: "old.ts", new_path: "new.ts", old_line: 1, base_sha: "base15", head_sha: "comment15" },
        }),
      ] }] },
      files: { "old.ts": "const original = 1;", "new.ts": "const unrelated = 2;" },
      compare: [{ old_path: "new.ts", new_path: "new.ts", diff: "@@ -1 +1 @@\n-unrelated\n+other" }],
    });
    const result = await collect(gitlab);
    expect(gitlab.getProjectFileRaw).toHaveBeenCalledWith(PROJECT.id, "old.ts", "base15");
    expect(result.input.comments[0]).toMatchObject({ path: "old.ts", line: 1, snippet: "1: const original = 1;" });
    expect(result.input.comments[0]!.resolutionDiff).toBeUndefined();
  });

  it("extractResolutionDiff ignores distant hunks and truncates oversized diffs", () => {
    const diff = [
      "@@ -10,4 +10,4 @@",
      ...Array.from({ length: 12 }, (_, index) => `+added ${index}`),
      "@@ -90,3 +90,3 @@",
      "-farOld",
      "+farNew",
    ].join("\n");
    const extracted = extractResolutionDiff([{ old_path: "a.ts", new_path: "a.ts", diff }], "a.ts", 11, { maxLines: 5 });
    expect(extracted).toContain("@@ -10,4 +10,4 @@");
    expect(extracted).toContain("…（已截断）");
    expect(extracted).not.toContain("farOld");
    expect(extractResolutionDiff([{ old_path: "a.ts", new_path: "a.ts", diff }], "a.ts", 50)).toBeUndefined();
  });

  it("clips a long comment to 1500 characters", async () => {
    const long = "这是一条非常长的评论。".repeat(200);
    const gitlab = fakeGitLab({ merged: [mergeRequest(12, "2026-11-16T08:00:00.000Z")], discussions: { 12: [{ id: "d", notes: [human(1, long)] }] } });
    const result = await collect(gitlab);
    expect([...result.input.comments[0]!.body].length).toBe(1500 + "…（已截断）".length);
  });

  it("treats short, emoji-only and LGTM notes as noise", () => {
    expect(isTrivialNote("好的，已改")).toBe(true);
    expect(isTrivialNote("LGTM!!")).toBe(true);
    expect(isTrivialNote(":thumbsup: :tada: 👍👍👍 :+1: 🎉🎉🎉🎉")).toBe(true);
    expect(isTrivialNote("这个函数在空数组时会返回 undefined，调用方没有处理")).toBe(false);
  });
});

describe("source B: how the bot's findings ended", () => {
  async function reviewSetup(compare: GitLabFileDiff[], reply = "日志在上层统一打印了，这里不需要再记录一遍") {
    const store = new InMemoryStore();
    const { task } = await store.tryCreateTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: PROJECT,
      mergeRequest: { iid: 12, title: "MR 12", sourceBranch: "feat", targetBranch: "main", webUrl: mrUrl(12) },
      agent: "codex",
      payload: { projectProfile: { seqs: [3], citeFooter: true } },
      headSha: "review-head",
    });
    await store.updateTask(task.id, { status: "COMPLETED" });
    const findings = [
      { title: "金额精度", body: "金额用 number 会丢精度。", category: "correctness", severity: "high", location: { path: "src/a.ts", line: 10 }, profileRuleIds: ["P-3", "P-9"] },
      { title: "命名", body: "变量名 tmp 不清楚。", category: "style", severity: "low", location: { path: "src/a.ts", line: 40 } },
      { title: "日志", body: "这里缺少错误日志。", category: "correctness", severity: "medium", location: { path: "src/b.ts", line: 5 } },
      { title: "未发布", body: "这条没有发布到 GitLab。", category: "style", severity: "low" },
    ];
    await store.addLog(task.id, "stdout", `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ changeSummary: "x", comments: findings }) } })}\n`);
    const botNote = (id: number, body: string, resolved: boolean) => ({
      id,
      body: `<!-- ci-agent:comment-kind=review trigger=MR_ASSIGNED_REVIEW -->\n\n**${body}**\n\n${body}\n\n[完整任务记录](https://agent.example/tasks/${task.id})`,
      author: { username: BOT },
      resolvable: true,
      resolved,
    });
    const gitlab = fakeGitLab({
      merged: [mergeRequest(12, "2026-11-16T08:00:00.000Z", { sha: "final-head" })],
      discussions: {
        12: [
          { id: "f0", notes: [botNote(1, "金额用 number 会丢精度。", true)] },
          { id: "f1", notes: [botNote(2, "变量名 tmp 不清楚。", true)] },
          { id: "f2", notes: [botNote(3, "这里缺少错误日志。", false), human(4, reply)] },
        ],
      },
      compare,
    });
    return { store, gitlab, reviewTaskId: task.id };
  }

  it("judges accepted (line changed and resolved), rejected (resolved unchanged) and an unclear reply for the agent", async () => {
    const { store, gitlab, reviewTaskId } = await reviewSetup([
      { old_path: "src/a.ts", new_path: "src/a.ts", diff: "@@ -9,3 +9,3 @@\n ctx\n-const amount: number = 1;\n+const amount: string = \"1\";\n ctx\n" },
    ]);

    const result = await collect(gitlab, { store });

    expect(gitlab.compareRefs).toHaveBeenCalledWith(PROJECT.id, "review-head", "final-head");
    expect(result.outcomes.map((outcome) => [outcome.findingIndex, outcome.outcome, outcome.signal])).toEqual([
      [0, "accepted", "fixed"],
      [1, "rejected", "resolved_unchanged"],
    ]);
    expect(result.outcomes[0]).toMatchObject({
      reviewTaskId,
      mergeRequestIid: 12,
      discussionId: "f0",
      category: "correctness",
      severity: "high",
      path: "src/a.ts",
      line: 10,
      ruleSeqs: [3],
      decidedAt: "2026-11-16T08:00:00.000Z",
      harvestTaskId: "harvest-1",
    });
    expect(result.input.rejectedFindings).toEqual([expect.objectContaining({ key: `outcome:${reviewTaskId}:1`, signal: "resolved_unchanged", title: "命名" })]);
    expect(result.evidence[`outcome:${reviewTaskId}:1`]).toMatchObject({ kind: "finding_outcome", url: `${mrUrl(12)}#note_2` });
    expect(result.pending).toEqual([{ record: expect.objectContaining({ findingIndex: 2, outcome: "ignored" }), replyKeys: ["note:12:4"] }]);
    expect(result.input.repliesToClassify).toEqual([expect.objectContaining({ key: "note:12:4", reply: "日志在上层统一打印了，这里不需要再记录一遍" })]);
    // The human reply is source B's, not a source A comment.
    expect(result.input.comments).toEqual([]);
  });

  it("decides a disagreeing reply without the agent", async () => {
    const { store, gitlab } = await reviewSetup([], "这个暂不处理，等下个版本统一改");
    const result = await collect(gitlab, { store });
    expect(result.outcomes.find((outcome) => outcome.findingIndex === 2)).toMatchObject({ outcome: "rejected", signal: "replied_disagree" });
    expect(result.pending).toEqual([]);
    expect(result.input.repliesToClassify).toEqual([]);
  });
});

describe("source C: the bot's fixes people rewrote", () => {
  it("reports a bot run replaced by a human commit, with before and after", async () => {
    const botCommit = { id: "b0751234aaaa", message: "fix: 处理空值\n\nCo-authored-by: CI Agent <ci-agent@example.com>", author_name: "alice" };
    const humanCommit = { id: "c0ffee99bbbb", message: "refactor: 换成可选链", author_name: "bob" };
    const gitlab = fakeGitLab({
      merged: [mergeRequest(12, "2026-11-16T08:00:00.000Z")],
      commits: { 12: [humanCommit, botCommit] },
      commitDiffs: {
        [botCommit.id]: [{ old_path: "src/a.ts", new_path: "src/a.ts", diff: "@@ -1,2 +1,4 @@\n function f(x) {\n+  if (x === null) return 0;\n+  return x.value as any;\n }\n" }],
      },
      blame: {
        "src/a.ts": [
          { commit: { id: "base0000", author_name: "carol" }, lines: ["function f(x) {"] },
          { commit: { id: humanCommit.id, author_name: "bob" }, lines: ["  return x?.value ?? 0;"] },
          { commit: { id: "base0000", author_name: "carol" }, lines: ["}"] },
        ],
      },
    });

    const result = await collect(gitlab);

    expect(result.input.fixRewrites).toEqual([{
      key: "fix:b0751234:src/a.ts:2",
      mergeRequestIid: 12,
      path: "src/a.ts",
      line: 2,
      change: "rewritten",
      before: "  if (x === null) return 0;\n  return x.value as any;",
      after: "  return x?.value ?? 0;",
      author: "bob",
    }]);
    expect(result.evidence["fix:b0751234:src/a.ts:2"]).toMatchObject({ kind: "fix_rewrite", url: "https://gitlab.example/fe/app/-/commit/b0751234aaaa" });
    expect(gitlab.getFileBlame).toHaveBeenCalledWith(PROJECT.id, "src/a.ts", "head12");
  });

  const rewriteSetup = (blame: (path: string) => Promise<GitLabBlameRange[]>, extraMr = false) => {
    const bot = { id: "b0751234aaaa", message: "fix\n\nCo-authored-by: CI Agent <ci-agent@example.com>" };
    const humanCommit = { id: "c0ffee99bbbb", message: "human", author_name: "bob" };
    const gitlab = fakeGitLab({
      merged: [
        ...(extraMr ? [mergeRequest(11, "2026-11-15T00:00:00.000Z")] : []),
        mergeRequest(12, "2026-11-16T08:00:00.000Z"),
      ],
      discussions: extraMr ? { 11: [{ id: "d", notes: [human(1, "接口层的金额字段一律用 string 传输，不要用 number")] }] } : {},
      commits: { 12: [humanCommit, bot] },
      commitDiffs: { [bot.id]: [{ old_path: "src/a.ts", new_path: "src/a.ts", diff: "@@ -1,1 +1,2 @@\n ctx\n+bot line\n" }] },
    });
    gitlab.getFileBlame.mockImplementation(async (_project: number | string, path: string) => blame(path));
    return gitlab;
  };

  it("never reads a failed blame as a revert: the MR is left for the next run, or the run fails when it is the first", async () => {
    const serverError = Object.assign(new Error("GitLab request failed 502"), { statusCode: 502 });
    const failing = rewriteSetup(async () => { throw serverError; }, true);
    const result = await collect(failing);
    expect(result.input.fixRewrites).toEqual([]);
    expect(Object.keys(result.evidence).some((key) => key.startsWith("fix:"))).toBe(false);
    expect(result.input.window.mergeRequests).toEqual([11]);
    expect(result.cursor).toEqual({ at: "2026-11-15T00:00:00.000Z", iid: 11 });
    expect(result.truncated).toBe(true);
    expect(result.notes.join("\n")).toContain("!12");

    await expect(collect(rewriteSetup(async () => { throw serverError; }))).rejects.toThrow("502");
  });

  it("reads a 404 blame (the file is gone at the head) as the bot's lines reverted", async () => {
    const notFound = Object.assign(new Error("GitLab request failed 404"), { statusCode: 404 });
    const result = await collect(rewriteSetup(async () => { throw notFound; }));
    expect(result.input.fixRewrites).toEqual([expect.objectContaining({ path: "src/a.ts", change: "reverted", before: "bot line" })]);
    expect(result.cursor?.iid).toBe(12);
  });

  it("recognises the bot by its Co-authored-by trailer", () => {
    const bot = { name: "CI Agent", email: "ci-agent@example.com" };
    expect(isBotCommit({ message: "x\n\nCo-authored-by: CI Agent <ci-agent@example.com>" }, bot)).toBe(true);
    expect(isBotCommit({ message: "x\n\nco-authored-by: Someone <CI-AGENT@example.com>" }, bot)).toBe(true);
    expect(isBotCommit({ message: "x\n\nCo-authored-by: Bob <bob@example.com>" }, bot)).toBe(false);
    expect(isBotCommit({ message: "mentions ci-agent@example.com in the body" }, bot)).toBe(false);
  });
});

describe("budgets cut at MR boundaries (§2.2.4, §2.2.9)", () => {
  it("stops before the MR that would pass the input cap; the cursor stays on the last processed MR", async () => {
    const comment = (id: number) => ({ id: `d${id}`, notes: [human(id, "这一条评论足够长，可以算作一条有内容的人工评审意见。".repeat(20))] });
    const gitlab = fakeGitLab({
      merged: [mergeRequest(12, "2026-11-15T00:00:00.000Z"), mergeRequest(13, "2026-11-16T00:00:00.000Z")],
      discussions: { 12: [comment(1)], 13: [comment(2)] },
    });
    const result = await collect(gitlab, { state: { runInputTokenCap: 600 } });
    expect(result.input.window.mergeRequests).toEqual([12]);
    expect(result.cursor).toEqual({ at: "2026-11-15T00:00:00.000Z", iid: 12 });
    expect(result.truncated).toBe(true);
    expect(result.notes.join("\n")).toContain("!13");
  });

  it("counts blamed files per MR: the next MR waits when it does not fit in 40", async () => {
    const files = (prefix: string, count: number): GitLabFileDiff[] => Array.from({ length: count }, (_, index) => ({
      old_path: `${prefix}/${index}.ts`, new_path: `${prefix}/${index}.ts`, diff: "@@ -1,0 +1,1 @@\n+const x = 1;\n",
    }));
    const commit = (id: string) => ({ id, message: "fix\n\nCo-authored-by: CI Agent <ci-agent@example.com>" });
    const gitlab = fakeGitLab({
      merged: [mergeRequest(12, "2026-11-15T00:00:00.000Z"), mergeRequest(13, "2026-11-16T00:00:00.000Z")],
      commits: { 12: [commit("aaaa1111"), { id: "h1", message: "human" }], 13: [commit("bbbb2222"), { id: "h2", message: "human" }] },
      commitDiffs: { aaaa1111: files("a", 30), bbbb2222: files("b", 20) },
    });
    const result = await collect(gitlab);
    expect(result.input.window.mergeRequests).toEqual([12]);
    expect(result.notes.join("\n")).toContain("blame 文件预算");
  });

  it("handles an MR over 40 files on its own, the 40 with the most bot lines, and says what it skipped", async () => {
    const files: GitLabFileDiff[] = Array.from({ length: 45 }, (_, index) => ({
      old_path: `a/${index}.ts`, new_path: `a/${index}.ts`, diff: `@@ -1,0 +1,${index + 1} @@\n${Array.from({ length: index + 1 }, () => "+const x = 1;").join("\n")}\n`,
    }));
    const gitlab = fakeGitLab({
      merged: [mergeRequest(482, "2026-11-15T00:00:00.000Z")],
      commits: { 482: [{ id: "aaaa1111", message: "fix\n\nCo-authored-by: CI Agent <ci-agent@example.com>" }, { id: "h1", message: "human" }] },
      commitDiffs: { aaaa1111: files },
      // Every bot line survived: nothing to report, but each kept file is blamed once.
      blameDefault: (path) => [{ commit: { id: "aaaa1111" }, lines: Array.from({ length: Number(/a\/(\d+)\.ts/.exec(path)![1]) + 1 }, () => "const x = 1;") }],
    });
    const result = await collect(gitlab);
    expect(result.input.window.mergeRequests).toEqual([482]);
    expect(result.input.fixRewrites).toEqual([]);
    expect(result.notes).toContain("!482 有 5 个文件超出预算未分析");
    expect(gitlab.getFileBlame).toHaveBeenCalledTimes(40);
    expect(gitlab.getFileBlame).not.toHaveBeenCalledWith(PROJECT.id, "a/0.ts", "head482");
  });
});

describe("diff reading", () => {
  const diff = "@@ -1,4 +1,5 @@\n a\n-b\n+B\n+B2\n c\n d\n@@ -20,2 +21,2 @@\n x\n-y\n+Y\n";

  it("numbers added lines on the new side with the line before each run", () => {
    expect(addedLines(diff)).toEqual([
      { line: 2, text: "B", before: "a" },
      { line: 3, text: "B2", before: "a" },
      { line: 22, text: "Y", before: "x" },
    ]);
    expect(parseUnifiedDiff(diff)).toHaveLength(2);
  });

  it("says whether an old line survived to the final head", () => {
    const diffs: GitLabFileDiff[] = [
      { old_path: "a.ts", new_path: "a.ts", diff },
      { old_path: "gone.ts", new_path: "gone.ts", deleted_file: true },
      { old_path: "big.ts", new_path: "big.ts", too_large: true },
      { old_path: "old.ts", new_path: "new.ts", renamed_file: true },
    ];
    expect(anchorChanged(diffs, "a.ts", 2)).toBe(true);
    expect(anchorChanged(diffs, "a.ts", 3)).toBe(false);
    expect(anchorChanged(diffs, "a.ts", 10)).toBe(false);
    expect(anchorChanged(diffs, "a.ts", 21)).toBe(true);
    expect(anchorChanged(diffs, "gone.ts", 1)).toBe(true);
    expect(anchorChanged(diffs, "big.ts", 1)).toBeUndefined();
    expect(anchorChanged(diffs, "old.ts", 1)).toBe(false);
    expect(anchorChanged(diffs, "untouched.ts", 1)).toBe(false);
  });
});
