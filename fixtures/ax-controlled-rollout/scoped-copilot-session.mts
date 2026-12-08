import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { BlockList } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";

import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { createServerApp } from "../../apps/server/src/app.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCopilotCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import { createCopilotRouteProbe } from "../../apps/server/src/credential-gate.ts";
import { createCredentialResolverCache } from "../../apps/server/src/credential-resolver.ts";
import { GitLabContextProvider } from "../../apps/server/src/gitlab-context.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { COPILOT_API_BASE, CopilotAuthManager } from "../../apps/server/src/provider-auth.ts";
import { copilotModelsForAgent, providerResolvedFromTask } from "../../apps/server/src/provider-config.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { GitLabReporter, taskConsoleUrl } from "../../apps/server/src/reporter.ts";
import { axSessionExecutionId, axSessionSandboxName, readAxSessionCheckpoint } from "../../apps/server/src/runtime/ax/session/runtime.ts";
import { axMergeRequestWriterKey } from "../../apps/server/src/runtime/ax/workspace/writer-keys.ts";
import { SessionManager } from "../../apps/server/src/session.ts";
import { loadAxBackend, workerCredentialHooks } from "../../apps/server/src/startup-steps.ts";
import { assertAxBusinessTaskSessionAllowed } from "../../apps/server/src/store.ts";
import { createTaskLaunchGate } from "../../apps/server/src/task-launch-request.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { encrypt, parseEncryptionKey } from "../../apps/server/src/token-cipher.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { GitLabClient, type GitLabMergeRequestDiscussion, type GitLabMergeRequestNote } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { defaultTaskHandlers } from "../../tests/helpers/enforce-worker.ts";
import { startIssueGitLab } from "../docker-issue-plan/gitlab.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.KUBECTL_CONTEXT, "kind-ax-data-cache");
assert.equal(process.env.FIXTURE_AX_SCOPED_COPILOT, "1");
const bridge = process.env.AX_ISSUE_PLAN_HOST;
const privateAddresses = new BlockList();
privateAddresses.addSubnet("10.0.0.0", 8);
privateAddresses.addSubnet("172.16.0.0", 12);
privateAddresses.addSubnet("192.168.0.0", 16);
assert(bridge && privateAddresses.check(bridge));
const databaseUrl = process.env.DATABASE_URL;
assert(databaseUrl && new URL(databaseUrl).hostname === "127.0.0.1");
const runnerImage = process.env.AX_RUNNER_IMAGE;
assert(runnerImage && /^localhost:5001\/ax-controlled-rollout-native@sha256:[a-f0-9]{64}$/.test(runnerImage));
const stockReview = process.argv.includes("--stock-review");
if (stockReview) {
  const version = execFileSync("docker", ["run", "--rm", "--pull=never", "--network=none",
    "--entrypoint", "/usr/local/bin/claude", runnerImage, "--version"], { encoding: "utf8", timeout: 15_000 }).trim();
  assert.equal(version, "2.1.336 (Claude Code)");
  console.log(`Stock AX review executable ${version} image=${runnerImage}`);
}

const root = await mkdtemp(join(tmpdir(), "ax-scoped-copilot-session-"));
const gitRoot = join(root, "git");
const authDir = join(root, "provider-auth");
await mkdir(gitRoot);
await mkdir(authDir, { mode: 0o700 });
const git = await startIssueGitLab(gitRoot, true, 1, bridge);
const scopedLogin = "synthetic-ax-scoped-github-login";
const legacyBearer = "synthetic-ax-legacy-bearer";
const upstreamBearer = "synthetic-ax-scoped-upstream-bearer";
const botToken = "synthetic-ax-gitlab-bot";
const prompt = "synthetic AX interactive turn";
const workerAnswer = "Synthetic scoped AX Copilot review";
const finding = { category: "issue", severity: "High", title: "Keep the fixture marker stable",
  body: "Changing the marker breaks readers that expect the original text.", path: "seed.txt", line: 1 };
