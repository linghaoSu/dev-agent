// Isolated first calls. Both project deployments share a database, viewer and credential root.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { chromium } from "../../docker/playwright-runtime/node_modules/playwright-core/index.mjs";
import { loadConfig } from "../../apps/server/src/config.ts";
import { liveAuthProbeResult, runCredentialAuthProbe } from "../../apps/server/src/credential-verify.ts";
import { registerCredentialBindingRoutes } from "../../apps/server/src/http/credential-bindings.ts";
import { registerSettingsEffectiveRoutes } from "../../apps/server/src/http/settings-effective.ts";
import { registerRequestGuards } from "../../apps/server/src/http/request-guards.ts";
import { isReviewViewQuestionReaderPost, registerReviewViewQuestionRoutes } from "../../apps/server/src/modules/review-view/http/questions.ts";
import { composePrivateReviewQuestions } from "../../apps/server/src/modules/review-view/private-question-composition.ts";
import { createAgentRunner } from "../../apps/server/src/runner-backend.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { CODEX_LIVE_AUTH_REJECTED_EXIT, CODEX_LIVE_AUTH_UNCONFIRMED_EXIT } from "../../packages/runner/src/agents/codex.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";
import { enforceGitLabStub, enforceLaunchGate } from "../../tests/helpers/enforce-fixture.ts";
import { questionDiff } from "./admission.ts";
import { questionGitLab } from "./grants.ts";
import { nativeRecovery } from "./paired-native.mts";
import { prepareDockerPrivateQuestions } from "./questions.ts";

const [backend, image] = process.argv.slice(2);
assert(backend === "docker" || backend === "substrate");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert.match(process.env.TEST_DATABASE_URL!, /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:\d+\/ci_agent_test_questions_(docker|substrate)$/);
assert.match(process.env.REDIS_URL!, /^redis:\/\/127\.0\.0\.1:\d+$/);
const root = await mkdtemp("/tmp/account-");
const config = loadConfig({ RUNNER_BACKEND: "docker", RUNNER_IMAGE: "private-recovery:check",
  DEFAULT_AGENT: "codex", WORKSPACE_ROOT: root, CREDENTIALS_ROOT: root });
const first = await prepareDockerPrivateQuestions();
const second = await prepareDockerPrivateQuestions({ id: 8, pathWithNamespace: "sample/other" });
const projects = [first.project, second.project];
const { tasks: store, db } = first;
const user = { id: first.viewer.gitlabUserId, username: "viewer", scopes: ["read_api"],
  accessToken: "synthetic-viewer", accessTokenExpiresAt: "2099-01-01T00:00:00Z" };
const owner = { ownerGitlabUserId: user.id, ownerUsername: user.username };
const project = (id: string | number) => projects.find(p => p.id === Number(id))!;
const membership = { ...enforceGitLabStub(), getProject: async id => ({ id: +id, path_with_namespace: project(id).pathWithNamespace }) };
const gate = enforceLaunchGate(store, config, membership);
const userAuth = { enabled: true, authenticateUserId: async id => id === user.id ? user : undefined,
  authenticate: async () => user, projectAccessWithPath: async (_, id) => ({ level: 40, path: project(id).pathWithNamespace }),
  groupAccessLevel: async () => 40 };
