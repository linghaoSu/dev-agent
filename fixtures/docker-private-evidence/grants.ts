import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, request as openRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { loadReviewQuestionContext } from "../../apps/server/src/review-question-context.ts";
import { buildPrivateReviewQuestionPrompt } from "../../apps/server/src/review-question-prompt.ts";
import { createDockerQuestionResponsesRelay } from "../../apps/server/src/modules/review-view/docker-question-relay.ts";
import { createDockerQuestionResponsesGrants } from "../../apps/server/src/modules/review-view/docker-question-responses.ts";
import type { DockerPrivateEvidenceIdentity } from "../../packages/runner/src/docker-private-evidence.ts";
import type { ReviewViewAskSelection } from "../../apps/server/src/ports/review-view-question.ts";
import { verifyStatelessQuestions } from "./stateless.ts";
import { verifySocketQuestion } from "./socket-proof.ts";
import type { prepareDockerPrivateQuestions } from "./questions.ts";

export function questionGitLab(database: Awaited<ReturnType<typeof prepareDockerPrivateQuestions>>) {
  const { projectId, iid, position } = database.selection;
  const refs = { head_sha: position.headSha, base_sha: position.baseSha, start_sha: position.startSha };
  const version = {
    id: 8, merge_request_id: 9, state: "collected",
    head_commit_sha: refs.head_sha, base_commit_sha: refs.base_sha, start_commit_sha: refs.start_sha,
  };
  return {
    getProject: async () => ({ id: projectId, path_with_namespace: database.project.pathWithNamespace }),
    getMergeRequest: async () => ({ id: 9, iid, project_id: projectId, sha: refs.head_sha, state: "opened", diff_refs: refs,
      source_branch: database.mergeRequest.sourceBranch, target_branch: database.mergeRequest.targetBranch }),
    listMergeRequestDiffVersions: async () => [version],
    getMergeRequestDiffVersion: async () => ({ ...version, diffs: [{
      old_path: position.oldPath, new_path: position.newPath, diff: "@@ -12 +12 @@\n-privateOld\n+privateNew",
    }, {
      old_path: "other.ts", new_path: "other.ts", diff: "@@ -1 +1 @@\n-old\n+unrelatedFileChange",
    }] }),
  };
}

