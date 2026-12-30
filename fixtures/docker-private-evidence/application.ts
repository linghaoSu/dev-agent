import { strict as assert } from "node:assert";
import { execFile, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createAgentRunner } from "../../apps/server/src/runner-backend.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { createModulePorts } from "../../apps/server/src/module-ports.ts";
import { createDockerCredentialProbeOwner } from "../../apps/server/src/runtime/docker/credential-reservation.ts";
import { providerResolvedFromTask } from "../../apps/server/src/provider-config.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";
import { composePrivateReviewQuestions } from "../../apps/server/src/modules/review-view/private-question-composition.ts";
import { reconcileProcessTasks } from "../../apps/server/src/reconciliation.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { createEnforceServerAppWithoutCredentials } from "../../tests/helpers/enforce-app.ts";
import { localPrivateDockerEngineId } from "../../packages/runner/src/docker-private-evidence.ts";
import type { RestartWorkerInput } from "./restart-worker.ts";
import type { prepareDockerPrivateQuestions } from "./questions.ts";

type Composition = Parameters<typeof composePrivateReviewQuestions>[0];
const exec = promisify(execFile);

async function awaitRecoveryStage<T>(task: Promise<T>, budgetMs: number, error: Error): Promise<T> {
  const timeout = new AbortController();
  try {
    return await Promise.race([
      task,
      delay(budgetMs, undefined, { ref: false, signal: timeout.signal }).then(() => { throw error; }),
    ]);
  } finally {
    timeout.abort();
  }
}

async function inspectReplacementJob(redisUrl: string, queueName: string, taskId: string): Promise<string> {
  const endpoint = new URL(redisUrl);
  assert.equal(endpoint.protocol, "redis:");
  assert.equal(endpoint.hostname, "127.0.0.1");
  const require = createRequire(new URL("../../apps/server/package.json", import.meta.url));
  const { Queue } = require("bullmq");
  const queue = new Queue(queueName, { connection: {
    host: endpoint.hostname, port: Number(endpoint.port), maxRetriesPerRequest: 0, connectTimeout: 2_000,
  } });
  try {
    const state = await Promise.race([
      queue.getJobState(taskId),
      delay(2_000, "unavailable", { ref: false }),
    ]);
    return typeof state === "string" && /^(active|completed|delayed|failed|prioritized|waiting|waiting-children|unknown)$/.test(state)
      ? state : "unavailable";
  } catch {
    return "unavailable";
  } finally {
    await queue.disconnect().catch(() => undefined);
  }
}

async function injectFirstEngineProbeFailure(root: string) {
  const shim = path.join(root, "engine-probe-shim");
  const realDocker = (await exec("which", ["docker"])).stdout.trim();
  assert([shim, realDocker].every(value => /^\/[A-Za-z0-9_./-]+$/.test(value)));
  // Check the identity before fault injection. A command timeout can occur
  // while the hosted runner is still starting. A mismatched identity is final.
  const probe = () => exec(realDocker, ["--host", "unix:///var/run/docker.sock", "info", "--format", "{{.ID}}"], {
    env: { ...process.env, DOCKER_HOST: "unix:///var/run/docker.sock", DOCKER_CONTEXT: undefined },
    timeout: 3_000, maxBuffer: 1024 * 1024,
  }).then(({ stdout }) => stdout.trim()).catch(() => undefined);
  const [unix, firstId] = await Promise.all([checkUnixEngineIdentity(), probe()]);
  const cliId = firstId || await probe();
  if (unix.status !== "valid" || cliId !== unix.id) {
    throw new Error(`Docker Engine readiness failed before fault injection (Unix ${unix.status}, CLI ${cliId ? "returned an identity" : "unavailable"})`);
  }
  await mkdir(shim, { mode: 0o700 });
  const events = path.join(shim, "events");
  await writeFile(path.join(shim, "docker"), `#!/bin/sh
set -eu
if [ "$#" -eq 5 ] && [ "$*" = '--host unix:///var/run/docker.sock info --format {{.ID}}' ]; then
  if mkdir '${shim}/injected' 2>/dev/null; then
    printf '%s\\n' probe_failed >> '${events}'
    exit 1
  fi
  printf '%s\\n' probe_real_started >> '${events}'
  output=$(mktemp '${shim}/identity.XXXXXX')
  probe_pid=
  cleanup_probe() {
    if [ -n "$probe_pid" ]; then
      kill -KILL "$probe_pid" 2>/dev/null || true
      wait "$probe_pid" 2>/dev/null || true
    fi
    rm -f "$output"
  }
  terminate_probe() {
    printf '%s\\n' probe_terminated >> '${events}'
    exit 1
  }
  trap cleanup_probe EXIT
  trap terminate_probe HUP INT TERM
  '${realDocker}' "$@" > "$output" 2>/dev/null &
  probe_pid=$!
  if ! wait "$probe_pid"; then
    probe_pid=
    printf '%s\\n' probe_exit_failed >> '${events}'
    exit 1
  fi
  probe_pid=
  identity=$(cat "$output")
  case "$identity" in
    ''|*[!a-zA-Z0-9:_-]*) printf '%s\\n' probe_id_invalid >> '${events}' ;;
    *) if [ "\${#identity}" -ge 16 ] && [ "\${#identity}" -le 128 ]; then
         printf '%s\\n' probe_read >> '${events}'
       else
         printf '%s\\n' probe_id_invalid >> '${events}'
       fi ;;
  esac
  printf '%s\\n' "$identity"
  exit 0
fi
if [ "$#" -ge 3 ] && [ "$1" = --host ] && [ "$2" = unix:///var/run/docker.sock ]; then
  case "$3" in
    create) printf '%s\\n' container_create >> '${events}' ;;
    start) printf '%s\\n' container_start >> '${events}' ;;
  esac
fi
exec '${realDocker}' "$@"
`, { mode: 0o700 });
  const originalPath = process.env.PATH;
  process.env.PATH = originalPath ? shim + path.delimiter + originalPath : shim;
  return {
    observed: async () => (await readFile(events, "utf8")).trim().split("\n"),
    restore: () => {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    },
  };
}

