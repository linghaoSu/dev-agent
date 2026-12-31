// Hosted-only integration. Real Fastify, native Actor or local CLI, and browser.
// GitLab, the model and task data stay synthetic. Only native mode uses the real control plane.
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { request } from "node:http";
import { isIPv4 } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { chromium } from "../docker/playwright-runtime/node_modules/playwright-core/index.mjs";
import { responseStream } from "../tests/helpers/codex-responses-fixture.mjs";
import { createEnforceServerApp } from "../tests/helpers/enforce-app.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { resolvePromptLanguage } from "../apps/server/src/prompt-language.ts";
import { GitLabReporter } from "../apps/server/src/reporter.ts";
import { scheduleRunningStatusNoteUpdate } from "../apps/server/src/status-note.ts";
import { LocalPlannotatorProxy } from "../apps/server/src/local-plannotator.ts";
import { createPlanQuestion } from "../apps/server/src/modules/review-view/plan-question.ts";
import { plannotatorChannel } from "../apps/server/src/runtime/substrate/plannotator-channel.ts";

const [, , dir, ip, executablePath, transport] = process.argv;
const local = transport === "local";
assert.ok(dir && ip && isIPv4(ip) && executablePath);
const native = transport === "native";
let phase = "setup";
const mark = (next: string) => { phase = next; console.log("plan proxy step", next); };
setTimeout(() => {
  console.error("Plan proxy deadline exceeded", phase, process.getActiveResourcesInfo());
  process.exit(1);
}, native ? 480_000 : 100_000).unref();

// An ordinary HTTP hostname also covers browsers that omit Fetch Metadata outside secure contexts.
const origin = "http://ci-agent.test:30742";
const project = { id: 123, pathWithNamespace: "fixture/desk" };
const artifactId = randomUUID();
const prefix = "/web/plannotator/" + artifactId;
const source = dir + "/source.md";
const selections = ["先在灰度分区核对新旧字段。", "观察期内保留原字段，必要时切回。"];
const comments = ["请补充灰度验收指标。", "哪些情况需要回滚？"];
const excerpt = "每批回填 500 条，成功后保存游标。";
const codeSample = "const batchSize = 500;";
const markdown = [
  "# 历史订单回填计划", "## 灰度验证", selections[0], "## 分批回填", excerpt,
  ["```typescript", codeSample, "```"].join("\n"),
  "按订单 ID 升序处理。数据写入与游标更新在同一事务中提交。", "## 观察与回退", selections[1],
].join("\n\n") + "\n";
const planHash = createHash("sha256").update(markdown).digest("hex");
await writeFile(source, markdown);
if (local) await chmod(source, 0o444);
const store = new InMemoryStore();
await store.updateSystemSettings({ promptLanguage: "en" });
await store.updateGroupSettings("fixture", { promptLanguage: "zh-CN" });
if (!native && !local) await store.updateProjectSettings(project.id, { promptLanguage: "none" });
const language = await resolvePromptLanguage(store, project);
assert.equal(language.source.layer, native || local ? "group" : "project");
const task = await store.createTask({
  trigger: "ISSUE_ASSIGNED_PLAN", project, issue: { iid: 7, title: "Synthetic plan", state: "opened" },
  agent: "codex", payload: { object_kind: "issue" }, statusNoteId: "synthetic",
});
assert.ok(await store.claimProcessTask({ taskId: task.id, runOwner: "fixture", workerPhase: "PREPARING",
  now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(),
  substrateReview: !local, promptLanguage: language.value }));
await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
const publicSourceUrl = origin + "/web/plans/" + artifactId + "/source.md?token=fixture";
await store.createIssuePlanArtifact({ id: artifactId, projectId: project.id, issueIid: 7, taskId: task.id,
  sourcePath: source, sourceTokenHash: "synthetic", publicSourceUrl, plannotatorUrl: publicSourceUrl,
  plannotatorJson: { fallback: true }, planHash });
const owner = { id: 42, username: "operator", scopes: ["api", "write_repository"],
  accessToken: "synthetic", accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString() };
