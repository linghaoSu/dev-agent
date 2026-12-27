import { GitLabRequestError } from "../packages/gitlab/src/index.ts";
import { describe, expect, it, vi } from "vitest";

import { PROFILE_OUTPUT_FILTER_RESULT_KEY, type Task } from "../packages/shared/src/index.ts";
import type { CreateMergeRequestDiscussionRequest, CreateNoteRequest } from "../packages/gitlab/src/index.ts";
import { InMemoryProfileEmbeddingStore } from "../apps/server/src/store-profile-embeddings.ts";
import {
  anchoredSnippet,
  chooseSearchModel,
  PROFILE_FILTER_SECURITY_TERMS,
  rejectedFindingScope,
  filteringMatch,
  findingEmbeddingText,
  isFilterExempt,
  outputFilterStats,
  pathScopeIntersects,
  ProfileOutputFilterService,
} from "../apps/server/src/modules/project-profile/output-filter.ts";
import { projectProfileScope } from "../apps/server/src/project-profile.ts";
import { GitLabReporter, type ReviewComment } from "../apps/server/src/reporter.ts";
import { profileFilterSummaryLine } from "../apps/server/src/modules/project-profile/writeback-hooks.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { modelCredentialPort } from "../apps/server/src/model-credentials.ts";

/** The platform's model credential port (P2-2); the Copilot manager as the service's own was before. */
// The Copilot link is the model credential port's material since 1.6 C5b, no longer the service's.
const portsFor = (store: InMemoryStore, copilot?: Parameters<typeof modelCredentialPort>[0]["copilot"]) =>
  () => ({ modelCredentials: modelCredentialPort({ store, ...(copilot ? { copilot } : {}) }) });

/** The Copilot credential the project's reviews ran with (1.5 R2: embeddings no longer use the deployment-level link). */
const REVIEW_CREDENTIAL_ID = "cred-review-copilot";
async function seedReviewCredential(store: InMemoryStore): Promise<void> {
  await store.createCredential({ id: REVIEW_CREDENTIAL_ID, method: "copilot", label: "review-copilot", ownerGitlabUserId: 42, ownerUsername: "alice", encryptedMaterial: new Uint8Array([1]) });
  await store.createCredentialBinding({ credentialId: REVIEW_CREDENTIAL_ID, targetKind: "project", targetRef: "7", boundByUserId: 42 });
}

/** project-profile-design §2.2.8 / §2.2.10: the output-side filter. */

const sample = (sourceId: string, pathScope: string[], extra: Partial<{ sourceKind: "rejected_finding" | "avoid_rule" }> = {}) => ({
  id: sourceId, projectId: 7, sourceKind: extra.sourceKind ?? ("rejected_finding" as const), sourceId, text: sourceId, pathScope, model: "m", dims: 2, weight: 1, createdAt: "2026-11-01T00:00:00.000Z",
});

