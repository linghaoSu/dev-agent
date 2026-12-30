import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { reviewViewHoverLaneHandler } from "../apps/server/src/modules/review-view/hover-lane.ts";
import { planHoverTargets } from "../apps/server/src/modules/review-view/hover-index.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import type { DiffSnapshot } from "../packages/shared/src/index.ts";
import { SubstrateMixedViewHover } from "../apps/server/src/modules/review-view/view-hover-mixed.ts";
import { SubstrateViewHoverDispatcher } from "../apps/server/src/runtime/substrate/view-hover-dispatch.ts";
import { SubstrateActorService, substrateActorName } from "../apps/server/src/runtime/substrate/actor-service.ts";
import type { ActorRun, ActorRunStore } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateControlError } from "../packages/runner/src/substrate/control.ts";
import { hoverPreparedCacheKey } from "../apps/server/src/runtime/substrate/hover-prepared-cache.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

describe("Substrate bundled hover lane", () => {
  it.each(["ts", "go", "vue"] as const)("passes saved %s targets to native extraction and persists the existing typed result without a local snapshot", async language => {
    const store = new InMemoryStore();
    const project = { id: 8, pathWithNamespace: "sample/project" };
    const mergeRequest = { iid: 2, sourceBranch: "topic", targetBranch: "main" };
    const headSha = "a".repeat(40), baseSha = "b".repeat(40), generation = 1;
    const diff: DiffSnapshot = { headSha, baseSha, startSha: baseSha, truncated: false, files: [{
      fileId: "f1", oldPath: null, newPath: `source.${language}`, change: "added", binary: false, generated: false,
      additions: 1, deletions: 0, oldLineCount: null, newLineCount: 1, truncated: false,
      hunks: [{ hunkId: "f1.h1", oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, header: "",
        lines: [{ kind: "add", newLine: 1, text: language === "go" ? "package source" : language === "vue" ? "<template />" : "export const x = 1;" }] }],
    }] };
    const { view } = await store.createReviewView({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation,
      reviewTaskId: "review", status: "GENERATING", headSha, startSha: baseSha, baseSha });
    await store.updateReviewView(view.id, { status: "READY", diff, viewTaskId: "generator" });
    const task = await store.createTask({ trigger: "MR_REVIEW_VIEW_HOVER", project, mergeRequest, generation, headSha, agent: "codex",
      payload: { reviewViewHover: { viewId: view.id, reviewTaskId: "review", viewTaskId: "generator", handoff: "published" } },
    });
    const run = vi.fn(async () => ({ status: "ready" as const,
      result: { ...(language === "go" ? { go: { version: "go1.27.1" } } : { typescript: { from: "bundled", version: "5.9.3" } }),
        ...(language === "vue" ? { vue: { version: "2.1.10" } } : {}),
        head: { files: {}, diagnostics: [], unindexed: [] } } }));
    const config = loadConfig({ GITLAB_URL: "https://gitlab.example.test", GITLAB_FE_PR_TOKEN: "fixture" });
    const snapshotWorkspace = vi.fn();
    const markExecuting = vi.fn();
    const { targets } = planHoverTargets(diff);
    const ctx = { task, runOwner: "owner", signal: new AbortController().signal, markExecuting, snapshotWorkspace };
    let result: unknown;
    const handler = reviewViewHoverLaneHandler({ store, config, hoverDiffs: undefined, nativeViewHover: { language, run, supports: () => true },
      computeHover: () => async (_input, deps) => { result = await deps.scopedExtract?.(targets, 30_000); } });
    const ports = { containers: { cancellable: () => ({ run: vi.fn(), kill: vi.fn() }) } } as unknown as ModulePorts;
    expect(await handler.run(ctx, ports)).toEqual({ status: "COMPLETED" });
    expect(run).toHaveBeenCalledWith(ctx, expect.objectContaining({ diff, targets, budgetMs: 30_000,
      references: { budgetMs: 30_000, maxSymbols: 400, maxPerSymbol: 100, maxPackages: 200 } }));
    expect(result).toMatchObject(language === "ts" ? { head: { bundledWithoutProjectDependencies: true } }
      : language === "go" ? { go: { version: "go1.27.1" } } : { vue: { version: "2.1.10" } });
    expect(markExecuting).toHaveBeenCalledOnce();
    expect(snapshotWorkspace).not.toHaveBeenCalled();
  });
});

