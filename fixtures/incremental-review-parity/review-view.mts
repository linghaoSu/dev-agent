import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import type { Task } from "@ci-agent/shared";
import type { ReviewViewCompareResponse, ReviewViewResponse } from "../../packages/shared/src/review-view.ts";
import { reviewViewTaskPayloadOf } from "../../apps/server/src/modules/review-view/task.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";
import { reviewConsoleCode, type startIncrementalGitLab } from "./gitlab.mts";

export async function verifyConsoleReviewComparison(input: {
  app: FastifyInstance;
  store: TaskStore;
  gitlabFixture: Awaited<ReturnType<typeof startIncrementalGitLab>>;
  from: Task;
  to: Task;
  implementation: string;
  signal: AbortSignal;
  publicBaseUrl: string;
  sourceUnavailable: boolean;
  expectResume: boolean;
}) {
  const { app, store, gitlabFixture } = input;
  const { from, to, signal } = input;
  const mr = to.mergeRequest;
  assert(mr && to.generation && to.headSha);
  const deferred = await store.getLatestReviewView(to.project.id, mr.iid, to.generation);
  assert(deferred?.status === "DEFERRED");
  assert.equal(deferred.headSha, to.headSha);
  assert.equal(deferred.reviewTaskId, to.id);
  const toId = deferred.id;
  const startUrl = `/api/review-views/${toId}/start`;
  const origin = new URL(input.publicBaseUrl).origin;
  const anonymous = await app.inject({ method: "POST", url: startUrl, headers: { origin } });
  assert.equal(anonymous.statusCode, 401, anonymous.body);

  const start = await app.inject("/api/auth/gitlab/start");
  assert.equal(start.statusCode, 302);
  const [stateCookie] = [start.headers["set-cookie"]].flat();
  assert(typeof start.headers.location === "string" && stateCookie);
  const authorize = new URL(start.headers.location);
  assert.equal(authorize.origin, gitlabFixture.origin);
  assert.deepEqual(new Set(authorize.searchParams.get("scope")?.split(" ")), new Set(["api", "write_repository"]));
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

  const viewUrl = `/api/review-views/${toId}`;
  const opened = await app.inject({ method: "POST", url: startUrl, headers: { ...headers, origin } });
  assert.equal(opened.statusCode, 202, opened.body);
  assert.equal(opened.json().started, true);
  let regeneratedTaskId: string | undefined;
  for (;;) {
    signal.throwIfAborted();
    const view = await store.getReviewView(toId);
    if (view?.status === "FAILED" && input.sourceUnavailable && !regeneratedTaskId) {
      const unavailable = await app.inject({ url: viewUrl, headers });
      assert.equal(unavailable.statusCode, 200, unavailable.body);
      const failed = unavailable.json<ReviewViewResponse>().view;
      assert.equal(failed.status, "FAILED");
      assert.match(failed.statusReason ?? "", /评审沙箱已不可用.*重新生成/);
      assert(view.viewTaskId);
      const regenerated = await app.inject({ method: "POST", url: viewUrl + "/regenerate", headers: { ...headers, origin } });
      assert.equal(regenerated.statusCode, 202, regenerated.body);
      const retry = regenerated.json<{ viewTaskId: string }>();
      assert(retry.viewTaskId && retry.viewTaskId !== view.viewTaskId);
      regeneratedTaskId = retry.viewTaskId;
      continue;
    }
    assert(view?.status === "GENERATING" || view?.status === "READY", view?.statusReason ?? view?.status);
    const task = view.viewTaskId ? await store.getTask(view.viewTaskId) : undefined;
    if (view.status === "READY" && task?.status === "COMPLETED") {
      assert.equal(task.trigger, "MR_REVIEW_VIEW");
      if (regeneratedTaskId) {
        assert.equal(task.id, regeneratedTaskId);
        assert.equal(reviewViewTaskPayloadOf(task.payload)?.coldStart, true);
      }
      assert.equal(task.headSha, to.headSha);
      assert.equal(view.reviewTaskId, to.id);
      assert.equal(view.view?.batch.title, "Synthetic generated review view");
      break;
    }
    await delay(250, undefined, { signal });
  }
  const generationResponse = await app.inject({ url: viewUrl, headers });
  assert.equal(generationResponse.statusCode, 200, generationResponse.body);
  const generated = generationResponse.json<ReviewViewResponse>();
  assert.equal(generated.content?.batch.title, "Synthetic generated review view");
  assert.equal(Boolean(regeneratedTaskId), input.sourceUnavailable);
  if (regeneratedTaskId) {
    assert.equal(generated.generationInfo?.trigger, "regenerate");
    console.log("Signed-in console reported the unavailable review sandbox and regenerated the pinned view cold");
  } else if (input.expectResume) {
    assert.equal(generated.generationInfo?.notResumed, undefined);
    assert.equal(generated.content?.batch.summary, "Synthetic fact from the original review.");
    console.log("Signed-in review view resumed the original fixed review conversation");
  } else {
    assert(generated.generationInfo?.notResumed?.reason, "A missing source session must be visible");
    console.log("Signed-in console generated the pinned review view and reported its cold fallback");
  }

  // Keep the comparison baseline at the earlier commit. Its historical view
  // was not opened before the push, so populate this historical comparison fixture from Git.
  assert(from.mergeRequest && from.headSha && from.generation);
  const prior = await gitlabFixture.snapshotAt(from.headSha);
  const { view: baseline } = await store.createReviewView({
    projectId: from.project.id, mergeRequestIid: from.mergeRequest.iid, generation: from.generation,
    headSha: from.headSha, baseSha: prior.baseSha, startSha: prior.startSha,
    reviewTaskId: from.id, status: "SUPERSEDED",
  });
  assert.equal(baseline.reviewTaskId, from.id);
  const fromId = baseline.id;
  await store.updateReviewView(fromId, {
    status: "SUPERSEDED", diff: prior,
    view: { schemaVersion: 1, batch: { title: "Fixture review", summary: "Synthetic review snapshot" },
      groups: [], units: [], evidence: [] },
  });
  const compareUrl = `${viewUrl}/compare?from=${fromId}`;
  assert.equal((await app.inject(compareUrl)).statusCode, 401);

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
