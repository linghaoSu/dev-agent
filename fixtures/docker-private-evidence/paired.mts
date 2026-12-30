// Hosted-only. Use the normal API, Redis delivery, private Worker and console composer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify from "fastify";
import { chromium } from "../../docker/playwright-runtime/node_modules/playwright-core/index.mjs";
import { loadConfig } from "../../apps/server/src/config.ts";
import { registerRequestGuards } from "../../apps/server/src/http/request-guards.ts";
import { isReviewViewQuestionReaderPost, registerReviewViewQuestionRoutes } from "../../apps/server/src/modules/review-view/http/questions.ts";
import { composePrivateReviewQuestions } from "../../apps/server/src/modules/review-view/private-question-composition.ts";
import { isPinnedSubstratePrivateQuestion, projectCapacityWaitAttempts, savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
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
const { headSha, baseSha, startSha } = selection.position;
const revision = { headSha, baseSha, startSha, viewTaskId: selection.viewTaskId };
const user = { id: viewer.gitlabUserId, username: "fixture", scopes: ["read_api"], accessToken: "synthetic-read-api",
  accessTokenExpiresAt: "2099-01-01T00:00:00Z" };
const root = await mkdtemp("/tmp/question-");
const options = { name: "private-" + randomUUID(), concurrency: 1 };
const queue = createTaskQueue(process.env.REDIS_URL, options);
const peer = createTaskQueue(process.env.REDIS_URL, options);
const app = Fastify();
const browser = await chromium.launch({ executablePath: process.env.WEBTTY_TEST_CHROMIUM, args: ["--disable-background-networking"] });
const native = backend === "substrate" ? await nativeRecovery(app, db, image!) : undefined;
const hold = Promise.withResolvers<void>();
const questions = ["A: What did the symbol replace?", "B: Which symbol changed?", "C: Which file changed?"];
const retrySeconds = 35;
const submitted: string[] = [], receipts = [], deliveries = [], calls = [];
const now = () => new Date().toISOString();
const label = (id: string) => ["A", "B", "C", "manual B"][submitted.indexOf(id)];
const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

try {
  const diff = questionDiff(database);
  await store.updateReviewView(viewer.viewId, { diff });
  await store.updateTask(selection.viewTaskId, { status: "COMPLETED",
    payload: native ? { runnerSubstrateReview: true } : { runnerRoute: "docker" } });
  const credentialId = await database.registerOwnerCredential(user.id);
  await database.setOwnerCredentialMethod(user.id, "oauth");
  await mkdir(root + "/" + credentialId, { mode: 0o700 });
  await writeFile(root + "/" + credentialId + "/auth.json", JSON.stringify({
    last_refresh: now(), tokens: { access_token: "synthetic-access",
      refresh_token: "synthetic-refresh", account_id: "synthetic-account" } }), { mode: 0o600 });
  // A long capacity timer lets us distinguish real handoff from a timer firing.
  const config = loadConfig({ RUNNER_BACKEND: "docker", RUNNER_IMAGE: "private-recovery:check",
    TASK_QUEUE_PROJECT_CONCURRENCY: "1", WORKSPACE_BUSY_RETRY_INITIAL_SECONDS: "30",
    WORKSPACE_ROOT: root, CREDENTIALS_ROOT: root });
  const reader = questionGitLab(database);
  const gitlab = { projectAccess: async () => 30, asUser: () => ({ ...reader,
    getMergeRequest: async () => ({ ...await reader.getMergeRequest(), source_project_id: project.id }) }) };
  const userAuth = { enabled: true, authenticateUserId: async (id: number) => id === user.id ? user : undefined,
    authenticate: async request => request.headers.viewer === "other" ? { ...user, id: user.id + 1 } : user };
  registerRequestGuards(app, { config, userAuth, isReaderPost: isReviewViewQuestionReaderPost });
  let failure: unknown;
  const fetchModel: typeof fetch = async (url, init) => {
    const at = now();
    try {
      assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer synthetic-access");
      const { model, input } = JSON.parse(String(init?.body));
      const prompt = input[0].content[0].text;
      assert(prompt.includes(headSha) && prompt.includes("+privateNew") && prompt.includes("-privateOld"));
      const active = await db.task.findMany({ where: { privateReviewQuestion: true, status: "RUNNING" }, select: { id: true } });
      assert.equal(active.length, 1);
      const taskId = active[0]!.id;
      const index = submitted.indexOf(taskId);
      assert(index >= 0 && prompt.includes("Question: " + JSON.stringify(questions[index === 3 ? 1 : index])));
      const call = { task: label(taskId), at, status: index === 1 ? 429 : 200, replied: "" };
      if (!native) {
        const live = await database.readInterruptedExecution(taskId);
        assert(live && live.taskId === taskId && live.backend === "docker" && live.imageId === image);
        assert.equal(live.inputSha256, sha256(prompt));
        const inspected = execFileSync("docker", ["inspect", "--format", "{{.State.Running}} {{.HostConfig.NetworkMode}}", live.containerId]);
        assert.equal(inspected.toString().trim(), "true none");
        receipts.push({ taskId, containerId: live.containerId, network: "none" });
      }
      calls.push(call);
      if (index === 0) await hold.promise;
      call.replied = now();
      console.log(backend, "model", call);
      if (index === 1) return Response.json({ error: { message: "synthetic-private-detail" } },
        { status: 429, headers: { "Retry-After": String(retrySeconds) } });
      return new Response(responseStream("The renamed file now contains privateNew.", model),
        { headers: { "content-type": "text/event-stream" } });
    } catch (error) { failure = error; throw error; }
  };
  const composition = await composePrivateReviewQuestions({ db, userAuth, gitlab,
    docker: { config, store, credentialGitLab: enforceGitLabStub(), modelUpstream: { fetch: fetchModel, redactionSecrets: [] } },
    substrate: native && { project, issuer: native.issuer, execute: native.execute } });
  composition.register?.(app, native?.keySource);
  const tasks = { async enqueue(id: string) { submitted.push(id); await queue.enqueue(id); } };
  registerReviewViewQuestionRoutes(app, { views: store, gitlab, tasks, questions: composition.questions,
    docker: composition.docker, native: composition.native, expiresAt: () => new Date(Date.now() + 600_000) });
  const worker = createWorkerForQueue({ config, store, runner: createAgentRunner("docker"), queue, privateQuestions: composition.worker });
  const processTask = async (id: string) => {
    const before = (await store.getTask(id))!.status;
    const at = now();
    try {
      await worker.processTask(id);
      const after = (await store.getTask(id))!;
      deliveries.push({ task: label(id), at, before, after: after.status, processAfter: after.processAfter });
    } catch (error) { failure = error; throw error; }
  };
  const check = () => {
    if (failure) throw failure;
    native?.check();
  };
  const until = async (why: string, ready: () => boolean) => {
    const deadline = Date.now() + 150_000;
    while (!ready()) {
      check();
      assert(Date.now() < deadline, JSON.stringify({ why, deliveries, calls }));
      await sleep(100);
    }
    check();
  };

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
  const submit = async (question: string) => {
    const payload = { ...revision, scope: "review", visibility: "private", question, requestId: randomUUID() };
    const reply = await app.inject({ method: "POST", url, headers: { origin, host: new URL(origin).host }, payload });
    assert.equal(reply.statusCode, 202);
    return reply.json().id;
  };
  const statuses = page.locator(".rv-discussion .rv-question-status");
  const readScreen = async () => {
    await page.goto(origin);
    await statuses.nth(submitted.length - 1).waitFor();
    return statuses.allTextContents();
  };
  const states = () => Promise.all(submitted.map(id => store.getTask(id)));
  const ids = [];
  for (const question of questions) ids.push(await submit(question));
  const initial = await states();
  const unstaffed = await readScreen();
  assert.deepEqual(unstaffed, ["等待处理", "等待处理", "等待处理"]);
  assert.deepEqual((await history()).reverse().map(row => row.id), ids);
  assert(initial.every(t => t?.status === "PENDING" && !t.processAfter && !t.startedAt));
  assert.equal(calls.length, 0);
  console.log(backend, "no consumers", { unstaffed, calls: calls.length });

  // Start consumers separately to observe FIFO before the first task occupies the project slot.
  queue.start(processTask);
  await until("holder at upstream", () => calls.length > 0);
  assert.equal(calls[0].task, "A");
  peer.start(processTask);
  await until("two capacity deferrals", () => deliveries.length >= 2);
  const waiting = await states();
  assert.deepEqual(deliveries.map(d => d.task), ["B", "C"]);
  assert.deepEqual(waiting.map(t => t.createdAt), initial.map(t => t.createdAt));
  assert(waiting.slice(1).every(t => projectCapacityWaitAttempts(t) === 1 && !t.startedAt));
  const held = await readScreen();
  assert.deepEqual(held, ["正在回答", "等待项目并发名额", "等待项目并发名额"]);
  const pending = (await history()).reverse();
  assert.deepEqual(pending.map(row => row.id), ids);
  assert(pending.slice(1).every(row => row.waitingReason === "project_capacity" && !row.failureReason && !row.rateLimitRetryAt));
  assert.deepEqual(calls.map(c => c.task), ["A"]);
  console.log(backend, "one slot held", { held, deliveries, calls: calls.length });
  hold.resolve();

  const finished = (n: number) => deliveries.filter(d => d.before === "PENDING" && ["COMPLETED", "FAILED"].includes(d.after)).length === n;
  await until("slot handoffs", () => finished(3));
  assert.deepEqual(calls.map(c => c.task), ["A", "B", "C"]);
  const rows = (await history()).reverse();
  assert.deepEqual(rows.map(row => row.id), ids);
  assert.deepEqual(rows.map(row => row.status), ["COMPLETED", "FAILED", "COMPLETED"]);
  assert(rows.every(row => !row.waitingReason && row.visibility === "private"));
  const limited = rows[1];
  assert.equal(limited.failureReason, "model_limit");
  assert.equal(limited.answer, null);
  const retryAt = Date.parse(limited.rateLimitRetryAt);
  const after = await states();
  assert(after.every(t => !t.processAfter && !projectCapacityWaitAttempts(t)));
  assert.equal(after[1].errorMessage, "private_question_model_limit");
  assert(retryAt >= Date.parse(calls[1].replied) + retrySeconds * 1000);
  assert(retryAt <= Date.parse(after[1].completedAt) + retrySeconds * 1000);
  assert(Date.parse(calls[2].at) < retryAt);
  for (const i of [1, 2]) assert(Date.parse(calls[i].at) < Date.parse(waiting[i].processAfter));
  const visible = await readScreen();
  assert.match(visible[1], /^模型限流 · 上游建议 .+ 后重试$/);
  const time = statuses.nth(1).locator("time");
  assert.equal(await time.getAttribute("datetime"), limited.rateLimitRetryAt);
  const displayAt = Math.ceil(retryAt / 1000) * 1000;
  assert(await time.evaluate((el, at) => el.textContent === new Date(at).toLocaleString("zh-CN", { timeZoneName: "short" }), displayAt));
  console.log(backend, "after handoff", { visible, retryAt: limited.rateLimitRetryAt, calls });

  // Both original BullMQ timers and the provider's suggested instant pass before any manual request.
  await sleep(Math.max(0, displayAt + 1000 - Date.now()));
  check();
  assert.equal(calls.length, 3);
  assert.deepEqual(deliveries.filter(d => d.before !== "PENDING").map(d => d.task).sort(), ["B", "C"]);
  assert.deepEqual((await history()).reverse(), rows);
  const manualAt = now();
  ids.push(await submit(questions[1]));
  await until("explicit request", () => finished(4));
  assert.deepEqual(calls.map(c => c.task), ["A", "B", "C", "manual B"]);
  assert(Date.parse(calls[3].at) >= Date.parse(manualAt) && Date.parse(manualAt) > retryAt);
  const final = (await history()).reverse();
  assert.deepEqual(final.map(row => row.id), ids);
  assert.deepEqual(final[1], limited);
  assert.equal(final[3].status, "COMPLETED");
  assert.equal(final[3].question, limited.question);
  assert.deepEqual(await history("other"), []);
  const executions = native?.receipts ?? receipts;
  assert.equal(executions.length, 4);
  assert.equal(new Set(executions.map(row => row.actorUid ?? row.containerId)).size, 4);
  assert.equal(await db.task.count({ where: { privateReviewQuestion: true } }), 4);
  console.log(backend, "signed or inspected executions", JSON.stringify(executions));
  for (const [i, task] of (await states()).entries()) {
    assert.equal(task.status, final[i].status);
    assert.equal(task.headSha, headSha);
    assert.equal(isPinnedSubstratePrivateQuestion(task), !!native);
    assert.equal(savedRunnerRoute(task), native ? undefined : "docker");
    assert.equal(executions[i].taskId, task.id);
    if (native) {
      assert.equal(executions[i].signed, task.status.toLowerCase());
      assert.equal(executions[i].released, true);
    } else {
      assert.equal(execFileSync("docker", ["ps", "-aq", "--filter", "id=" + executions[i].containerId]).length, 0);
      executions[i].removed = true;
    }
    // The private watcher may notice settlement while the native Actor is still being removed.
    const logs = await store.getLogs(task.id);
    assert(task.privateReviewQuestion && !task.runnerExecution);
    const generic = JSON.stringify([task, logs, await store.getLogs(task.id, { operatorDetail: true })]);
    assert(![...questions, "synthetic-private-detail"].some(marker => generic.includes(marker)), "private content in task or logs");
    assert(logs.length <= (native ? 1 : 0) && logs.every(log => log.stream === "system" &&
      log.message === "Runner cancellation requested: task is " + task.status &&
      Date.parse(log.timestamp) >= Date.parse(task.completedAt)), "unexpected task log");
    executions[i].settlementWatch = logs.map(log => ({ at: log.timestamp, status: task.status, completedAt: task.completedAt }));
  }
  const cases = { unstaffed, held, retrySeconds, failure: limited.failureReason, model: calls.map(({ task, status }) => ({ task, status })),
    originalTimers: 2, automaticModelRetries: 0, manualModelRetries: 1, statuses: final.map(row => row.status) };
  const result = { source: process.env.GITHUB_SHA, backend, image, headSha, cases, executions, deliveries, calls,
    visible, retryAt: limited.rateLimitRetryAt, manualAt, submittedAt: initial.map(t => t.createdAt),
    synthetic: ["GitLab", "OAuth", "model", ...(native ? ["JWT issuer", "egress relay"] : [])] };
  await writeFile(process.env.RUNNER_TEMP + "/capacity/" + backend + ".json", JSON.stringify(result, null, 2));
  console.log(backend, "timer and manual request evidence", JSON.stringify(result));
} finally {
  hold.resolve();
  await browser.close();
  await Promise.all([queue.close(), peer.close()]);
  await native?.close();
  await app.close();
  await database.close();
  await rm(root, { recursive: true, force: true });
}