const terminalAnswer = "Synthetic scoped AX Copilot response";
const workerActor = { gitlabUserId: 1, username: "fixture", code: "synthetic-ax-worker-code", bearer: "synthetic-ax-worker-user" };
const sessionActor = { gitlabUserId: 2, username: "terminal-user", code: "synthetic-ax-session-code", bearer: "synthetic-ax-session-user" };
const identities = [workerActor, sessionActor];
const scopedBearerShape = /(?<![a-zA-Z0-9_-])ci-agent-task-[a-zA-Z0-9_-]{43}(?![a-zA-Z0-9_-])/;
await writeFile(join(authDir, "proxy-token"), legacyBearer, { mode: 0o600 });

const config = loadConfig({ ...process.env, RUNNER_BACKEND: "docker", RUNNER_AX_PROJECTS: "1", TASK_CONTROL_ENABLED: "false",
  AX_HTTP_PROXY: "", AX_SOCKS_PROXY_FILE: "", GITLAB_URL: git.origin, GITLAB_FE_PR_TOKEN: botToken,
  GITLAB_OAUTH_CLIENT_ID: "synthetic-ax-session-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-ax-session-secret",
  PUBLIC_BASE_URL: `http://${bridge}`, PROVIDER_AUTH_DIR: authDir, PROVIDER_PROXY_LEGACY_TOKEN: "off",
  WORKSPACE_ROOT: join(root, "workspaces"), CREDENTIALS_ROOT: join(root, "credentials"),
  CREDENTIALS_ROOT_HOST: join(root, "credentials"),
  CLAUDE_EXECUTABLE: stockReview ? "/usr/local/bin/claude" : "/opt/fixture/scoped-copilot-claude.mjs",
  CODEGRAPH_INSTALL_ENABLED: "0", CODEGRAPH_INIT_ENABLED: "0" });
assert(config.ax);
const encryptionKey = parseEncryptionKey(config.gitlabUserTokenEncryptionKey);
assert(encryptionKey);

