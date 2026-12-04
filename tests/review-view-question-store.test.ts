import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";

import { memoryReviewViewQuestions } from "../apps/server/src/modules/review-view/ask-store-memory.ts";
import type { ReviewViewAskSelection } from "../apps/server/src/modules/review-view/ask-selection.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

it("scopes in-memory review questions to the signed-in viewer and fixed review version", async () => {
  const store = new InMemoryStore();
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const startSha = "c".repeat(40);
  const mr = { projectId: 3, mergeRequestIid: 1, generation: 1, headSha };
  await store.upsertMergeRequestLifecycle({ ...mr, status: "OPEN", containerId: "", workspacePath: "" });
  const { view } = await store.createReviewView({ ...mr, baseSha, startSha, reviewTaskId: "review", status: "GENERATING" });
  await store.updateReviewView(view.id, { status: "READY", viewTaskId: "producer" });
  const selection: ReviewViewAskSelection = {
    viewId: view.id, projectId: mr.projectId, iid: mr.mergeRequestIid, generation: mr.generation, viewTaskId: "producer", fileId: "file",
    anchor: { hunkId: "hunk", side: "old", line: 2 },
    position: { oldPath: "a.ts", newPath: "a.ts", oldLine: 2, headSha, baseSha, startSha },
  };
  const scope = { viewId: view.id, projectId: mr.projectId, gitlabUserId: 11 };
  const peer = { ...scope, gitlabUserId: 12 };
  const now = new Date("2026-01-01T00:00:00Z");
  const validUntil = new Date(now.getTime() + 60_000);
  const questions = memoryReviewViewQuestions(store, () => now);
  const requestId = randomUUID();
  const [first, retry] = await Promise.all([
    questions.create(scope, requestId, selection, "Why?", validUntil),
    questions.create(scope, requestId, selection, "Why?", validUntil),
  ]);
  expect(first).toBeDefined();
  expect(retry).toEqual(first);
  await expect(questions.create(scope, requestId, selection, "Why change it?", validUntil)).rejects.toThrow("already bound");
  const id = first!.id;
  expect(await questions.claim(peer, id, "run", validUntil)).toBeUndefined();
  const claims = await Promise.all([questions.claim(scope, id, "run", validUntil), questions.claim(scope, id, "other", validUntil)]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  expect(await questions.settle(scope, id, claims[0] ? "run" : "other", { answer: "Because…" })).toBe(true);
  expect(await questions.listForOwner(peer)).toEqual([]);
  expect(await questions.listForOwner(scope)).toMatchObject([{ id, status: "COMPLETED", answer: "Because…" }]);
  await store.upsertMergeRequestLifecycle({ ...mr, headSha: "d".repeat(40), status: "OPEN", containerId: "", workspacePath: "" });
  expect(await questions.listForOwner(scope)).toEqual([]);
});