describe("pure decisions", () => {
  it("intersects a finding's path with a sample's scope; empty scope is the whole project", () => {
    expect(pathScopeIntersects("src/a.ts", [])).toBe(true);
    expect(pathScopeIntersects(undefined, [])).toBe(true);
    expect(pathScopeIntersects(undefined, ["src/**"])).toBe(false);
    expect(pathScopeIntersects("src/views/List.vue", ["src/views/**"])).toBe(true);
    expect(pathScopeIntersects("src/views/List.vue", ["**/*.vue"])).toBe(true);
    expect(pathScopeIntersects("src/api/a.ts", ["src/views/**"])).toBe(false);
    expect(pathScopeIntersects("src/a.ts", ["src/a.ts"])).toBe(true);
  });

  it("scopes a rejected finding to its directory, a root file to the whole project", () => {
    expect(rejectedFindingScope("src/views/invoice/InvoiceList.vue")).toEqual(["src/views/invoice/**"]);
    expect(rejectedFindingScope("README.md")).toEqual([]);
    expect(rejectedFindingScope(undefined)).toEqual([]);
    expect(pathScopeIntersects("src/views/invoice/ExportDialog.vue", rejectedFindingScope("src/views/invoice/InvoiceList.vue"))).toBe(true);
    expect(pathScopeIntersects("src/views/order/List.vue", rejectedFindingScope("src/views/invoice/InvoiceList.vue"))).toBe(false);
  });

  it("never filters high / critical findings, security findings by their text, or findings citing a MUST rule", () => {
    const context = { injectedSeqs: [1, 2], mustSeqs: new Set([1]) };
    // The review protocol's categories: issue / suggestion / question / nitpick — no `security`.
    const finding = (patch: Partial<ReviewComment>): ReviewComment => ({ title: "命名可以更清楚", body: "变量名 data 太泛。", category: "issue", severity: "low", ...patch });
    expect(isFilterExempt(finding({}), context)).toBe(false);
    expect(isFilterExempt(finding({ severity: "high" }), context)).toBe(true);
    expect(isFilterExempt(finding({ severity: "Critical" }), context)).toBe(true);
    expect(isFilterExempt(finding({ severity: "严重" }), context)).toBe(true);
    expect(isFilterExempt(finding({ severity: "medium" }), context)).toBe(false);
    expect(isFilterExempt(finding({ title: "拼接 SQL 存在 SQL 注入风险" }), context)).toBe(true);
    expect(isFilterExempt(finding({ body: "这里直接渲染用户输入，可能 XSS。" }), context)).toBe(true);
    expect(isFilterExempt(finding({ body: "接口没有校验调用者，存在越权。" }), context)).toBe(true);
    expect(isFilterExempt(finding({ body: "token 泄露到了前端日志" }), context)).toBe(true);
    expect(isFilterExempt(finding({ category: "suggestion", body: "The handler builds a shell string: command injection." }), context)).toBe(true);
    expect(isFilterExempt(finding({ body: "Fetching a user-supplied URL server-side is an SSRF vector." }), context)).toBe(true);
    // Whole words for ASCII terms: `source` is not RCE.
    expect(isFilterExempt(finding({ body: "Read the source of truth from props." }), context)).toBe(false);
    expect(isFilterExempt(finding({ profileRuleIds: ["P-1"] }), context)).toBe(true);
    expect(isFilterExempt(finding({ profileRuleIds: ["P-2"] }), context)).toBe(false);
    // Citing a rule the task was not given counts for nothing.
    expect(isFilterExempt(finding({ profileRuleIds: ["P-1"] }), { injectedSeqs: [], mustSeqs: new Set([1]) })).toBe(false);
    expect(PROFILE_FILTER_SECURITY_TERMS).toEqual(expect.arrayContaining(["SQL 注入", "XSS", "CSRF", "SSRF", "越权", "鉴权", "认证绕过", "提权", "敏感信息", "密钥", "token 泄露", "凭证", "反序列化", "路径穿越", "RCE", "命令注入", "权限"]));
  });

  it("switches the search model only once the new model has every sample", () => {
    const models = [{ model: "old", count: 40 }, { model: "new", count: 12 }];
    expect(chooseSearchModel(models, "new", 40)).toBe("old");
    expect(chooseSearchModel([{ model: "old", count: 40 }, { model: "new", count: 40 }], "new", 40)).toBe("new");
    expect(chooseSearchModel([{ model: "new", count: 12 }], "new", 40)).toBe("new");
    expect(chooseSearchModel([{ model: "old", count: 3 }], "new", 40)).toBe("old");
    expect(chooseSearchModel([], "new", 0)).toBeUndefined();
    expect(chooseSearchModel([{ model: "new", count: 5 }, { model: "old", count: 9 }], "new", 3)).toBe("new");
  });

  it("picks the most similar in-scope sample at or above the threshold", () => {
    const matches = [
      { sample: sample("out-of-scope", ["src/api/**"]), similarity: 0.97 },
      { sample: sample("in-scope", ["src/views/**"]), similarity: 0.88 },
      { sample: sample("below", []), similarity: 0.8 },
    ];
    expect(filteringMatch(matches, "src/views/List.vue", 0.85)?.sample.sourceId).toBe("in-scope");
    expect(filteringMatch(matches, "src/views/List.vue", 0.9)).toBeUndefined();
    expect(filteringMatch(matches, "lib/x.ts", 0.75)?.sample.sourceId).toBe("below");
    expect(filteringMatch(matches, "src/views/List.vue", 0.88)?.sample.sourceId).toBe("in-scope");
  });

  it("embeds title, body and the anchored code", () => {
    const diff = { files: [{ fileId: "f1", oldPath: "src/a.ts", newPath: "src/a.ts", change: "modified", binary: false, generated: false, hunks: [{ hunkId: "h1", oldStart: 1, oldLines: 0, newStart: 38, newLines: 6, lines: [38, 39, 40, 41, 42, 43].map((newLine) => ({ kind: "add" as const, newLine, text: `line ${newLine}` })) }] }] } as never;
    expect(anchoredSnippet(diff, "src/a.ts", 40)).toBe("line 38\nline 39\nline 40\nline 41\nline 42");
    expect(findingEmbeddingText({ title: "补日志", body: "catch 之后补一条日志" }, "line 40")).toBe("补日志\ncatch 之后补一条日志\n\nline 40");
  });

  it("counts filtered and restored findings of the last 30 days and the latest failure", () => {
    const finding = (overridden: boolean) => ({ index: 0, title: "t", body: "b", similarity: 0.9, sample: { kind: "rejected_finding" as const, id: "o1", text: "x" }, ...(overridden ? { overriddenBy: { at: "2026-11-10T00:00:00.000Z" } } : {}) });
    const task = (id: string, result: unknown) => ({ id, createdAt: "2026-11-10T00:00:00.000Z", payload: { [PROFILE_OUTPUT_FILTER_RESULT_KEY]: result } });
    const stats = outputFilterStats([
      task("a", { at: "2026-11-10T00:00:00.000Z", checked: 3, filteredFindings: [finding(false), finding(true)] }),
      task("b", { at: "2026-11-12T00:00:00.000Z", checked: 0, filteredFindings: [], error: "embedding 网关超时（15000ms）" }),
      task("c", { at: "2026-09-01T00:00:00.000Z", checked: 1, filteredFindings: [finding(false)] }),
    ], "2026-10-18T00:00:00.000Z");
    expect(stats).toMatchObject({ filtered: 2, restored: 1, lastFailure: { taskId: "b", message: "embedding 网关超时（15000ms）" } });
    expect(stats.hits.get("rejected_finding\0o1")).toBe(2);
  });
});