describe("native early hover preparation", () => {
  it("dispatches the ordinary prewarm task before a view exists without a local workspace", async () => {
    const store = new InMemoryStore();
    const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
    const project = { id: 8, pathWithNamespace: "sample/project" };
    const mergeRequest = { iid: 2, sourceBranch: "topic", targetBranch: "main" };
    const reviewInput = { project, mergeRequest, generation: 1, headSha, agent: "codex" as const };
    const source = await store.createTask({ ...reviewInput, trigger: "MR_ASSIGNED_REVIEW", payload: {} });
    const task = await store.createTask({ ...reviewInput, trigger: "MR_REVIEW_VIEW_HOVER",
      payload: { reviewViewHover: { reviewTaskId: source.id, prewarm: { baseSha, startSha } } } });
    const runPrewarm = vi.fn(async () => ({ status: "prewarmed" as const, preparedRoots: 2 }));
    const run = vi.fn();
    const snapshotWorkspace = vi.fn();
    const markExecuting = vi.fn();
    const signal = new AbortController().signal;
    const ctx = { task, runOwner: "owner", signal, markExecuting, snapshotWorkspace };
    const config = loadConfig({ GITLAB_URL: "https://gitlab.example.test", GITLAB_FE_PR_TOKEN: "fixture" });
    const handler = reviewViewHoverLaneHandler({ store, config, hoverDiffs: undefined,
      nativeViewHover: { language: "go", runPrewarm, run, supports: () => true } });
    const ports = { containers: { cancellable: () => ({ run: vi.fn(), kill: vi.fn() }) } } as unknown as ModulePorts;
    expect(await handler.run(ctx, ports)).toEqual({ status: "COMPLETED", log: "包代理预热完成（2 处）" });
    const bundled = reviewViewHoverLaneHandler({ store, config, hoverDiffs: undefined,
      nativeViewHover: { language: "ts", runPrewarm, run, supports: () => true } });
    expect(await bundled.run(ctx, ports)).toEqual({ status: "COMPLETED", log: "使用镜像内置 TypeScript，无需预热项目依赖" });
    expect(runPrewarm).toHaveBeenCalledOnce();
    expect(runPrewarm).toHaveBeenCalledWith(ctx, expect.objectContaining({ baseSha, startSha, budgetMs: expect.any(Number) }));
    expect(run).not.toHaveBeenCalled();
    expect(snapshotWorkspace).not.toHaveBeenCalled();
    expect(markExecuting).toHaveBeenCalledOnce();
  });
});


