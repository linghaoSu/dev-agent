import { randomUUID } from "node:crypto";
import { GitLabRequestError } from "../packages/gitlab/src/client.ts";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";

import type { DiffSnapshot } from "../packages/shared/src/index.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { loadConfig, type AppConfig } from "../apps/server/src/config.ts";
import { registerRequestGuards } from "../apps/server/src/http/request-guards.ts";
import { moduleRequestHooks } from "../apps/server/src/modules/index.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { registerReviewViewRoutes } from "../apps/server/src/modules/review-view/http/views.ts";
import { memoryReviewViewQuestions } from "../apps/server/src/modules/review-view/ask-store-memory.ts";
import { registerReviewViewQuestionRoutes, type ReviewViewQuestionRoutesDeps } from "../apps/server/src/modules/review-view/http/questions.ts";
import { reviewViewQuestionService } from "../apps/server/src/modules/review-view/question-service.ts";
import type { CredentialResolution } from "../apps/server/src/credential-resolver.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

async function fixture(enqueue?: NonNullable<Parameters<typeof reviewViewQuestionService>[0]["enqueue"]>,
  http?: Pick<ReviewViewQuestionRoutesDeps, "tasks" | "docker" | "native">, clock?: () => Date) {
  const store = new InMemoryStore();
  const projectId = 3;
  const mergeRequestIid = 7;
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const startSha = "c".repeat(40);
  const lifecycle = { projectId, mergeRequestIid, generation: 1, headSha, status: "OPEN", containerId: "", workspacePath: "" } as const;
  const diff: DiffSnapshot = { headSha, baseSha, startSha, truncated: false, files: [{
    fileId: "file", oldPath: "a.ts", newPath: "a.ts", change: "modified", binary: false, generated: false,
    additions: 1, deletions: 1, truncated: false, oldLineCount: 1, newLineCount: 1, hunks: [{
      hunkId: "hunk", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, header: "",
      lines: [{ kind: "del", oldLine: 1, text: "old" }, { kind: "add", newLine: 1, text: "new" }],
    }],
  }] };
  await store.upsertMergeRequestLifecycle(lifecycle);
  const { view } = await store.createReviewView({ ...lifecycle, baseSha, startSha, reviewTaskId: "review", status: "GENERATING" });
  await store.updateReviewView(view.id, { status: "READY", viewTaskId: "producer", diff });
  const questions = memoryReviewViewQuestions(store, clock);
  const mr = { id: 8, iid: mergeRequestIid, project_id: projectId, sha: headSha, state: "opened",
    source_project_id: 4, source_branch: "fork-edits", target_branch: "main",
    diff_refs: { head_sha: headSha, base_sha: baseSha, start_sha: startSha } };
  const getMergeRequest = vi.fn(async () => mr);
  const getProjectAccessLevel = vi.fn(async (_project: number | string, userId?: number) => userId === 23 ? 10 : 30);
  const projectAccess = vi.fn(async (project: number, userId: number): Promise<number | "unavailable"> => getProjectAccessLevel(project, userId));
  const getProject = vi.fn(async (id: number | string) => ({
    id: Number(id), path_with_namespace: id === projectId ? "sample/review" : "sample/fork",
  }));
  const download = vi.fn(async (viewer: number, project: number | string, file: string, ref: string) =>
    ({ body: new Response([viewer, project, file, ref].join(" ")).body, contentType: "text/plain" }));
  const gitlabForUser = vi.fn((user: AuthenticatedGitLabUser) => ({ getMergeRequest, getProjectAccessLevel, getProject,
    downloadProjectFileRaw: (id: number | string, file: string, ref: string) => download(user.id, id, file, ref) }));
  const service = reviewViewQuestionService({ views: store, questions, gitlabForUser, enqueue, expiresAt: () => new Date(Date.now() + 60_000) });
  const input = { fileId: "file", headSha, baseSha, requestId: randomUUID(), question: "Why this change?",
    anchor: { hunkId: "hunk", side: "old", line: 1 } } as const;
  const app = Fastify();
  if (http) registerRequestGuards(app, {
    config: { publicBaseUrl: "https://console.example.test" } as AppConfig,
    userAuth: { enabled: true, async authenticate(request) {
      if (!request.headers["test-user"]) return undefined;
      return { id: Number(request.headers["test-user"]), username: "viewer", scopes: ["read_api"],
        accessToken: "synthetic-oauth", accessTokenExpiresAt: "2030-01-01T00:00:00Z" };
    } },
    isReaderPost: (method, path) => moduleRequestHooks(true).some(hook => hook.isReaderPost?.(method, path)),
  });
  // These endpoints only let the test exercise the request-scoped OAuth input.
  app.addHook("preHandler", async request => {
    if (!request.headers["test-user"]) return;
    const id = Number(request.headers["test-user"]);
    setOauthUser(request, { id, username: "viewer", scopes: id === 24 ? ["read_user"] : ["read_api"],
      accessToken: "synthetic-oauth", accessTokenExpiresAt: "2030-01-01T00:00:00Z" });
  });
  if (http) {
    const privateQuestionsAvailable = registerReviewViewQuestionRoutes(app, {
      ...http, views: store, questions,
      gitlab: { asUser: gitlabForUser, projectAccess: (user, id) => projectAccess(id, user.id) },
      expiresAt: () => new Date(Date.now() + 60_000),
    });
    registerReviewViewRoutes(app, {
      store, config: loadConfig({}), tasks: taskEnqueuePort({ store }),
      hasProjectAccess: async (_request, _project, minimum) => minimum <= 20,
      enqueueTask: async () => {}, privateQuestionsAvailable,
    });
  }
  app.post("/", request => service.submit(request, view.id, request.body as typeof input));
  app.get("/", request => service.list(request, view.id));
  const use = (userId: number, payload?: typeof input) =>
    app.inject({ method: payload ? "POST" : "GET", url: "/", headers: { "test-user": String(userId) }, payload });
  return { app, store, view, lifecycle, download, input, use, mr, questions, getMergeRequest, getProjectAccessLevel, projectAccess, gitlabForUser, getProject };
}

