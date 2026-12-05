import { strict as assert } from "node:assert";
import { execFile, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { lstat, rename } from "node:fs/promises";
import path from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
import type { RestartWorkerInput } from "./restart-worker.ts";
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
  responseCount(): number;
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
  let firstQueuedTaskId: string | undefined;
  let processed = Promise.withResolvers<void>();
  let beforeEnqueue: (() => Promise<void>) | undefined;
  const question = "A confidential fixture question";
  const ports = createModulePorts({ config, store: tasks, userAuth, log: () => {},
    enqueue: async taskId => {
      firstQueuedTaskId ??= taskId;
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
  const privateQuestions = composition.worker;
  assert(composition.privateTasks && composition.docker && privateQuestions?.dispatchDocker);
  const dispatchDocker = privateQuestions.dispatchDocker;
  let firstDispatchEntered = false;
  let firstDispatchOutcome: "not_called" | "dispatch_pending" | "returned_undefined" | "returned_known" |
    "threw_engine_identity" | "threw_fs" | "threw_db" | "threw_unknown" = "not_called";
  const createWorker = () => createWorkerForQueue({
    config, store: tasks, runner, queue,
    privateQuestions: {
      ...privateQuestions,
      async dispatchDocker(request) {
        if (request.taskId !== firstQueuedTaskId || firstDispatchEntered) return dispatchDocker(request);
        firstDispatchEntered = true;
        firstDispatchOutcome = "dispatch_pending";
        try {
          const outcome = await dispatchDocker(request);
          firstDispatchOutcome = outcome === undefined ? "returned_undefined" : "returned_known";
          return outcome;
        } catch (error) {
          firstDispatchOutcome = classifyFirstDispatchError(error);
          throw error;
        }
      },
    },
  });
  let worker = createWorker();
  await tasks.upsertRunPreference({ scopeKind: "project", scopeRef: String(project.id) }, { perAgent: { codex: { model: "gpt-6.2-sol" } } });
  const app = await createEnforceServerAppWithoutCredentials({ config, store: tasks, runner, queue, userAuth, modulePorts: ports,
    privateReviewQuestions: { questions: composition.questions, privateTasks: composition.privateTasks, docker: composition.docker,
      axAvailable: false, handlers: { forTrigger: () => ({ kind: "agent" }) }, expiresAt: () => new Date(Date.now() + 120_000) },
  });
  let deliveredTaskId: string | undefined;
  const handleDelivery = async (taskId: string) => {
    deliveredTaskId = taskId;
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
    const since = Math.floor(Date.now() / 1000);
    const firstResponseCount = input.responseCount();
    const response = await submit(owner, requestId);
    assert.equal(response.status, 202);
    const { id } = await response.json();
    const taskId = await queued.promise;
    const timeout = AbortSignal.timeout(30_000);
    try {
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
    } catch (error) {
      if (timeout.aborted) {
        const result = async <T>(read: () => Promise<T>) => Promise.race([
          Promise.resolve().then(read).catch(() => undefined),
          delay(2_000, undefined, { ref: false }),
        ]);
        const [task, bull, containerStarted, pendingAdmission, persisted] = await Promise.all([
          result(() => tasks.getTask(taskId)),
          result(async () => {
            // Use the same BullMQ package and stable job ID as the server adapter.
            const require = createRequire(new URL("../../apps/server/package.json", import.meta.url));
            const { Queue } = require("bullmq");
            const Redis = require("ioredis").default;
            const connection = new Redis(redis, { connectTimeout: 1_000, maxRetriesPerRequest: 0, retryStrategy: () => null });
            const observer = new Queue(queueOptions.name, { connection });
            try {
              const [job, workerCount] = await Promise.all([observer.getJob(taskId), observer.getWorkersCount()]);
              return { jobState: job ? await job.getState() : "absent", workerPresent: workerCount > 0 };
            } finally {
              connection.disconnect();
              await observer.close();
            }
          }),
          result(async () => {
            const execution = await database.readInterruptedExecution(taskId);
            if (!execution || !/^[a-f0-9]{64}$/.test(execution.containerId)) return undefined;
            const { stdout } = await exec("docker", ["--host", "unix:///var/run/docker.sock", "events",
              "--since", String(since), "--until", String(Math.ceil(Date.now() / 1000)),
              "--filter", `container=${execution.containerId}`, "--filter", "event=start", "--format", "{{.Actor.ID}}"],
              { timeout: 1_750 });
            return stdout.trim().split("\n").includes(execution.containerId);
          }),
          result(async () => Boolean(await database.privateTasks.readPendingDockerAdmission(taskId))),
          result(async () => {
            const [diagnostic] = await database.db.$queryRaw<Array<{ recoveryMarker: boolean; futureProcessAfter: boolean }>>`
              SELECT EXISTS (
                SELECT 1 FROM "AgentLog" WHERE "taskId" = t.id AND stream = 'system'
                  AND message = 'Private Docker question delivery interrupted; waiting for recovery'
              ) AS "recoveryMarker", COALESCE(t."processAfter" > (clock_timestamp() AT TIME ZONE 'UTC'), false) AS "futureProcessAfter"
              FROM "Task" t WHERE t.id = ${taskId}`;
            return diagnostic;
          }),
        ]);
        console.error("docker-private-first-answer-timeout", JSON.stringify({
          taskStatus: task?.status ?? "unknown",
          claimPresent: task ? Boolean(task.runOwner) : null,
          jobState: bull?.jobState ?? "unknown",
          workerPresent: bull?.workerPresent ?? null,
          deliveryEntered: deliveredTaskId === taskId,
          dispatchEntered: firstDispatchEntered,
          dispatchOutcome: firstDispatchOutcome,
          recoveryMarker: persisted?.recoveryMarker ?? null,
          pendingAdmission: pendingAdmission ?? null,
          futureProcessAfter: persisted?.futureProcessAfter ?? null,
          containerStarted: containerStarted ?? null,
          responseCount: input.responseCount() - firstResponseCount,
        }));
      }
      throw error;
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
        worker = createWorker();
        processed = Promise.withResolvers<void>();
        queue.start(handleDelivery);
        await recover(interruptedTaskId);
        // The restarted BullMQ consumer first waits for the dead worker's stable-job lock to expire.
        await Promise.race([
          processed.promise,
          delay(90_000, undefined, { ref: false }).then(() => { throw new Error("Interrupted task never became recoverable"); }),
        ]);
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
  } finally {
    await queue.close();
    await app.close();
  }
}

function classifyFirstDispatchError(error: unknown) {
  if (error instanceof Error) {
    if (error.message === "Private Docker evidence failed at private Engine identity" ||
        error.message === "Private Docker Engine identity unavailable") return "threw_engine_identity";
    if (["stat", "lstat", "readlink", "realpath", "open", "scandir", "mkdir", "chmod", "unlink", "rmdir"].includes(
      (error as NodeJS.ErrnoException).syscall ?? "",
    )) return "threw_fs";
    if (["PrismaClientKnownRequestError", "PrismaClientUnknownRequestError", "PrismaClientInitializationError",
      "PrismaClientRustPanicError", "PrismaClientValidationError"].includes(error.name)) return "threw_db";
  }
  return "threw_unknown";
}