/** Two-dimensional fake embeddings: the text decides the direction. */
function fakeCopilot(directions: Record<string, [number, number]>, options: { fail?: Error } = {}) {
  return {
    createEmbeddings: vi.fn(async (input: { input: readonly string[] }) => {
      if (options.fail) throw options.fail;
      return {
        data: input.input.map((text) => {
          const key = Object.keys(directions).find((candidate) => text.includes(candidate));
          return key ? directions[key]! : [0, 1];
        }),
        promptTokens: 10 * input.input.length,
        model: "m",
      };
    }),
    listEmbeddingModels: vi.fn(async () => ({ models: [], fetchedAt: "" })),
  };
}

async function reviewTask(store: InMemoryStore, payload: Record<string, unknown> = {}): Promise<Task> {
  const { task } = await store.tryCreateTask({
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: 7, pathWithNamespace: "fe/app" },
    mergeRequest: { iid: 482, title: "feat", sourceBranch: "f", targetBranch: "main", webUrl: "https://gitlab.example/fe/app/-/merge_requests/482" },
    agent: "codex",
    payload: { providerResolved: { actual: "copilot", credentialId: REVIEW_CREDENTIAL_ID }, ...payload },
  });
  return task;
}

async function setup(options: { enabled?: boolean; ready?: boolean; fail?: Error } = {}) {
  const store = new InMemoryStore();
  await seedReviewCredential(store);
  await store.updateProfileSettings(projectProfileScope(7), { outputFilterEnabled: options.enabled ?? true, outputFilterThreshold: 0.85 });
  const embeddings = new InMemoryProfileEmbeddingStore(options.ready === false ? "extension_missing" : "ready");
  if (options.ready !== false) {
    await embeddings.upsert({ projectId: 7, sourceKind: "rejected_finding", sourceId: "o-log", text: "这里 catch 之后建议补一条日志", pathScope: ["src/views/invoice/**"], model: "text-embedding-3-small", embedding: [1, 0] });
  }
  const copilot = fakeCopilot({ "补一条日志": [1, 0.05], "安全": [1, 0], "其他文件": [1, 0] }, options.fail ? { fail: options.fail } : {});
  const service = new ProfileOutputFilterService({ store, embeddings, gitlabUrl: "https://gitlab.example", publicBaseUrl: "https://bot.example", ports: portsFor(store, copilot) });
  return { store, embeddings, copilot, service };
}