it("takes the owner from the read-only OAuth session and prevents another authorized viewer from reading the question", async () => {
  const test = await fixture();
  try {
    const first = (await test.use(21, test.input)).json();
    expect(first).toMatchObject({ ok: true, id: expect.any(String) });
    expect((await test.use(21, test.input)).json()).toEqual(first);
    expect((await test.use(22)).json()).toEqual({ ok: true, questions: [] });
    expect((await test.use(21)).json()).toMatchObject({ ok: true, questions: [{ id: first.id, question: test.input.question }] });
    expect(test.gitlabForUser).toHaveBeenCalledWith(expect.objectContaining({ id: 21, scopes: ["read_api"] }));
    expect(test.getProjectAccessLevel).toHaveBeenCalledWith(test.lifecycle.projectId, 21);
    expect((await test.use(23)).json()).toEqual({ ok: false, error: "review_view_not_found" });
    expect((await test.use(24)).json()).toEqual({ ok: false, error: "gitlab_login_required" });
    expect((await test.app.inject({ method: "GET", url: "/" })).json()).toEqual({ ok: false, error: "gitlab_login_required" });
  } finally {
    await test.app.close();
  }
});

it("keeps model retry advice on the owner's failed turn only", async () => {
  const test = await fixture();
  try {
    await test.use(21, test.input);
    const [turn] = await test.questions.listForOwner({ viewId: test.view.id, projectId: test.view.projectId, gitlabUserId: 21 });
    const hint = { failureReason: "model_limit", rateLimitRetryAt: "2030-01-01T01:23:45.000Z" } as const;
    vi.spyOn(test.questions, "listForOwner").mockImplementation(async scope => [
      { ...turn!, ...hint, status: "FAILED" as const, shared: true, readOnly: scope.gitlabUserId !== 21 },
    ]);
    expect((await test.use(21)).json().questions[0]).toMatchObject(hint);
    const peer = (await test.use(22)).json().questions[0];
    expect(peer).toMatchObject({ readOnly: true, status: "FAILED" });
    expect(peer).not.toHaveProperty("failureReason");
    expect(peer).not.toHaveProperty("rateLimitRetryAt");
  } finally {
    await test.app.close();
  }
});

it("shares one conversation with authorized readers and restricts visibility changes to its owner", async () => {
  const test = await fixture(undefined, { tasks: { enqueue: vi.fn() } });
  try {
    const base = "/api/review-views/" + test.view.id;
    const owner = { viewId: test.view.id, projectId: test.view.projectId, gitlabUserId: 21 };
    const url = base + "/questions";
    const headers = (user: number) => ({ "test-user": String(user), origin: "https://console.example.test" });
    const list = async (user: number) => (await test.app.inject({ method: "GET", url, headers: headers(user) })).json().questions;
    const change = (user: number, id: string, visibility: string) => test.app.inject({
      method: "POST", url: url + "/" + id + "/visibility", headers: headers(user), payload: { visibility },
    });
    const input = { ...test.input, visibility: "review" };
    const { id } = (await test.use(21, input)).json();
    const deadline = new Date(Date.now() + 60_000);
    const claimed = await test.questions.claim(owner, id, "worker", deadline);
    const answer = "Shared explanation [old](#code/base/a.ts:1) [caller](#code/head/lib/caller.ts:1) [unsafe](#code/head/%2e%2e/x:1)";
    expect(await test.questions.settle(owner, id, "worker", { answer })).toBe(true);
    const source = (index: number, extra = "") => test.app.inject({ method: "GET", headers: headers(22),
      url: url + "/" + id + "/source?index=" + index + extra });
    expect((await source(0)).json().source).toMatchObject({ side: "old", fileId: "file", sha: input.baseSha });
    expect((await source(1)).json().source).toMatchObject({ side: "new", origin: "repo", lines: ["22 3 lib/caller.ts " + input.headSha] });
    expect((await source(2)).statusCode).toBe(404);
    expect((await source(1, "&start=1&end=201")).statusCode).toBe(400);
    const selection = { ...claimed!.selection, shareOnCreate: undefined };
    const child = await test.questions.create(owner, randomUUID(), { ...selection, replyToQuestionId: id }, "Follow up?", deadline);
    await test.questions.create(owner, randomUUID(), selection, "Separate private question", deadline);
    const peer = await list(22);
    expect(peer).toHaveLength(2);
    expect(peer).toContainEqual(expect.objectContaining({ id, visibility: "review", readOnly: true, answer }));
    expect(peer.every((row: { conversationId: string }) => row.conversationId === id)).toBe(true);
    expect((await test.app.inject({ method: "GET", url: base, headers: headers(22) })).json().capabilities.reviewQuestionsReadOnly).toBe(true);
    expect((await change(22, id, "private")).statusCode).toBe(409);
    expect((await change(23, id, "private")).statusCode).toBe(404);
    expect((await change(21, id, "everyone")).statusCode).toBe(400);
    expect((await change(21, child!.id, "private")).statusCode).toBe(200);
    expect((await test.use(21, input)).json().id).toBe(id);
    expect(await list(22)).toEqual([]);
    expect((await source(1)).statusCode).toBe(404);
    expect(test.download).toHaveBeenCalledTimes(2);
    expect((await change(21, id, "review")).statusCode).toBe(200);
    expect(await list(22)).toHaveLength(2);
    expect(await list(21)).toHaveLength(3);
    test.getMergeRequest.mockRejectedValueOnce(new GitLabRequestError(403, "Access revoked"));
    expect((await test.app.inject({ method: "GET", url, headers: headers(22) })).statusCode).toBe(404);
  } finally {
    await test.app.close();
  }
});