const browser = await chromium.launch({ executablePath: process.env.WEBTTY_TEST_CHROMIUM, args: ["--disable-background-networking"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on("pageerror", error => console.error(error.message.slice(0, 160)));
page.on("response", reply => { if (reply.status() >= 400) console.log(new URL(reply.url()).pathname, reply.status()); });
const esbuild = createRequire(createRequire(import.meta.url).resolve("../../apps/web/node_modules/vite/package.json"))("esbuild");
const bundle = await esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
  define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
  stdin: { loader: "tsx", resolveDir: path.resolve("apps/web"), contents: `
    import { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { MemoryRouter } from "react-router-dom";
    import { ProjectReviewReadiness } from "./src/views/profile/ProjectReviewReadiness.tsx";
    import { PrivateReviewQuestions } from "./src/views/review/PrivateReviewQuestions.tsx";
    function Check() {
      const [current, choose] = useState();
      const [items, setItems] = useState([]);
      if (location.search) return <PrivateReviewQuestions open viewer="viewer" {...window.view}
        files={new Map()} items={items} onRestore={setItems} onSent={() => setItems([])} />;
      return <MemoryRouter>
        {${JSON.stringify(projects)}.map(p => <button key={p.id} onClick={() => choose({...p, key: performance.now()})}>{p.id}</button>)}
        {current && <ProjectReviewReadiness key={current.key} projectId={current.id} overview
          connection={{...current, status: "configured", missing: [], webUrl: "https://example.test/project"}} />}
      </MemoryRouter>;
    }
    createRoot(document.querySelector("main")).render(<Check />);
  ` } });
const cases = [], executions = [];
const record = (row: object) => { cases.push(row); console.log(backend, JSON.stringify(row)); };

async function deployment(database: typeof first, label: string) {
  const { viewer, selection, project } = database;
  const id = project.id, credentialId = "account-" + id;
  const { headSha, baseSha, startSha } = selection.position;
  const revision = { headSha, baseSha, startSha, viewTaskId: selection.viewTaskId };
  const app = Fastify();
  const queue = createTaskQueue(process.env.REDIS_URL!, { name: "first-" + randomUUID() });
  const native = backend === "substrate" ? await nativeRecovery(app, db, image!, id) : undefined;
  await store.updateReviewView(viewer.viewId, { diff: questionDiff(database) });
  await store.updateTask(selection.viewTaskId, { status: "COMPLETED",
    payload: native ? { runnerSubstrateReview: true } : { runnerRoute: "docker" } });
  const reader = questionGitLab(database);
  const gitlab = { projectAccess: async () => 30, asUser: () => ({ ...reader,
    getMergeRequest: async () => ({ ...await reader.getMergeRequest(), source_project_id: id }) }) };
  registerRequestGuards(app, { config, userAuth, isReaderPost: isReviewViewQuestionReaderPost });
  registerSettingsEffectiveRoutes(app, { store, config, userAuth, resolveScopeCredential: gate.resolveScopeCredential });
  registerCredentialBindingRoutes(app, { store, config, userAuth, resolveTargetCredential: gate.resolveTargetCredential });
  app.get("/api/gitlab/connect-config", async () => ({ reviewTrigger: "assign", botUsername: "fixture" }));
  app.get("/", async (_, reply) => reply.type("text/html").send(
    '<!doctype html><meta charset="utf-8"><main class="rv-workspace"></main><script>window.view=' +
    JSON.stringify({ viewId: viewer.viewId, revision }) + ';addEventListener("pageshow",()=>import("/fixture.js"))</script>'));
  app.get("/fixture.js", async (_, reply) => reply.type("text/javascript").send(bundle.outputFiles[0].text));

  let token = "", status = 0, calls = 0, taskId = "", container = "", error: unknown;
  let retryAfter: string | undefined;
  const upstream: typeof fetch = async (url, init) => {
    try {
      calls++;
      assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses");
      assert(new Headers(init?.headers).get("authorization") === "Bearer " + token);
      assert.equal(new Headers(init?.headers).get("chatgpt-account-id"), "synthetic-" + id);
      const { model } = JSON.parse(String(init?.body));
      if (!native) {
        const live = await database.readInterruptedExecution(taskId);
        assert(live && live.backend === "docker" && live.imageId === image && live.taskId === taskId);
        container = live.containerId;
        assert.equal(execFileSync("docker", ["inspect", "--format", "{{.State.Running}} {{.HostConfig.NetworkMode}}", container]).toString().trim(), "true none");
      }
      if (status === 200) return new Response(responseStream("Confirmed.", model), { headers: { "content-type": "text/event-stream" } });
      if (status === 429) {
        retryAfter = database === first ? new Date(Date.now() + 3000).toUTCString() : undefined;
        return new Response("synthetic-private-detail", { status, headers: retryAfter ? { "Retry-After": retryAfter } : {} });
      }
      return Response.json({ error: { message: status === 401 ? "synthetic-expired-login" :
        "You do not have access to this model. synthetic-private-detail" } }, { status });
    } catch (e) { error = e; throw e; }
  };
  const composition = await composePrivateReviewQuestions({ db, userAuth, gitlab,
    docker: { config, store, credentialGitLab: membership, modelUpstream: { fetch: upstream, redactionSecrets: [] } },
    substrate: native && { project, issuer: native.issuer, execute: native.execute } });
  composition.register?.(app, native?.keySource);
  registerReviewViewQuestionRoutes(app, { views: store, gitlab, tasks: queue, questions: composition.questions,
    docker: composition.docker, native: composition.native, expiresAt: () => new Date(Date.now() + 600_000) });
  const worker = createWorkerForQueue({ config, store, runner: createAgentRunner("docker"), queue, privateQuestions: composition.worker });
  let delivered = Promise.withResolvers<void>();
  queue.start(async key => {
    taskId = key;
    try { await worker.processTask(key); delivered.resolve(); }
    catch (e) { delivered.reject(e); throw e; }
  });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const url = "/api/review-views/" + viewer.viewId + "/questions";
  const authFile = root + "/" + credentialId + "/auth.json";
  const authorize = async () => {
    token = "synthetic-access-" + randomUUID();
    await writeFile(authFile, JSON.stringify({ last_refresh: new Date().toISOString(),
      tokens: { access_token: token, refresh_token: "synthetic-refresh", account_id: "synthetic-" + id } }), { mode: 0o600 });
  };
  const probe = async (exit = 0) => {
    const verdict = await runCredentialAuthProbe((await store.getCredential(credentialId))!, { store,
      fingerprint: async () => createHash("sha256").update(await readFile(authFile)).digest("hex"),
      probeNative: async () => liveAuthProbeResult(exit, ""), probeCopilot: async () => assert.fail() });
    assert(verdict.persisted);
    assert.equal(verdict.verified.ok, exit === 0);
  };
  const bindingId = "binding-" + id;
  return { id, label, credentialId, origin, authorize, probe,
    async bind() {
      await store.createCredential({ id: credentialId, agent: "codex", method: "oauth", label, ...owner, storageDir: credentialId });
      await store.createCredentialBinding({ id: bindingId, credentialId, runnerAgent: "codex",
        targetKind: "project", targetRef: String(id), boundByUserId: user.id });
      await mkdir(path.dirname(authFile), { mode: 0o700 });
      await authorize();
      await probe();
    },
    async call(expected: number) {
      const question = "First question " + id + "-" + expected;
      const before = calls;
      status = expected;
      const reply = await app.inject({ method: "POST", url, headers: { origin, host: new URL(origin).host },
        payload: { ...revision, scope: "review", visibility: "private", question, requestId: randomUUID() } });
      if (expected === 422) {
        assert.equal(reply.statusCode, 422);
        assert.equal(calls, before);
        return;
      }
      assert.equal(reply.statusCode, 202);
      await delivered.promise;
      delivered = Promise.withResolvers<void>();
      if (error) throw error;
      native?.check();
      assert.equal(calls, before + 1);
      const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
      const actual = task.payloadJson.providerResolved;
      assert.equal(task.projectId, id);
      assert.equal(actual.credentialId, credentialId);
      assert.equal(actual.credentialBindingId, bindingId);
      assert.equal(actual.credentialOwnerGitlabUserId, user.id);
      assert.equal(actual.nativeMethod, "oauth");
      assert.equal(task.status, expected === 200 ? "COMPLETED" : "FAILED");
      if (native) {
        const receipt = native.receipts.at(-1)!;
        assert.equal(receipt.taskId, taskId);
        assert.equal(receipt.signed, task.status.toLowerCase());
        assert(receipt.released && receipt.accepted === 204);
        executions.push({ project: id, status, ...receipt });
      } else {
        assert(container && !execFileSync("docker", ["ps", "-aq", "--filter", "id=" + container]).length);
        executions.push({ project: id, status, taskId, container, removed: true });
      }
      const history = await app.inject({ method: "GET", url });
      assert(!history.body.includes("synthetic-"));
      const row = history.json().questions.find(q => q.id === reply.json().id);
      assert.equal(row.question, question);
      assert(!row.replyToQuestionId && row.status === task.status);
      const tab = await browser.newPage();
      await tab.goto(origin + "?question");
      const turn = tab.locator(".rv-discussion").filter({ hasText: question });
      await turn.waitFor({ timeout: 8000 });
      let hint = (await turn.innerText()).split("\n").find(line => /模型|授权|Confirmed/.test(line));
      if (expected === 429) {
        assert.equal(row.failureReason, "model_limit");
        assert.equal(task.processAfter, null);
        const statusText = turn.locator(".rv-question-status");
        hint = await statusText.innerText();
        if (database === first) {
          assert(retryAfter);
          assert.equal(row.rateLimitRetryAt, new Date(retryAfter).toISOString());
          const time = statusText.locator("time");
          assert.equal(await time.getAttribute("datetime"), row.rateLimitRetryAt);
          const display = await time.evaluate((_, at) => new Date(at).toLocaleString("zh-CN", { timeZoneName: "short" }), retryAfter);
          assert.equal(hint, "模型限流 · 上游建议 " + display + " 后重试");
          await delay(Math.max(0, Date.parse(retryAfter) + 1000 - Date.now()));
          assert.equal(calls, before + 1);
          Object.assign(executions.at(-1), { retryAfter, hint, checkedAt: new Date().toISOString() });
          hint = hint.replace(display, "<time>");
        } else {
          assert.equal(row.rateLimitRetryAt, undefined);
          assert.equal(hint, "模型请求已限流，请稍后重试");
        }
      } else assert.equal(row.rateLimitRetryAt, undefined);
      await tab.close();
      assert(hint);
      if (expected === 401) {
        assert.equal(row.failureReason, "model_auth");
        assert.equal(row.loginLabel, label);
        assert(hint.includes(label) && hint.includes("重新登录"));
      } else {
        assert(!row.loginLabel && !hint.includes("登录"));
        if (expected === 403) {
          assert.equal(row.failureReason, "model_access");
          assert(hint.includes("无权使用该模型"));
        }
      }
      record({ id, label, bindingId: actual.credentialBindingId, account: actual.credentialId, model: actual.model,
        status, reason: row.failureReason, hint, upstreamCalls: calls - before });
    },
    async close() { await queue.close(); await native?.close(); await app.close(); },
  };
}

const amber = await deployment(first, "Amber");
const blue = await deployment(second, "Blue");
const pair = [amber, blue];
async function inspect(account: typeof amber, state: string) {
  const { id, label, credentialId } = account;
  const pending = page.waitForResponse(r => r.url().endsWith("/projects/" + id + "/settings/effective"));
  await page.getByRole("button", { name: String(id), exact: true }).click();
  const response = await pending;
  assert.equal(response.status(), 200);
  const setting = (await response.json()).settings.find(s => s.key === "credential.binding");
  const selected = setting.value;
  const denied = state === "missing" || state === "disabled";
  assert.equal(selected.agent, "codex");
  if (denied) {
    assert.equal(selected.status, "none");
    await account.call(422);
  } else {
    assert.equal(selected.credentialId, credentialId);
    assert.equal(selected.method, "oauth");
    assert.equal(setting.source.layer, "project");
  }
  const panel = page.locator(".project-review-readiness");
  const row = panel.locator(".project-readiness-items > div").filter({ hasText: "Codex 凭证" });
  await row.getByText(denied ? /凭证/ : label, { exact: false }).first().waitFor({ timeout: 8000 });
  await panel.getByRole("status").waitFor({ state: "hidden" });
  const text = (await row.textContent())!;
  assert(!text.includes(account === amber ? blue.label : amber.label));
  if (state === "missing") assert(text.includes("未找到可用凭证"));
  if (state === "disabled") assert(text.includes("已禁用") && text.includes("改绑"));
  if (state === "unconfirmed") assert(text.includes("重新验证"));
  if (state === "rejected") assert(text.includes("重新登录") && text.includes(label));
  if (state === "ready") assert(text.includes("上次验证通过") && !text.includes("登录"));
  else assert.equal(await row.locator("a").getAttribute("href"), "/profile/" + id + "/settings#credentials");
  if (state !== "rejected") assert(!text.includes("重新登录"));
  record({ id, state, layer: setting.source.layer, method: selected.method, reason: selected.reason, text });
}

try {
  await page.goto(amber.origin);
  await store.createCredential({ id: "additional", agent: "claude", label: "Other assistant", method: "apikey", ...owner });
  await store.updateCredential("additional", { verifiedOk: true, verificationCode: "ok" });
  await store.createCredentialBinding({ credentialId: "additional", runnerAgent: "claude",
    targetKind: "group", targetRef: "sample", boundByUserId: user.id });
  const snapshot = async (id: string) => [await store.getCredential(id), await store.listCredentialBindingsByCredential(id)];
  const assistant = await snapshot("additional");
  for (const account of pair) {
    await inspect(account, "missing");
    await account.bind();
    await store.updateCredential(account.credentialId, { disabledReason: "manual" });
    await inspect(account, "disabled");
    await store.updateCredential(account.credentialId, { disabledReason: null });
    await account.probe(CODEX_LIVE_AUTH_UNCONFIRMED_EXIT);
    await inspect(account, "unconfirmed");
    await account.probe();
  }
  assert.equal(await db.task.count({ where: { privateReviewQuestion: true } }), 0);
  for (const [affected, unaffected] of [[amber, blue], [blue, amber]]) {
    const untouched = await snapshot(unaffected.credentialId);
    const bindings = await store.listCredentialBindingsByCredential(affected.credentialId);
    await inspect(affected, "ready");
    await affected.call(401);
    await affected.probe(CODEX_LIVE_AUTH_REJECTED_EXIT);
    await inspect(affected, "rejected");
    await inspect(unaffected, "ready");
    await unaffected.call(200);
    await affected.authorize();
    await affected.probe();
    await inspect(affected, "ready");
    assert.deepEqual(await snapshot(unaffected.credentialId), untouched);
    assert.deepEqual(await store.listCredentialBindingsByCredential(affected.credentialId), bindings);
    assert.deepEqual(await snapshot("additional"), assistant);
  }
  for (const account of pair) {
    await account.call(403);
    await inspect(account, "ready");
    await account.call(429);
    await inspect(account, "ready");
    const selected = await gate.resolveScopeCredential!("claude", { targetKind: "project", targetRef: String(account.id) },
      project(account.id).pathWithNamespace);
    assert(selected.ok && selected.credentialId === "additional" && selected.source === "group" && selected.method === "apikey");
  }
  assert.equal(await db.task.count({ where: { privateReviewQuestion: true } }), 8);
  assert.equal(new Set(executions.map(x => x.actorUid ?? x.container)).size, 8);
  console.log(backend, "Independent first calls and unchanged bindings", executions);
  await writeFile(process.env.RUNNER_TEMP + "/capacity/" + backend + ".json", JSON.stringify({
    source: process.env.GITHUB_SHA, backend, image, cases, executions, unchangedOtherAgent: true,
    synthetic: ["GitLab", "OAuth", "probe exit", "model", ...(backend === "substrate" ? ["JWT issuer", "egress relay"] : [])],
  }, null, 2));
} finally {
  await browser.close();
  for (const account of pair) await account.close();
  await first.close();
  await second.close();
  await rm(root, { recursive: true, force: true });
}