it.each([false, true])("publishes an authenticated checkpoint with reviewStoreOnly=%s and preserves the Actor cap", async reviewStoreOnly => {
  const store = new InMemoryStore();
  const project = { id: 18, pathWithNamespace: "sample/cache" };
  const mergeRequest = { iid: 2, sourceBranch: "topic", targetBranch: "main" };
  const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
  const runId = "view-prewarm-" + "a".repeat(40);
  const dependencyDigest = "d".repeat(64), templateUid = "12345678-1234-1234-1234-123456789012";
  const task = await store.createTask({ project, mergeRequest, headSha, generation: 1, trigger: "MR_REVIEW_VIEW_HOVER",
    agent: "codex", payload: { reviewViewHover: { reviewTaskId: "review", prewarm: { baseSha, startSha } } } });
  const prior = { runId, taskId: task.id, targetSha: headSha, actor: { atespace: "ci", name: "producer" },
    actorTemplate: { atespace: "ci", name: "go-cache" }, templateVersion: "fixture", planHash: "fixture",
    revision: 4, progress: { state: "running" as const, actorUid: "87654321-1234-1234-1234-123456789012" } };
  const publish = vi.fn().mockResolvedValue({ atespace: "ci", uid: "tag", name: "tag", cacheKey: "cache" });
  const reviewWaiting = vi.fn().mockResolvedValue(false);
  const admissions: boolean[] = [];
  const actors = { start: vi.fn().mockImplementation(async (
    _plan: unknown, _signal: unknown, _owner: unknown, deferResume: () => Promise<boolean>,
  ) => {
    admissions.push(!(await deferResume()));
  }) };
  const get = vi.fn().mockResolvedValue(prior);
  const read = vi.fn();
  if (!reviewStoreOnly) {
    // A digest arrives after allocation but before the first RUNNING poll.
    get.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ ...prior, progress: { state: "starting" } });
    read.mockResolvedValueOnce({ result: null }).mockResolvedValueOnce({ result: null });
  }
  const result = { status: "prewarmed" as const, preparedRoots: 1, dependencyDigest };
  const stage = vi.fn().mockResolvedValue({ runId, headSha, baseSha, startSha });
  const dispatcher = new SubstrateViewHoverDispatcher({
    project, reviewStoreOnly, reviewWaiting, language: reviewStoreOnly ? "vue" : "go", gitlabBaseUrl: "https://gitlab.example.test", actors,
    gitlab: {
      getProject: vi.fn().mockResolvedValue({ id: project.id, path_with_namespace: project.pathWithNamespace }),
      getMergeRequest: vi.fn().mockResolvedValue({ iid: mergeRequest.iid, project_id: project.id, source_project_id: project.id,
        state: "opened", diff_refs: { head_sha: headSha, base_sha: baseSha, start_sha: startSha } }),
    },
    receipts: { stage: vi.fn(), read: vi.fn() },
    prewarmReceipts: {
      stage,
      read: read.mockResolvedValue({ result }),
    },
    plan: vi.fn().mockResolvedValue({ rules: [] }), runs: { get },
    preparedCache: { publisher: { publish }, templateUid: async () => templateUid, imageDigest: "e".repeat(64),
      preparerDigest: "f".repeat(64), networkDigest: "0".repeat(64) },
  });
  const config = loadConfig({ GITLAB_URL: "https://gitlab.example.test", GITLAB_FE_PR_TOKEN: "fixture" });
  const handler = reviewViewHoverLaneHandler({ store, config, hoverDiffs: undefined, nativeViewHover: dispatcher });
  const ctx = { task, runOwner: "owner", signal: new AbortController().signal, markExecuting: vi.fn(), snapshotWorkspace: vi.fn() };
  const ports = { containers: { cancellable: () => ({ run: vi.fn(), kill: vi.fn() }) } } as unknown as ModulePorts;
  const timer = vi.spyOn(AbortSignal, "timeout");
  try {
    expect(await handler.run(ctx, ports)).toEqual({ status: "COMPLETED",
      log: (reviewStoreOnly ? "Vue" : "Go") + " 依赖缓存已保存（1 处）" });
    expect(timer).toHaveBeenCalledWith(reviewStoreOnly ? 360_000 : 300_000);
    expect(stage).toHaveBeenCalledWith({ taskId: task.id, runOwner: "owner" }, expect.objectContaining({ budgetMs: 300_000 }),
      reviewStoreOnly ? "reviewVue" : undefined);
  } finally { timer.mockRestore(); }
  expect(publish).toHaveBeenCalledWith(expect.objectContaining({ producer: prior, runOwner: ctx.runOwner, templateUid,
    scope: expect.objectContaining({ projectId: project.id, headSha, baseSha, startSha, dependencyDigest }) }), expect.any(AbortSignal));
  expect(publish.mock.calls[0]![0].scope.reviewTaskId).toBe(reviewStoreOnly ? undefined : "review");
  expect(admissions).toEqual(reviewStoreOnly ? [] : [true, false]);
  expect(reviewWaiting).toHaveBeenCalledTimes(reviewStoreOnly ? 0 : 1);
  expect(ctx.snapshotWorkspace).not.toHaveBeenCalled();
});