it("pages private history by owner and pinned version, including when new questions arrive", async () => {
  let time = Date.now();
  const test = await fixture(undefined, { tasks: { enqueue: vi.fn() } }, () => new Date(time));
  try {
    const url = `/api/review-views/${test.view.id}/questions`;
    const list = (user: number, before?: string) => test.app.inject({
      method: "GET", url: before ? url + "?before=" + before : url,
      headers: { "test-user": String(user), "x-review-viewer": "viewer" },
    });
    const scope = { viewId: test.view.id, projectId: test.lifecycle.projectId, gitlabUserId: 21 };
    const first = (await test.use(21, test.input)).json();
    const [initial] = await test.questions.listForOwner(scope);
    const insert = () => test.questions.create(scope, randomUUID(), initial!.selection, "More?", new Date(Date.now() + 60_000));
    for (let i = 0; i < 52; i++) await insert();
    const response = await list(21);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    const page = response.json();
    expect(page.questions).toHaveLength(50);
    expect(page.nextBefore).toBe(page.questions.at(-1).id);
    expect(page.questions[0]).toMatchObject({ viewTaskId: "producer" });
    time += 1000;
    await insert();
    const more = (await list(21, page.nextBefore)).json();
    expect(more.questions).toHaveLength(3);
    expect(more.nextBefore).toBeUndefined();
    const ids = [...page.questions, ...more.questions].map(({ id }) => id);
    expect(new Set(ids).size).toBe(53);
    expect(ids).toContain(first.id);
    expect(await test.questions.listForOwner(scope, { id: more.questions[2].id })).toMatchObject([{ id: more.questions[2].id }]);
    expect((await list(22, page.nextBefore)).json().questions).toEqual([]);
    expect((await list(21, randomUUID())).json().questions).toEqual([]);
    expect((await list(21, "invalid")).statusCode).toBe(400);
    expect((await list(23, page.nextBefore)).statusCode).toBe(404);
    test.mr.diff_refs.start_sha = "d".repeat(40);
    expect((await list(21, page.nextBefore)).statusCode).toBe(409);
  } finally {
    await test.app.close();
  }
});

it("refuses a live base/start change or a replacement during authorization before showing or accepting questions", async () => {
  const test = await fixture();
  try {
    expect((await test.use(21, test.input)).json()).toMatchObject({ ok: true });
    test.getMergeRequest.mockResolvedValueOnce({ ...test.mr, diff_refs: { ...test.mr.diff_refs, start_sha: "d".repeat(40) } });
    expect((await test.use(21)).json()).toEqual({ ok: false, error: "review_view_stale" });
    test.getMergeRequest.mockResolvedValueOnce({ ...test.mr, diff_refs: { ...test.mr.diff_refs, base_sha: "e".repeat(40) } });
    expect((await test.use(21, test.input)).json()).toEqual({ ok: false, error: "review_view_stale" });
    test.getMergeRequest.mockImplementationOnce(async () => {
      await test.store.updateReviewView(test.view.id, { viewTaskId: "replacement" });
      return test.mr;
    });
    expect((await test.use(21)).json()).toEqual({ ok: false, error: "review_view_stale" });
  } finally {
    await test.app.close();
  }
});

