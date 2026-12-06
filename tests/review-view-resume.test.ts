import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";
import { findCodexExecSession, promoteLatestCodexExecSession } from "../apps/server/src/agents/codex/session-history.ts";
import { runnerContextReuseFromPayload } from "../apps/server/src/context-reuse.ts";
import { reviewViewTaskInput } from "../apps/server/src/modules/review-view/task.ts";
import {
  codexSessionBindingForCurrentTask,
  nativeResumeBindingForTask,
  nativeResumeBindingInvalidReason,
  runnerContextTargetForTask,
} from "../apps/server/src/worker-support/misc.ts";
import type { ReviewViewRecord } from "../apps/server/src/store.ts";

/**
 * review-view-design §2 "续接 review 的 codex 会话": the review's Codex session
 * is promoted with an `mr_review` binding, and the view task expects exactly
 * that binding, so native resume finds it.
 */

const HEAD = "a".repeat(40);
const CWD = "/work-123-mr-7";

function reviewTask(): Task {
  return {
    id: "review-1",
    trigger: "MR_UPDATED_REVIEW",
    status: "COMPLETED",
    project: { id: 123, pathWithNamespace: "group/project" },
    mergeRequest: { iid: 7, sourceBranch: "feature", targetBranch: "main" },
    agent: "codex",
    dedupeKey: "k",
    payload: {},
    headSha: HEAD,
    generation: 2,
    createdAt: new Date(0).toISOString(),
  };
}

describe("resuming the review session from the view task", () => {
  it("binds review sessions and view tasks to the mr_review target", () => {
    expect(runnerContextTargetForTask(reviewTask())).toBe("mr_review");
    expect(runnerContextTargetForTask({ ...reviewTask(), trigger: "SLASH_REVIEW" })).toBe("mr_review");
    expect(runnerContextTargetForTask({ ...reviewTask(), trigger: "MR_REVIEW_VIEW" })).toBe("mr_review");
    expect(runnerContextTargetForTask({ ...reviewTask(), trigger: "SESSION_ASK" })).toBeUndefined();
  });

  it("finds the promoted review session with the binding the view task expects", async () => {
    const codexHome = await mkdtemp(path.join(os.tmpdir(), "review-view-resume-"));
    const sessions = path.join(codexHome, "sessions", "2026", "11", "05");
    await mkdir(sessions, { recursive: true });
    await writeFile(
      path.join(sessions, "rollout-review.jsonl"),
      `${JSON.stringify({ type: "session_meta", payload: { id: "sess-review", cwd: CWD, originator: "codex_exec", source: "exec" } })}\n`,
      "utf8",
    );
    const review = reviewTask();
    await promoteLatestCodexExecSession({
      codexHome,
      cwd: CWD,
      binding: codexSessionBindingForCurrentTask(review, "mr_review", undefined),
    });

    const input = reviewViewTaskInput({
      view: { id: "view-1", headSha: HEAD, generation: 2, projectId: 123, mergeRequestIid: 7 } as ReviewViewRecord,
      sourceTask: review,
      reviewTaskId: review.id,
      coldStart: false,
      dedupeNonce: "auto",
      generationTrigger: "immediate",
    });
    const viewTask: Task = { ...review, id: "view-task", trigger: "MR_REVIEW_VIEW", status: "RUNNING", payload: input.payload };
    const reuse = runnerContextReuseFromPayload(viewTask.payload)!;
    const binding = nativeResumeBindingForTask(viewTask, reuse.target, reuse.previous, undefined);

    expect(nativeResumeBindingInvalidReason(binding, viewTask, reuse.previous, { previous: undefined, current: undefined }))
      .toBeUndefined();
    await expect(findCodexExecSession({ codexHome, cwd: CWD, binding })).resolves.toMatchObject({
      status: "found",
      sessionId: "sess-review",
    });

    // Another review's session on the same MR is not picked up.
    const otherBinding = nativeResumeBindingForTask(
      viewTask,
      "mr_review",
      { ...reuse.previous!, taskId: "review-0" },
      undefined,
    );
    await expect(findCodexExecSession({ codexHome, cwd: CWD, binding: otherBinding })).resolves.toMatchObject({ status: "skipped" });
  });
});