it("restores each Vue review's own cache for two MRs with identical commits and keeps delivery inside the cap", async () => {
  const project = { id: 17, pathWithNamespace: "sample/vue" };
  const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
  const dependencyDigest = "d".repeat(64), templateUid = "12345678-1234-1234-1234-123456789012";
  const diff = { headSha, baseSha, startSha, files: [], truncated: false };
  const targets = [{ fileId: "app", path: "App.vue", oldPath: null, lines: [1], addedLines: [1], deletedLines: [] }];
  const timer = vi.spyOn(AbortSignal, "timeout");
  const run = async (iid: number) => {
    const reviewTaskId = "review-" + iid;
    const mergeRequest = { iid, sourceBranch: "feature-" + iid, targetBranch: "main" };
    const task = await new InMemoryStore().createTask({ project, mergeRequest, headSha, generation: 1, trigger: "MR_REVIEW_VIEW_HOVER",
      agent: "codex", payload: { reviewViewHover: { reviewTaskId, prewarm: { baseSha, startSha } } } });
    const ctx = { task, runOwner: "owner", signal: new AbortController().signal, markExecuting: vi.fn(), snapshotWorkspace: vi.fn() };
    const publish = vi.fn().mockResolvedValue({ uid: "cache-" + iid });
    const get = vi.fn(), stage = vi.fn().mockResolvedValue({ runId: "hover-" + iid });
    const start = vi.fn().mockImplementation(async (_plan: unknown, _signal: AbortSignal, assertOwner: () => Promise<void>) => assertOwner());
    const failure = { status: "workspace-dependencies-required", vueFailure: "base-offline-miss" };
    const dispatcher = new SubstrateViewHoverDispatcher({
      project, language: "vue", partition: "vue", gitlabBaseUrl: "https://gitlab.example.test", actors: { start },
      gitlab: {
        getProject: vi.fn().mockResolvedValue({ id: project.id, path_with_namespace: project.pathWithNamespace }),
        getMergeRequest: vi.fn().mockResolvedValue({ iid, project_id: project.id, source_project_id: project.id,
          state: "opened", diff_refs: { head_sha: headSha, base_sha: baseSha, start_sha: startSha } }),
      },
      receipts: { stage, preparedDependencyDigest: vi.fn().mockResolvedValue(dependencyDigest),
        read: vi.fn().mockResolvedValueOnce({ result: null }).mockResolvedValueOnce({ result: null }).mockResolvedValue({ result: failure }) },
      prewarmReceipts: { stage: vi.fn().mockResolvedValue({ ...diff, runId: "warm-" + iid }),
        read: vi.fn().mockResolvedValue({ result: { status: "prewarmed", preparedRoots: 1, dependencyDigest } }) },
      runs: { get: vi.fn().mockResolvedValueOnce({ progress: { state: "running" } }) },
      plan: vi.fn().mockResolvedValue({ rules: [] }),
      preparedCache: { publisher: { publish }, store: { get }, templateUid: async () => templateUid,
        imageDigest: "e".repeat(64), preparerDigest: "f".repeat(64), networkDigest: "0".repeat(64) },
    });
    await dispatcher.runPrewarm(ctx, { startSha, baseSha, budgetMs: 60_000 });
    const scope = publish.mock.calls[0]![0].scope;
    expect(scope.reviewTaskId).toBe(reviewTaskId);
    const cacheKey = hoverPreparedCacheKey(scope);
    const sourceCache = { uid: "cache-" + iid, cacheKey, name: "tag", atespace: "example" };
    get.mockResolvedValue(sourceCache);
    const hover = { ...ctx, task: { ...task, id: "extract-" + iid, payload: {
      reviewViewHover: { reviewTaskId, viewId: "view-" + iid, viewTaskId: "generator", handoff: "published" },
    } } };
    await expect(dispatcher.run(hover, { targets, diff, budgetMs: 300_000, maxTokensPerFile: 100, fullFileMaxLines: 0 }))
      .resolves.toEqual(failure);
    expect(stage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ budgetMs: 285_000 }), diff, "vue");
    expect(get).toHaveBeenCalledWith(cacheKey, templateUid);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ sourceCache }), expect.any(AbortSignal), expect.any(Function));
    return cacheKey;
  };
  try {
    const [first, second] = await Promise.all([run(2), run(3)]);
    expect(second).not.toBe(first);
    expect(timer).toHaveBeenCalledWith(300_000);
  } finally { timer.mockRestore(); }
});

