// Hosted-only integration. Real Fastify, native Actor or local CLI, and browser.
// Only the private router, GitLab membership, queue and plan store are local fixtures.
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { request } from "node:http";
import { isIPv4 } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { chromium } from "../docker/playwright-runtime/node_modules/playwright-core/index.mjs";
import { createEnforceServerApp } from "../tests/helpers/enforce-app.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { LocalPlannotatorProxy } from "../apps/server/src/local-plannotator.ts";
import { plannotatorChannel } from "../apps/server/src/runtime/substrate/plannotator-channel.ts";

let phase = "setup";
const mark = (next: string) => { phase = next; console.log("plan proxy step", next); };
setTimeout(() => {
  console.error("Plan proxy deadline exceeded", phase, process.getActiveResourcesInfo());
  process.exit(1);
}, 100_000).unref();

const [, , dir, ip, executablePath, transport] = process.argv;
const local = transport === "local";
assert.ok(dir && ip && isIPv4(ip) && executablePath);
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
// An ordinary HTTP hostname also covers browsers that omit Fetch Metadata outside secure contexts.
const origin = "http://ci-agent.test:30742";
const project = { id: 123, pathWithNamespace: "fixture/desk" };
const artifactId = randomUUID();
const prefix = "/web/plannotator/" + artifactId;
const source = dir + "/source.md";
const selections = ["Review the database rollout", "Check the recovery window"];
const comments = ["Name the migration owner", "Describe rollback conditions"];
const markdown = ["# Release checklist", ...selections].join("\n\n") + "\n";
const planHash = createHash("sha256").update(markdown).digest("hex");
await writeFile(source, markdown);
if (local) await chmod(source, 0o444);
const channel = plannotatorChannel({ origin: "https://127.0.0.1:" + address.port, tls: { key, cert, ca: cert } },
  { atespace: "test-space", actorName: "test-editor", actorUid, artifactId, planHash });
const store = new InMemoryStore();
const task = await store.createTask({
  trigger: "ISSUE_ASSIGNED_PLAN", project, issue: { iid: 7, title: "Synthetic plan", state: "opened" },
  agent: "codex", payload: { object_kind: "issue" }, statusNoteId: "synthetic",
});
await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
const publicSourceUrl = origin + "/web/plans/" + artifactId + "/source.md?token=fixture";
await store.createIssuePlanArtifact({ id: artifactId, projectId: project.id, issueIid: 7, taskId: task.id,
  sourcePath: source, sourceTokenHash: "synthetic", publicSourceUrl, plannotatorUrl: publicSourceUrl,
  plannotatorJson: { fallback: true }, planHash });
const owner = { id: 42, username: "operator", scopes: ["api", "write_repository"],
  accessToken: "synthetic", accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString() };
