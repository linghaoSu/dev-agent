import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createAgentRunner } from "../../apps/server/src/runner-backend.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { createModulePorts } from "../../apps/server/src/module-ports.ts";
import { composePrivateReviewQuestions } from "../../apps/server/src/modules/review-view/private-question-composition.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { createEnforceServerAppWithoutCredentials } from "../../tests/helpers/enforce-app.ts";
import type { prepareDockerPrivateQuestions } from "./questions.ts";

type Composition = Parameters<typeof composePrivateReviewQuestions>[0];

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
  const queue = createTaskQueue(undefined);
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
  const worker = createWorkerForQueue({ config, store: tasks, runner, queue, privateQuestions: composition.worker });
  await tasks.upsertRunPreference({ scopeKind: "project", scopeRef: String(project.id) }, { perAgent: { codex: { model: "gpt-6.2-sol" } } });
  const app = await createEnforceServerAppWithoutCredentials({ config, store: tasks, runner, queue, userAuth, modulePorts: ports,
    privateReviewQuestions: { questions: composition.questions, privateTasks: composition.privateTasks, docker: composition.docker,
      axAvailable: false, handlers: { forTrigger: () => ({ kind: "agent" }) }, expiresAt: () => new Date(Date.now() + 120_000) },
  });
  queue.start(async taskId => {
    try {
      await worker.processTask(taskId);
      processed.resolve();
    } catch (error) {
      processed.reject(error);
    }
  });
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
    console.log("docker-private-application capability=verified normal_http=verified queue_worker=verified owner_only=verified no_duplicate=verified revoked_terminal=verified temporary_pending=verified");
  } finally {
    await queue.close();
    await app.close();
  }
}