const comments: ReviewComment[] = [
  { title: "建议补一条日志", body: "exportInvoices 失败时补一条日志", category: "issue", severity: "low", location: { path: "src/views/invoice/InvoiceList.vue", line: 40 } },
  // A real-protocol security finding: category `issue`, recognised by its text.
  { title: "日志里打出了 token", body: "token 泄露到浏览器控制台，任何人都能看到。", category: "issue", severity: "medium", location: { path: "src/views/invoice/InvoiceList.vue", line: 41 } },
  { title: "其他文件也补一条日志", body: "x", category: "issue", location: { path: "src/views/order/Other.vue", line: 3 } },
  { title: "导出失败没有提示", body: "loading 不会结束", category: "issue", location: { path: "src/views/invoice/InvoiceList.vue", line: 43 } },
];

describe("ProfileOutputFilterService.filterReview", () => {
  it("filters a similar in-scope finding, exempts security, keeps out-of-scope and dissimilar ones", async () => {
    const { store, service, copilot } = await setup();
    const task = await reviewTask(store);

    const outcome = await service.filterReview({ task, comments });

    expect(outcome?.indexes).toEqual([0]);
    expect(outcome?.result).toMatchObject({ model: "text-embedding-3-small", threshold: 0.85, checked: 3 });
    expect(outcome?.result.filteredFindings[0]).toMatchObject({
      index: 0, title: "建议补一条日志", path: "src/views/invoice/InvoiceList.vue", line: 40, category: "issue", severity: "low",
      sample: { kind: "rejected_finding", id: "o-log", text: "这里 catch 之后建议补一条日志" },
    });
    expect(outcome!.result.filteredFindings[0]!.similarity).toBeGreaterThanOrEqual(0.85);
    // Security was never sent to the embedding endpoint.
    expect(copilot.createEmbeddings.mock.calls[0]![0].input).toHaveLength(3);
    const events = (await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z")).filter((event) => event.taskId === task.id);
    expect(events).toEqual([expect.objectContaining({ phase: "profile_embedding", totalTokens: 30 })]);
  });

  it("does nothing when the filter is off", async () => {
    const { store, service, copilot } = await setup({ enabled: false });
    expect(await service.filterReview({ task: await reviewTask(store), comments })).toBeUndefined();
    expect(copilot.createEmbeddings).not.toHaveBeenCalled();
  });

  it("lets everything through with a warning and the reason when embedding fails", async () => {
    const { store, service } = await setup({ fail: new Error("Copilot embeddings unavailable: HTTP 503") });
    const task = await reviewTask(store);
    const outcome = await service.filterReview({ task, comments });
    expect(outcome).toMatchObject({ indexes: [], result: { filteredFindings: [], error: "Copilot embeddings unavailable: HTTP 503" } });
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContainEqual(expect.stringContaining("warning: 项目画像输出侧过滤未生效，全部意见照常发布"));
  });

  it("lets everything through when pgvector is not ready", async () => {
    const { store, service, copilot } = await setup({ ready: false });
    const outcome = await service.filterReview({ task: await reviewTask(store), comments });
    expect(outcome?.result.error).toContain("数据库未安装 pgvector 扩展");
    expect(copilot.createEmbeddings).not.toHaveBeenCalled();
  });

  it("lets everything through when the whole step exceeds its time budget", async () => {
    const store = new InMemoryStore();
    await seedReviewCredential(store);
    await store.updateProfileSettings(projectProfileScope(7), { outputFilterEnabled: true });
    const embeddings = new InMemoryProfileEmbeddingStore();
    await embeddings.upsert({ projectId: 7, sourceKind: "avoid_rule", sourceId: "r", text: "x", pathScope: [], model: "text-embedding-3-small", embedding: [1, 0] });
    const copilot = { createEmbeddings: vi.fn(() => new Promise<never>(() => undefined)), listEmbeddingModels: vi.fn() };
    const service = new ProfileOutputFilterService({ store, embeddings, timeoutMs: 20, ports: portsFor(store, copilot as never) });
    const outcome = await service.filterReview({ task: await reviewTask(store), comments });
    expect(outcome?.result.error).toContain("输出侧过滤超时");
  });

  it("ignores the vector of an avoid rule that is no longer an active avoid rule", async () => {
    const { store, service, embeddings } = await setup();
    const rule = await store.createProfileRule(projectProfileScope(7), {
      title: "不要提日志", body: "补一条日志之类的意见不要提", category: "style", strength: "avoid", pathGlobs: [], languages: [], triggers: ["review"], examples: {}, pinned: false, status: "disabled", origin: "manual", createdBy: {},
    });
    await embeddings.deleteSources(7, "rejected_finding", ["o-log"]);
    await embeddings.upsert({ projectId: 7, sourceKind: "avoid_rule", sourceId: rule.id, text: "不要提日志", pathScope: [], model: "text-embedding-3-small", embedding: [1, 0] });
    const outcome = await service.filterReview({ task: await reviewTask(store), comments });
    expect(outcome?.indexes).toEqual([]);
  });
});

describe("ProfileOutputFilterService.searchModel", () => {
  it("keeps searching with the old model until the new one has a vector for every rejected finding and avoid rule", async () => {
    const store = new InMemoryStore();
    const embeddings = new InMemoryProfileEmbeddingStore();
    const decidedAt = new Date().toISOString();
    await store.recordFindingOutcomes([0, 1].map((findingIndex) => ({ projectId: 7, mergeRequestIid: 1, reviewTaskId: "r", findingIndex, excerpt: `意见 ${findingIndex}`, outcome: "rejected" as const, signal: "resolved_unchanged" as const, decidedAt })));
    const outcomes = await store.listFindingOutcomes(7);
    for (const outcome of outcomes) await embeddings.upsert({ projectId: 7, sourceKind: "rejected_finding", sourceId: outcome.id, text: outcome.excerpt!, pathScope: [], model: "old", embedding: [1, 0] });
    await embeddings.upsert({ projectId: 7, sourceKind: "rejected_finding", sourceId: outcomes[0]!.id, text: outcomes[0]!.excerpt!, pathScope: [], model: "new", embedding: [1, 0, 0] });
    const service = new ProfileOutputFilterService({ store, embeddings, ports: portsFor(store) });
    expect(await service.searchModel(7, "new")).toBe("old");
    await embeddings.upsert({ projectId: 7, sourceKind: "rejected_finding", sourceId: outcomes[1]!.id, text: outcomes[1]!.excerpt!, pathScope: [], model: "new", embedding: [0, 1, 0] });
    expect(await service.searchModel(7, "new")).toBe("new");
  });
});

describe("ProfileOutputFilterService.syncSamples", () => {
  it("embeds new rejected findings and live avoid rules, drops stale rules, and records usage on the harvest task", async () => {
    const { store, service, embeddings } = await setup();
    // The project's reviews ran on a Copilot credential: the samples are embedded with it too.
    await reviewTask(store);
    await embeddings.deleteSources(7, "rejected_finding", ["o-log"]);
    await embeddings.upsert({ projectId: 7, sourceKind: "avoid_rule", sourceId: "deleted-rule", text: "old", pathScope: [], model: "text-embedding-3-small", embedding: [0, 1] });
    await store.createProfileRule(projectProfileScope(7), {
      title: "不要提格式意见", body: "空行、属性顺序", category: "style", strength: "avoid", pathGlobs: ["**/*.vue"], languages: [], triggers: ["review"], examples: {}, pinned: false, status: "active", origin: "manual", createdBy: {},
    });
    await store.recordFindingOutcomes([
      { projectId: 7, mergeRequestIid: 471, reviewTaskId: "r1", findingIndex: 0, path: "src/a.ts", excerpt: "建议补一条日志", outcome: "rejected", signal: "resolved_unchanged", decidedAt: new Date().toISOString() },
      { projectId: 7, mergeRequestIid: 471, reviewTaskId: "r1", findingIndex: 1, excerpt: "认可的", outcome: "accepted", signal: "fixed", decidedAt: new Date().toISOString() },
    ]);
    const { task } = await store.tryCreateTask({ trigger: "PROFILE_HARVEST", project: { id: 7, pathWithNamespace: "fe/app" }, agent: "codex", payload: {}, dedupeSuffix: "d" });

    const result = await service.syncSamples(7, task.id);

    expect(result).toEqual({ added: 2, removed: 1 });
    const rows = await embeddings.list(7);
    expect(rows.map((row) => [row.sourceKind, row.pathScope])).toEqual(expect.arrayContaining([["avoid_rule", ["**/*.vue"]], ["rejected_finding", ["src/**"]]]));
    expect(rows).toHaveLength(2);
    // A second run has nothing to do.
    expect(await service.syncSamples(7, task.id)).toEqual({ added: 0, removed: 0 });
  });

  it("reports an error instead of throwing when the credential is unusable", async () => {
    const store = new InMemoryStore();
    await store.updateProfileSettings(projectProfileScope(7), { outputFilterEnabled: true });
    await store.recordFindingOutcomes([{ projectId: 7, mergeRequestIid: 1, reviewTaskId: "r", findingIndex: 0, excerpt: "x", outcome: "rejected", signal: "replied_disagree", decidedAt: new Date().toISOString() }]);
    const service = new ProfileOutputFilterService({ store, embeddings: new InMemoryProfileEmbeddingStore(), ports: portsFor(store) });
    const result = await service.syncSamples(7, "t");
    expect(result.added).toBe(0);
    expect(result.error).toContain("没有可用于 embedding 的凭证");
  });
});

describe("reporter with filtered findings", () => {
  const review = JSON.stringify({
    type: "item.completed",
    item: {
      type: "agent_message",
      text: ["```json", JSON.stringify({
        changeSummary: "发票列表支持批量导出",
        comments: [
          { title: "建议补一条日志", body: "catch 之后补日志", category: "correctness", severity: "low", location: { path: "src/InvoiceList.vue", line: 40 } },
          { title: "导出失败没有提示", body: "loading 不会结束", category: "correctness", severity: "medium", location: { path: "src/InvoiceList.vue", line: 43 } },
        ],
      }), "```"].join("\n"),
    },
  }) + "\n";

  const task: Task = {
    id: "task-1", trigger: "MR_ASSIGNED_REVIEW", status: "COMPLETED", project: { id: 7, pathWithNamespace: "fe/app" },
    mergeRequest: { iid: 482, title: "feat", sourceBranch: "f", targetBranch: "main" }, agent: "codex", dedupeKey: "k", payload: {}, createdAt: new Date(0).toISOString(),
  } as Task;

  it("does not publish filtered findings, does not name them in the summary, and adds one count line", async () => {
    const notes: CreateNoteRequest[] = [];
    const discussions: CreateMergeRequestDiscussionRequest[] = [];
    const reporter = new GitLabReporter({
      createMergeRequestNote: async (request) => { notes.push(request); },
      createIssueNote: async () => undefined,
      createMergeRequestDiscussion: async (request) => { discussions.push(request); return { id: "d1", notes: [{ id: 9 }] } as never; },
    }, "https://bot.example");

    // The profile's writeback hook gives the indexes and the line; the reporter takes them as neutral options (1.2 P3-1).
    await reporter.reportSuccess(task, [review], {
      hiddenFindingIndexes: [0],
      footerLines: [profileFilterSummaryLine(1, "https://bot.example/reviews/v1")],
    });

    expect(discussions).toHaveLength(1);
    expect(discussions[0]!.body).toContain("导出失败没有提示");
    expect(notes[0]!.body).not.toContain("建议补一条日志");
    expect(notes[0]!.body.trimEnd().endsWith("另有 1 条意见因与本项目已否决的意见相似而未发布，[在控制台查看](https://bot.example/reviews/v1)。")).toBe(true);
  });

  it("keeps the summary line to a count and a link", () => {
    expect(profileFilterSummaryLine(3, "https://bot.example/?task=t")).toBe("另有 3 条意见因与本项目已否决的意见相似而未发布，[在控制台查看](https://bot.example/?task=t)。");
  });

  it("exposes the comments it would publish without touching GitLab", () => {
    const createMergeRequestDiscussion = vi.fn();
    const reporter = new GitLabReporter({ createMergeRequestNote: vi.fn(), createIssueNote: vi.fn(), createMergeRequestDiscussion }, "https://bot.example");
    expect(reporter.reviewCommentsFor(task, [review])?.map((comment) => comment.title)).toEqual(["建议补一条日志", "导出失败没有提示"]);
    expect(createMergeRequestDiscussion).not.toHaveBeenCalled();
  });

  it("republishes a restored finding in the original format with who restored it, falling back to a general discussion", async () => {
    const requests: CreateMergeRequestDiscussionRequest[] = [];
    const reporter = new GitLabReporter({
      createMergeRequestNote: vi.fn(),
      createIssueNote: vi.fn(),
      getMergeRequest: async () => ({ diff_refs: { base_sha: "b", start_sha: "s", head_sha: "h" } }) as never,
      createMergeRequestDiscussion: async (request) => {
        requests.push(request);
        if (request.position) throw new GitLabRequestError(400, JSON.stringify({ message: { line_code: ["is invalid"] } }));
        return { id: "d2", notes: [{ id: 77 }] } as never;
      },
    }, "https://bot.example");
    const result = await reporter.publishRestoredFinding(
      { ...task, mergeRequest: { ...task.mergeRequest!, webUrl: "https://gitlab.example/fe/app/-/merge_requests/482" } },
      { title: "建议补一条日志", body: "catch 之后补日志", category: "correctness", severity: "low", path: "src/InvoiceList.vue", line: 40 },
      "li.wei",
    );
    expect(requests).toHaveLength(2);
    expect(requests[1]!.position).toBeUndefined();
    expect(requests[1]!.body).toContain("建议补一条日志");
    expect(requests[1]!.body).toContain("此意见曾被项目画像过滤，已由 @li.wei 恢复");
    expect(result.noteUrl).toBe("https://gitlab.example/fe/app/-/merge_requests/482#note_77");
  });
});