it("persists only resolved file references, scopes retries and hides prior answers when access is withdrawn", async () => {
  const test = await fixture();
  try {
    const owner = { viewId: test.view.id, projectId: test.view.projectId, gitlabUserId: 21 };
    const input = { ...test.input, fileIds: ["file"] };
    const first = (await test.use(21, input)).json();
    expect(first.ok).toBe(true);
    expect((await test.use(21, input)).json()).toEqual(first);
    expect((await test.use(21, test.input)).json()).toMatchObject({ error: "review_view_question_changed" });
    expect(await test.questions.claim(owner, first.id, "worker", new Date(Date.now() + 60_000))).toMatchObject({
      selection: { fileReferences: [{ fileId: "file", oldPath: "a.ts", newPath: "a.ts" }] },
    });
    expect(await test.questions.settle(owner, first.id, "worker", { answer: "Only the owner can see this." })).toBe(true);
    const list = (await test.use(21)).json().questions;
    expect(list[0]).toMatchObject({ fileIds: ["file"], fileId: "file", answer: "Only the owner can see this." });
    expect(list[0]).not.toHaveProperty("fileReferences");
    test.getProjectAccessLevel.mockResolvedValue(10);
    for (const payload of [undefined, { ...input, requestId: randomUUID() }]) {
      expect((await test.use(21, payload)).json()).toEqual({ ok: false, error: "review_view_not_found" });
    }
  } finally {
    await test.app.close();
  }
});

it("resolves retained-view fork routing only with the authorized requester's GitLab client", async () => {
  const routes: unknown[] = [];
  const test = await fixture(async (_scope, requestId, _selection, _question, _expiresAt, readRoute) => {
    const route = await readRoute();
    routes.push(route);
    return route ? { id: requestId } : undefined;
  });
  try {
    expect((await test.use(23, test.input)).json()).toEqual({ ok: false, error: "review_view_not_found" });
    expect(test.getProject).not.toHaveBeenCalled();
    expect((await test.use(21, test.input)).json()).toEqual({ ok: true, id: test.input.requestId });
    expect(routes[0]).toMatchObject({ project: { id: 3 }, mergeRequest: {
      iid: 7, sourceBranch: "fork-edits", targetBranch: "main", sourceProject: { id: 4, pathWithNamespace: "sample/fork" },
    } });
    test.getProject.mockImplementation(async id => {
      if (id === 4) throw new GitLabRequestError(403, "fixture fork not authorized");
      return { id: Number(id), path_with_namespace: "sample/review" };
    });
    expect((await test.use(21, test.input)).json()).toEqual({ ok: false, error: "review_view_question_rejected" });
    expect(routes[1]).toBeUndefined();
  } finally {
    await test.app.close();
  }
});


