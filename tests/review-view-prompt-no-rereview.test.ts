import { describe, expect, it } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";

import { buildPrompt } from "../apps/server/src/prompts.ts";
import { withReviewViewRound, type ReviewViewRoundMarker } from "../apps/server/src/modules/review-view/task.ts";
import { MODULE_PROMPT_OPTIONS } from "./helpers/module-prompts.ts";

/**
 * 2026-11-11: the review view builds on the review that just finished and
 * must not repeat it — no tests, builds or toolchain installs, no fresh
 * audit, no new findings. On the grouped sample a view agent ran `go test` and read whole
 * test files while grouping. Every view round carries the instruction.
 */
const mergeRequest = { iid: 9, title: "t", sourceBranch: "s", targetBranch: "main" };

function viewTask(round?: ReviewViewRoundMarker): Task {
  const task = {
    id: "t1", trigger: "MR_REVIEW_VIEW", status: "PENDING",
    project: { id: 7, pathWithNamespace: "g/p" },
    agent: "codex", dedupeKey: "d", createdAt: "2024-01-01T00:00:00.000Z", mergeRequest,
    payload: { reviewView: { viewId: "v1", reviewTaskId: "r1", coldStart: false } },
  } as unknown as Task;
  return round ? withReviewViewRound(task, round) : task;
}

const ROUNDS: Array<[string, ReviewViewRoundMarker | undefined]> = [
  ["single round", undefined],
  ["planning round", { kind: "plan" }],
  ["group round (fork)", { kind: "group", index: 1, total: 3, session: "fork" }],
  ["group round (cold start)", { kind: "group", index: 2, total: 3, session: "cold" }],
];

describe("review view prompts do not repeat the review", () => {
  it.each(ROUNDS)("%s forbids running tests, builds and toolchains", (_name, round) => {
    const prompt = buildPrompt(viewTask(round), [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS);
    expect(prompt).toContain("This is not a review");
    expect(prompt).toContain("Do not run tests, builds, linters, type checkers, package installs or any other toolchain command");
  });

  it.each(ROUNDS)("%s forbids a fresh audit and new findings, and reads only the code a hunk needs", (_name, round) => {
    const prompt = buildPrompt(viewTask(round), [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS);
    expect(prompt).toContain("Do not audit the code again or hunt for new defects");
    expect(prompt).toContain("Add no new findings");
    expect(prompt).toContain("read only the code you need to describe a hunk");
    expect(prompt).not.toContain("Read the code as needed to understand what the changes do");
  });

  it.each(ROUNDS)("%s falls back to the review's findings in context.json, not a re-read, when it starts cold", (_name, round) => {
    const prompt = buildPrompt(viewTask(round), [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS);
    expect(prompt).toContain("context.json` `review`");
    expect(prompt).not.toContain("otherwise read the diff and the code yourself");
    expect(prompt).not.toContain("otherwise read the code yourself as far as grouping needs it");
  });

  it("does not put the instruction into the comparison round, which already says not to re-review", () => {
    const prompt = buildPrompt(viewTask({ kind: "compare" }), [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS);
    expect(prompt).toContain("Do not re-review the merge request");
    expect(prompt).not.toContain("This is not a review");
  });
});