it.each(["early receipt", "recover", "late receipt", "lost claim"])("reconciles a starting hover Actor on the original Worker: %s", async scenario => {
  const project = { id: 17, pathWithNamespace: "sample/vue" };
  const mergeRequest = { iid: 2, sourceBranch: "topic", targetBranch: "main" };
  const headSha = "a".repeat(40), baseSha = "b".repeat(40);
  const task = await new InMemoryStore().createTask({ project, mergeRequest, headSha, generation: 1,
    trigger: "MR_REVIEW_VIEW_HOVER", agent: "codex", payload: { reviewViewHover: { viewId: "view", reviewTaskId: "review" } } });
  const ctx = { task, runOwner: "owner", signal: new AbortController().signal, markExecuting: vi.fn(), snapshotWorkspace: vi.fn() };
  const diff = { headSha, baseSha, startSha: baseSha, files: [], truncated: false };
  const result = { status: "ready", result: { head: { files: {}, diagnostics: [], unindexed: [] } } };
  const runId = "hover";
  const actor = { atespace: "ci", name: substrateActorName(runId) };
  const actorTemplate = { atespace: "ci", name: "vue" };
  let saved: ActorRun = { runId, taskId: task.id, targetSha: headSha, actor, actorTemplate, planHash: "fixture", templateVersion: "v1",
    revision: 1, progress: { state: "starting", actorUid: "actor", policyUid: "policy" } };
  const reserve = vi.fn(async () => saved);
  const runs: ActorRunStore = { reserve, get: async () => saved, compareAndSet: async (_, revision, progress) => {
    if (revision !== saved.revision) return undefined;
    saved = { ...saved, revision: revision + 1, progress };
    return saved;
  } };
  const assigned = { metadata: { ...actor, uid: "actor", version: "2" }, actorTemplate,
    status: { state: 1, assignedNode: "node", lastAssignedGeneration: 1, workerAssignment: {
      worker: { atespace: "", name: "worker" }, workerNamespace: "ci", workerPool: "pool", workerPod: "pod", workerPodUid: "pod-id",
    } } };
  const resumeActor = vi.fn().mockRejectedValueOnce(new SubstrateControlError("ResumeActor", 4))
    .mockResolvedValue({ actor: { ...assigned, status: { ...assigned.status, state: 2 } }, resumed: true });
  const actors = new SubstrateActorService(runs, {
    getActor: vi.fn().mockResolvedValueOnce({ ...assigned, status: { state: 4, assignedNode: "" } }).mockResolvedValue(assigned),
    getActorEgressPolicy: vi.fn().mockResolvedValue({ metadata: { atespace: "ci", name: "default", uid: "policy" }, rules: [] }),
    resumeActor, createActor: vi.fn(), createActorEgressPolicy: vi.fn(), deleteActor: vi.fn(),
  });
  const plan = vi.fn().mockResolvedValue({ actorTemplate, atespace: "ci", templateVersion: "v1", rules: [] });
  const read = vi.fn().mockImplementation(async () => {
    // The CAS claims exactly one recovery attempt before the final owner check.
    if (saved.revision > 1 && scenario === "lost claim") return undefined;
    const arrived = scenario === "early receipt" ? plan.mock.calls.length > 0
      : scenario === "late receipt" ? saved.revision > 1 : saved.progress.state === "running";
    return { result: arrived ? result : null };
  });
  const dispatcher = new SubstrateViewHoverDispatcher({
    project, language: "vue", gitlabBaseUrl: "https://gitlab.example.test", actors, runs, plan,
    gitlab: {
      getProject: vi.fn().mockResolvedValue({ id: project.id, path_with_namespace: project.pathWithNamespace }),
      getMergeRequest: vi.fn().mockResolvedValue({ iid: mergeRequest.iid, project_id: project.id, source_project_id: project.id,
        state: "opened", sha: headSha }),
    },
    receipts: { stage: vi.fn().mockResolvedValue({ runId }), read },
  });
  const pending = dispatcher.run(ctx, { targets: [], diff, budgetMs: 300_000, maxTokensPerFile: 100, fullFileMaxLines: 0 });
  if (scenario === "lost claim") await expect(pending).rejects.toThrow("Hover claim or published diff changed");
  else await expect(pending).resolves.toEqual(result);
  expect(reserve).toHaveBeenCalledTimes(scenario === "early receipt" ? 0 : 1);
  expect(resumeActor).toHaveBeenCalledTimes(scenario === "early receipt" ? 0 : scenario === "recover" ? 2 : 1);
  if (scenario === "recover") expect(resumeActor.mock.calls[1]).toEqual(resumeActor.mock.calls[0]);
});