it.each(["native", "docker", "unsupported", "moved", "unfinished", "missing", "mixed"] as const)(
  "uses the authenticated view producer for %s admission and insertion", async mode => {
    const enqueue = vi.fn(async () => {});
    const docker = vi.fn(async () => ({ questionId: "docker", taskId: "d" }));
    const native = vi.fn(async () => ({ questionId: "native", taskId: "n" }));
    const cancel = vi.fn(async () => true);
    const direct = vi.fn(async (scope: { gitlabUserId: number }) => scope.gitlabUserId === 21);
    const project = { id: 3, pathWithNamespace: "sample/review" };
    const admission = {
      create: docker, allowNativeOAuth: true, preferences: new InMemoryStore(),
      resolveProjectCredential: async (): Promise<CredentialResolution> => ({
        ok: true, credentialId: "mine", ownerGitlabUserId: 21, ownerUsername: "viewer",
        bindingId: "project", label: "Fixture binding", method: "oauth", source: "project", exclusions: [],
      }),
    };
    await admission.preferences.updateGroupSettings("sample", { promptLanguage: "en" });
    const readProducer = vi.fn(async (id: string) => mode === "missing" ? undefined : ({
      id, trigger: "MR_REVIEW_VIEW" as const, status: mode === "unfinished" ? "RUNNING" as const : "COMPLETED" as const,
      project, payload: {
        ...(mode === "docker" ? {} : { runnerSubstrateReview: true }),
        ...(mode === "mixed" || mode === "docker" ? { runnerRoute: "docker" } : {}),
      },
    }));
    const test = await fixture(undefined, { tasks: { enqueue }, docker: { ...admission, cancel }, native: {
      readProducer, deployment: mode === "unsupported" ? undefined : {
        project: mode === "moved" ? { ...project, pathWithNamespace: "other/review" } : project,
        admission: { ...admission, create: native }, cancel, direct,
      },
    } });
    try {
      const accepted = mode === "native" || mode === "docker";
      const url = `/api/review-views/${test.view.id}`;
      const headers = { origin: "https://console.example.test", "test-user": "21" };
      const view = await test.app.inject({ method: "GET", url, headers });
      expect(view.json().capabilities.privateQuestions).toBe(accepted ? true : undefined);
      const response = await test.app.inject({ method: "POST", url: url + "/questions", headers,
        payload: { ...test.input, fileIds: ["file"], startSha: test.view.startSha, viewTaskId: "producer" } });
      expect(response.statusCode).toBe(accepted ? 202 : 422);
      expect(readProducer.mock.calls).toEqual([["producer"], ["producer"]]);
      expect(docker).toHaveBeenCalledTimes(mode === "docker" ? 1 : 0);
      expect(native).toHaveBeenCalledTimes(mode === "native" ? 1 : 0);
      expect(enqueue).toHaveBeenCalledTimes(accepted ? 1 : 0);
      if (accepted) expect(enqueue).toHaveBeenCalledWith(mode === "docker" ? "d" : "n");
      if (accepted) {
        expect((mode === "native" ? native : docker).mock.calls[0]).toContainEqual(expect.objectContaining({ promptLanguage: "en" }));
        const listing = await test.app.inject({ method: "GET", url: url + "/questions",
          headers: { ...headers, "x-review-viewer": "viewer" } });
        expect(listing.statusCode).toBe(200);
        const changed = { ...headers, "x-review-viewer": "previous-user" };
        for (const method of ["GET", "POST"] as const) {
          const denied = await test.app.inject({ method, url: url + "/questions", headers: changed,
            ...(method === "POST" && { payload: { ...test.input, startSha: test.view.startSha, viewTaskId: "producer" } }) });
          expect(denied.statusCode).toBe(401);
        }
        expect(listing.json().canAskReview).toBe(true);
        const overview = { scope: "review", question: "What changed?", requestId: randomUUID(), viewTaskId: "producer",
          headSha: test.input.headSha, baseSha: test.input.baseSha, startSha: test.view.startSha };
        const send = (payload: object) => test.app.inject({ method: "POST", url: url + "/questions", headers, payload });
        expect((await send({ ...overview, ...test.input })).statusCode).toBe(422);
        expect((await send(overview)).statusCode).toBe(202);
        const image = { mimeType: "image/png", data: "iVBORw0KGgo=" };
        expect((await send({ ...overview, images: [{ ...image, mimeType: "image/jpeg" }] })).statusCode).toBe(422);
        expect((await send({ ...overview, images: [image] })).statusCode).toBe(202);
        expect((mode === "native" ? native : docker).mock.calls.at(-1)).toMatchObject([
          expect.anything(), overview.requestId, { scope: "review", imageHashes: [expect.stringMatching(/^[a-f0-9]{64}$/)] },
          overview.question, expect.anything(), expect.anything(), expect.anything(), [image],
        ]);
        expect(docker).toHaveBeenCalledTimes(mode === "docker" ? 3 : 0);
        const fileOnly = { ...overview, requestId: randomUUID(), fileIds: ["file"] };
        expect((await send({ ...fileOnly, fileIds: ["other-project-file"] })).statusCode).toBe(400);
        expect((await send({ ...fileOnly, fileIds: ["file", "file"] })).statusCode).toBe(400);
        expect((await send({ ...fileOnly, startSha: "e".repeat(40) })).statusCode).toBe(409);
        const hunk = { fileId: "file", hunkId: "hunk" };
        expect((await send({ ...overview, hunks: [{ ...hunk, hunkId: "other" }] })).statusCode).toBe(400);
        expect((await send({ ...overview, hunks: [hunk, hunk] })).statusCode).toBe(400);
        expect((await send({ ...overview, hunks: [hunk] })).statusCode).toBe(202);
        expect((mode === "native" ? native : docker).mock.calls.at(-1)).toContainEqual(expect.objectContaining({
          scope: "review", fileReferences: [{ fileId: "file", oldPath: "a.ts", newPath: "a.ts",
            hunk: { hunkId: "hunk", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 } }],
        }));
        expect((await send(fileOnly)).statusCode).toBe(202);
        expect((mode === "native" ? native : docker).mock.calls.at(-1)).toContainEqual(expect.objectContaining({
          scope: "review", fileReferences: [{ fileId: "file", oldPath: "a.ts", newPath: "a.ts" }],
        }));
      }
      const id = randomUUID();
      const steer = (user = 21, patch = {}, origin = headers.origin) => test.app.inject({
        method: "POST", url: url + "/questions/" + id + "/steer",
        headers: { origin, "test-user": String(user) },
        payload: { text: "Focus on concurrency", requestId: test.input.requestId, viewTaskId: "producer",
          baseSha: test.input.baseSha, headSha: test.input.headSha, startSha: test.view.startSha, ...patch },
      });
      expect((await steer(23)).statusCode).toBe(404);
      expect((await steer(22)).statusCode).toBe(409);
      expect((await steer(21, {}, "https://other.example.test")).statusCode).toBe(403);
      expect((await steer(21, { viewTaskId: "outdated" })).statusCode).toBe(409);
      expect((await steer(21, { text: " " })).statusCode).toBe(422);
      // The other developer shares the credential. The direction store still checks the question owner.
      expect(direct).toHaveBeenCalledTimes(mode === "native" ? 1 : 0);
      if (mode === "native") {
        expect(direct.mock.calls[0]?.[0]).toMatchObject({ gitlabUserId: 22, questionId: id, credentialId: "mine" });
      }
      const receipt = await steer();
      expect(receipt.statusCode).toBe(mode === "native" ? 202 : 409);
      if (mode !== "native") expect(direct).not.toHaveBeenCalled();
      if (mode === "native") {
        expect(receipt.json()).toEqual({ ok: true });
        expect(direct).toHaveBeenCalledWith({ viewId: test.view.id, gitlabUserId: 21, projectId: 3, questionId: id,
          credentialId: "mine" }, { method: "oauth", model: expect.any(String) }, test.input.requestId, "Focus on concurrency");
        direct.mockResolvedValueOnce(false);
        expect((await steer()).statusCode).toBe(409);
      }
      if (accepted) {
        const stop = (user: number, origin = headers.origin) => test.app.inject({
          method: "POST", url: url + "/questions/" + id + "/cancel",
          headers: { origin, "test-user": String(user) }, payload: {},
        });
        expect((await stop(23)).statusCode).toBe(404);
        expect((await stop(21, "https://other.example.test")).statusCode).toBe(403);
        expect(cancel).not.toHaveBeenCalled();
        expect((await stop(21)).statusCode).toBe(200);
        expect(cancel).toHaveBeenCalledWith({ viewId: test.view.id, gitlabUserId: 21, projectId: 3 }, id);
        const reply = () => test.app.inject({ method: "POST", url: url + "/questions", headers, payload: {
          requestId: randomUUID(), question: "Narrow this down", baseSha: test.input.baseSha, headSha: test.input.headSha,
          startSha: test.view.startSha, viewTaskId: "producer", replyToQuestionId: id,
        } });
        expect((await reply()).statusCode).toBe(422);
        const admitted = mode === "native" ? native : docker;
        const selection = (admitted.mock.calls[0] as unknown as [unknown, unknown, Parameters<typeof test.questions.create>[2]])[2];
        expect(selection).toMatchObject({ fileId: "file", anchor: test.input.anchor, fileReferences: [{ fileId: "file" }] });
        const earlier = { id, selection, question: "Earlier", answer: null, createdAt: new Date(), status: "CANCELLED" as const, canFollowUp: true };
        const history = vi.spyOn(test.questions, "listForOwner");
        for (const change of [{ projectId: 99 }, { iid: 99 }, { viewTaskId: "previous" }]) {
          history.mockResolvedValueOnce([{ ...earlier, selection: { ...selection, ...change } }]);
          expect((await reply()).statusCode).toBe(409);
        }
        history.mockResolvedValueOnce([earlier]);
        expect((await reply()).statusCode).toBe(202);
        expect(history).toHaveBeenLastCalledWith({ viewId: test.view.id, projectId: 3, gitlabUserId: 21 }, { id });
        expect(admitted.mock.calls.at(-1)).toMatchObject([
          expect.anything(), expect.anything(), { scope: "review", replyToQuestionId: id }, "Narrow this down",
          expect.anything(), expect.anything(), expect.anything(),
        ]);
        const last = admitted.mock.calls.at(-1) as unknown[];
        expect(last[6]).not.toHaveProperty("promptLanguage");
        for (const key of ["fileId", "anchor", "fileReferences", "selections", "imageHashes"]) {
          expect(last[2]).not.toHaveProperty(key);
        }

        // Use the selection admitted by this backend, including its original file and line.
        const owner = { viewId: test.view.id, projectId: 3, gitlabUserId: 21 };
        const until = new Date(Date.now() + 60_000);
        const saved = (await test.questions.create(owner, randomUUID(), selection, "Original line?", until))!;
        await test.questions.claim(owner, saved.id, "run", until);
        expect(await test.questions.settle(owner, saved.id, "run", { answer: "Private explanation" })).toBe(true);
        const readHistory = (user = 21) => test.app.inject({ method: "GET", url: url + "/questions?history=1",
          headers: { ...headers, "test-user": String(user), "x-review-viewer": "viewer" } });
        expect((await readHistory()).statusCode).toBe(409);
        const nextHead = "d".repeat(40);
        test.mr.sha = test.mr.diff_refs.head_sha = nextHead;
        expect((await readHistory()).statusCode).toBe(409);
        await test.store.upsertMergeRequestLifecycle({ ...test.lifecycle, headSha: nextHead });
        const checkHistory = async () => {
          const capabilities = (await test.app.inject({ method: "GET", url, headers })).json().capabilities;
          expect(capabilities.privateQuestionHistory).toBe(true);
          expect(capabilities.privateQuestions).toBeUndefined();
          const page = await readHistory();
          expect(page.headers["cache-control"]).toBe("private, no-store");
          expect(page.json()).toMatchObject({ ok: true, questions: [{ id: saved.id, answer: "Private explanation",
            fileIds: ["file"], anchor: test.input.anchor, position: { headSha: test.input.headSha }, viewTaskId: "producer" }] });
          expect(page.json()).not.toHaveProperty("canAskReview");
          expect(page.json().questions[0]).not.toHaveProperty("canFollowUp");
          expect((await reply()).statusCode).toBe(409);
          expect((await stop(21)).statusCode).toBe(409);
          expect((await steer()).statusCode).toBe(409);
        };
        const scheduled = enqueue.mock.calls.length;
        await checkHistory();
        const { view: newer } = await test.store.createReviewView({ ...test.lifecycle, headSha: nextHead,
          baseSha: test.view.baseSha, startSha: test.view.startSha, reviewTaskId: "new-review", status: "GENERATING" });
        await test.store.updateReviewView(newer.id, { status: "READY", viewTaskId: "new-producer" });
        await test.store.supersedeReviewViews({ ...test.lifecycle, currentHeadSha: nextHead, supersededAt: new Date().toISOString() });
        await checkHistory();
        const crossVersion = await test.app.inject({ method: "POST", url: "/api/review-views/" + newer.id + "/questions", headers,
          payload: { requestId: randomUUID(), question: "Continue", replyToQuestionId: saved.id, headSha: nextHead,
            baseSha: newer.baseSha, startSha: newer.startSha, viewTaskId: "new-producer" } });
        expect(crossVersion.statusCode).toBe(422);
        expect(enqueue).toHaveBeenCalledTimes(scheduled);
        expect((await readHistory(22)).json().questions).toEqual([]);
        expect((await readHistory(23)).statusCode).toBe(404);
        test.getMergeRequest.mockRejectedValueOnce(new GitLabRequestError(403, "access revoked"));
        expect((await readHistory()).statusCode).toBe(404);
        await test.store.updateReviewView(test.view.id, { status: "EXPIRED" });
        expect((await readHistory()).statusCode).toBe(404);
      }
    } finally {
      await test.app.close();
    }
  });

