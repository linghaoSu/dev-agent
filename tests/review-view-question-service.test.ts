import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";

import type { DiffSnapshot } from "../packages/shared/src/index.ts";
import { largeSample } from "../apps/web/src/views/review/dev-large-fixture.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { loadConfig, type AppConfig } from "../apps/server/src/config.ts";
import { registerRequestGuards } from "../apps/server/src/http/request-guards.ts";
import { moduleRequestHooks } from "../apps/server/src/modules/index.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { registerReviewViewRoutes } from "../apps/server/src/modules/review-view/http/views.ts";
import { memoryReviewViewQuestions } from "../apps/server/src/modules/review-view/ask-store-memory.ts";
import { registerReviewViewQuestionRoutes, type ReviewViewQuestionRoutesDeps } from "../apps/server/src/modules/review-view/http/questions.ts";
import { reviewViewQuestionService } from "../apps/server/src/modules/review-view/question-service.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

async function fixture(enqueue?: NonNullable<Parameters<typeof reviewViewQuestionService>[0]["enqueue"]>,
  http?: Pick<ReviewViewQuestionRoutesDeps, "config" | "privateTasks" | "tasks">,
  browserOrigin?: () => string) {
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
  const pageSample = browserOrigin ? largeSample().content : undefined;
  const sampleUnit = pageSample?.units[0];
  const sampleGroup = pageSample?.groups[0];
  await store.updateReviewView(view.id, { status: "READY", viewTaskId: "producer", diff,
    ...(pageSample && sampleUnit && sampleGroup ? { view: { ...pageSample,
      units: [{ ...sampleUnit, hunkIds: ["hunk"], hunkCount: 1 }],
      groups: [{ ...sampleGroup, unitIds: [sampleUnit.unitId], hunkCount: 1 }],
      readingOrder: [sampleUnit.unitId],
    } } : {}),
  });
  const questions = memoryReviewViewQuestions(store);
  const mr = { id: 8, iid: mergeRequestIid, project_id: projectId, sha: headSha, state: "opened",
    source_project_id: 4, source_branch: "fork-edits", target_branch: "main",
    diff_refs: { head_sha: headSha, base_sha: baseSha, start_sha: startSha } };
  const getMergeRequest = vi.fn(async () => mr);
  const getProjectAccessLevel = vi.fn(async (_project: number | string, userId?: number) => userId === 23 ? 10 : 20);
  const projectAccess = vi.fn(async (project: number, userId: number): Promise<number | "unavailable"> => getProjectAccessLevel(project, userId));
  const getProject = vi.fn(async (id: number | string) => ({
    id: Number(id), path_with_namespace: id === projectId ? "sample/review" : "sample/fork",
  }));
  const gitlabForUser = vi.fn((_user: AuthenticatedGitLabUser) => ({ getMergeRequest, getProjectAccessLevel, getProject }));
  const service = reviewViewQuestionService({ views: store, questions, gitlabForUser, enqueue, expiresAt: () => new Date(Date.now() + 60_000) });
  const input = { fileId: "file", headSha, baseSha, requestId: randomUUID(), question: "Why this change?",
    anchor: { hunkId: "hunk", side: "old", line: 1 } } as const;
  const app = Fastify();
  const authenticate = (request: { headers: Record<string, unknown> }): AuthenticatedGitLabUser | undefined => {
    const cookie = typeof request.headers.cookie === "string" ? request.headers.cookie : "";
    const id = Number(browserOrigin ? /(?:^|; )fixture-owner=(21|22)(?:;|$)/.exec(cookie)?.[1] : request.headers["test-user"]);
    if (!id) return;
    return { id, username: `viewer-${id}`, scopes: id === 24 ? ["read_user"] : ["read_api"],
      accessToken: "synthetic-oauth", accessTokenExpiresAt: "2030-01-01T00:00:00Z" };
  };
  if (http) registerRequestGuards(app, {
    config: { get publicBaseUrl() { return browserOrigin?.() ?? "https://console.example.test"; } } as AppConfig,
    userAuth: { enabled: true, async authenticate(request) { return authenticate(request); } },
    isReaderPost: (method, path) => moduleRequestHooks(true).some(hook => hook.isReaderPost?.(method, path)),
  });
  app.addHook("preHandler", async request => {
    const user = authenticate(request);
    if (user) setOauthUser(request, user);
  });
  if (http) {
    const privateQuestionsAvailable = registerReviewViewQuestionRoutes(app, {
      ...http, views: store, questions, handlers: { forTrigger: () => ({ kind: "agent" }) },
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
  return { app, store, questions, view, lifecycle, input, use, mr, getMergeRequest, getProjectAccessLevel, projectAccess, gitlabForUser, getProject };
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
      if (id === 4) throw new Error("fork not authorized");
      return { id: Number(id), path_with_namespace: "sample/review" };
    });
    expect((await test.use(21, test.input)).json()).toEqual({ ok: false, error: "review_view_question_rejected" });
    expect(routes[1]).toBeUndefined();
  } finally {
    await test.app.close();
  }
});