it("keeps published mixed Go and Vue hover under one claim and persists both native lanes", async () => {
  const store = new InMemoryStore();
  const project = { id: 23, pathWithNamespace: "sample/mixed" };
  const mergeRequest = { iid: 2, sourceBranch: "topic", targetBranch: "main" };
  const headSha = "a".repeat(40), baseSha = "b".repeat(40), generation = 1;
  const diff: DiffSnapshot = { headSha, baseSha, startSha: baseSha, truncated: false,
    files: ["a.go", "b.vue", "c.ts"].map((newPath, index) => ({
      fileId: "file-" + index, oldPath: null, newPath, change: "added", binary: false, generated: false,
      additions: 1, deletions: 0, oldLineCount: null, newLineCount: 1, truncated: false,
      hunks: [{ hunkId: "hunk-" + index, oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, header: "",
        lines: [{ kind: "add", newLine: 1, text: "fixture" }] }],
    })),
  };
  const { view } = await store.createReviewView({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation,
    reviewTaskId: "review", status: "GENERATING", headSha, startSha: baseSha, baseSha });
  await store.updateReviewView(view.id, { status: "READY", diff, viewTaskId: "generator" });
  const task = await store.createTask({ trigger: "MR_REVIEW_VIEW_HOVER", project, mergeRequest, generation, headSha, agent: "codex",
    payload: { reviewViewHover: { viewId: view.id, reviewTaskId: "review", viewTaskId: "generator", handoff: "published" } } });
  const goResult = { go: { version: "go1.27.1" }, head: { files: { "a.go": { tokens: [] } }, diagnostics: [], unindexed: [] } };
  const vueResult = { vue: { version: "2.1.10" }, typescript: { from: "bundled", version: "5.9.3" },
    head: { files: { "b.vue": { tokens: [] }, "c.ts": { tokens: [] } }, diagnostics: [], unindexed: [] } };
  const go = vi.fn().mockResolvedValue({ status: "ready", result: goResult });
  const vue = vi.fn().mockResolvedValue({ status: "ready", result: vueResult });
  const ts = vi.fn();
  const nativeViewHover = new SubstrateMixedViewHover({
    go: { supports: () => true, run: go }, vue: { supports: () => true, run: vue }, ts: { supports: () => true, run: ts },
  });
  const config = loadConfig({ GITLAB_URL: "https://gitlab.example.test", GITLAB_FE_PR_TOKEN: "fixture" });
  let persisted: unknown;
  const planned = planHoverTargets(diff).targets;
  const handler = reviewViewHoverLaneHandler({ store, config, hoverDiffs: undefined, nativeViewHover,
    computeHover: () => async (_input, deps) => { persisted = await deps.scopedExtract?.(planned, 30_000); } });
  const ctx = { task, runOwner: "owner", signal: new AbortController().signal, markExecuting: vi.fn(), snapshotWorkspace: vi.fn() };
  const ports = { containers: { cancellable: () => ({ run: vi.fn(), kill: vi.fn() }) } } as unknown as ModulePorts;
  expect(await handler.run(ctx, ports)).toEqual({ status: "COMPLETED" });
  expect(go).toHaveBeenCalledWith(ctx, expect.objectContaining({ diff, targets: [{ ...planned[0] }] }));
  expect(vue).toHaveBeenCalledWith(ctx, expect.objectContaining({ diff, targets: planned.slice(1) }));
  expect(ts).not.toHaveBeenCalled();
  expect(ctx.snapshotWorkspace).not.toHaveBeenCalled();
  expect(persisted).toMatchObject({ go: goResult.go, vue: vueResult.vue, head: { files: { ...goResult.head.files, ...vueResult.head.files } } });
  expect(nativeViewHover.supportsTargets([{ ...planned[0]!, oldPath: "module.ts" }])).toBe(false);
  vue.mockRejectedValueOnce(new Error("Vue fixture failed"));
  await expect(nativeViewHover.run(ctx, { diff, targets: planned, budgetMs: 1000, maxTokensPerFile: 100, fullFileMaxLines: 0 }))
    .resolves.toMatchObject({ status: "ready", result: { go: goResult.go,
      head: { unindexed: [{ path: "b.vue" }, { path: "c.ts" }] } } });
  const missing = { status: "workspace-dependencies-required", vueFailure: "base-offline-miss" };
  vue.mockResolvedValueOnce(missing);
  await expect(nativeViewHover.run(ctx, { diff, targets: planned.slice(1), budgetMs: 1000, maxTokensPerFile: 100, fullFileMaxLines: 0 }))
    .resolves.toEqual(missing);
});

