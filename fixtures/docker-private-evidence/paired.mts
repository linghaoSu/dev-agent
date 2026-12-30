// Hosted-only. Use the normal API, Redis delivery, private Worker and console composer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import Fastify from "fastify";
import { chromium } from "../../docker/playwright-runtime/node_modules/playwright-core/index.mjs";
import { loadConfig } from "../../apps/server/src/config.ts";
import { registerRequestGuards } from "../../apps/server/src/http/request-guards.ts";
import { isReviewViewQuestionReaderPost, registerReviewViewQuestionRoutes } from "../../apps/server/src/modules/review-view/http/questions.ts";
import { composePrivateReviewQuestions } from "../../apps/server/src/modules/review-view/private-question-composition.ts";
import { isPinnedSubstratePrivateQuestion, savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import { createAgentRunner } from "../../apps/server/src/runner-backend.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";
import { enforceGitLabStub } from "../../tests/helpers/enforce-fixture.ts";
import { questionDiff } from "./admission.ts";
import { questionGitLab } from "./grants.ts";
import { nativeRecovery } from "./paired-native.mts";
import { prepareDockerPrivateQuestions } from "./questions.ts";

const [backend, image] = process.argv.slice(2);
assert(backend === "docker" || backend === "substrate");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert.match(process.env.TEST_DATABASE_URL!, /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:\d+\/ci_agent_test_questions_(docker|substrate)$/);
assert.match(process.env.REDIS_URL!, /^redis:\/\/127\.0\.0\.1:\d+$/);
const database = await prepareDockerPrivateQuestions();
const { db, tasks: store, viewer, selection, project } = database;
const { headSha, baseSha, startSha, oldPath, newPath } = selection.position;
const revision = { headSha, baseSha, startSha, viewTaskId: selection.viewTaskId };
const user = { id: viewer.gitlabUserId, username: "fixture", scopes: ["read_api"], accessToken: "synthetic-read-api",
  accessTokenExpiresAt: "2099-01-01T00:00:00Z" };
const root = await mkdtemp("/tmp/question-");
const queue = createTaskQueue(process.env.REDIS_URL, { name: "private-" + randomUUID() });
const app = Fastify();
const browser = await chromium.launch({ executablePath: process.env.WEBTTY_TEST_CHROMIUM, args: ["--disable-background-networking"] });
const native = backend === "substrate" ? await nativeRecovery(app, db, image!) : undefined;
const parent = "What changed at line 12?";
const firstAnswer = "The symbol changed in the renamed file.";
const follow = "沿用上文，列出变更前后的符号。\n请保留大小写。";
const answer = "privateOld → privateNew";
const cases = [], receipts = [];
const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

try {
  const diff = questionDiff(database);
  await store.updateReviewView(viewer.viewId, { diff });
  await store.updateTask(selection.viewTaskId, { status: "COMPLETED",
    payload: native ? { runnerSubstrateReview: true } : { runnerRoute: "docker" } });
  const credentialId = await database.registerOwnerCredential(user.id);
  await database.setOwnerCredentialMethod(user.id, "oauth");
  await mkdir(root + "/" + credentialId, { mode: 0o700 });
  let generation = 0;
  const authorize = async () => writeFile(root + "/" + credentialId + "/auth.json", JSON.stringify({
    last_refresh: new Date().toISOString(), tokens: { access_token: "synthetic-access-" + ++generation,
      refresh_token: "synthetic-refresh", account_id: "synthetic-account" } }), { mode: 0o600 });
  await authorize();
  const config = loadConfig({ RUNNER_BACKEND: "docker", RUNNER_IMAGE: "private-recovery:check",
    WORKSPACE_ROOT: root, CREDENTIALS_ROOT: root });
  const reader = questionGitLab(database);
  const gitlab = { projectAccess: async () => 30, asUser: () => ({ ...reader,
    getMergeRequest: async () => ({ ...await reader.getMergeRequest(), source_project_id: project.id }) }) };
  const userAuth = { enabled: true, authenticateUserId: async (id: number) => id === user.id ? user : undefined,
    authenticate: async request => request.headers.viewer === "other" ? { ...user, id: user.id + 1 } : user };
  registerRequestGuards(app, { config, userAuth, isReaderPost: isReviewViewQuestionReaderPost });
  const calls: string[] = [];
  let rejection = 0, taskId = "", upstreamError: unknown;
  const fetchModel: typeof fetch = async (url, init) => {
    const body = String(init?.body);
    calls.push(sha256(body));
    try {
      assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses");
      assert(new Headers(init?.headers).get("authorization") === "Bearer synthetic-access-" + generation);
      const { model, input } = JSON.parse(body);
      const prompt = input[0].content[0].text;
      assert(prompt.includes(headSha) && prompt.includes("+privateNew") && prompt.includes("-privateOld"));
      if (calls.length > 1) {
        assert(prompt.includes("Question: " + JSON.stringify(follow)));
        assert(prompt.includes('"fileReferences":' + JSON.stringify([{ oldPath, newPath }])));
        assert(prompt.endsWith(JSON.stringify([{ question: parent, answer: firstAnswer }])));
      }
      if (!native) {
        const active = await database.readInterruptedExecution(taskId);
        assert(active && active.taskId === taskId && active.backend === "docker" && active.imageId === image);
        assert.equal(active.inputSha256, sha256(prompt));
        const live = execFileSync("docker", ["inspect", "--format", "{{.State.Running}} {{.HostConfig.NetworkMode}}", active.containerId]);
        assert.equal(live.toString().trim(), "true none");
        receipts.push({ taskId, containerId: active.containerId, status: rejection ? "failed" : "completed" });
      }
      if (rejection) return Response.json({ error: { message: "synthetic-private-detail" } }, { status: rejection });
      return new Response(responseStream(calls.length === 1 ? firstAnswer : answer, model),
        { headers: { "content-type": "text/event-stream" } });
    } catch (error) { upstreamError = error; throw error; }
  };
  const composition = await composePrivateReviewQuestions({ db, userAuth, gitlab,
    docker: { config, store, credentialGitLab: enforceGitLabStub(), modelUpstream: { fetch: fetchModel, redactionSecrets: [] } },
    substrate: native && { project, issuer: native.issuer, execute: native.execute } });
  composition.register?.(app, native?.keySource);
  registerReviewViewQuestionRoutes(app, { views: store, gitlab, tasks: queue, questions: composition.questions,
    docker: composition.docker, native: composition.native, expiresAt: () => new Date(Date.now() + 600_000) });
  const worker = createWorkerForQueue({ config, store, runner: createAgentRunner("docker"), queue, privateQuestions: composition.worker });
  let delivered = Promise.withResolvers<void>();
  queue.start(async id => {
    taskId = id;
    try { await worker.processTask(id); delivered.resolve(); }
    catch (error) { delivered.reject(error); throw error; }
  });

  const esbuild = createRequire(createRequire(import.meta.url).resolve("../../apps/web/node_modules/vite/package.json"))("esbuild");
  const bundle = await esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
    define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
    stdin: { loader: "tsx", resolveDir: path.resolve("apps/web"), contents: `
      import { useState } from "react";
      import { createRoot } from "react-dom/client";
      import { PrivateReviewQuestions } from "./src/views/review/PrivateReviewQuestions.tsx";
      const files = new Map(${JSON.stringify(diff.files)}.map(file => [file.fileId, file]));
      function Fixture() {
        const [items, setItems] = useState([]);
        return <PrivateReviewQuestions open viewer="fixture" viewId="${viewer.viewId}" revision={${JSON.stringify(revision)}}
          files={files} items={items} onRestore={setItems} onSent={() => setItems([])} />;
      }
      createRoot(document.querySelector("main")).render(<Fixture />);
    ` } });
  app.get("/", async (_, reply) => reply.type("text/html").send(
    '<!doctype html><meta charset="utf-8"><main class="rv-workspace"></main><script>addEventListener("pageshow",()=>import("/fixture.js"))</script>'));
  app.get("/fixture.js", async (_, reply) => reply.type("text/javascript").send(bundle.outputFiles[0].text));
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const url = "/api/review-views/" + viewer.viewId + "/questions";
  const history = async (viewer = "owner") => {
    const response = await app.inject({ method: "GET", url, headers: { viewer } });
    assert.equal(response.statusCode, 200);
    assert(!response.body.includes("synthetic-private-detail"));
    return response.json().questions;
  };
  const submit = async (payload: object) => {
    const reply = await app.inject({ method: "POST", url, headers: { origin, host: new URL(origin).host }, payload });
    assert.equal(reply.statusCode, 202);
    return reply.json().id;
  };

  let count = 0;
  const verify = async (id: string, payload: any, status: "FAILED" | "COMPLETED") => {
    await delivered.promise;
    delivered = Promise.withResolvers<void>();
    if (upstreamError) throw upstreamError;
    native?.check();
    const task = await store.getTask(taskId);
    assert.equal(task?.status, status, `${backend} task ${count+1} status=${task?.status} claimed=${!!task?.startedAt} calls=${calls.length}`);
    assert.equal(task?.headSha, headSha);
    assert.equal(isPinnedSubstratePrivateQuestion(task!), !!native);
    assert.equal(savedRunnerRoute(task!), native ? undefined : "docker");
    if (native) {
      const receipt = native.receipts.at(-1);
      assert.equal(receipt?.taskId, taskId);
      assert.equal(receipt?.signed, status.toLowerCase());
      assert.equal(receipt?.released, true);
    } else {
      const containerId = receipts.at(-1)?.containerId;
      assert(containerId);
      assert.equal(execFileSync("docker", ["ps", "-aq", "--filter", "id=" + containerId]).length, 0);
    }
    await database.assertNoTaskContext(taskId, payload.question);
    await database.assertNoTaskContext(taskId, "synthetic-private-detail");
    assert.equal(await database.countOwnerRequest(payload.requestId, user.id), 1);
    await worker.processTask(taskId);
    assert.equal(calls.length, ++count);
    const rows = await history();
    assert.equal(rows.length, count);
    assert.deepEqual(await history("other"), []);
    const row = rows.find(item => item.id === id);
    assert.equal(row.question, payload.question);
    assert.equal(row.replyToQuestionId, payload.replyToQuestionId);
    assert.equal(row.status, status);
    assert.equal(row.visibility, "private");
    assert.equal(row.viewTaskId, revision.viewTaskId);
    assert.deepEqual(row.position, { headSha, baseSha, startSha });
    assert.deepEqual(row.fileIds, payload.fileIds);
    return row;
  };
  const initial = { ...revision, scope: "review", visibility: "private", question: parent, requestId: randomUUID() };
  const parentId = await submit(initial);
  assert.equal((await verify(parentId, initial, "COMPLETED")).answer, firstAnswer);
  const original = { ...revision, scope: "review", visibility: "private", question: follow,
    fileIds: [selection.fileId], replyToQuestionId: parentId };
  for (const [status, reason, hint] of [
    [401, "model_auth", "Codex 授权未通过，请凭证所有者核对账号并重新登录"],
    [404, "model_http", "模型服务返回错误，请稍后重试"],
    [429, "model_limit", "模型请求已限流，请稍后重试"],
  ] as const) {
    console.log(backend, "rejecting follow-up", status);
    rejection = status;
    const request = { ...original, requestId: randomUUID() };
    const id = await submit(request);
    const failed = await verify(id, request, "FAILED");
    assert.equal(failed.answer, null);
    assert.equal(failed.failureReason, reason);
    assert.equal(failed.conversationId, parentId);
    const rejected = calls.at(-1);
    await page.goto(origin);
    const turn = page.locator(".rv-discussion").filter({ hasText: hint });
    await turn.getByRole("button", { name: "重新编辑" }).click();
    assert.equal(await page.locator("textarea").inputValue(), follow);
    assert.equal(await page.locator(".rv-question-sha").getAttribute("title"), headSha);
    const refs = await page.locator(".rv-composer-anchor").textContent();
    assert(refs?.includes(newPath) && refs.includes(parent));
    assert.equal(calls.length, count);
    rejection = 0;
    if (status === 401) await authorize();
    const posted = page.waitForResponse(response => response.url() === origin + url && response.request().method() === "POST");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const response = await posted;
    assert.equal(response.status(), 202);
    const { requestId, ...restored } = response.request().postDataJSON();
    assert.notEqual(requestId, request.requestId);
    assert.deepEqual(restored, original);
    const retryId = (await response.json()).id;
    assert.notEqual(retryId, id);
    const retry = await verify(retryId, { ...original, requestId }, "COMPLETED");
    assert.equal(retry.answer, answer);
    assert.equal(retry.conversationId, parentId);
    assert.equal(calls.at(-1), rejected);
    assert.deepEqual((await history()).find(row => row.id === id), failed);
    await page.locator(".rv-discussion").last().getByText(answer, { exact: true }).waitFor();
    const record = { status, reason, hint, restored: true, sameParent: true, sameRevision: true, file: newPath,
      modelRequestSha256: rejected, rejectedCalls: 1, retryCalls: 1, replayCalls: 0, answer };
    cases.push(record);
    console.log(backend, record);
  }
  assert.equal(await db.task.count({ where: { privateReviewQuestion: true } }), count);
  assert.equal(calls.length, 7);
  const executions = native?.receipts ?? receipts;
  assert.equal(new Set(executions.map(row => row.actorUid ?? row.containerId)).size, count);
  const result = { source: process.env.GITHUB_SHA, backend, image, headSha, baseSha, startSha, cases, executions,
    modelCalls: calls.length, terminalRedeliveries: count, otherViewerRows: 0, synthetic: ["GitLab", "OAuth", "model", ...(native ? ["JWT issuer", "egress relay"] : [])] };
  await writeFile(process.env.RUNNER_TEMP + "/capacity/" + backend + ".json", JSON.stringify(result, null, 2));
  console.log(backend, "sandbox cleanup and private isolation verified", executions);
} finally {
  await browser.close();
  await queue.close();
  await native?.close();
  await app.close();
  await database.close();
  await rm(root, { recursive: true, force: true });
}
