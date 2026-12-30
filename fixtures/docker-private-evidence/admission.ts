import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { setOauthUser } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { registerReviewViewQuestionRoutes } from "../../apps/server/src/modules/review-view/http/questions.ts";
import { dispatchDockerPrivateQuestion } from "../../apps/server/src/modules/review-view/docker-question-dispatch.ts";
import type { DockerQuestionRelayFactory } from "../../apps/server/src/modules/review-view/docker-question-provider.ts";
import type { createDockerQuestionResponsesRelay } from "../../apps/server/src/modules/review-view/docker-question-relay.ts";
import type { DockerPrivateQuestionAdmission } from "../../apps/server/src/ports/review-view-question.ts";
import type { DockerQuestionScope } from "../../apps/server/src/modules/review-view/question-task-postgres.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import type { prepareDockerPrivateQuestions } from "./questions.ts";

export function questionDiff({ selection }: Awaited<ReturnType<typeof prepareDockerPrivateQuestions>>) {
  const { headSha, baseSha, startSha, oldPath, newPath } = selection.position;
  return {
    headSha, baseSha, startSha, truncated: false,
    files: [{ fileId: selection.fileId, oldPath, newPath, change: "modified" as const, binary: false, generated: false,
      additions: 1, deletions: 1, truncated: false, oldLineCount: 12, newLineCount: 12,
      hunks: [{ hunkId: selection.anchor.hunkId, oldStart: 12, oldLines: 1, newStart: 12, newLines: 1, header: "",
        lines: [{ kind: "del" as const, oldLine: 12, text: "old fixture" }, { kind: "add" as const, newLine: 12, text: "new fixture" }] }],
    }],
  };
}