const networkFetch = globalThis.fetch;
let exchanged = 0;
const usedOauthCodes = new Set<string>();
const modelCalls: string[] = [];
const reportedTaskLinks: string[] = [];
const mrPath = "/api/v4/projects/1/merge_requests/1";
const reviewNotes: GitLabMergeRequestNote[] = [];
const reviewDiscussions: GitLabMergeRequestDiscussion[] = [];
const bot = { id: 8, username: "fixture-bot" };
const modelFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const authorization = new Headers(init?.headers).get("authorization");
  if (url.href === "https://api.github.com/copilot_internal/v2/token") {
    assert.equal(authorization === `token ${scopedLogin}`, true, "Only the scoped synthetic GitHub identity can be exchanged");
    exchanged++;
    return Response.json({ token: upstreamBearer, expires_at: Math.floor(Date.now() / 1000) + 1800 });
  }
  assert.equal(url.origin, COPILOT_API_BASE);
  assert.equal(authorization === `Bearer ${upstreamBearer}`, true, "Inference must use the scoped exchange");
  if (url.pathname === "/models") return Response.json({ data: copilotModelsForAgent("claude").map(id => ({ id })) });
  assert.equal(url.pathname, "/v1/messages");
  assert(init?.body);
  const message = await new Response(init.body).json() as { model: string; messages: [{ content: string }]; stream?: boolean };
  assert(copilotModelsForAgent("claude").includes(message.model));
  const interactive = message.messages[0].content === prompt;
  modelCalls.push(interactive ? "session" : "worker");
  const text = interactive ? terminalAnswer : JSON.stringify({ changeSummary: workerAnswer, comments: stockReview ? [finding] : [] });
  const reply = { id: "msg_synthetic_ax", type: "message", model: message.model, role: "assistant",
    content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 4, output_tokens: 4 } };
  if (!stockReview || !message.stream) return Response.json(reply);
  const events = [
    { type: "message_start", message: { ...reply, content: [], stop_reason: null, usage: { ...reply.usage, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
};
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === git.origin) {
    const headers = new Headers(init?.headers);
    const authorization = headers.get("authorization");
    if (init?.method === "POST" && url.pathname === `${mrPath}/notes`) {
      assert(headers.get("private-token") === botToken);
      const note = JSON.parse(String(init.body)) as { body: string };
      const taskLink = /^- 完整任务记录: (\S+)$/m.exec(note.body);
      assert(taskLink && note.body.includes(workerAnswer) && note.body.includes("CI Agent 任务已完成"),
        "Expected the completed review note to include the scoped model result");
      assert(!scopedBearerShape.test(note.body), "The review note must never contain a scoped bearer");
      reportedTaskLinks.push(taskLink[1]);
      const published = { id: 1000, body: note.body };
      if (stockReview) reviewNotes.push({ ...published, author: bot });
      return Response.json(published, { status: 201 });
    }
    if (stockReview && init?.method === "POST" && url.pathname === `${mrPath}/discussions`) {
      assert(headers.get("private-token") === botToken);
      const { body, position } = JSON.parse(String(init.body)) as Pick<GitLabMergeRequestNote, "body" | "position">;
      const id = 2001 + reviewDiscussions.length;
      const discussion = { id: `fixture-review-${id}`, notes: [{ id, body, position, author: bot }] };
      reviewDiscussions.push(discussion);
      return Response.json(discussion, { status: 201 });
    }
    if (stockReview && (!init?.method || init.method === "GET")) {
      if (url.pathname === `${mrPath}/notes`) return Response.json(reviewNotes);
      if (url.pathname === `${mrPath}/discussions`) return Response.json(reviewDiscussions);
    }
    if (url.pathname === "/oauth/token") {
      const form = new URLSearchParams(String(init?.body));
      const identity = identities.find(item => item.code === form.get("code"));
      assert(identity && !usedOauthCodes.has(identity.code) && form.get("code_verifier"));
      usedOauthCodes.add(identity.code);
      return Response.json({ access_token: identity.bearer, refresh_token: `synthetic-ax-refresh-${identity.gitlabUserId}`,
        expires_in: 7200, scope: "api write_repository" });
    }
    const identity = identities.find(item => authorization === `Bearer ${item.bearer}`);
    if (identity && url.pathname === "/api/v4/user") {
      return Response.json({ id: identity.gitlabUserId, username: identity.username, state: "active" });
    }
    if (identity && url.pathname === "/api/v4/projects/1") {
      return Response.json({ id: 1, permissions: { project_access: { access_level: 40 } } });
    }
    return networkFetch(input, init);
  }
  if (url.hostname === bridge || url.hostname === "127.0.0.1") return networkFetch(input, init);
  return modelFetch(input, init);
};

const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
const queue = createTaskQueue(undefined);
const runner = new DockerAgentRunner();
const refuseDocker = async () => { throw new Error("The scoped AX scenario must never launch a Docker runner"); };
runner.executePrompt = refuseDocker;
runner.executePromptInContainer = refuseDocker;
runner.ensurePersistentContainer = refuseDocker;
const gitlab = new GitLabClient({ baseUrl: git.origin, token: config.gitlabToken });
const copilot = new CopilotAuthManager({ dir: authDir, store, encryptionKey, fetcher: modelFetch });
const gate = { config, gitlab, store, cache: createCredentialResolverCache() };
const hooks = workerCredentialHooks({ ...gate, copilotRoute: createCopilotRouteProbe(copilot) });
const delivery = createCopilotCredentialDelivery({ config, tokens: createProxyTaskTokenService(store) });
const resolve = delivery.resolve.bind(delivery);
let captureSessionId: string | undefined;
let captured: string | undefined;
delivery.resolve = async bearer => {
  const scope = await resolve(bearer);
  if (captureSessionId && scope?.sessionId === captureSessionId) captured = bearer;
  return scope;
};
const backend = await loadAxBackend(config, store, { credentialDelivery: delivery });
assert(backend);
const workspace = new WorkspaceProvider({ gitlabUrl: git.origin, gitlabToken: config.gitlabToken,
  gitlabUsername: config.botUsername, defaultBranch: "main", workspaceRoot: config.workspaceRoot });
const sessions = new SessionManager(store, config, runner, workspace, hooks.resolveCredentialAttribution,
  hooks.credentialScopeGate, delivery, backend.sessions);
const app = await createServerApp({ config, store, runner, queue, gitlabClient: gitlab, sessions, copilotAuth: copilot,
  credentialDelivery: delivery, launchGate: createTaskLaunchGate(gate), modelUpstream: { fetch: modelFetch, redactionSecrets: [] } });
app.log.level = "silent";
const finished = new Set<string>();
let taskId: string | undefined;
let socket: WebSocket | undefined;

async function observe<T>(label: string, read: () => T | undefined | Promise<T | undefined>, timeout = 60_000): Promise<T> {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(50);
  }
  throw new Error(`Scoped AX fixture timed out waiting for ${label}`);
}