it("requires actual AX routing before writing or enqueueing a private review question", async () => {
  const config: ReviewViewQuestionRoutesDeps["config"] = { runnerBackend: "docker", axProjects: [] };
  const create = vi.fn(async () => ({ questionId: "private-question", taskId: "hidden-task" }));
  const submitTask = vi.fn(async () => {});
  const test = await fixture(undefined, { config, privateTasks: { create }, tasks: { enqueue: submitTask } });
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
    config.axProjects = ["sample/unrelated"];
    expect((await submit(21)).statusCode).toBe(422);
    config.axProjects = ["sample/review"];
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
    );
    expect(submitTask).toHaveBeenCalledTimes(1);
    expect(submitTask).toHaveBeenCalledWith("hidden-task");
  } finally {
    await test.app.close();
  }
});

it.skipIf(!process.env.WEBTTY_TEST_CHROMIUM)("renders a selected-line question and isolates answers in two Chromium profiles", async () => {
  let origin = "";
  const submissions: Array<{ owner: number; side: string; line: number }> = [];
  const create: ReviewViewQuestionRoutesDeps["privateTasks"]["create"] = async (scope, requestId, selection, question, expiresAt) => {
    submissions.push({ owner: scope.gitlabUserId, side: selection.anchor.side, line: selection.anchor.line });
    const created = await test.questions.create!(scope, requestId, selection, question, expiresAt);
    if (!created) return;
    await test.questions.claim(scope, created.id, "fixture", expiresAt);
    if (!await test.questions.settle(scope, created.id, "fixture", { answer: `synthetic answer ${scope.gitlabUserId}` })) {
      throw new Error("The synthetic answer was not persisted");
    }
    return { questionId: created.id, taskId: "synthetic-queue-task" };
  };
  const test = await fixture(undefined, {
    config: { runnerBackend: "docker", axProjects: ["sample/review"] }, privateTasks: { create },
    tasks: { enqueue: async () => {} },
  }, () => origin);
  const results = new Map<number, (value: unknown) => void>();
  const program = String.raw`
    import { createRoot } from "react-dom/client";
    import { BrowserRouter } from "react-router-dom";
    import { ReviewViewPage } from "./src/views/review/ReviewViewPage.tsx";

    const marker = Number(new URLSearchParams(location.search).get("fixtureOwner"));
    const other = marker === 21 ? 22 : 21;
    Object.defineProperty(crypto, "randomUUID", { value: undefined });
    const root = document.querySelector("main");
    createRoot(root).render(<BrowserRouter><ReviewViewPage id={root.dataset.view} /></BrowserRouter>);

    async function wait(describe, predicate) {
      const deadline = performance.now() + 8000;
      while (performance.now() < deadline) {
        const found = predicate();
        if (found) return found;
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
      throw new Error(describe);
    }
    const button = (label, parent = document) => Array.from(parent.querySelectorAll("button"))
      .find(node => node.textContent.trim() === label);
    async function exercise() {
      const line = await wait("deleted row selectable", () => [...document.querySelectorAll("tr")]
        .find(row => row.textContent.includes("old") && row.querySelector(".rv-line-select"))
        ?.querySelector(".rv-line-select"));
      line.click();
      (await wait("Ask Agent action rendered", () => button("询问 Agent"))).click();
      const dialog = await wait("private question dialog", () => document.querySelector("dialog[open][aria-label='私有提问']"));
      const field = dialog.querySelector("textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "synthetic question " + marker);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      const submit = await wait("enabled submit button", () => {
        const candidate = button("提交私有提问", dialog);
        return candidate && !candidate.disabled ? candidate : undefined;
      });
      submit.click();
      await wait("owner answer rendered", () => dialog.textContent.includes("synthetic answer " + marker));
      const response = await fetch("/api/review-views/" + root.dataset.view + "/questions");
      const data = await response.json();
      return { marker, ownAnswer: dialog.textContent.includes("synthetic answer " + marker),
        otherAnswer: dialog.textContent.includes("synthetic answer " + other),
        questions: data.questions.map(question => question.question), cache: response.headers.get("cache-control") };
    }
    const report = value => fetch("/fixture-result/" + marker, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value),
    });
    exercise().then(report, error => report({ error: error.message }));
  `;
  const resolve = createRequire(import.meta.url);
  const esbuild = createRequire(resolve.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
    build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
  };
  try {
    const compiled = await esbuild.build({
      bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      define: { "import.meta.env.DEV": "false" },
      alias: { "@": path.resolve("apps/web/src") },
      stdin: { contents: program, loader: "tsx", resolveDir: path.resolve("apps/web") },
    });
    test.app.get("/fixture", async (request, reply) => {
      const owner = Number((request.query as { fixtureOwner?: string }).fixtureOwner);
      if (owner !== 21 && owner !== 22) return reply.code(400).send();
      return reply.header("Set-Cookie", `fixture-owner=${owner}; Path=/; HttpOnly; SameSite=Strict`).type("text/html")
        .send(`<!doctype html><meta charset="utf-8"><main data-view="${test.view.id}"></main><script type="module" src="/fixture.js"></script>`);
    });
    test.app.get("/fixture.js", (_request, reply) => reply.type("text/javascript").send(compiled.outputFiles[0]!.text));
    test.app.post<{ Params: { owner: string } }>("/fixture-result/:owner", (request, reply) => {
      results.get(Number(request.params.owner))?.(request.body);
      return reply.code(204).send();
    });
    origin = await test.app.listen({ host: "127.0.0.1", port: 0 });
    for (const owner of [21, 22]) {
      const profile = await mkdtemp(path.join(tmpdir(), "review-question-chromium-"));
      const observed = new Promise(resolveResult => results.set(owner, resolveResult));
      const child = spawn(process.env.WEBTTY_TEST_CHROMIUM!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
        "--disable-gpu", "--no-first-run", `--user-data-dir=${profile}`, `${origin}/fixture?view=files&file=file&fixtureOwner=${owner}`],
      { stdio: "ignore" });
      const closed = once(child, "close");
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          observed,
          closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
          new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("No rendered UI receipt")), 18_000); }),
        ]);
        expect(result).toEqual({
          marker: owner, ownAnswer: true, otherAnswer: false, questions: [`synthetic question ${owner}`], cache: "private, no-store",
        });
        console.log("Private review browser receipt", { owner, ownAnswer: true, otherAnswer: false });
      } finally {
        clearTimeout(timeout);
        child.kill();
        await closed;
        await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
    expect(submissions).toEqual([{ owner: 21, side: "old", line: 1 }, { owner: 22, side: "old", line: 1 }]);
  } finally {
    await test.app.close();
  }
}, 60_000);
