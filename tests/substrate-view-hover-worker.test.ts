import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { reviewViewHoverLaneHandler } from "../apps/server/src/modules/review-view/hover-lane.ts";
import { planHoverTargets } from "../apps/server/src/modules/review-view/hover-index.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import type { DiffSnapshot } from "../packages/shared/src/index.ts";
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
    expect(run).toHaveBeenCalledWith(ctx, expect.objectContaining({ diff, targets, budgetMs: 30_000 }));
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