let level = 20;
let online = false;
let active = false;
const enqueued: string[] = [];
const handle = { actorUid, request: channel.request, async stop() { active = false; await channel.stop(); } };
const matches = scope => scope.gitlabUserId === owner.id && scope.artifactId === artifactId &&
  scope.projectId === project.id && scope.planHash === planHash;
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
  runner: {}, gitlabClient: { async createIssueNote() { return { id: 7 }; } },
  statusReporter: { async reportQueued() { return "synthetic"; } },
  plannotatorProxy: local ? localProxy : undefined,
  planActors: local ? undefined : {
    project,
    async ensure(scope) {
      if (!online || !matches(scope) || scope.markdown !== markdown) throw new Error("Actor unavailable");
      await channel.open(scope.markdown, AbortSignal.timeout(20_000));
      active = true;
      return handle;
    },
    async get(scope) { return active && matches(scope) ? handle : undefined; },
    async close() { channel.close(); },
  },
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  page.setDefaultTimeout(20_000);
  page.on("pageerror", e => console.log("editor error", e.name, e.message.slice(0, 150)));
  page.on("response", response => {
    const url = new URL(response.url());
    if (url.origin === origin && url.pathname.startsWith(prefix)) {
      console.log(response.request().method(), url.pathname.slice(prefix.length), response.status());
    }
  });
  const announcementMedia = new Set([
    "https://plannotator.ai/assets/tui-herdr-full-poster.jpg",
    "https://plannotator.ai/assets/tui-herdr-full-demo.mp4",
    "https://plannotator.ai/assets/tui-herdr-full-demo.webm",
  ]);
  const escaped = new Set<string>();
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    // Promotional media is outside the plan transport; keep this scenario offline.
    if (route.request().method() === "GET" && announcementMedia.has(url.href)) return route.abort();
    if (url.origin !== origin || url.pathname.startsWith("/api/")) {
      escaped.add(url.origin + url.pathname);
      return route.abort();
    }
    return route.continue();
  });
  mark("pending archive");
  const root = origin + prefix + "/";
  const archive = await page.goto(root);
  assert.equal(archive.status(), local ? 200 : 503);
  await page.getByRole("heading", { name: "CI Agent Plan Archive" }).waitFor();
  assert.equal(await page.locator('a[href="' + root + '"]').count(), 0);
  assert.equal(requests.size, 0);
  mark("read plan");
  online = true;
  const api = path => page.waitForResponse(r => new URL(r.url()).pathname === prefix + "/api/" + path);
  const [read, html] = await Promise.all([api("plan"), page.goto(root)]);
  assert.equal(html.status(), 200);
  // Navigation timing counts the decoded page bytes for both embedded and packed builds.
  const bytes = await page.evaluate(() => performance.getEntriesByType("navigation")[0].decodedBodySize);
  assert.equal(bytes, Number(html.headers()["content-length"]));
  assert.ok(bytes > 0 && bytes < 32 * 1024 * 1024);
  assert.equal(read.status(), 200);
  if (!local) assert.equal(read.request().headers()["x-ci-agent-plan-actor"], actorUid);
  assert.equal((await read.json()).plan.trim(), markdown.trim());
  if (!local) assert.equal(await page.evaluate(async () => (await fetch("/api/file")).status), 404);

  // Reporter can see and annotate. The pinned editor otherwise treats HTTP
  // denial as approval. Wait for the button to become interactive again.
  await page.getByText(selections[0], { exact: true }).first().waitFor();
  const approve = page.getByRole("button", { name: "Approve", exact: true }).first();
  mark("appearance choice");
  await page.getByRole("dialog").getByRole("button", { name: "Continue", exact: true }).click();
  await page.locator("[data-terminal-tools-announcement-dialog]").getByRole("button", { name: "Got it", exact: true }).click();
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

  for (const [index, text] of selections.entries()) {
    mark("comment " + index);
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
    const editor = page.locator('[data-comment-popover] textarea');
    await editor.fill(comments[index]);
    await editor.press("Control+Enter");
    await editor.waitFor({ state: "hidden" });
  }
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
  for (const comment of comments) {
    assert.ok(revision?.command.feedback.includes(comment));
    assert.ok(action.feedback.includes(comment));
  }
  if (!local) assert.equal(active, false);
  if (!local) assert.ok(requests.has("/ci-agent/plannotator/stop"));
  mark("supersede");
  await store.supersedeIssuePlanArtifact(artifactId);
  assert.equal(await page.evaluate(async () => (await fetch("/api/approve", { method: "POST" }).catch(() => null))?.ok ?? false), false);
  await page.goto(root);
  await page.getByRole("heading", { name: "CI Agent Plan Archive" }).waitFor();
  assert.equal(enqueued.length, 1);
  if (!local) assert.equal(externalAnnotationRequests, 0);
  assert.equal(escaped.size, 0, JSON.stringify([...escaped]));
  console.log("Real editor", local ? "local CLI" : "mTLS Actor", "pending archive, rejection, two annotations, revision and expiry passed", bytes);
} catch (error) {
  for (const context of browser.contexts()) for (const page of context.pages()) {
    console.error("Synthetic editor at failure", phase, await page.locator("body").innerText().catch(() => "unavailable"));
  }
  throw error;
} finally {
  mark("router cleanup");
  localProxy.close();
  channel.close();
  const closing = once(router, "close");
  router.close();
  router.closeAllConnections();
  await closing;
  mark("browser cleanup");
  await browser.close();
  mark("server cleanup");
  await app.close();
  mark("closed");
}
