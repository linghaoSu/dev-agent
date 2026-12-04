import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, rename } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createAgentRunner } from "../../apps/server/src/runner-backend.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { createModulePorts } from "../../apps/server/src/module-ports.ts";
import { composePrivateReviewQuestions } from "../../apps/server/src/modules/review-view/private-question-composition.ts";
import { reconcileProcessTasks } from "../../apps/server/src/reconciliation.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { createEnforceServerAppWithoutCredentials } from "../../tests/helpers/enforce-app.ts";
import { localPrivateDockerEngineId } from "../../packages/runner/src/docker-private-evidence.ts";
import type { prepareDockerPrivateQuestions } from "./questions.ts";

type Composition = Parameters<typeof composePrivateReviewQuestions>[0];
const exec = promisify(execFile);

export async function verifyPrivateQuestionApplication(input: {
  database: Awaited<ReturnType<typeof prepareDockerPrivateQuestions>>;
  imageId: string;
  credentialRoot: string;
  workspaceRoot: string;
  providerAccess: Pick<Composition, "userAuth"> & {
    gitlabForUser: Composition["gitlab"]["asUser"];
    projectAccess: Composition["gitlab"]["projectAccess"];
  };
  modelUpstream: typeof fetch;
  expectPrompt(taskId: string, text: string): Promise<void>;
}) {
  const { database } = input;
  const { tasks, viewer, selection, project, mergeRequest } = database;
  const owner = viewer.gitlabUserId;
  const headers = (user: number) => ({ "x-fixture-owner": String(user) });
  const config = loadConfig({ RUNNER_BACKEND: "docker", RUNNER_IMAGE: input.imageId,
    WORKSPACE_ROOT: input.workspaceRoot, CREDENTIALS_ROOT: input.credentialRoot,
    GITLAB_OAUTH_CLIENT_ID: "synthetic-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-secret",
    GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 73).toString("base64") });
  const userAuth = new GitLabUserAuth(config, tasks);
  let temporaryOauthUnavailable = false;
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
  let processed = Promise.withResolvers<void>();
  let beforeEnqueue: (() => Promise<void>) | undefined;
  const question = "A confidential fixture question";
  const ports = createModulePorts({ config, store: tasks, userAuth, log: () => {},
    enqueue: async taskId => {
      queued.resolve(taskId);
      await input.expectPrompt(taskId, question);
      await beforeEnqueue?.();
      await queue.enqueue(taskId);
    },
  });
  ports.gitlab = {
    ...ports.gitlab,
    asUser: user => {
      const original = input.providerAccess.gitlabForUser(user);
      return { ...original, async getMergeRequest(id, iid, signal) {
        const mr = await original.getMergeRequest(id, iid, signal);
        return { ...mr, source_project_id: project.id, source_branch: mergeRequest.sourceBranch, target_branch: mergeRequest.targetBranch };
      } };
    },
  };
  const composition = await composePrivateReviewQuestions({ db: database.db, axAvailable: false, userAuth, gitlab: ports.gitlab,
    docker: { config, store: tasks, modelUpstream: { fetch: input.modelUpstream, redactionSecrets: [] },
      credentialGitLab: {
        getUser: async id => ({ id, state: "active" }), getProjectMemberAll: async () => ({ access_level: 30 }),
        getGroupMemberAll: async () => undefined,
      },
    },
  });
  assert(composition.privateTasks && composition.docker && composition.worker?.dispatchDocker);
  const createWorker = () => createWorkerForQueue({ config, store: tasks, runner, queue, privateQuestions: composition.worker });
  let worker = createWorker();
  await tasks.upsertRunPreference({ scopeKind: "project", scopeRef: String(project.id) }, { perAgent: { codex: { model: "gpt-6.2-sol" } } });
  const app = await createEnforceServerAppWithoutCredentials({ config, store: tasks, runner, queue, userAuth, modulePorts: ports,
    privateReviewQuestions: { questions: composition.questions, privateTasks: composition.privateTasks, docker: composition.docker,
      axAvailable: false, handlers: { forTrigger: () => ({ kind: "agent" }) }, expiresAt: () => new Date(Date.now() + 120_000) },
  });
  const handleDelivery = async (taskId: string) => {
    try {
      await worker.processTask(taskId);
      processed.resolve();
    } catch (error) {
      processed.reject(error);
      throw error;
    }
  };
  queue.start(handleDelivery);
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
    const submit = (who: number, requestId: string) => fetch(questionsUrl, { method: "POST",
      headers: { ...headers(who), "content-type": "application/json", origin: address },
      body: JSON.stringify({ requestId, question, fileId: selection.fileId, headSha, baseSha, startSha,
        viewTaskId: selection.viewTaskId, anchor: selection.anchor }),
    });
    assert.equal((await submit(owner + 2, randomUUID())).status, 401);
    const response = await submit(owner, requestId);
    assert.equal(response.status, 202);
    const { id } = await response.json();
    const taskId = await queued.promise;
    const timeout = AbortSignal.timeout(30_000);
    for (;;) {
      timeout.throwIfAborted();
      const visible = (await read(owner)).questions.find((item: { id: string }) => item.id === id);
      if (visible?.status === "COMPLETED") {
        assert.equal(typeof visible.answer, "string");
        break;
      }
      assert.notEqual(visible?.status, "FAILED");
      await delay(50, undefined, { signal: timeout });
    }
    assert.equal((await read(owner + 1)).questions.some((item: { id: string }) => item.id === id), false);
    await database.assertNoTaskContext(taskId, question);
    await processed.promise;
    await worker.processTask(taskId);

    for (const state of ["temporarily_unavailable", "revoked"] as const) {
      queued = Promise.withResolvers<string>();
      processed = Promise.withResolvers<void>();
      beforeEnqueue = state === "revoked"
        ? () => database.revokeOwnerCredential(owner)
        : async () => { temporaryOauthUnavailable = true; };
      const refused = await submit(owner, randomUUID());
      assert.equal(refused.status, 202);
      const refusal = await refused.json();
      const refusedTaskId = await queued.promise;
      await processed.promise;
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
      store: { listRecoverableProcessTasks: async now => (await tasks.listRecoverableProcessTasks(now)).filter(task => task.id === id) },
      queue,
    });
    const root = path.join(input.workspaceRoot, ".private-questions");
    queued = Promise.withResolvers<string>();
    processed = Promise.withResolvers<void>();
    beforeEnqueue = () => rename(root, `${root}.offline`);
    const transient = await submit(owner, randomUUID());
    assert.equal(transient.status, 202);
    const transientTaskId = await queued.promise;
    try {
      await processed.promise;
      assert.equal((await tasks.getTask(transientTaskId))?.status, "PENDING");
    } finally {
      await rename(`${root}.offline`, root);
    }
    // Closing waits for the job's Redis completion before replacing the consumer.
    await queue.close();
    queue = createTaskQueue(redis, queueOptions);
    worker = createWorker();
    processed = Promise.withResolvers<void>();
    queue.start(handleDelivery);
    await recover(transientTaskId);
    await processed.promise;
    assert.equal((await tasks.getTask(transientTaskId))?.status, "COMPLETED");

    const runtimeId = createHash("sha256").update(JSON.stringify([await localPrivateDockerEngineId(), root])).digest("hex");
    const old = await database.create(runtimeId);
    const attemptId = createHash("sha256").update(JSON.stringify([old.taskId, old.runOwner])).digest("hex").slice(0, 32);
    const directory = path.join(root, attemptId);
    const host = spawn(process.execPath, ["-e", `
      const {mkdirSync} = require("node:fs");
      const {createServer} = require("node:net");
      mkdirSync(process.argv[1], {mode: 0o700});
      createServer().listen(process.argv[1] + "/s", () => process.send("ready"));
    `, directory], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const exited = once(host, "exit");
    let containerId: string | undefined;
    try {
      assert.deepEqual(await once(host, "message", { signal: AbortSignal.timeout(5000) }), ["ready"]);
      containerId = (await exec("docker", ["create", "--network", "none",
        "--label", `io.dev-agent.private-question.attempt=${attemptId}`,
        "--mount", `type=bind,source=${directory}/s,target=/run/private-evidence.sock,readonly`,
        "--entrypoint", "/bin/sh", input.imageId, "-c", "exec sleep 60"])).stdout.trim();
      const execution = { backend: "docker" as const, taskId: old.taskId, attemptId,
        imageId: input.imageId, containerId, inputSha256: "a".repeat(64) };
      assert(await database.primary.claim(old, execution));
      assert(await database.primaryGrants.issue(old, execution, "b".repeat(64)));
      await exec("docker", ["start", containerId]);
      host.kill("SIGKILL");
      assert.deepEqual(await exited, [null, "SIGKILL"]);
      await database.expireProcessClaim(old.taskId, old.runOwner);
      processed = Promise.withResolvers<void>();
      await recover(old.taskId);
      await processed.promise;
      assert.equal((await tasks.getTask(old.taskId))?.status, "RUNNING");
      assert((await exec("docker", ["ps", "-q", "--filter", `id=${containerId}`])).stdout.trim());
      await queue.close();
      queue = createTaskQueue(redis, queueOptions);
      worker = createWorker();
      processed = Promise.withResolvers<void>();
      queue.start(handleDelivery);
      await database.expireGrant(old.questionId);
      await recover(old.taskId);
      await processed.promise;
      assert.equal((await tasks.getTask(old.taskId))?.status, "FAILED");
      assert.equal((await read(owner)).questions.find((item: { id: string }) => item.id === old.questionId)?.answer, null);
      assert.equal((await exec("docker", ["ps", "-aq", "--filter", `id=${containerId}`])).stdout.trim(), "");
      await assert.rejects(lstat(directory), { code: "ENOENT" });
    } finally {
      host.kill("SIGKILL");
      await exited;
      if (containerId) await exec("docker", ["rm", "-f", containerId]).catch(() => undefined);
    }
    console.log("docker-private-application capability=verified normal_http=verified queue_worker=verified owner_only=verified no_duplicate=verified revoked_terminal=verified temporary_pending=verified redis_rehydrate=verified interrupted_attempt_removed=verified");
  } finally {
    await queue.close();
    await app.close();
  }
}