it("requires actual Docker admission before writing or enqueueing a private review question", async () => {
  const create = vi.fn(async () => ({ questionId: "private-question", taskId: "hidden-task" }));
  const submitTask = vi.fn(async () => {});
  let enabled = false;
  const test = await fixture(undefined, { tasks: { enqueue: submitTask }, docker: {
    create, available: async () => enabled, allowNativeOAuth: true, preferences: new InMemoryStore(),
    resolveProjectCredential: async (scope): Promise<CredentialResolution> => ({
      ok: true, credentialId: "bound-credential", ownerGitlabUserId: scope.gitlabUserId, ownerUsername: "viewer",
      bindingId: "project-binding", label: "Fixture binding", method: "oauth", source: "project", exclusions: [],
    }),
  } });
  const submit = (user: number, startSha = test.view.startSha, origin = "https://console.example.test") => test.app.inject({
    method: "POST", url: `/api/review-views/${test.view.id}/questions`,
    headers: { origin, "test-user": String(user) }, payload: { ...test.input, startSha, viewTaskId: "producer" },
  });
  const view = (user: number) => test.app.inject({
    method: "GET", url: `/api/review-views/${test.view.id}`, headers: { "test-user": String(user) },
  });
  try {
    expect((await submit(21)).statusCode).toBe(422);
    expect((await view(21)).json().capabilities.privateQuestions).toBeUndefined();
    enabled = true;
    expect((await view(21)).json().capabilities.privateQuestions).toBe(true);
    expect((await view(23)).json().capabilities.privateQuestions).toBeUndefined();
    expect((await submit(23)).statusCode).toBe(404);
    test.projectAccess.mockResolvedValueOnce("unavailable");
    const unavailable = await submit(21);
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toEqual({ ok: false, error: "gitlab_unavailable" });
    test.projectAccess.mockResolvedValueOnce("unavailable");
    const polling = await test.app.inject({
      method: "GET", url: `/api/review-views/${test.view.id}/questions`, headers: { "test-user": "21" },
    });
    expect(polling.statusCode).toBe(503);
    expect(polling.headers["cache-control"]).toBe("private, no-store");
    test.projectAccess.mockResolvedValueOnce("unavailable");
    expect((await view(21)).json().capabilities.privateQuestions).toBeUndefined();
    test.getMergeRequest.mockRejectedValueOnce(new GitLabRequestError(404, "fixture missing MR"));
    expect((await submit(21)).statusCode).toBe(404);
    test.getMergeRequest.mockRejectedValueOnce(new GitLabRequestError(403, "fixture permission revoked"));
    expect((await submit(21)).statusCode).toBe(404);
    test.getMergeRequest.mockRejectedValueOnce(new GitLabRequestError(502, "fixture upstream unavailable"));
    expect((await submit(21)).statusCode).toBe(503);
    test.getMergeRequest.mockRejectedValueOnce(new Error("fixture upstream timeout"));
    const retryPolling = await test.app.inject({
      method: "GET", url: `/api/review-views/${test.view.id}/questions`, headers: { "test-user": "21" },
    });
    expect(retryPolling.statusCode).toBe(503);
    test.getProject.mockRejectedValueOnce(new GitLabRequestError(429, "fixture rate limited"));
    expect((await submit(21)).statusCode).toBe(503);
    expect((await submit(21, test.view.startSha, "https://other.example.test")).statusCode).toBe(403);
    expect((await submit(21, "e".repeat(40))).statusCode).toBe(409);
    expect(create).not.toHaveBeenCalled();
    expect(submitTask).not.toHaveBeenCalled();

    const accepted = await submit(21);
    expect(accepted.statusCode).toBe(202);
    expect(accepted.headers["cache-control"]).toBe("private, no-store");
    expect(accepted.json()).toEqual({ ok: true, id: "private-question" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      { viewId: test.view.id, projectId: 3, gitlabUserId: 21 }, test.input.requestId,
      expect.objectContaining({ projectId: 3, viewTaskId: "producer" }), test.input.question, expect.any(Date),
      expect.objectContaining({ project: expect.objectContaining({ id: 3, pathWithNamespace: "sample/review" }) }),
      expect.objectContaining({ credentialId: "bound-credential", oauth: true }),
    );
    expect(submitTask).toHaveBeenCalledTimes(1);
    expect(submitTask).toHaveBeenCalledWith("hidden-task");

    const { fileId, anchor, ...rest } = test.input;
    const send = (fields: object) => test.app.inject({
      method: "POST", url: `/api/review-views/${test.view.id}/questions`,
      headers: { origin: "https://console.example.test", "test-user": "21" },
      payload: { ...rest, startSha: test.view.startSha, viewTaskId: "producer", ...fields },
    });
    const selections = [{ fileId, anchor }, { fileId, anchor: { ...anchor, side: "new" }, startColumn: 2, endColumn: 3 }];
    expect((await send({ selections, fileId, anchor })).statusCode).toBe(400);
    expect((await send({ selections: Array(9).fill(selections[0]) })).statusCode).toBe(400);
    expect((await send({ selections: [...selections, { fileId, anchor, startColumn: 1 }] })).statusCode).toBe(400);
    expect(create).toHaveBeenCalledTimes(1);
    expect((await send({ selections })).statusCode).toBe(202);
    expect(create.mock.calls.at(-1)).toMatchObject([
      expect.anything(), rest.requestId, { selections }, rest.question, expect.anything(), expect.anything(), expect.anything(),
    ]);
  } finally {
    await test.app.close();
  }
});

it("uses the project binding for a developer and keeps a reporter read-only", async () => {
  const preferences = new InMemoryStore();
  await preferences.updateSystemSettings({ promptLanguage: "en" });
  await preferences.updateProjectSettings(3, { promptLanguage: "none" });
  const createDocker = vi.fn(async () => ({ questionId: "private-docker", taskId: "hidden-docker" }));
  const enqueue = vi.fn(async () => {});
  let method: "apikey" | "oauth" | "copilot" = "apikey";
  const resolveProjectCredential = vi.fn(async (scope: { gitlabUserId: number }): Promise<CredentialResolution> =>
    scope.gitlabUserId === 21 ? {
      ok: true, credentialId: "bound-credential", ownerGitlabUserId: 41, ownerUsername: "maintainer",
      bindingId: "project-binding", label: "Fixture binding", method, source: "project", exclusions: [],
    } : { ok: false, reason: "explicit_not_allowed", retryable: false, exclusions: [] });
  const test = await fixture(undefined, { tasks: { enqueue },
    docker: { preferences, resolveProjectCredential, create: createDocker } });
  const submit = (user: number, startSha = test.view.startSha) => test.app.inject({
    method: "POST", url: `/api/review-views/${test.view.id}/questions`,
    headers: { origin: "https://console.example.test", "test-user": String(user) },
    payload: { ...test.input, startSha, viewTaskId: "producer" },
  });
  const capability = async (user: number) => (await test.app.inject({
    method: "GET", url: `/api/review-views/${test.view.id}`, headers: { "test-user": String(user) },
  })).json().capabilities.privateQuestions;

  try {
    expect(await capability(21)).toBeUndefined();
    expect((await submit(21)).statusCode).toBe(422);
    await preferences.upsertRunPreference({ scopeKind: "system" }, { perAgent: { codex: { model: "system-choice" } } });
    await preferences.upsertRunPreference({ scopeKind: "project", scopeRef: "3" }, {
      perAgent: { codex: { model: "selected-project-model" } },
    });
    expect(await capability(22)).toBeUndefined();
    expect((await submit(22)).statusCode).toBe(422);
    test.projectAccess.mockResolvedValueOnce(20);
    const readOnly = await test.app.inject({ method: "GET", url: `/api/review-views/${test.view.id}`, headers: { "test-user": "21" } });
    expect(readOnly.json().capabilities).toMatchObject({ reviewQuestionsReadOnly: true });
    expect(readOnly.json().capabilities.privateQuestions).toBeUndefined();
    test.projectAccess.mockResolvedValueOnce(20);
    expect((await submit(21)).statusCode).toBe(422);
    for (const unsupported of ["oauth", "copilot"] as const) {
      method = unsupported;
      expect(await capability(21)).toBeUndefined();
      expect((await submit(21)).statusCode).toBe(422);
    }
    method = "apikey";
    expect((await submit(21, "d".repeat(40))).statusCode).toBe(409);
    expect(createDocker).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(await capability(21)).toBe(true);
    const accepted = await submit(21);
    expect(accepted.statusCode).toBe(202);
    expect(accepted.headers["cache-control"]).toBe("private, no-store");
    expect(accepted.json()).toEqual({ ok: true, id: "private-docker" });
    expect(createDocker).toHaveBeenCalledTimes(1);
    expect(createDocker).toHaveBeenCalledWith(
      { viewId: test.view.id, projectId: 3, gitlabUserId: 21 }, test.input.requestId,
      expect.objectContaining({ projectId: 3, generation: 1, viewTaskId: "producer",
        position: expect.objectContaining({ headSha: test.view.headSha, baseSha: test.view.baseSha, startSha: test.view.startSha }) }),
      test.input.question, expect.any(Date), expect.objectContaining({ project: expect.objectContaining({ id: 3 }) }),
      { model: "selected-project-model", credentialId: "bound-credential",
        credentialBindingId: "project-binding", credentialOwnerGitlabUserId: 41 },
    );
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith("hidden-docker");
  } finally {
    await test.app.close();
  }
});