export async function verifyDockerQuestionAdmission(
  database: Awaited<ReturnType<typeof prepareDockerPrivateQuestions>>,
  authorizeAdmission: (admission: Readonly<DockerPrivateQuestionAdmission>, signal?: AbortSignal) => Promise<DockerQuestionRelayFactory | undefined>,
  grants: Parameters<DockerQuestionRelayFactory>[1],
  run: (scope: DockerQuestionScope, question: string, relay: ReturnType<typeof createDockerQuestionResponsesRelay>) => Promise<void>,
  exerciseExecution: (taskId: string, question: string, fail: boolean) => Promise<void>,
  exerciseApplication: () => Promise<void>,
) {
  const question = "A confidential fixture question";
  const { selection, viewer, tasks, project, mergeRequest, questions } = database;
  const { headSha, baseSha, startSha } = selection.position;
  await tasks.updateReviewView(viewer.viewId, { diff: questionDiff(database) });
  const preferences = new InMemoryStore();
  const setModel = (model: string) => preferences.upsertRunPreference({ scopeKind: "project", scopeRef: String(project.id) },
    { perAgent: { codex: { model } } });
  await setModel("gpt-6.2-sol");
  const enqueued: string[] = [];
  let supersedeDuringCreate = false;
  const mr = {
    id: 13, iid: mergeRequest.iid, state: "opened", project_id: project.id, source_project_id: project.id,
    source_branch: mergeRequest.sourceBranch, target_branch: mergeRequest.targetBranch, sha: headSha,
    diff_refs: { head_sha: headSha, base_sha: baseSha, start_sha: startSha },
  };
  const makeApp = (store: typeof database.privateTasks) => {
    const app = Fastify();
    app.addHook("preHandler", async request => {
      const id = Number(request.headers["x-fixture-owner"]);
      if (id === viewer.gitlabUserId || id === viewer.gitlabUserId + 1) {
        setOauthUser(request, { id, username: "fixture", scopes: ["read_api"], accessToken: "synthetic",
          accessTokenExpiresAt: "2099-01-01T00:00:00Z" });
      }
    });
    registerReviewViewQuestionRoutes(app, {
      config: { runnerBackend: "docker", axProjects: [] },
      views: tasks, questions, handlers: { forTrigger: () => ({ kind: "agent" }) },
      gitlab: { projectAccess: async () => 30, asUser: () => ({
        getMergeRequest: async () => mr,
        getProject: async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace }),
      }) },
      tasks: { enqueue: async id => { enqueued.push(id); } },
      expiresAt: () => new Date(Date.now() + 120_000),
      docker: {
        preferences,
        resolveProjectCredential: async scope => {
          const credentialId = `fixture-credential-${scope.gitlabUserId}`;
          const [binding] = await tasks.listCredentialBindingsByCredential(credentialId);
          if (!binding) return { ok: false, reason: "no_binding", retryable: false, exclusions: [] };
          return { ok: true, credentialId, ownerGitlabUserId: scope.gitlabUserId, bindingId: binding.id,
            ownerUsername: "fixture", label: "fixture", method: "apikey", source: "project", exclusions: [] };
        },
        async create(...args) {
          if (supersedeDuringCreate) await tasks.updateReviewView(viewer.viewId, { viewTaskId: "replaced-producer" });
          return store.createDocker(...args);
        },
      },
    });
    return app;
  };
  const first = makeApp(database.privateTasks);
  const second = makeApp(database.replicaPrivateTasks);
  try {
    const urls = await Promise.all([first.listen({ host: "127.0.0.1", port: 0 }), second.listen({ host: "127.0.0.1", port: 0 })]);
    const submit = (site: number, owner: number, requestId: string) =>
      fetch(`${urls[site]}/api/review-views/${viewer.viewId}/questions`, {
        method: "POST", headers: { "content-type": "application/json", "x-fixture-owner": String(owner) },
        body: JSON.stringify({ requestId, question, fileId: selection.fileId,
          headSha, baseSha, startSha, viewTaskId: selection.viewTaskId, anchor: selection.anchor }),
      });
    const read = (site: number, owner: number) =>
      fetch(`${urls[site]}/api/review-views/${viewer.viewId}/questions`, { headers: { "x-fixture-owner": String(owner) } });
    const requestId = randomUUID();
    const primary = viewer.gitlabUserId;
    const other = primary + 1;
    await database.registerOwnerCredential(primary);
    await database.registerOwnerCredential(other);
    // Start the admission request's lifetime after the independent restart scenarios.
    await exerciseApplication();
    const racing = await Promise.all([submit(0, primary, requestId), submit(1, primary, requestId)]);
    for (const response of racing) assert.equal(response.status, 202);
    const same = await Promise.all(racing.map(response => response.json()));
    assert.deepEqual(same[0], same[1]);
    assert.deepEqual(Object.keys(same[0]).sort(), ["id", "ok"]);
    assert.equal(await database.countOwnerRequest(requestId, primary), 1);
    assert.equal(new Set(enqueued).size, 1);
    const taskId = enqueued[0]!;
    const expected = { taskId, questionId: same[0].id, gitlabUserId: primary, selection,
      credentialBindingId: (await tasks.listCredentialBindingsByCredential(`fixture-credential-${primary}`))[0]!.id,
      credentialOwnerGitlabUserId: primary,
      credentialId: `fixture-credential-${primary}`, model: "gpt-6.2-sol" };
    assert.deepEqual(await database.replicaPrivateTasks.readPendingDockerAdmission(taskId), expected);
    const stored = await tasks.getTask(taskId);
    assert(stored);
    assert.deepEqual(stored.payload, { runnerRoute: "docker", providerResolved: {
      actual: "custom", gateway: "codex-apikey", nativeMethod: "apiKey", model: expected.model, credentialId: expected.credentialId,
      credentialBindingId: expected.credentialBindingId, credentialOwnerGitlabUserId: primary,
    } });
    await database.assertNoTaskContext(taskId, question);

    assert.deepEqual(await (await read(1, other)).json(), { ok: true, canAskReview: true, questions: [] });
    const otherResponse = await submit(1, other, requestId);
    assert.equal(otherResponse.status, 202);
    const otherRecord = await otherResponse.json();
    assert.notEqual(otherRecord.id, same[0].id);
    assert.equal(await database.countOwnerRequest(requestId, other), 1);
    const otherTaskId = enqueued.at(-1)!;
    const otherSnapshot = await database.privateTasks.readPendingDockerAdmission(otherTaskId);
    assert.equal(otherSnapshot?.gitlabUserId, other);
    assert.equal(otherSnapshot?.credentialId, `fixture-credential-${other}`);
    assert(otherSnapshot);
    assert.equal(await authorizeAdmission({ ...otherSnapshot, credentialId: expected.credentialId }), undefined);

    for (const fail of [false, true]) {
      const response = await submit(0, primary, randomUUID());
      assert.equal(response.status, 202);
      const accepted = await response.json();
      await exerciseExecution(enqueued.at(-1)!, question, fail);
      const visible = (await (await read(0, primary)).json()).questions.find((item: { id: string }) => item.id === accepted.id);
      assert.equal(visible?.status, fail ? "FAILED" : "COMPLETED");
      if (fail) assert.equal(visible.answer, null);
      else assert.equal(typeof visible.answer, "string");
      assert.equal((await (await read(1, other)).json()).questions.some((item: { id: string }) => item.id === accepted.id), false);
    }

    await setModel("chosen-after-change");
    const changed = await submit(1, primary, requestId);
    assert.equal(changed.status, 409);
    assert.deepEqual(await changed.json(), { ok: false, error: "review_view_question_changed" });
    assert.deepEqual(await database.replicaPrivateTasks.readPendingDockerAdmission(taskId), expected);
    const newer = await submit(0, primary, randomUUID());
    assert.equal(newer.status, 202);
    const newerTaskId = enqueued.at(-1)!;
    assert.equal((await database.replicaPrivateTasks.readPendingDockerAdmission(newerTaskId))?.model, "chosen-after-change");

    const missingRoute = await database.privateTasks.createDocker(viewer, randomUUID(), selection, "Independent question", new Date(Date.now() + 60_000),
      { project, mergeRequest }, { credentialId: "fixture-credential", model: "fixture-model" });
    assert(missingRoute);
    await database.db.$executeRawUnsafe(`UPDATE "Task" SET "payloadJson" = "payloadJson" - 'runnerRoute' WHERE id = $1`, missingRoute.taskId);
    assert.equal(await database.replicaPrivateTasks.readPendingDockerAdmission(missingRoute.taskId), undefined);

    let dispatches = 0;
    const dispatch = (admissions: typeof database.privateTasks, id: string, runOwner: string,
      duringAuthorization: () => Promise<void> = async () => {}) =>
      dispatchDockerPrivateQuestion({
        admissions, taskId: id, runOwner, claimUntil: new Date(Date.now() + 60_000),
        async authorize(admission, signal) {
          assert.equal(admission.credentialId, `fixture-credential-${admission.gitlabUserId}`);
          const prepareRelay = await authorizeAdmission(admission, signal);
          await duringAuthorization();
          if (!prepareRelay) return;
          return async scope => {
            const relay = await prepareRelay(scope, grants, signal);
            if (!relay) return;
            dispatches++;
            assert.equal(admission.model, "gpt-6.2-sol");
            await run(scope, question, relay);
            return true;
          };
        },
      });
    let authorized = 0;
    const bothAuthorized = Promise.withResolvers<void>();
    const waitForContender = async () => {
      if (++authorized === 2) bothAuthorized.resolve();
      await bothAuthorized.promise;
    };
    const claims = await Promise.all([dispatch(database.privateTasks, taskId, "fixture-primary", waitForContender),
      dispatch(database.replicaPrivateTasks, taskId, "fixture-replica", waitForContender)]);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(dispatches, 1);
    assert.equal((await tasks.getTask(taskId))?.status, "COMPLETED");
    assert.equal((await (await read(0, primary)).json()).questions.find((item: { id: string }) => item.id === same[0].id)?.status, "COMPLETED");
    assert.equal((await (await read(1, other)).json()).questions.some((item: { id: string }) => item.id === same[0].id), false);
    assert.equal(await dispatch(database.replicaPrivateTasks, otherTaskId, "fixture-revoked",
      () => database.revokeOwnerCredential(other)), undefined);
    assert.equal((await tasks.getTask(otherTaskId))?.status, "PENDING");
    assert.equal(await dispatch(database.replicaPrivateTasks, otherTaskId, "fixture-revoked-again"), undefined);
    await database.setOwnerCredentialMethod(primary, "oauth");
    assert.equal(await dispatch(database.replicaPrivateTasks, newerTaskId, "fixture-unsupported"), undefined);
    assert.equal((await tasks.getTask(newerTaskId))?.status, "PENDING");
    await database.setOwnerCredentialMethod(primary, "apikey");
    const unbound = await submit(0, primary, randomUUID());
    assert.equal(unbound.status, 202);
    const unboundTaskId = enqueued.at(-1)!;
    assert.equal(await dispatch(database.replicaPrivateTasks, unboundTaskId, "fixture-unbound",
      () => database.removeOwnerBinding(primary)), undefined);
    assert.equal(dispatches, 1);

    // The stale-view race needs a live project binding when the route is selected.
    await database.registerOwnerCredential(primary);
    const replacedRequest = randomUUID();
    const countBefore = enqueued.length;
    supersedeDuringCreate = true;
    const replaced = await submit(0, primary, replacedRequest);
    assert.equal(replaced.status, 422);
    assert.equal(enqueued.length, countBefore);
    assert.equal(await database.countOwnerRequest(replacedRequest, primary), 0);
    assert.equal(await dispatch(database.replicaPrivateTasks, newerTaskId, "fixture-stale"), undefined);
    assert.equal(dispatches, 1);
    assert.equal(await database.replicaPrivateTasks.readPendingDockerAdmission(newerTaskId), undefined);
    assert.equal(await database.privateTasks.readPendingDockerAdmission(otherTaskId), undefined);
    assert.equal((await submit(1, primary, requestId)).status, 409);
    console.log("docker-private-admission owner_scoped=verified stable_duplicate=verified changed_choice=refused prior_pin=read fresh_pin=read stale_view=refused ax_unchanged=verified one_dispatch=verified revoked_no_dispatch=verified stale_no_dispatch=verified unsupported_no_dispatch=verified unbound_no_dispatch=verified");
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
}
