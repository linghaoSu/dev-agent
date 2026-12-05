import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import type { Task } from "@ci-agent/shared";
import type { ReviewViewCompareResponse, ReviewViewResponse } from "../../packages/shared/src/review-view.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";
import { reviewConsoleCode, type startIncrementalGitLab } from "./gitlab.mts";

export async function verifyConsoleReviewComparison(input: {
  app: FastifyInstance;
  store: TaskStore;
  gitlabFixture: Awaited<ReturnType<typeof startIncrementalGitLab>>;
  from: Task;
  to: Task;
  implementation: string;
}) {
  const { app, store, gitlabFixture } = input;
  // Verification of the comparison read path starts from saved views. The
  // corresponding reviews above run through the real Worker on each backend.
  async function saveView(task: Task, status: "SUPERSEDED" | "READY") {
    assert(task.mergeRequest && task.headSha && task.generation);
    const diff = await gitlabFixture.snapshotAt(task.headSha);
    const { view } = await store.createReviewView({
      projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid, generation: task.generation,
      headSha: task.headSha, baseSha: diff.baseSha, startSha: diff.startSha,
      reviewTaskId: task.id, status: "GENERATING",
    });
    const saved = await store.updateReviewView(view.id, {
      status, diff,
      view: { schemaVersion: 1, batch: { title: "Fixture review", summary: "Synthetic review snapshot" }, groups: [], units: [], evidence: [] },
    });
    assert(saved?.status === status && saved.reviewTaskId === task.id);
    return saved.id;
  }

  const fromId = await saveView(input.from, "SUPERSEDED");
  const toId = await saveView(input.to, "READY");
  const compareUrl = `/api/review-views/${toId}/compare?from=${fromId}`;
  assert.equal((await app.inject(compareUrl)).statusCode, 401);

  const start = await app.inject("/api/auth/gitlab/start");
  assert.equal(start.statusCode, 302);
  const [stateCookie] = [start.headers["set-cookie"]].flat();
  assert(typeof start.headers.location === "string" && stateCookie);
  const authorize = new URL(start.headers.location);
  assert.equal(authorize.origin, gitlabFixture.origin);
  const state = authorize.searchParams.get("state");
  assert(state);
  const callback = await app.inject({
    url: `/api/auth/gitlab/callback?${new URLSearchParams({ code: reviewConsoleCode, state })}`,
    headers: { cookie: stateCookie.split(";")[0] },
  });
  assert.equal(callback.statusCode, 302);
  const cookies = callback.headers["set-cookie"];
  assert(Array.isArray(cookies));
  const session = cookies.find(cookie => cookie.startsWith("ci_agent_gitlab_session="));
  assert(session);
  const headers = { cookie: session.split(";")[0] };

  for (const [id, task, factor] of [[fromId, input.from, 2], [toId, input.to, 3]] as const) {
    const response = await app.inject({ url: `/api/review-views/${id}`, headers });
    assert.equal(response.statusCode, 200);
    const view = response.json<ReviewViewResponse>();
    assert.equal(view.view.headSha, task.headSha);
    assert.equal(view.view.reviewTaskId, task.id);
    const lines = view.diff?.files.find(file => file.newPath === input.implementation)?.hunks.flatMap(hunk => hunk.lines ?? []);
    assert(lines?.some(line => line.kind === "del" && line.oldLine === 2 && line.text.trim() === "return input;"));
    assert(lines?.some(line => line.kind === "add" && line.newLine === 2 && line.text.trim() === `return input * ${factor};`));
  }

  const response = await app.inject({ url: compareUrl, headers });
  assert.equal(response.statusCode, 200);
  const comparison = response.json<ReviewViewCompareResponse>();
  assert.deepEqual([comparison.from.id, comparison.from.headSha, comparison.to.id, comparison.to.headSha],
    [fromId, input.from.headSha, toId, input.to.headSha]);
  assert.equal(comparison.rangeDiff.files.length, 1);
  const [change] = comparison.rangeDiff.files;
  assert(change?.path === input.implementation && change.status === "changed");
  assert.deepEqual(change.added.map(line => [line.kind, line.text.trim(), line.count]), [["add", "return input * 3;", 1]]);
  assert.deepEqual(change.reverted.map(line => [line.kind, line.text.trim(), line.count]), [["add", "return input * 2;", 1]]);
  console.log("Review console compared the two pinned review commits with the expected file, sides, and lines");
}
