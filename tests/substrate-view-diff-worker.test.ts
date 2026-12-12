import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { reviewViewHoverLaneHandler } from "../apps/server/src/modules/review-view/hover-lane.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

describe("Substrate view diff lane", () => {
  it("hands the saved range and current claim to native diff and skips the local checkout", async () => {
    const store = new InMemoryStore();
    const project = { id: 7, pathWithNamespace: "sample/project" };
    const mergeRequest = { iid: 9, sourceBranch: "feature", targetBranch: "main" };
    const baseSha = "a".repeat(40);
    const headSha = "b".repeat(40);
    const generation = 1;
    const { view } = await store.createReviewView({
      projectId: project.id, mergeRequestIid: mergeRequest.iid, generation, baseSha, startSha: baseSha, headSha,
      reviewTaskId: "review", status: "GENERATING",
    });
    const full = { baseSha, startSha: baseSha, headSha, files: [], truncated: false };
    await store.updateReviewView(view.id, { status: "READY", diff: full });
    const task = await store.createTask({
      trigger: "MR_REVIEW_VIEW_HOVER", project, mergeRequest, generation, headSha, agent: "codex",
      payload: { reviewViewDiff: { viewId: view.id, reviewTaskId: view.reviewTaskId, key: `range:${baseSha}..${headSha}`,
        fromSha: baseSha, toSha: headSha } },
    });
    const run = vi.fn(async () => ({ status: "ready" as const, fileCount: 2 }));
    const markExecuting = vi.fn();
    const snapshotWorkspace = vi.fn();
    const handler = reviewViewHoverLaneHandler({
      store, config: loadConfig({ GITLAB_URL: "https://gitlab.example.test", GITLAB_FE_PR_TOKEN: "fixture" }),
      hoverDiffs: undefined, nativeViewDiff: { run, supports: () => true },
    });
    const ctx = { task, runOwner: "fixture-owner", signal: new AbortController().signal, markExecuting, snapshotWorkspace };
    expect(await handler.run(ctx, {} as ModulePorts)).toEqual({ status: "COMPLETED", summary: "2 files" });
    expect(run).toHaveBeenCalledWith(ctx, expect.objectContaining({ fromSha: baseSha, toSha: headSha, full }));
    expect(markExecuting).toHaveBeenCalledTimes(1);
    expect(snapshotWorkspace).not.toHaveBeenCalled();
  });
});
