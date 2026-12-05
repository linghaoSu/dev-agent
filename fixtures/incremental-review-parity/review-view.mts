import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import type { Task } from "@ci-agent/shared";
import type { ReviewViewCompareResponse, ReviewViewResponse } from "../../packages/shared/src/review-view.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";
import { reviewConsoleCode } from "./gitlab.mts";

export async function signInReviewConsole(app: FastifyInstance, gitlabOrigin: string, publicBaseUrl: string) {
  const start = await app.inject("/api/auth/gitlab/start");
  assert.equal(start.statusCode, 302);
  const [stateCookie] = [start.headers["set-cookie"]].flat();
  assert(typeof start.headers.location === "string" && stateCookie);
  const authorize = new URL(start.headers.location);
  assert.equal(authorize.origin, gitlabOrigin);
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
  return { cookie: session.split(";")[0], origin: new URL(publicBaseUrl).origin };
}

type ReviewConsole = Awaited<ReturnType<typeof signInReviewConsole>>;

export async function generateConsoleReviewView(input: {
  app: FastifyInstance;
  store: TaskStore;
  headers: ReviewConsole;
  task: Task;
  signal: AbortSignal;
  trigger: "open" | "immediate";
  expectResume: boolean;
}) {
  const { app, store, headers, task: review, signal } = input;
  const mr = review.mergeRequest;
  assert(mr && review.generation && review.headSha);
  const entry = await store.getLatestReviewView(review.project.id, mr.iid, review.generation);
  assert(entry);
  assert.equal(entry.headSha, review.headSha);
  assert.equal(entry.reviewTaskId, review.id);
  const viewId = entry.id;
  const viewUrl = `/api/review-views/${viewId}`;
  if (input.trigger === "open") {
    assert.equal(entry.status, "DEFERRED");
    const startUrl = `${viewUrl}/start`;
    const anonymous = await app.inject({ method: "POST", url: startUrl, headers: { origin: headers.origin } });
    assert.equal(anonymous.statusCode, 401, anonymous.body);
    const opened = await app.inject({ method: "POST", url: startUrl, headers });
    assert.equal(opened.statusCode, 202, opened.body);
    assert.equal(opened.json().started, true);
  }

  for (;;) {
    signal.throwIfAborted();
    const view = await store.getReviewView(viewId);
    assert(view?.status === "GENERATING" || view?.status === "READY", view?.statusReason ?? view?.status);
    const task = view.viewTaskId ? await store.getTask(view.viewTaskId) : undefined;
    if (view.status === "READY" && task?.status === "COMPLETED") {
      assert.equal(task.trigger, "MR_REVIEW_VIEW");
      assert.equal(task.headSha, review.headSha);
      assert.equal(view.reviewTaskId, review.id);
      assert.equal(view.view?.batch.title, "Synthetic generated review view");
      break;
    }
    await delay(250, undefined, { signal });
  }
  const generationResponse = await app.inject({ url: viewUrl, headers });
  assert.equal(generationResponse.statusCode, 200, generationResponse.body);
  const generated = generationResponse.json<ReviewViewResponse>();
  assert.equal(generated.content?.batch.title, "Synthetic generated review view");
  assert.equal(generated.generationInfo?.trigger, input.trigger);
  if (input.expectResume) {
    assert.equal(generated.generationInfo?.notResumed, undefined);
    assert.equal(generated.content?.batch.summary, "Synthetic fact from the original review.");
    console.log("Signed-in review view resumed the original fixed review conversation");
  } else {
    assert(generated.generationInfo?.notResumed?.reason, "A missing source session must be visible");
    console.log("Signed-in console generated the pinned review view and reported its cold fallback");
  }

  return viewId;
}

export async function verifyConsoleReviewComparison(input: {
  app: FastifyInstance;
  headers: ReviewConsole;
  from: Task;
  to: Task;
  fromId: string;
  toId: string;
  implementation: string;
}) {
  const { app, headers, from, to, fromId, toId } = input;
  assert.notEqual(fromId, toId);
  const viewUrl = `/api/review-views/${toId}`;
  const compareUrl = `${viewUrl}/compare?from=${fromId}`;
  assert.equal((await app.inject(compareUrl)).statusCode, 401);

  for (const [id, task, factor] of [[fromId, from, 2], [toId, to, 3]] as const) {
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
    [fromId, from.headSha, toId, to.headSha]);
  assert.equal(comparison.rangeDiff.files.length, 1);
  const [change] = comparison.rangeDiff.files;
  assert(change?.path === input.implementation && change.status === "changed");
  assert.deepEqual(change.added.map(line => [line.kind, line.text.trim(), line.count]), [["add", "return input * 3;", 1]]);
  assert.deepEqual(change.reverted.map(line => [line.kind, line.text.trim(), line.count]), [["add", "return input * 2;", 1]]);
  console.log("Review console compared the two pinned review commits with the expected file, sides, and lines");
}