async function verify() {
  const credential = await store.createCredential({ method: "copilot", label: "synthetic-ax-copilot", ownerGitlabUserId: workerActor.gitlabUserId,
    ownerUsername: workerActor.username, encryptedMaterial: Buffer.from(encrypt(scopedLogin, encryptionKey)) });
  await store.createCredentialBinding({ credentialId: credential.id, targetKind: "project", targetRef: "1", boundByUserId: workerActor.gitlabUserId });
  const address = await app.listen({ host: bridge, port: 0 });
  config.publicBaseUrl = address;
  const worker = createWorkerForQueue({ config, store, runner, queue, gitlabClient: gitlab, workspaceProvider: workspace,
    reporter: new GitLabReporter(gitlab, address), contextProvider: new GitLabContextProvider(gitlab),
    taskHandlers: defaultTaskHandlers(store, config, { gitlabClient: gitlab }), axRollout: backend.worker, credentialDelivery: delivery, ...hooks });
  queue.start(async id => { await worker.processTask(id); finished.add(id); });
  const call = (pathname: string, init?: RequestInit) => networkFetch(`${address}${pathname}`,
    { redirect: "manual", ...init, signal: AbortSignal.timeout(30_000) });
  const proxy = (bearer: string) => call("/proxy/copilot/v1/messages", { method: "POST", headers: { authorization: `Bearer ${bearer}` } });
  assert.equal(config.providerProxyToken, undefined);
  assert.equal((await proxy(legacyBearer)).status, 401);
  assert.equal(exchanged, 0);

  const signIn = async (code: string) => {
    const login = await call("/api/auth/gitlab/start");
    assert.equal(login.status, 302);
    const state = new URL(login.headers.get("location")!).searchParams.get("state");
    const stateCookie = login.headers.getSetCookie().find(value => value.startsWith("ci_agent_oauth_state="))?.split(";")[0];
    assert(state && stateCookie);
    const callback = await call(`/api/auth/gitlab/callback?${new URLSearchParams({ state, code })}`, { headers: { cookie: stateCookie } });
    assert.equal(callback.status, 302);
    const cookie = callback.headers.getSetCookie().find(value => value.startsWith("ci_agent_gitlab_session="))?.split(";")[0];
    assert(cookie);
    return { cookie, origin: address, "content-type": "application/json" };
  };
  const workerHeaders = await signIn(workerActor.code);

  const source = await store.createTask({ project: { id: 1, pathWithNamespace: "synthetic/project", defaultBranch: "main" },
    mergeRequest: { iid: 1, title: "Synthetic AX scoped Copilot", sourceBranch: "feature", targetBranch: "main" },
    trigger: "MR_ASSIGNED_REVIEW", agent: "claude", headSha: git.head,
    triggerActor: { gitlabUserId: workerActor.gitlabUserId, username: workerActor.username },
    command: { kind: "review", scope: "diff" }, payload: { providerRequest: { provider: "copilot" } } });
  await store.updateTask(source.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
  const submitted = await call(`/api/tasks/${source.id}/rerun`, { method: "POST", headers: workerHeaders, body: "{}" });
  assert.equal(submitted.status, 200);
  const id = (await submitted.json() as { taskId: string }).taskId;
  assert(id);
  taskId = id;
  await observe("the ordinary AX Worker review to settle", () => finished.has(id) || undefined, 120_000);
  const completed = await store.getTask(id);
  assert(completed);
  assert.equal(completed.status, "COMPLETED");
  assert.equal(completed.reportStatus, "REPORTED");
  assert(!completed.runOwner && !completed.runClaimUntil, "The normal AX report must have released its Worker claim");
  assert.deepEqual(reportedTaskLinks, [taskConsoleUrl(address, id)]);
  assertAxBusinessTaskSessionAllowed(completed);
  assert(completed.mergeRequest);
  assert.equal(completed.triggerActor?.gitlabUserId, workerActor.gitlabUserId);
  assert(completed.runnerExecution?.backend === "ax" && completed.runnerExecution.phase === "exited");
  assert.equal(completed.runnerExecution.exitCode, 0);
  const provider = providerResolvedFromTask(completed);
  assert.equal(provider?.credentialId, credential.id);
  assert.equal(provider?.actual, "copilot");
  const logs = await store.getLogs(id);
  assert(logs.some(log => log.stream === "stdout" && log.message.includes(workerAnswer)));
  assert(!logs.some(log => scopedBearerShape.test(log.message)), "Persisted Worker logs must only contain redacted scoped bearers");
  const [workerToken, ...extraWorkerTokens] = await db.proxyTaskToken.findMany({ where: { taskId: id, sessionId: null },
    select: { tokenHash: true, credentialId: true, revokedAt: true } });
  assert(workerToken && extraWorkerTokens.length === 0);
  assert.equal(workerToken.credentialId, credential.id);
  if (stockReview) {
    assert.equal(completed.headSha, git.head);
    const selectedLine = git.show("feature", finding.path);
    assert.equal(selectedLine, "synthetic review change");
    assert.notEqual(git.show("main", finding.path), selectedLine);
    assert(modelCalls.length > 0 && modelCalls.every(call => call === "worker"));
    assert(workerToken.revokedAt, "Finishing the stock Claude task must revoke its scoped token");
    const notes = await gitlab.listMergeRequestNotes(1, 1);
    assert.equal(notes.length, 1);
    const [note] = notes;
    assert(note?.body?.includes("- 状态: `COMPLETED`") && note.body.includes(workerAnswer) &&
      note.body.includes(git.head) && note.body.includes(taskConsoleUrl(address, id)));
    const discussions = await gitlab.listMergeRequestDiscussions(1, 1);
    assert.equal(discussions.length, 1);
    const [discussion] = discussions;
    assert.equal(discussion?.notes?.length, 1);
    const inline = discussion?.notes?.[0];
    assert(inline?.body?.includes(finding.title) && inline.body.includes(finding.body));
    assert.deepEqual(inline.position, { position_type: "text", base_sha: git.targetHead, start_sha: git.targetHead,
      head_sha: git.head, old_path: finding.path, new_path: finding.path, new_line: finding.line });
    assert.deepEqual(completed.publishedReviewDiscussions?.map(item => item.discussionId), [discussion.id]);
    console.log("Stock Claude published one ordinary AX GitLab review status note and one inline finding at the pinned revision.");
    return;
  }
  assert(logs.some(log => log.stream === "stderr" && log.message.includes("AX scoped bearer canary [REDACTED]")));
  assert.deepEqual(modelCalls, ["worker"]);

  const endpoint = `/api/tasks/${id}/session`;
  const headers = await signIn(sessionActor.code);
  const opened = await call(`${endpoint}/open`, { method: "POST", headers, body: "{}" });
  assert.equal(opened.status, 200);
  const { session } = await opened.json() as { session: { id: string; status: string } };
  assert.equal(session.status, "OPEN");
  captureSessionId = session.id;
  const ws = new WebSocket(`${address.replace("http:", "ws:")}${endpoint}`, "ci-agent-terminal.v2", { headers: { cookie: headers.cookie, origin: address } });
  socket = ws;
  let output = "", ready = false;
  let terminalFailure: string | undefined;
  ws.on("close", code => { terminalFailure = `WebTTY closed with code ${code}`; });
  ws.on("error", () => { terminalFailure = "WebTTY transport failed"; });
  ws.on("message", data => {
    try {
      const frame = JSON.parse(data.toString()) as { type?: string; data?: unknown };
      if (frame.type === "ready") ready = true;
      if (frame.type === "data" && typeof frame.data === "string") output = (output + frame.data).slice(-32_768);
    } catch { terminalFailure = "WebTTY returned an invalid frame"; }
  });
  const terminalShows = (marker: string) => {
    assert(!terminalFailure, terminalFailure);
    return ready && output.includes(marker) || undefined;
  };
  await observe("AX terminal executable readiness", () => terminalShows("synthetic AX Copilot terminal ready"), 90_000);
  ws.send(JSON.stringify({ type: "input", data: `${prompt}\r` }));
  await observe("the AX terminal's scoped response", () => terminalShows(terminalAnswer));
  captureSessionId = undefined;
  assert(captured, "The signed-in AX Session must use its own scoped bearer");
  assert.deepEqual(modelCalls, ["worker", "session"]);
  const runtime = await db.axSessionRuntime.findUnique({ where: { sessionId: session.id } });
  assert(runtime?.runOwner && runtime.runClaimUntil.getTime() > Date.now());
  assert.equal(runtime.gitlabUserId, sessionActor.gitlabUserId);
  const checkpoint = readAxSessionCheckpoint(runtime.checkpointJson);
  assert(checkpoint?.processId);
  const sessionAttempt = axSessionExecutionId(session.id, sessionActor.gitlabUserId, "agent");
  assert.equal(checkpoint.execution.executionId, sessionAttempt);
  assert.notEqual(checkpoint.execution.executionId, completed.runnerExecution.execution.executionId);
  assert.equal(checkpoint.execution.task.name, axSessionSandboxName(session.id, sessionActor.gitlabUserId));
  assert.equal(checkpoint.execution.task.atespace, config.ax.atespace);
  const liveProcess = await backend.worker.guest.getProcess(checkpoint.execution.task, checkpoint.processId, AbortSignal.timeout(3_000));
  assert.equal(liveProcess.processId, checkpoint.processId);
  assert.equal(liveProcess.state, "PROCESS_STATE_RUNNING");
  const writer = await db.axCredentialReservation.findFirst({ where: { backend: "ax", taskId: id, attemptId: sessionAttempt,
    key: axMergeRequestWriterKey(completed.project.id, completed.mergeRequest.iid) }, select: { key: true } });
  assert(writer, "The live Session must own the MR workspace writer reservation");
  const [scopedToken, ...extraSessionTokens] = await db.proxyTaskToken.findMany({ where: { taskId: id, sessionId: session.id },
    select: { tokenHash: true, credentialId: true, gitlabUserId: true, revokedAt: true } });
  assert(scopedToken && extraSessionTokens.length === 0);
  assert.equal(scopedToken.credentialId, credential.id);
  assert.equal(scopedToken.gitlabUserId, sessionActor.gitlabUserId);
  assert.equal(scopedToken.revokedAt, null);
  assert.notEqual(scopedToken.tokenHash, workerToken.tokenHash);

  const route = checkpoint.execution.task;
  const isSameTask = (task: typeof route) => task.name === route.name && task.atespace === route.atespace;
  const stopProcess = backend.worker.guest.stopProcess.bind(backend.worker.guest);
  let stopReceipt: { outcome: string; exitCode?: number } | undefined;
  backend.worker.guest.stopProcess = async (...args: Parameters<typeof stopProcess>) => {
    if (!isSameTask(args[0]) || args[1] !== checkpoint.processId) return stopProcess(...args);
    try {
      const result = await stopProcess(...args);
      stopReceipt = result.processId === args[1] && result.state === "PROCESS_STATE_EXITED"
        ? { outcome: "exact-exit", exitCode: result.exitCode } : { outcome: "unconfirmed" };
      return result;
    } catch (error) {
      stopReceipt = { outcome: "rpc-failed" };
      throw error;
    }
  };
  const readFile = backend.worker.guest.readFile.bind(backend.worker.guest);
  let resultRead: "read" | "missing" | "rpc-failed" | undefined;
  backend.worker.guest.readFile = async function* (...args: Parameters<typeof readFile>) {
    if (!isSameTask(args[0]) || args[1] !== `${checkpoint.execution.directory}/result.json`) {
      yield* readFile(...args);
      return;
    }
    try {
      yield* readFile(...args);
      resultRead = "read";
    } catch (error) {
      resultRead = error && typeof error === "object" && "code" in error && error.code === 5 ? "missing" : "rpc-failed";
      throw error;
    }
  };
  const cleanupErrorPrefix = "Interactive session cleanup failed: ";
  const knownCleanupErrors = new Map([
    ["AX Session exit has no matching durable private result", "missing-exact-result"],
    ["AX Session history export is unavailable; retaining sandbox", "history-export-unavailable"],
    ["AX Session history requires its stopped-writer proof", "history-stopped-proof"],
    ["AX Session sandbox deletion is unconfirmed", "sandbox-deletion-unconfirmed"],
  ]);
  async function cleanupLogClass() {
    const logs = (await store.getLogs(id)).filter(log => log.stream === "system").map(log => log.message);
    const failure = logs.findLast(message => message.startsWith(cleanupErrorPrefix));
    if (failure) return knownCleanupErrors.get(failure.slice(cleanupErrorPrefix.length)) ?? "other-cleanup-error";
    return logs.some(message => message.startsWith("Interactive session transport is unconfirmed"))
      ? "transport-unconfirmed" : "none";
  }
  const socketClosed = once(ws, "close", { signal: AbortSignal.timeout(60_000) });
  void socketClosed.catch(() => undefined);
  const closed = await call(`${endpoint}/close`, { method: "POST", headers, body: JSON.stringify({ sessionId: session.id }) });
  if (closed.status === 409) {
    assert.equal((await closed.json()).reason, "cleanup_pending");
  } else {
    assert.equal(closed.status, 200);
  }
  const [closeCode] = await socketClosed;
  assert.equal(closeCode, 4403);
  console.log("AX scoped close reply", JSON.stringify({ status: closed.status, socket: closeCode }));
  let reconciliation: Awaited<ReturnType<typeof backend.sessions.reconcile>> | undefined;
  let lastObservation: Record<string, unknown> | undefined;
  try {
    await observe("exact scoped Session cleanup", async () => {
      const [row, saved, token, sandbox, reservations, [claim]] = await Promise.all([store.getSession(id),
        db.axSessionRuntime.findUnique({ where: { sessionId: session.id }, select: { checkpointJson: true, gitlabUserId: true } }),
        db.proxyTaskToken.findUnique({ where: { tokenHash: scopedToken.tokenHash }, select: { revokedAt: true } }),
        backend.worker.client.getTask(route, AbortSignal.timeout(3_000)),
        db.axCredentialReservation.count({ where: { backend: "ax", taskId: id, attemptId: { in: [sessionAttempt,
          axSessionExecutionId(session.id, sessionActor.gitlabUserId, "workspace")] } } }),
        db.$queryRaw<Array<{ expired: boolean }>>`SELECT "runClaimUntil" <= clock_timestamp() AS expired
          FROM "AxSessionRuntime" WHERE "sessionId" = ${session.id}`,
      ]);
      const exactClosed = row?.id === session.id && row.status === "CLOSED";
      const ledger = saved && readAxSessionCheckpoint(saved.checkpointJson);
      const exactLedger = ledger && ledger.execution.executionId === sessionAttempt &&
        isSameTask(ledger.execution.task) && saved?.gitlabUserId === sessionActor.gitlabUserId;
      lastObservation = { exactClosed, runtime: ledger?.phase ?? "absent", exactLedger: Boolean(exactLedger),
        savedExit: ledger?.exitCode, originalProcess: ledger?.processId === checkpoint.processId,
        archivePhase: ledger?.cleanupRecovery?.phase, claimExpired: claim?.expired, tokenRevoked: Boolean(token?.revokedAt),
        sandboxPresent: Boolean(sandbox), reservations };
      if (exactClosed && exactLedger && claim?.expired && !reconciliation) {
        console.log("AX scoped cleanup before production reconcile", JSON.stringify({ ...lastObservation,
          stopReceipt, resultRead, cleanupLog: await cleanupLogClass() }));
        reconciliation = await backend.sessions.reconcile();
      }
      return exactClosed && !saved && token?.revokedAt && !sandbox && reservations === 0 || undefined;
    });
  } finally {
    console.log("AX scoped cleanup evidence", JSON.stringify({ ...lastObservation,
      stopReceipt, resultRead, reconciliation, cleanupLog: await cleanupLogClass() }));
    backend.worker.guest.stopProcess = stopProcess;
    backend.worker.guest.readFile = readFile;
  }
  const exchangesBeforeDenial = exchanged;
  const rejected = await proxy(captured);
  captured = undefined;
  assert.equal(rejected.status, 401);
  assert.equal(exchanged, exchangesBeforeDenial);
  assert.deepEqual(modelCalls, ["worker", "session"]);
  console.log("AX scoped Copilot Worker and Session used separate tokens; exact close revoked the Session bearer");
}

try {
  await verify();
} finally {
  captureSessionId = undefined;
  captured = undefined;
  socket?.terminate();
  if (taskId) await sessions.close(taskId).catch(() => undefined);
  await queue.close();
  await app.close();
  await backend.close();
  await db.$disconnect();
  globalThis.fetch = networkFetch;
  await git.close();
  await rm(root, { recursive: true, force: true });
}