it("warm-prepares both languages under the same mixed task without requesting a local workspace", async () => {
  const store = new InMemoryStore();
  const project = { id: 29, pathWithNamespace: "sample/mixed" };
  const mergeRequest = { iid: 2, sourceBranch: "topic", targetBranch: "main" };
  const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
  const task = await store.createTask({ project, mergeRequest, generation: 1, headSha, agent: "codex", trigger: "MR_REVIEW_VIEW_HOVER",
    payload: { reviewViewHover: { reviewTaskId: "before-view", prewarm: { baseSha, startSha } } } });
  let releaseGo!: () => void;
  const firstGo = new Promise<void>(resolve => { releaseGo = resolve; });
  const go = vi.fn(async () => {
    await firstGo;
    return { status: "prewarmed" as const, preparedRoots: 2, cachePublished: true as const };
  });
  const vue = vi.fn().mockResolvedValue({ status: "prewarmed", preparedRoots: 1, cachePublished: true });
  const lane = { run: vi.fn(), supports: () => true };
  const nativeViewHover = new SubstrateMixedViewHover({
    go: { ...lane, runPrewarm: go }, vue: { ...lane, runPrewarm: vue }, ts: lane,
  });
  const config = loadConfig({ GITLAB_URL: "https://gitlab.example.test", GITLAB_FE_PR_TOKEN: "fixture" });
  const handler = reviewViewHoverLaneHandler({ store, config, hoverDiffs: undefined, nativeViewHover });
  const ctx = { task, runOwner: "owner", signal: new AbortController().signal, markExecuting: vi.fn(), snapshotWorkspace: vi.fn() };
  const ports = { containers: { cancellable: () => ({ run: vi.fn(), kill: vi.fn() }) } } as unknown as ModulePorts;
  const concurrent = handler.run(ctx, ports);
  await vi.waitFor(() => {
    expect(go).toHaveBeenCalledOnce();
    expect(vue).toHaveBeenCalledOnce();
  });
  releaseGo();
  expect(await concurrent).toEqual({ status: "COMPLETED", log: "Go / Vue 依赖缓存已保存（3 处）" });
  for (const prepare of [go, vue]) {
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(ctx, expect.objectContaining({ baseSha, startSha, budgetMs: expect.any(Number) }));
  }
  vue.mockResolvedValueOnce({ status: "partial", preparedRoots: 1, vueFailure: "base-lockfile" });
  expect(await handler.run(ctx, ports)).toEqual({ status: "COMPLETED",
    log: "包代理预热未全部完成（3 处），Vue 缓存未发布（base-lockfile）" });
  for (const prepare of [go, vue]) prepare.mockRejectedValueOnce(new Error("private backend details"));
  expect(await handler.run(ctx, ports)).toMatchObject({ status: "FAILED", reason: "Task failed: Go 和 Vue 依赖预热均未返回结果" });
  const warm = vi.fn();
  const reporting = reviewViewHoverLaneHandler({ store, config, hoverDiffs: undefined,
    nativeViewHover: { ...lane, language: "mixed", runReviewStorePrewarm: warm } });
  const browser = { ...ctx, task: { ...task, payload: { reviewViewHover: {
    reviewTaskId: "before-view", prewarm: { baseSha, startSha, reviewStoreOnly: true } } } } };
  warm.mockResolvedValueOnce({ status: "failed", preparedRoots: 0, vueFailure: "head-timeout" });
  expect(await reporting.run(browser, ports)).toMatchObject({ log: "浏览器评审依赖缓存未发布（head-timeout）" });
  warm.mockResolvedValueOnce({ status: "prewarmed", preparedRoots: 0 });
  expect(await reporting.run(browser, ports)).toMatchObject({ log: "未确认浏览器评审依赖缓存已发布" });
  expect(lane.run).not.toHaveBeenCalled();
  expect(ctx.snapshotWorkspace).not.toHaveBeenCalled();
});