export async function verifyDockerQuestionGrants(database: Awaited<ReturnType<typeof prepareDockerPrivateQuestions>>, imageId: string) {
  const scope = await database.create();
  const original = questionGitLab(database);
  let mrHead = database.selection.position.headSha;
  const gitlab = { ...original, getMergeRequest: async () => ({ ...await original.getMergeRequest(), sha: mrHead }) };
  let userId = scope.gitlabUserId;
  let role = 30;
  const access = {
    getTask: database.tasks.getTask.bind(database.tasks),
    userAuth: { authenticateUserId: async () => ({
      id: userId, username: "fixture", accessToken: "synthetic-read-api", scopes: ["read_api"],
      accessTokenExpiresAt: "2099-01-01T00:00:00Z",
    }) },
    projectAccess: async () => role,
    gitlabForUser: () => gitlab,
  };
  const primary = createDockerQuestionResponsesGrants({ ...access, grants: database.primaryGrants });
  const secondary = createDockerQuestionResponsesGrants({ ...access, grants: database.secondaryGrants });
  const signal = new AbortController().signal;
  async function promptFor(taskId: string, question = "Synthetic private question", selection = scope.selection as ReviewViewAskSelection) {
    const task = await access.getTask(taskId);
    assert(task);
    const evidence = await loadReviewQuestionContext({ gitlab, task, selection, chat: {},
      stillCurrent: async () => true });
    return buildPrivateReviewQuestionPrompt({ question }, evidence);
  }
  async function identityFor(taskId: string, containerId: string): Promise<DockerPrivateEvidenceIdentity> {
    return { backend: "docker", taskId, attemptId: "grant", imageId, containerId,
      inputSha256: createHash("sha256").update(await promptFor(taskId)).digest("hex") };
  }
  const identity = await identityFor(scope.taskId, "f".repeat(64));
  assert.equal(await primary.authorize(scope, identity, signal), null);
  assert.equal(await database.primary.claim(scope, identity), true);
  const wrongContainer = { ...identity, containerId: "a".repeat(64) };
  assert.equal(await primary.authorize(scope, wrongContainer, signal), null);
  assert.equal(await primary.authorize({ ...scope, gitlabUserId: userId + 1 }, identity, signal), null);
  userId++;
  assert.equal(await primary.authorize(scope, identity, signal), null);
  userId--;
  role = 10;
  assert.equal(await primary.authorize(scope, identity, signal), null);
  role = 30;

  const grants = await Promise.all([
    primary.authorize(scope, identity, signal),
    secondary.authorize(scope, identity, signal),
  ]);
  const live = grants.find(Boolean);
  assert(live);
  assert.equal(grants.filter(Boolean).length, 1);
  assert.equal(await secondary.verifyResponses(scope, identity, live.bearer), true);
  assert.equal(await secondary.verifyResponses(scope, wrongContainer, live.bearer), false);
  assert.equal(await secondary.verifyResponses(scope, identity, "ordinary-task-token"), false);
  assert.equal(await secondary.verifyResponses(scope, identity, "dq1." + "x".repeat(43)), false);
  await database.assertGrantStoredOnlyAsHash(scope.questionId, live.bearer);
  role = 10;
  assert.equal(await secondary.verifyResponses(scope, identity, live.bearer), false);
  role = 30;
  const receipt = { ...identity, exitCode: 0, removed: true } as const;
  const failure = { ...identity, outcome: "failed", removed: true } as const;
  assert.equal(await database.secondary.stage(scope, receipt, "private answer"), false);
  assert.equal(await database.secondary.fail(scope, failure), false);
  mrHead = "d".repeat(40);
  await assert.rejects(secondary.verifyResponses(scope, identity, live.bearer), /pinned head/);
  await live.revoke();
  mrHead = database.selection.position.headSha;
  assert.equal(await secondary.verifyResponses(scope, identity, live.bearer), false);
  assert.equal(await secondary.authorize(scope, identity, signal), null);
  assert.equal(await database.secondary.stage(scope, receipt, "private answer"), true);

  const expiring = await database.create();
  const expiryIdentity = await identityFor(expiring.taskId, "e".repeat(64));
  assert.equal(await database.primary.claim(expiring, expiryIdentity), true);
  const expiryGrant = await primary.authorize(expiring, expiryIdentity, signal);
  assert(expiryGrant);
  assert.equal(await secondary.verifyResponses(expiring, expiryIdentity, expiryGrant.bearer), true);
  await database.expireGrant(expiring.questionId);
  assert.equal(await secondary.verifyResponses(expiring, expiryIdentity, expiryGrant.bearer), false);
  assert.equal(await secondary.authorize(expiring, expiryIdentity, signal), null);
  assert.equal(await database.secondary.fail(expiring, { ...failure, ...expiryIdentity }), true);
  const relayed = await database.create();
  const remote = await identityFor(relayed.taskId, "b".repeat(64));
  const sent = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  let posts = 0;
  const provider = createServer(async (request, response) => {
    posts++;
    assert.equal(request.url, "/v1/responses");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.authorization, "Bearer synthetic-upstream-only");
    assert.equal(request.headers.cookie, undefined);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const requestBody = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(requestBody.store, false);
    if (typeof requestBody.input === "string" && requestBody.input.length === 128 * 1024) {
      response.writeHead(200, { "Content-Type": "application/json" }).end('{"accepted":true}');
      return;
    }
    response.once("close", drained.resolve);
    response.writeHead(200, { "Content-Type": "text/event-stream", "Set-Cookie": "unsafe-upstream-cookie=1" });
    response.write('data: {"fixture":true}\n\n');
    sent.resolve();
  });
  async function listen(server: Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }
  assert.throws(() => createDockerQuestionResponsesRelay({
    scope: relayed, grants: primary, upstream: new URL("http://provider.example.invalid/v1/responses"),
    upstreamAuthorization: "Bearer synthetic-upstream-only",
  }), /Invalid private question Responses upstream/);
  const providerUrl = await listen(provider);
  const initialAuthorization = Promise.withResolvers<void>();
  let observeInitialAuthorization = false;
  const relay = createDockerQuestionResponsesRelay({
    scope: relayed, grants: { ...primary, async verifyResponses(...args) {
      const result = await primary.verifyResponses(...args);
      if (observeInitialAuthorization && result) {
        observeInitialAuthorization = false;
        initialAuthorization.resolve();
      }
      return result;
    } }, upstream: new URL("/v1/responses", providerUrl),
    upstreamAuthorization: "Bearer synthetic-upstream-only",
  });
  const pendingBody = Promise.withResolvers<void>();
  const listener = createServer((request, response) => {
    if (request.headers["x-fixture-paused"] === "1") {
      observeInitialAuthorization = true;
      pendingBody.resolve();
    }
    void relay.handle(request, response);
  });
  try {
    const url = await listen(listener);
    const payload = JSON.stringify({ model: "gpt-6.2-sol", store: true, input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "fixture" }] },
      { type: "function_call", name: "update_plan", call_id: "owned_call", arguments: "{}" },
      { type: "function_call_output", call_id: "owned_call", output: "Updated" },
    ] });
    const call = (bearer: string, body = payload) => fetch(new URL("/v1/responses", url), {
      method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json",
        Cookie: "untrusted=1" },
      body,
    });
    assert.equal((await call(live.bearer)).status, 401);
    assert.equal(await relay.authorizeResponses(remote, signal), null);
    assert.equal(await database.primary.claim(relayed, remote), true);
    const grant = await relay.authorizeResponses(remote, signal);
    assert(grant);
    assert.equal((await call(live.bearer)).status, 401);
    assert.equal((await fetch(new URL("/v1/responses", url))).status, 405);
    assert.equal((await fetch(new URL("/v1/models", url))).status, 404);
    assert.equal((await call(grant.bearer, JSON.stringify({ model: "gpt-6.2-sol", previous_response_id: "foreign" }))).status, 400);
    assert.equal((await call(grant.bearer, JSON.stringify({
      model: "gpt-6.2-sol", input: [{ role: "user", content: [{ type: "input_file", file_id: "foreign" }] }],
    }))).status, 400);
    assert.equal((await call(grant.bearer, JSON.stringify({
      model: "gpt-6.2-sol", input: [{ type: "reasoning", encrypted_content: "foreign" }],
    }))).status, 400);
    assert.equal((await call(grant.bearer, JSON.stringify({
      model: "gpt-6.2-sol", input: [{ type: "function_call_output", call_id: "foreign", output: "foreign" }],
    }))).status, 400);
    const staleResponse = Promise.withResolvers<number | undefined>();
    const staleRequest = openRequest(new URL("/v1/responses", url), {
      method: "POST", headers: { Authorization: `Bearer ${grant.bearer}`, "Content-Type": "application/json",
        "X-Fixture-Paused": "1" },
    }, response => {
      response.resume();
      staleResponse.resolve(response.statusCode);
    });
    staleRequest.once("error", staleResponse.reject);
    staleRequest.write(payload.slice(0, 1));
    await pendingBody.promise;
    await initialAuthorization.promise;
    assert.equal((await call(live.bearer)).status, 401);
    assert.equal((await call(grant.bearer)).status, 409);
    role = 10;
    staleRequest.end(payload.slice(1));
    assert.equal(await staleResponse.promise, 401);
    role = 30;
    assert.equal(posts, 0);
    const encodedPrompt = JSON.stringify({ model: "gpt-6.2-sol", input: "\u0000".repeat(128 * 1024) });
    assert(Buffer.byteLength(encodedPrompt) > 768 * 1024);
    const encoded = await call(grant.bearer, encodedPrompt);
    assert.equal(encoded.status, 200);
    assert.deepEqual(await encoded.json(), { accepted: true });
    assert.equal((await call(grant.bearer, JSON.stringify({
      model: "gpt-6.2-sol", input: "z".repeat(128 * 1024 + 1),
    }))).status, 400);

    const result = await call(grant.bearer);
    await sent.promise;
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("set-cookie"), null);
    assert.equal(result.headers.get("cache-control"), "no-store");
    const reader = result.body!.getReader();
    const first = await reader.read();
    assert.match(Buffer.from(first.value!).toString(), /fixture/);
    assert.equal(await database.secondary.fail(relayed, { ...remote, outcome: "failed", removed: true }), false);
    assert.equal((await call(grant.bearer)).status, 409);
    await grant.revoke();
    await Promise.race([
      drained.promise,
      delay(5_000, undefined, { ref: false }).then(() => { throw new Error("The upstream response was not cancelled"); }),
    ]);
    await assert.rejects(reader.read());
    assert.equal((await call(grant.bearer)).status, 401);
    assert.equal(posts, 2);
    assert.equal(await database.secondary.fail(relayed, { ...remote, outcome: "failed", removed: true }), true);

    const waiting = await database.create();
    const waitingIdentity = await identityFor(waiting.taskId, "c".repeat(64));
    const loadStarted = Promise.withResolvers<void>();
    const finishAuthorization = Promise.withResolvers<void>();
    const waitingRelay = createDockerQuestionResponsesRelay({
      scope: waiting, upstream: new URL("/v1/responses", providerUrl), upstreamAuthorization: "Bearer synthetic-upstream-only",
      grants: { ...primary, async verifyResponses(...args) {
        const verified = await primary.verifyResponses(...args);
        loadStarted.resolve();
        await finishAuthorization.promise;
        return verified;
      } },
    });
    const waitingListener = createServer(waitingRelay.handle);
    try {
      const waitingUrl = await listen(waitingListener);
      assert.equal(await database.secondary.claim(waiting, waitingIdentity), true);
      const waitingGrant = await waitingRelay.authorizeResponses(waitingIdentity, signal);
      assert(waitingGrant);
      const pending = fetch(new URL("/v1/responses", waitingUrl), {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${waitingGrant.bearer}` }, body: payload,
      });
      await loadStarted.promise;
      await Promise.race([
        waitingGrant.revoke(),
        delay(5_000, undefined, { ref: false }).then(() => { throw new Error("Revocation waited for unfinished authorization"); }),
      ]);
      assert.equal(await secondary.verifyResponses(waiting, waitingIdentity, waitingGrant.bearer), false);
      finishAuthorization.resolve();
      assert.equal((await pending).status, 401);
      assert.equal(posts, 2);
    } finally {
      finishAuthorization.resolve();
      waitingListener.closeAllConnections();
      waitingListener.close();
    }
  } finally {
    listener.closeAllConnections();
    listener.close();
    provider.closeAllConnections();
    provider.close();
  }
  const socketScope = await database.create();
  await verifySocketQuestion({
    scope: socketScope, prompt: await promptFor(socketScope.taskId), imageId, grants: primary, database,
  });
  // Stateless admission ends by replacing the review view to verify stale selections are refused.
  await verifyStatelessQuestions({
    promptFor, imageId, grants: primary, database,
    providerAccess: {
      ...access,
      userAuth: { authenticateUserId: async id => {
        const original = await access.userAuth.authenticateUserId();
        return id === original.id || id === original.id + 1 ? { ...original, id } : undefined;
      } },
    },
  });
  console.log("docker-private-responses fixed_owner_and_diff=verified two_connections=one_grant revoked=denied expired=denied settlement=verified relay=exact reauthorized_after_upload=verified opaque_continuation=denied upload_slot=verified upstream_cancelled=verified slow_auth_revoke=verified encoded_prompt=verified");
}