let level = 20;
let online = false;
const enqueued: string[] = [];
let notes = 0;
const updates: string[] = [];
const statusReporter = new GitLabReporter({
  async createIssueNote() { assert.fail("Expected the original Issue status note"); },
  async createMergeRequestNote() { assert.fail("Unexpected MR note"); },
  async updateIssueNote({ noteId, body }) {
    assert.equal(noteId, "synthetic");
    updates.push(body);
  },
}, origin);
const turns: { prompt: string; history: readonly { prompt: string; answer: string }[] }[] = [];
const inputs: Record<string, number>[] = [];
const question = "为什么分批？";
const followUp = "中断后从哪里继续？";
const retry = "怎样重试？";
const answers = [
  "每批只处理 500 条，可以缩短单次事务的时间。失败后最多重跑一批。",
  "从上次保存的游标之后继续。数据和游标一起提交，所以中断时未提交的那一批会重新执行。",
  "用原命令重新启动回填。",
  "每次最多重跑 500 条，已提交的批次会跳过。",
];
const pending = Promise.withResolvers<AbortSignal>();
// Use a project credential held by a different user than the person asking.
const holder = 17;
const { id: credentialId } = await store.createCredential({
  agent: "codex", method: "oauth", label: "fixture", ownerGitlabUserId: holder, ownerUsername: "maintainer",
});
await store.createCredentialBinding({ credentialId, targetKind: "project", targetRef: String(project.id),
  runnerAgent: "codex", boundByUserId: holder });
const noRepositoryRead = async () => { throw new Error("Unexpected repository read"); };
const planQuestion = createPlanQuestion({
  store, config: { credentialsRoot: dir },
  credentialGitLab: {
    getUser: async id => id === holder ? { state: "active" } : undefined,
    getProjectMemberAll: async (target, id) => String(target) === String(project.id) && id === holder ? { access_level: 40 } : undefined,
    getGroupMemberAll: async () => undefined,
  },
  userAuth: { authenticateUserId: async () => owner },
  projectAccess: async (user, id) => {
    assert.equal(user.id, owner.id);
    assert.equal(id, project.id);
    return level;
  },
  gitlabForUser: () => ({
    getProject: async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace }),
    getMergeRequest: noRepositoryRead, listMergeRequestDiffVersions: noRepositoryRead, getMergeRequestDiffVersion: noRepositoryRead,
  }),
  getAuthorization: async () => ({ bearer: "synthetic-oauth-key", accountId: "synthetic-account" }),
  modelUpstream: {
    redactionSecrets: [],
    async fetch(url, init) {
      assert.equal(url, "https://chatgpt.com/backend-api/codex/responses");
      assert.ok(init?.signal);
      const body = JSON.parse(String(init.body));
      assert.equal(body.stream, true);
      const count = (pattern: RegExp) => String(init.body).match(pattern)?.length ?? 0;
      inputs.push({ contracts: count(/Final output language contract:/g), zh: count(/使用简体中文/g),
        other: count(/in its language|human-facing JSON text in English/g),
        environment: count(/project-run|playwright|browser/gi), tools: body.tools.length });
      const { plan, question: prompt, history } = JSON.parse(body.input[0].content[0].text);
      assert.equal(plan, markdown);
      const turn = turns.push({ prompt, history });
      if (turn === 3) {
        pending.resolve(init.signal);
        await once(init.signal, "abort");
        throw init.signal.reason;
      }
      if (turn === 4) throw new Error("private model failure");
      const answer = answers[turn <= 2 ? turn - 1 : turn - 3];
      return new Response(responseStream(answer, body.model, "plan_" + turn), { headers: { "content-type": "text/event-stream" } });
    },
  },
});

async function verifyUsage(expected: number) {
  const events = await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z", { credentialId });
  assert.equal(events.length, expected);
  for (const event of events) {
    assert.equal(event.phase, "plan_question");
    assert.equal(event.credentialId, credentialId);
    assert.equal(event.usageActorGitlabUserId, owner.id);
    assert.equal(event.taskId, task.id);
    assert.equal(event.projectId, project.id);
    assert.deepEqual([event.inputTokens, event.outputTokens, event.totalTokens], [10, 5, 15]);
  }
  return events.reduce((sum, event) => sum + event.totalTokens, 0);
}