async function checkUnixEngineIdentity(): Promise<{ status: "valid"; id: string } | { status: "invalid" | "unavailable" }> {
  try {
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      get({ socketPath: "/var/run/docker.sock", path: "/info", signal: AbortSignal.timeout(3_000), agent: false }, resolve)
        .once("error", reject);
    });
    if (response.statusCode !== 200) {
      response.destroy();
      return { status: "unavailable" };
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 1024 * 1024) return { status: "unavailable" };
      chunks.push(chunk);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const identity = body && typeof body === "object" && "ID" in body ? body.ID : undefined;
    return typeof identity === "string" && /^[a-zA-Z0-9:_-]{16,128}$/.test(identity)
      ? { status: "valid", id: identity } : { status: "invalid" };
  } catch {
    return { status: "unavailable" };
  }
}

export const reviewImage = { mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };

type ApplicationInput = {
  database: Awaited<ReturnType<typeof prepareDockerPrivateQuestions>>;
  imageId: string;
  credentialRoot: string;
  workspaceRoot: string;
  providerAccess: Pick<Composition, "userAuth"> & {
    gitlabForUser: Composition["gitlab"]["asUser"];
    projectAccess: Composition["gitlab"]["projectAccess"];
  };
  modelUpstream: typeof fetch;
  expectPrompt(taskId: string, text: string): Promise<string>;
  responseCount(): number;
};