async function loopbackFixture() {
  const key = await readFile(dir + "/key");
  const cert = await readFile(dir + "/cert");
  const actorUid = (await readFile(dir + "/uid", "utf8")).trim();
  const target = "test-space/test-editor";
  const requests = new Set<string>();
  const router = createServer({ key, cert, ca: cert, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    if (req.method !== "POST" || req.headers["ate-target-actor"] !== target ||
        !/^\/ci-agent\/plannotator\/(open|request|stop)$/.test(req.url ?? "") || req.headers.cookie) {
      res.writeHead(404).end();
      return;
    }
    const upstream = request({ host: ip, port: 80, method: "POST", path: req.url, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    requests.add(req.url!);
    req.pipe(upstream);
  });
  await once(router.listen(0, "127.0.0.1"), "listening");
  const address = router.address();
  assert.ok(address && typeof address !== "string");
  const channel = plannotatorChannel({ origin: "https://127.0.0.1:" + address.port, tls: { key, cert, ca: cert } },
    { atespace: "test-space", actorName: "test-editor", actorUid, artifactId, planHash });
  let active = false;
  const handle = { actorUid, request: channel.request, async stop() { active = false; await channel.stop(); } };
  const matches = scope => scope.gitlabUserId === owner.id && scope.artifactId === artifactId &&
    scope.projectId === project.id && scope.planHash === planHash;
  const actors = {
    project,
    async ensure(scope) {
      if (!online || !matches(scope) || scope.markdown !== markdown) throw new Error("Actor unavailable");
      await channel.open(scope.markdown, AbortSignal.timeout(20_000));
      active = true;
      return handle;
    },
    async get(scope) { return active && matches(scope) ? handle : undefined; },
    async close() { channel.close(); },
  };
  return {
    actors, requests,
    async finish() {
      channel.close();
      const closing = once(router, "close");
      router.close();
      router.closeAllConnections();
      await closing;
    },
  };
}
const fixture = local ? undefined : native
  ? await (await import("../fixtures/substrate-plannotator/native.mts")).nativeFixture(project)
  : await loopbackFixture();
const scope = { gitlabUserId: owner.id, artifactId, projectId: project.id, planHash };
const localProxy = new class extends LocalPlannotatorProxy {
  override async startAnnotation(input) {
    if (!online) throw new Error("Local editor unavailable");
    return super.startAnnotation(input);
  }
}();
const app = await createEnforceServerApp({
  config: { port: 30742, publicBaseUrl: origin, gitlabUrl: "https://gitlab.invalid", gitlabToken: "synthetic",
    botUsername: "operator-bot", agentGitUserName: "bot", agentGitUserEmail: "bot@example.invalid", ignoredUsers: [],
    plannotatorExecutable: dir + "/local-cli", mrAutoFixEnabled: true, defaultAgent: "codex", workspaceRoot: dir, runnerImage: "unused", defaultBranch: "main" },
  store, queue: { async enqueue(id) { enqueued.push(id); }, async enqueueReportRetry() {}, start() {}, async close() {} },
  userAuth: { enabled: true, async authenticate() { return owner; }, async authenticateUserId() { return owner; },
    async hasProjectAccess(user, id, required) { return user.id === owner.id && id === project.id && required <= level; } },
  runner: {}, gitlabClient: { async createIssueNote() { notes++; return { id: 7 }; } },
  planQuestion,
  statusReporter,
  plannotatorProxy: local ? localProxy : undefined,
  planActors: fixture?.actors,
});

// Collect the tiny success receipt on the server. A large embedded editor
// can evict Chromium's inspector responses, independently of page delivery.
let feedbackReceipt: unknown;
let externalAnnotationRequests = 0;
app.addHook("onRequest", async request => {
  if (request.method === "GET" && request.url === prefix + "/api/external-annotations") externalAnnotationRequests++;
});
app.addHook("onSend", async (request, reply, payload) => {
  if (!local && request.method === "POST" && new URL(request.url, origin).pathname === prefix + "/api/feedback" && reply.statusCode === 200) {
    feedbackReceipt = JSON.parse(String(payload));
  }
  return payload;
});

mark("browser");
const browser = await chromium.launch({ executablePath, args: ["--disable-background-networking", "--no-proxy-server", "--host-resolver-rules=MAP ci-agent.test 127.0.0.1"] });
try {
  await app.listen({ host: "127.0.0.1", port: 30742 });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  context.setDefaultTimeout(20_000);
  const page = await context.newPage();
  const redirects: string[] = [];
  const assets: number[] = [];
  page.on("pageerror", e => console.log("editor error", e.name, e.message.slice(0, 150)));
  page.on("response", response => {
    const url = new URL(response.url());
    if (url.origin === origin && url.pathname.startsWith(prefix)) {
      if (url.pathname === prefix + "/" && response.status() === 302) redirects.push(response.headers().location);
      if (url.pathname.startsWith(prefix + "/assets/")) assets.push(response.status());
      console.log(response.request().method(), url.pathname.slice(prefix.length), response.status());
    }
  });
  const announcementMedia = new Set([
    "https://plannotator.ai/assets/tui-herdr-full-poster.jpg",
    "https://plannotator.ai/assets/tui-herdr-full-demo.mp4",
    "https://plannotator.ai/assets/tui-herdr-full-demo.webm",
  ]);
  const escaped = new Set<string>();
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    // Promotional media is outside the plan transport; keep this scenario offline.
    if (route.request().method() === "GET" && announcementMedia.has(url.href)) return route.abort();
    if (url.origin !== origin || url.pathname.startsWith("/api/") || url.pathname.startsWith("/assets/")) {
      escaped.add(url.origin + url.pathname);
      return route.abort();
    }
    return route.continue();
  });
  const pendingReviewUrls = async () => {
    const response = await app.inject({ url: "/api/approvals" });
    assert.equal(response.statusCode, 200);
    return response.json<{ approvals: { links: { plannotatorUrl: string } }[] }>().approvals.map(item => item.links.plannotatorUrl);
  };
  const [root] = await pendingReviewUrls();
  assert.equal(root, origin + prefix + "/");
  if (!native) {
    mark("pending archive");
    const archive = await page.goto(root);
    assert.equal(archive.status(), local ? 200 : 503);
    await page.getByRole("heading", { name: "CI Agent Plan Archive" }).waitFor();
    assert.equal(await page.locator('a[href="' + root + '"]').count(), 0);
    if (fixture && "requests" in fixture) assert.equal(fixture.requests.size, 0);
  }
  mark("read plan");
  online = true;
  const api = path => page.waitForResponse(r => new URL(r.url()).pathname === prefix + "/api/" + path);
  if (native) context.setDefaultTimeout(290_000);
  const [read, html] = await Promise.all([api("plan"), page.goto(root)]);
  context.setDefaultTimeout(20_000);
  assert.equal(html.status(), 200);
  if (native) {
    assert.ok(redirects.length >= 3 && redirects.length <= 5);
    const id = new URL(redirects[0], origin).searchParams.get("ci_plan_wait")?.split(".")[0];
    assert.match(id ?? "", /^[a-f0-9-]{36}$/);
    redirects.forEach((path, i) => assert.equal(path, prefix + "/?ci_plan_wait=" + id + "." + (i + 1)));
    assert.equal(page.url(), root);
    console.log("Cold root resumed", redirects.length, "times on one opening");
  }
  // Navigation timing counts the decoded page bytes for both embedded and packed builds.
  const bytes = await page.evaluate(() => performance.getEntriesByType("navigation")[0].decodedBodySize);
  assert.equal(bytes, Number(html.headers()["content-length"]));
  assert.ok(bytes > 0 && bytes < 32 * 1024 * 1024);
  assert.equal(read.status(), 200);
  if (fixture) {
    const actor = await fixture.actors.get(scope);
    assert.ok(actor);
    assert.equal(read.request().headers()["x-ci-agent-plan-actor"], actor.actorUid);
  }
  assert.equal((await read.json()).plan.trim(), markdown.trim());
  if (!local) assert.equal(await page.evaluate(async () => (await fetch("/api/file")).status), 404);

  // Reporter can see and annotate. The pinned editor otherwise treats HTTP
  // denial as approval. Wait for the button to become interactive again.
  await page.getByText(selections[0], { exact: true }).first().waitFor();
  const approve = page.getByRole("button", { name: "Approve", exact: true }).first();
  mark("appearance choice");
  await page.getByRole("dialog").getByRole("button", { name: "Continue", exact: true }).click();
  await page.locator("[data-terminal-tools-announcement-dialog]").getByRole("button", { name: "Got it", exact: true }).click();
  mark("highlight the plan's TypeScript example");
  const code = page.locator("pre > code.pn-code.language-typescript").first();
  await code.scrollIntoViewIfNeeded();
  await code.locator('span[style*="color"]').first().waitFor();
  assert.equal((await code.textContent())?.trim(), codeSample);
  assert.ok(assets.length && assets.every(status => status === 200));
  if (!local) {
    mark("deny approval");
    await approve.click({ trial: true });
    const [rejected] = await Promise.all([api("approve"), approve.click()]);
    assert.equal(rejected.status(), 404);
    await approve.click({ trial: true });
    assert.equal(await page.getByText("Approved", { exact: true }).count(), 0);
    console.log("Reporter denied, approval remains available");
    assert.equal(enqueued.length, 0);
    assert.equal((await store.getIssuePlanArtifact(artifactId))?.approvalStatus, "PENDING");
  }

  mark("open as developer");
  level = 30;
  // The pinned editor shows a separate promotional dialog on the second visit.
  await context.addCookies([{ name: "plannotator-announce-inbox-seen", value: "1", url: origin }]);
  // Both tabs share Chromium's HTTP/1.1 connection pool. Wait for the actual
  // CLI leases before probing it. The native Actor has no persistent stream.
  const lease = prefix + "/api/annotate/client-lease";
  const streams = new Map<object, string>();
  context.on("response", response => {
    if (response.ok() && response.headers()["content-type"]?.startsWith("text/event-stream")) {
      streams.set(response.request(), new URL(response.url()).pathname);
    }
  });
  context.on("requestfinished", request => streams.delete(request));
  context.on("requestfailed", request => streams.delete(request));
  const waitForLease = (tab: typeof page) => local && tab.waitForResponse(r => r.ok() && new URL(r.url()).pathname === lease);
  const [capabilities] = await Promise.all([api("ai/capabilities"), waitForLease(page), page.reload()]);
  assert.equal((await capabilities.json()).available, true);

  mark("two same-origin editors");
  const second = await context.newPage();
  await Promise.all([waitForLease(second), second.goto(root)]);
  await second.getByText(selections[0], { exact: true }).first().waitFor();
  await second.getByRole("button", { name: "问一问", exact: true }).first().click();
  const draft = second.getByPlaceholder(/针对计划/);
  await draft.fill(question);
  assert.equal(await draft.inputValue(), question);
  assert.equal(await page.evaluate(async () => {
    const result = await fetch("/api/ai/capabilities?planChat=1", { cache: "no-store", signal: AbortSignal.timeout(5_000) });
    return result.ok && (await result.json()).available;
  }), true);
  assert.deepEqual([...streams.values()], local ? [lease, lease] : []);
  assert.equal(turns.length, 0);
  await verifyUsage(0);
  await second.close();

  const popover = page.locator("[data-comment-popover]");
  async function select(text: string) {
    const block = page.getByText(text, { exact: true }).first();
    await block.scrollIntoViewIfNeeded();
    const box = await block.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const { x, y, width, height } = range.getBoundingClientRect();
      return { x, y: y + height / 2, width };
    });
    await page.mouse.move(box.x + 1, box.y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 1, box.y, { steps: 12 });
    await page.mouse.up();
    await page.locator('button[title="Comment"]:visible').first().click();
    return popover.locator("textarea");
  }
  const saved = page.waitForResponse(r => new URL(r.url()).pathname === prefix + "/api/draft" &&
    r.request().method() === "POST" && r.request().postDataJSON().annotations.length === 2);
  for (const [index, text] of selections.entries()) {
    mark("comment " + index);
    const editor = await select(text);
    await editor.fill(comments[index]);
    await editor.press("Control+Enter");
    await editor.waitFor({ state: "hidden" });
  }
  assert.ok((await saved).ok());

  mark("ask about selection");
  const composer = await select(excerpt);
  await composer.fill(question);
  const screenshot = `${process.env.RUNNER_TEMP}/plan-ask-${local ? "docker" : native ? "native" : "substrate"}`;
  await popover.screenshot({ path: screenshot + "-selection.png", animations: "disabled" });
  const [session] = await Promise.all([api("ai/session"), popover.getByRole("button", { name: /问一问|Ask AI/i }).click()]);
  const chat = page.locator("[data-ai-message]");
  await chat.getByText(answers[0], { exact: true }).waitFor();
  assert.ok(turns[0].prompt.includes(excerpt) && turns[0].prompt.includes(question));
  assert.deepEqual(turns[0].history, []);
  await verifyUsage(1);
  const ask = async (text: string) => {
    const input = page.getByPlaceholder(/Ask about|针对计划/);
    await input.fill(text);
    await input.press("Control+Enter");
  };
  mark("ask a follow-up");
  await store.updateProjectSettings(project.id, { promptLanguage: "en" });
  await ask(followUp);
  await chat.getByText(answers[1], { exact: true }).waitFor();
  assert.ok(turns[1].prompt.includes(followUp));
  assert.deepEqual(turns[1].history, [{ prompt: turns[0].prompt, answer: answers[0] }]);
  await verifyUsage(2);
  console.log("Plan model inputs", transport ?? "loopback", language, inputs);
  const expected = { contracts: Number(local || native), zh: Number(local || native), other: 0, environment: 0, tools: 0 };
  assert.deepEqual(inputs, [expected, expected]);
  await page.screenshot({ path: screenshot + ".png", animations: "disabled" });
  await page.locator('aside[data-annotation-panel="true"]').filter({ has: page.getByPlaceholder(/针对计划/) })
    .screenshot({ path: screenshot + "-chat.png", animations: "disabled" });

  mark("cancel, fail and retry");
  await ask(retry);
  const signal = await pending.promise;
  await Promise.all([api("ai/abort"), page.getByRole("button", { name: /Stop generating|停止生成/ }).click()]);
  assert.ok(signal.aborted);
  const [failed] = await Promise.all([api("ai/query"), ask(retry)]);
  assert.equal(failed.status(), 502);
  await verifyUsage(2);
  await chat.getByText("暂时无法回答，请重试。", { exact: true }).waitFor();
  const [retried] = await Promise.all([api("ai/query"), chat.getByRole("button", { name: "重试" }).last().click()]);
  await chat.getByText(answers[2], { exact: true }).waitFor();
  assert.deepEqual(turns[4].history, turns[2].history);
  mark("reject reporter replay");
  level = 20;
  for (const response of [session, retried]) {
    const path = new URL(response.url()).pathname.slice(prefix.length);
    assert.equal(await page.evaluate(async ({ path, body }) => (await fetch(path, {
      method: "POST", headers: { "content-type": "application/json" }, body,
    })).status, { path, body: response.request().postData() }), 404);
  }
  assert.equal(turns.length, 5);
  await verifyUsage(3);

  mark("restore original annotations");
  level = 30;
  await page.reload();
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await page.getByRole("button", { name: "问一问", exact: true }).first().click();
  await chat.getByText(answers[0], { exact: true }).waitFor();
  await chat.getByText(answers[2], { exact: true }).waitFor();
  assert.equal(turns.length, 5, "reload must not generate another answer");
  await verifyUsage(3);
  mark("continue the restored chat and clear it separately from annotations");
  await ask("按之前选中的批次大小，最多重跑多少条？");
  await chat.getByText(answers[3], { exact: true }).waitFor();
  assert.deepEqual(turns[5].history, [0, 1, 4].map((turn, i) => ({ prompt: turns[turn].prompt, answer: answers[i] })));
  assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith("plannotator-ai-chat:editor:"))), false);
  const [cleared] = await Promise.all([api("ai/clear"), page.locator("[data-ai-new-chat]").click()]);
  assert.equal(cleared.status(), 200);
  await chat.first().waitFor({ state: "hidden" });
  assert.equal(turns.length, 6);
  await page.getByRole("button", { name: "收起问一问", exact: true }).click();
  assert.equal(await readFile(source, "utf8"), markdown);
  const current = await store.getLatestIssuePlanArtifact(project.id, 7);
  assert.equal(current?.id, artifactId);
  assert.equal(current.planHash, planHash);
  assert.equal(current.approvalStatus, "PENDING");
  assert.deepEqual(await store.listIssuePlanActions(project.id, 7), []);
  assert.equal((await store.listTasks()).length, 1);
  const totalTokens = await verifyUsage(4);
  console.log("Plan question usage", transport ?? "loopback", { answers: answers.length, totalTokens, tasks: 1 });
  assert.equal(enqueued.length, 0);
  assert.equal(notes, 0);
  level = 20;
  mark("deny feedback");
  const send = page.getByRole("button", { name: "Send Feedback", exact: true }).first();
  await send.click({ trial: true });
  const [failure] = await Promise.all([api("feedback"), send.click()]);
  assert.equal(failure.status(), 404);
  assert.equal(failure.request().postDataJSON().annotations.length, 2);
  await send.click({ trial: true });
  assert.equal(await page.getByText("Feedback Sent", { exact: true }).count(), 0);
  assert.equal(enqueued.length, 0);
  mark("accept feedback");
  // The editor loops on this unsupported feature. Keep its settled 404
  // contract, including an explicit browser probe even if polling has paused.
  if (!local) assert.equal(await page.evaluate(async () => (await fetch("/api/external-annotations")).status), 404);
  level = 30;
  const [accepted] = await Promise.all([api("feedback"), send.click({ noWaitAfter: true })]);
  assert.equal(accepted.status(), 200, accepted.status() === 200 ? undefined : await accepted.text());
  mark("feedback delivered");
  assert.deepEqual(local ? await accepted.json() : feedbackReceipt, { ok: true });
  await page.getByText("Feedback Sent", { exact: true }).first().waitFor();
  mark("verify persisted feedback");
  assert.equal(enqueued.length, 1);
  const revision = await store.getTask(enqueued[0]);
  assert.equal(revision?.trigger, "ISSUE_PLAN_REVISED");
  const [action] = await store.listIssuePlanActions(project.id, 7);
  assert.equal(action.artifactId, artifactId);
  assert.equal(action.actorGitLabUserId, owner.id);
  assert.ok(!action.feedback.includes(question) && !action.feedback.includes(answers[0]));
  for (const comment of comments) {
    assert.ok(revision?.command.feedback.includes(comment));
    assert.ok(action.feedback.includes(comment));
  }
  if (fixture) assert.equal(await fixture.actors.get(scope), undefined);
  if (fixture && "requests" in fixture) assert.ok(fixture.requests.has("/ci-agent/plannotator/stop"));
  mark("supersede");
  await store.supersedeIssuePlanArtifact(artifactId);
  assert.equal(await page.evaluate(async () => (await fetch("/api/approve", { method: "POST" }).catch(() => null))?.ok ?? false), false);
  await page.goto(root);
  await page.getByRole("heading", { name: "CI Agent Plan Archive" }).waitFor();
  assert.equal(enqueued.length, 1);
  mark("approve the revised Issue and recover the same version after a later revision");
  async function seedRevision(taskId: string, text: string) {
    const id = randomUUID();
    const sourcePath = dir + "/" + id + ".md";
    const url = origin + "/web/plans/" + id + "/source.md?token=fixture";
    await store.updateTask(taskId, { status: "COMPLETED", completedAt: new Date().toISOString() });
    await writeFile(sourcePath, text);
    return store.createIssuePlanArtifact({ id, projectId: project.id, issueIid: 7, taskId, sourcePath,
      sourceTokenHash: "synthetic", publicSourceUrl: url, plannotatorUrl: url, plannotatorJson: { fallback: true },
      planHash: createHash("sha256").update(text).digest("hex") });
  }
  const approvedText = markdown + "\nRevised rollout.\n";
  const approved = await seedRevision(revision.id, approvedText);
  const archivePath = "/web/plans/" + approved.id;
  const link = "[已批准计划 · " + approved.planHash.slice(0, 8) + "](" + origin + archivePath + ")";
  await page.goto(origin + archivePath);
  await page.getByRole("button", { name: "Approve Plan", exact: true }).click();
  await page.getByText("APPROVED", { exact: true }).waitFor();
  assert.deepEqual(await pendingReviewUrls(), []);
  const implementation = await store.getTask(enqueued[1]);
  assert.equal(implementation?.trigger, "ISSUE_PLAN_APPROVED_IMPLEMENTATION");
  assert.equal(implementation.statusNoteId, "synthetic");
  assert.ok(updates.at(-1)?.includes(link) && updates.at(-1)?.includes("`PENDING`"));
  const running = await store.updateTask(implementation.id, { status: "RUNNING" });
  const later = await store.createTask({ trigger: "ISSUE_PLAN_REVISED", project, issue: task.issue,
    agent: "codex", payload: { object_kind: "issue" } });
  const latest = await seedRevision(later.id, "Later revision\n");
  assert.equal((await store.getLatestIssuePlanArtifact(project.id, 7))?.id, latest.id);
  await scheduleRunningStatusNoteUpdate(running.id, store, statusReporter);
  assert.ok(updates.at(-1)?.includes(link) && updates.at(-1)?.includes("`RUNNING`"));
  level = 20;
  const detail = await app.inject({ url: "/api/tasks/" + running.id });
  assert.equal(detail.statusCode, 200);
  const reference = detail.json().task.approvedIssuePlan;
  assert.deepEqual(reference, { artifactId: approved.id, planHash: approved.planHash, archivePath });
  const completed = await store.updateTask(running.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
  await statusReporter.reportSuccess(completed, ["Synthetic implementation completed."]);
  assert.ok(updates.at(-1)?.includes(link) && updates.at(-1)?.includes("`COMPLETED`"));
  assert.ok(!updates.some(body => body.includes("token=fixture")));
  await page.goto(origin + reference.archivePath);
  assert.equal(await page.locator("details pre").textContent(), approvedText);
  assert.ok((await page.locator("ol strong").allTextContents()).includes("approve"));
  assert.equal(enqueued.length, 2);
  assert.equal(turns.length, 6);
  console.log("Approved Issue", transport ?? "loopback", "queued, running and final notes, task detail and original archive passed after a later revision");
  level = 30;
  const archive = (id: string) => app.inject({ method: "POST", url: "/api/approvals/" + id + "/archive", headers: { origin } });
  assert.equal((await archive(approved.id)).statusCode, 409);
  assert.deepEqual(await pendingReviewUrls(), [origin + "/web/plannotator/" + latest.id + "/"]);
  assert.equal((await archive(latest.id)).statusCode, 204);
  assert.deepEqual(await pendingReviewUrls(), []);
  console.log("Pending plans", transport ?? "loopback", "opened from the list, approved, kept the revision on conflict and archived");
  assert.equal(externalAnnotationRequests, 0);
  assert.equal(escaped.size, 0, JSON.stringify([...escaped]));
  console.log("Real editor", transport ?? "loopback", "private chat, reload, follow-up, clear, two annotations, revision and expiry passed", bytes);
} catch (error) {
  console.error("Editor failure", phase, error);
  for (const context of browser.contexts()) for (const page of context.pages()) {
    console.error("Synthetic editor at failure", phase, await page.locator("body").innerText().catch(() => "unavailable"));
  }
  throw error;
} finally {
  localProxy.close();
  mark("browser and server cleanup");
  try {
    await Promise.all([browser.close(), app.close()]);
  } finally {
    mark("router cleanup");
    await fixture?.finish();
  }
  mark("closed");
}