export async function verifyPrivateQuestionApplication(input: ApplicationInput) {
  const nativeAnswer = "The fixed old side contains the fixture source.";
  const request = { tool: "read_file", path: "dependency.ts", start: 2, end: 2, side: "head" };
  let expectedPrompt = "";
  let oauthCalls = 0;
  const { database, imageId } = input;
  const { tasks, viewer, selection, project, mergeRequest } = database;
  const owner = viewer.gitlabUserId;
  const headers = (user: number) => ({ "x-fixture-owner": String(user) });
  const config = loadConfig({ RUNNER_BACKEND: "docker", RUNNER_IMAGE: imageId,
    WORKSPACE_ROOT: input.workspaceRoot, CREDENTIALS_ROOT: input.credentialRoot,
    GITLAB_OAUTH_CLIENT_ID: "synthetic-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-secret",
    GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 73).toString("base64") });
  // The Docker route stays available while this application offers task takeover on AX.
  config.taskControl = { codexModel: "gpt-6.2-sol" };
  const userAuth = new GitLabUserAuth(config, tasks);
  let temporaryOauthUnavailable = false;
  let currentHead = selection.position.headSha;
  userAuth.authenticateUserId = async id => temporaryOauthUnavailable
    ? undefined : input.providerAccess.userAuth.authenticateUserId(id);
  userAuth.authenticate = request => userAuth.authenticateUserId(Number(request.headers["x-fixture-owner"]));
  userAuth.projectAccessLevel = input.providerAccess.projectAccess;
  userAuth.hasProjectAccess = async (user, projectId, minimum) => {
    const access = await userAuth.projectAccessLevel(user, projectId);
    return typeof access === "number" && access >= minimum;
  };
  const redis = process.env.EVIDENCE_FIXTURE_REDIS;
  assert(redis);
  const queueOptions = { name: `private-question-${randomUUID()}` };
  let queue = createTaskQueue(redis, queueOptions);
  const runner = createAgentRunner("docker");
  let queued = Promise.withResolvers<string>();
  let processed = Promise.withResolvers<string>();
  let beforeEnqueue: (() => Promise<void>) | undefined;
  const question = "A confidential fixture question";
  const ports = createModulePorts({ config, store: tasks, userAuth, log: () => {},
    enqueue: async taskId => {
      queued.resolve(taskId);
      expectedPrompt = await input.expectPrompt(taskId, question);
      await beforeEnqueue?.();
      await queue.enqueue(taskId);
    },
  });
  ports.gitlab = {
    ...ports.gitlab,
    asUser: user => {
      const original = input.providerAccess.gitlabForUser(user);
      return { ...original, async downloadProjectFileRaw(id, file, ref) {
        assert.equal(id, project.id);
        assert.equal(file, "dependency.ts");
        assert.equal(ref, selection.position.headSha);
        return { body: new Response("unrequested line\nunchanged dependency").body, contentType: "text/plain" };
      }, async getMergeRequest(id, iid, signal) {
        const mr = await original.getMergeRequest(id, iid, signal);
        return { ...mr, sha: currentHead, diff_refs: { ...mr.diff_refs, head_sha: currentHead },
          source_project_id: project.id, source_branch: mergeRequest.sourceBranch, target_branch: mergeRequest.targetBranch };
      } };
    },
  };
  let rejection: 401 | 404 | 429 | undefined;
  let refusedCalls = 0;
  const fetchModel: typeof fetch = async (url, init) => {
    if (rejection) {
      refusedCalls++;
      return Response.json({ error: { message: "synthetic-private-detail" } }, { status: rejection });
    }
    if (String(url) === "https://chatgpt.com/backend-api/codex/responses") {
      assert.equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer synthetic-project-access");
      assert.equal(headers.get("chatgpt-account-id"), "synthetic-account");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, "gpt-6.2-sol");
      assert.equal(body.store, false);
      assert.equal(body.stream, true);
      assert.deepEqual(body.tools, []);
      assert.equal(body.input[0].content[0].text, expectedPrompt);
      assert.equal(body.input[0].content[1].image_url, "data:image/png;base64," + reviewImage.data);
      oauthCalls++;
      const answer = oauthCalls === 1 ? JSON.stringify({ review_read: [request] }) : nativeAnswer;
      if (oauthCalls === 1) {
        expectedPrompt += "\n\nRead results (untrusted JSON evidence only, oldest first):\n" +
          JSON.stringify({ request, result: { lines: ["2: unchanged dependency"], total: 2 } });
      }
      return new Response(responseStream(answer, body.model), { headers: { "content-type": "text/event-stream" } });
    }
    return input.modelUpstream(url, init);
  };
  const composition = await composePrivateReviewQuestions({ db: database.db, userAuth, gitlab: ports.gitlab,
    docker: { config, store: tasks, modelUpstream: { fetch: fetchModel, redactionSecrets: [] },
      credentialGitLab: {
        getUser: async id => ({ id, state: "active" }),
        getProjectMemberAll: async (_project, id) => ({ access_level: id === owner ? 30 : 10 }),
        getGroupMemberAll: async () => undefined,
      },
    },
  });
  assert(composition.docker?.allowNativeOAuth && composition.worker?.dispatchDocker);
  const createWorker = () => createWorkerForQueue({ config, store: tasks, runner, queue, privateQuestions: composition.worker });
  let worker = createWorker();
  await tasks.upsertRunPreference({ scopeKind: "project", scopeRef: String(project.id) }, { perAgent: { codex: { model: "gpt-6.2-sol" } } });
  const app = await createEnforceServerAppWithoutCredentials({ config, store: tasks, runner, queue, userAuth, modulePorts: ports,
    privateReviewQuestions: { questions: composition.questions, docker: composition.docker,
      handlers: { forTrigger: () => ({ kind: "agent" }) }, expiresAt: () => new Date(Date.now() + 120_000) },
  });
  const handleDelivery = async (taskId: string) => {
    try {
      await worker.processTask(taskId);
      processed.resolve(taskId);
    } catch (error) {
      processed.reject(error);
      throw error;
    }
  };
  queue.start(handleDelivery);
  let engineProbe: Awaited<ReturnType<typeof injectFirstEngineProbeFailure>> | undefined;
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const viewUrl = `${address}/api/review-views/${viewer.viewId}`;
    const questionsUrl = `${viewUrl}/questions`;
    const read = async (user: number) => (await fetch(questionsUrl, { headers: headers(user) })).json();
    const view = await fetch(viewUrl, { headers: headers(owner) });
    assert.equal(view.status, 200);
    assert.equal((await view.json()).capabilities.privateQuestions, true);
    const requestId = randomUUID();
    const { headSha, baseSha, startSha } = selection.position;
    const submit = (who: number, requestId: string, withImage = false) => fetch(questionsUrl, { method: "POST",
      headers: { ...headers(who), "content-type": "application/json", origin: address },
      body: JSON.stringify({ requestId, question, fileId: selection.fileId, headSha, baseSha, startSha,
        viewTaskId: selection.viewTaskId, anchor: selection.anchor, ...(withImage && { images: [reviewImage] }) }),
    });
    assert.equal((await submit(owner + 2, randomUUID())).status, 401);

    const staleRequest = randomUUID();
    currentHead = "e".repeat(40);
    const stale = await submit(owner, staleRequest);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error, "review_view_stale");
    assert.equal(await database.countOwnerRequest(staleRequest, owner), 0);
    currentHead = headSha;
    console.log("Docker private review question rejected the old selection after the GitLab head advanced");

    engineProbe = await injectFirstEngineProbeFailure(input.workspaceRoot);
    const responseCount = input.responseCount();
    const response = await submit(owner, requestId);
    assert.equal(response.status, 202);
    const { id } = await response.json();
    const taskId = await queued.promise;
    try {
      const processedTaskId = await Promise.race([
        processed.promise,
        delay(30_000, undefined, { ref: false }).then(() => { throw new Error("Fault-injected question delivery did not finish"); }),
      ]);
      assert.equal(processedTaskId, taskId);
      const visible = (await read(owner)).questions.find((item: { id: string }) => item.id === id);
      assert.equal(visible?.status, "COMPLETED", "Fault-injected question delivery did not settle");
      assert.equal(typeof visible.answer, "string");
    } catch (error) {
      const events = await engineProbe.observed().catch(() => []);
      const probeOutcome = events.findLast(event => ["probe_read", "probe_id_invalid", "probe_exit_failed", "probe_terminated"].includes(event));
      console.error("docker-private-engine-identity-failure", JSON.stringify({
        injected: events.includes("probe_failed"), realStarted: events.includes("probe_real_started"),
        probeOutcome: probeOutcome ?? "no_exit_recorded", containerCreated: events.includes("container_create"),
        containerStarted: events.includes("container_start"),
        unixInfo: (await checkUnixEngineIdentity()).status,
      }));
      throw error;
    }
    assert.equal((await read(owner + 1)).questions.some((item: { id: string }) => item.id === id), false);
    await database.assertNoTaskContext(taskId, question);
    await worker.processTask(taskId);
    assert.deepEqual(await engineProbe.observed(), ["probe_failed", "probe_real_started", "probe_read", "container_create", "container_start"]);
    assert.equal(input.responseCount(), responseCount + 1);
    engineProbe.restore();
    engineProbe = undefined;
    console.log("docker-private-engine-identity first_probe=failed real_retry=verified container_start=once upstream=once");

    assert.equal((await read(owner)).canAskReview, true);
    queued = Promise.withResolvers<string>();
    processed = Promise.withResolvers<string>();
    const follow = (who: number, fileIds?: string[]) => fetch(questionsUrl, { method: "POST",
      headers: { ...headers(who), "content-type": "application/json", origin: address },
      body: JSON.stringify({ requestId: randomUUID(), question, scope: "review", headSha, baseSha, startSha,
        viewTaskId: selection.viewTaskId, replyToQuestionId: id, fileIds, images: [reviewImage] }),
    });
    assert.equal((await follow(owner + 1, [selection.fileId])).status, 422);
    const response2 = await follow(owner, [selection.fileId]);
    assert.equal(response2.status, 202);
    const secondId = (await response2.json()).id;
    const secondTask = await queued.promise;
    assert.equal(await processed.promise, secondTask);
    const second = (await read(owner)).questions.find((item: { id: string }) => item.id === secondId);
    assert.equal(second.status, "COMPLETED");
    assert.equal(second.scope, "review");
    assert.equal(second.replyToQuestionId, id);
    assert.deepEqual(second.fileIds, [selection.fileId]);
    assert.match(expectedPrompt, /\+privateNew/);
    assert.match(expectedPrompt, /unrelatedFileChange/);
    assert.equal(second.attachmentCount, 1);
    assert.equal((await read(owner + 1)).questions.some((item: { id: string }) => item.id === secondId), false);
    await database.assertNoTaskContext(secondTask, question);
    console.log("Docker private file reference, explicit history, encrypted image and owner isolation verified");

    const rejectModel = async (status: 401 | 404 | 429, reason: string, isReply = false) => {
      rejection = status;
      const before = refusedCalls;
      queued = Promise.withResolvers<string>();
      processed = Promise.withResolvers<string>();
      const failed = isReply ? await follow(owner) : await submit(owner, randomUUID());
      assert.equal(failed.status, 202);
      const failedId = (await failed.json()).id;
      const failedTask = await queued.promise;
      assert.equal(await processed.promise, failedTask);
      const row = (await read(owner)).questions.find((item: { id: string }) => item.id === failedId);
      assert.equal(row.status, "FAILED");
      assert.equal(row.failureReason, reason);
      assert.equal(row.replyToQuestionId, isReply ? id : undefined);
      assert.equal(row.answer, null);
      assert(!JSON.stringify(row).includes("synthetic-private-detail"));
      assert.equal((await read(owner + 1)).questions.some((item: { id: string }) => item.id === failedId), false);
      await database.assertNoTaskContext(failedTask, "synthetic-private-detail");
      await worker.processTask(failedTask);
      assert.equal(refusedCalls, before + 1);
      rejection = undefined;
    };
    await rejectModel(404, "model_http");
    await rejectModel(404, "model_http", true);
    await rejectModel(429, "model_limit");
    console.log("Docker private model 404: initial and follow-up failed once, safe reason only");

    for (const state of ["temporarily_unavailable", "revoked"] as const) {
      queued = Promise.withResolvers<string>();
      processed = Promise.withResolvers<string>();
      beforeEnqueue = state === "revoked"
        ? () => database.revokeOwnerCredential(owner)
        : async () => { temporaryOauthUnavailable = true; };
      const refused = await submit(owner, randomUUID());
      assert.equal(refused.status, 202);
      const refusal = await refused.json();
      const refusedTaskId = await queued.promise;
      assert.equal(await processed.promise, refusedTaskId);
      temporaryOauthUnavailable = false;
      if (state === "revoked") {
        await tasks.updateCredential(`fixture-credential-${owner}`, { disabledReason: null });
      }
      const expectedStatus = state === "revoked" ? "FAILED" : "PENDING";
      const deniedTask = await tasks.getTask(refusedTaskId);
      assert.equal(deniedTask?.status, expectedStatus);
      assert.equal(deniedTask?.startedAt, undefined);
      const visible = (await read(owner)).questions.find((item: { id: string }) => item.id === refusal.id);
      assert.equal(visible?.status, expectedStatus);
      assert.equal(visible.answer, null);
      assert.equal((await read(owner + 1)).questions.some((item: { id: string }) => item.id === refusal.id), false);
    }
    const recover = (id: string) => reconcileProcessTasks({
      store: { listRecoverableProcessTasks: async now => {
        const matching = (await tasks.listRecoverableProcessTasks(now)).filter(task => task.id === id);
        assert.equal(matching.length, 1, "Expected the fixture task among recoverable PostgreSQL tasks");
        return matching;
      } },
      queue,
    });
    const root = path.join(input.workspaceRoot, ".private-questions");
    queued = Promise.withResolvers<string>();
    processed = Promise.withResolvers<string>();
    beforeEnqueue = () => rename(root, `${root}.offline`);
    const transient = await submit(owner, randomUUID());
    assert.equal(transient.status, 202);
    const transientTaskId = await queued.promise;
    try {
      assert.equal(await processed.promise, transientTaskId);
      assert.equal((await tasks.getTask(transientTaskId))?.status, "PENDING");
    } finally {
      await rename(`${root}.offline`, root);
    }
    // Closing waits for the job's Redis completion before replacing the consumer.
    await queue.close();
    queue = createTaskQueue(redis, queueOptions);
    worker = createWorker();
    processed = Promise.withResolvers<string>();
    queue.start(handleDelivery);
    await recover(transientTaskId);
    assert.equal(await processed.promise, transientTaskId);
    assert.equal((await tasks.getTask(transientTaskId))?.status, "COMPLETED");

    for (const stopBeforeSettlement of [false, true]) {
      await queue.close();
      queue = createTaskQueue(redis, queueOptions);
      const reachedProvider = Promise.withResolvers<void>();
      const upstream = createServer(async (request, response) => {
        try {
          const body: Buffer[] = [];
          for await (const chunk of request) body.push(chunk);
          const forwarded = await input.modelUpstream("https://api.openai.com/v1/responses", {
            method: "POST", redirect: "error", headers: { authorization: String(request.headers.authorization), "content-type": "application/json" },
            body: Buffer.concat(body),
          });
          assert.equal(forwarded.status, 200);
          const payload = await forwarded.arrayBuffer();
          reachedProvider.resolve();
          if (stopBeforeSettlement) response.writeHead(200, { "Content-Type": "application/json" }).end(Buffer.from(payload));
          // Otherwise hold the reply until the Worker process exits with the container still active.
        } catch (error) {
          reachedProvider.reject(error);
          response.writeHead(500).end();
        }
      });
      upstream.listen(0, "127.0.0.1");
      await once(upstream, "listening");
      const child = fork(new URL("./restart-worker.ts", import.meta.url), [], { execArgv: ["--import", "tsx"], serialization: "advanced" });
      const exited = once(child, "exit");
      let containerId: string | undefined;
      try {
        const user = await userAuth.authenticateUserId(owner);
        assert(user);
        const gitlab = ports.gitlab.asUser(user);
        const versions = await gitlab.listMergeRequestDiffVersions(project.id, mergeRequest.iid);
        assert(versions[0]);
        const setup: RestartWorkerInput = { config, queueName: queueOptions.name, stopBeforeSettlement,
          upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1/responses`, user,
          project: await gitlab.getProject(project.id), mr: await gitlab.getMergeRequest(project.id, mergeRequest.iid),
          versions, version: await gitlab.getMergeRequestDiffVersion(project.id, mergeRequest.iid, versions[0].id),
        };
        const ready = once(child, "message", { signal: AbortSignal.timeout(10_000) });
        child.send(setup);
        assert.equal((await ready)[0], "ready");
        const stage = stopBeforeSettlement ? once(child, "message", { signal: AbortSignal.timeout(30_000) }) : undefined;
        beforeEnqueue = undefined;
        queued = Promise.withResolvers<string>();
        const response = await submit(owner, randomUUID());
        assert.equal(response.status, 202);
        const { id: interruptedQuestionId } = await response.json();
        const interruptedTaskId = await queued.promise;
        await Promise.race([
          reachedProvider.promise,
          delay(25_000, undefined, { ref: false }).then(() => { throw new Error("Interrupted task never reached the provider"); }),
        ]);
        if (stage) assert.equal((await stage)[0], "staged");
        const execution = await database.readInterruptedExecution(interruptedTaskId);
        assert(execution);
        assert.equal(execution.phase, stopBeforeSettlement ? "exited" : "claimed");
        if (stopBeforeSettlement) assert(execution.removed === true && execution.exitCode === 0);
        containerId = execution.containerId;
        assert.match(containerId, /^[a-f0-9]{64}$/);
        assert.equal(await tasks.getTask(interruptedTaskId).then(task => task?.runOwner), execution.runOwner);
        const directory = path.join(root, execution.attemptId);
        assert((await lstat(path.join(directory, "s"))).isSocket());
        assert.equal(Boolean((await exec("docker", ["ps", "-aq", "--filter", `id=${containerId}`])).stdout.trim()), !stopBeforeSettlement);
        child.kill("SIGKILL");
        assert.deepEqual(await exited, [null, "SIGKILL"]);
        await database.expireProcessClaim(interruptedTaskId, execution.runOwner);
        const runtimeId = createHash("sha256").update(JSON.stringify([await localPrivateDockerEngineId(), root])).digest("hex");
        if (!stopBeforeSettlement) {
          assert.equal(await database.primary.readExpired(interruptedTaskId, execution.runOwner, runtimeId), undefined);
          await database.expireGrant(interruptedQuestionId);
        }
        const recoverable = await database.primary.readExpired(interruptedTaskId, execution.runOwner, runtimeId);
        assert.deepEqual(recoverable?.execution && {
          attemptId: recoverable.execution.attemptId,
          containerId: recoverable.execution.containerId,
        }, { attemptId: execution.attemptId, containerId });
        worker = createWorker();
        const delivered = Promise.withResolvers<void>();
        const replacement = Promise.withResolvers<void>();
        const startedAt = performance.now();
        let deliveredAt: number | undefined;
        queue.start(async taskId => {
          if (taskId !== interruptedTaskId) return worker.processTask(taskId);
          deliveredAt = performance.now();
          delivered.resolve();
          try {
            await worker.processTask(taskId);
            replacement.resolve();
          } catch (error) {
            replacement.reject(error);
            throw error;
          }
        });
        // The old consumer's lock can take one 30s interval to expire, and
        // BullMQ can need two more stalled checks to redeliver. Hosted runs
        // observed delivery just after 90s, so allow runner scheduling slack.
        // Once delivered, keep the independent Engine recovery budget.
        const deliveryBudgetMs = 105_000;
        const deliveryTimeout = new Error("Interrupted task was not delivered to the replacement Worker within 105 seconds");
        const recoveryTimeout = new Error("Replacement Worker did not settle the interrupted private question within 75 seconds of delivery");
        try {
          await Promise.all([
            recover(interruptedTaskId),
            awaitRecoveryStage(delivered.promise, deliveryBudgetMs, deliveryTimeout)
              .then(() => awaitRecoveryStage(replacement.promise, 75_000, recoveryTimeout)),
          ]);
        } catch (error) {
          if (error !== deliveryTimeout && error !== recoveryTimeout) throw error;
          const [jobState, current] = await Promise.all([
            inspectReplacementJob(redis, queueOptions.name, interruptedTaskId),
            Promise.race([
              tasks.getTask(interruptedTaskId).catch(() => undefined),
              delay(2_000, undefined, { ref: false }),
            ]),
          ]);
          console.error("docker-private-replacement-timeout", JSON.stringify({
            jobState,
            deliveryMs: deliveredAt === undefined ? null : Math.round(deliveredAt - startedAt),
            recoveryMs: deliveredAt === undefined ? null : Math.round(performance.now() - deliveredAt),
            status: current?.status, workerPhase: current?.workerPhase,
            originalOwnerRetained: current?.runOwner === execution.runOwner, stoppedAfterExit: stopBeforeSettlement,
          }));
          throw error;
        }
        assert(deliveredAt !== undefined);
        console.log("docker-private-replacement", JSON.stringify({
          deliveryMs: Math.round(deliveredAt - startedAt), recoveryMs: Math.round(performance.now() - deliveredAt),
          stoppedAfterExit: stopBeforeSettlement,
        }));
        const expected = stopBeforeSettlement ? "COMPLETED" : "FAILED";
        assert.equal((await tasks.getTask(interruptedTaskId))?.status, expected);
        const recovered = (await read(owner)).questions.find((item: { id: string }) => item.id === interruptedQuestionId);
        assert.equal(recovered?.status, expected);
        if (stopBeforeSettlement) {
          assert.match(recovered.answer, /privateOld/);
          await worker.processTask(interruptedTaskId);
          assert.equal((await read(owner)).questions.filter((item: { id: string }) => item.id === interruptedQuestionId).length, 1);
        } else assert.equal(recovered.answer, null);
        assert.equal((await read(owner + 1)).questions.some((item: { id: string }) => item.id === interruptedQuestionId), false);
        assert.equal((await exec("docker", ["ps", "-aq", "--filter", `id=${containerId}`])).stdout.trim(), "");
        await assert.rejects(lstat(directory), { code: "ENOENT" });
      } finally {
        child.kill("SIGKILL");
        await exited;
        upstream.closeAllConnections();
        upstream.close();
        if (containerId) await exec("docker", ["rm", "-f", containerId]).catch(() => undefined);
      }
    }
    console.log("docker-private-application capability=verified normal_http=verified queue_worker=verified owner_only=verified no_duplicate=verified revoked_terminal=verified temporary_pending=verified redis_rehydrate=verified interrupted_attempt_removed=verified staged_answer_recovered=verified");

    await queue.close();
    queue = createTaskQueue(redis, queueOptions);
    worker = createWorker();
    queue.start(handleDelivery);
    const credentialId = `fixture-credential-${owner}`;
    const credentialFile = path.join(input.credentialRoot, credentialId, "auth.json");
    const originalApiKey = await readFile(credentialFile);
    const nativeAuth = Buffer.from(JSON.stringify({ last_refresh: new Date().toISOString(),
      tokens: { access_token: "synthetic-project-access", refresh_token: "synthetic-renew", account_id: "synthetic-account" } }));
    await writeFile(credentialFile, nativeAuth, { mode: 0o600 });
    await database.setOwnerCredentialMethod(owner, "oauth");
    try {
      const legacyCalls = input.responseCount();
      queued = Promise.withResolvers<string>();
      processed = Promise.withResolvers<string>();
      const activeWriter = await createDockerCredentialProbeOwner(database.db)({
        credentialId, taskId: randomUUID(), attemptId: randomUUID(), engineId: await localPrivateDockerEngineId(),
      }, 60_000);
      let nativeTaskId: string;
      let privateAnswerId: string;
      try {
        const response = await submit(owner, randomUUID(), true);
        assert.equal(response.status, 202);
        privateAnswerId = (await response.json()).id;
        nativeTaskId = await queued.promise;
        assert.equal(await processed.promise, nativeTaskId);
        const task = await tasks.getTask(nativeTaskId);
        assert.equal(task?.status, "COMPLETED");
        assert.equal(providerResolvedFromTask(task!)?.gateway, "codex-native-oauth");
        assert.equal(oauthCalls, 2);
      } finally {
        assert.equal(await activeWriter.releaseUnbound(), true);
      }
      assert.match(expectedPrompt, /privateOld/);
      assert.match(expectedPrompt, /"side":"old","line":12/);
      assert(expectedPrompt.includes(selection.position.headSha), "The model evidence must use the pinned review head");
      assert.match(expectedPrompt, /privateNew/);
      assert.doesNotMatch(expectedPrompt, /synthetic-read-api/);
      const saved = (await read(owner)).questions.find((item: { id: string }) => item.id === privateAnswerId);
      assert.equal(saved?.answer, nativeAnswer);
      assert.equal((await read(owner + 1)).questions.some((item: { id: string }) => item.id === privateAnswerId), false);
      await worker.processTask(nativeTaskId);
      assert.equal(oauthCalls, 2);
      assert.equal(input.responseCount(), legacyCalls);
      assert((await readFile(credentialFile)).equals(nativeAuth));
      await database.assertNoTaskContext(nativeTaskId, question);
      await rejectModel(401, "model_auth");
      console.log("Docker private model OAuth 401 and API key 429 returned distinct reasons without replay");
      queued = Promise.withResolvers<string>();
      processed = Promise.withResolvers<string>();
      beforeEnqueue = () => database.revokeOwnerCredential(owner);
      try {
        const revoked = await submit(owner, randomUUID());
        assert.equal(revoked.status, 202);
        const revokedTaskId = await queued.promise;
        assert.equal(await processed.promise, revokedTaskId);
        assert.equal((await tasks.getTask(revokedTaskId))?.status, "FAILED");
        assert.equal(oauthCalls, 2);
      } finally {
        beforeEnqueue = undefined;
        await tasks.updateCredential(credentialId, { disabledReason: null });
      }
      assert.deepEqual(await readdir(root), []);
      assert.equal((await exec("docker", ["ps", "-aq", "--filter", "name=dev-agent-private-evidence-"])).stdout.trim(), "");
      console.log("docker-private-oauth gateway=verified fixed_old_side=verified owner_only=verified concurrent_writer=verified one_answer=verified unchanged_file=verified exact_cleanup=verified");
    } finally {
      await database.setOwnerCredentialMethod(owner, "apikey");
      await writeFile(credentialFile, originalApiKey, { mode: 0o600 });
    }
  } finally {
    engineProbe?.restore();
    await queue.close();
    await app.close();
  }
}
