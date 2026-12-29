import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { isIPv4 } from "node:net";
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
import { modelCredentialPort } from "../../apps/server/src/model-credentials.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { COPILOT_API_BASE, CopilotAuthManager } from "../../apps/server/src/provider-auth.ts";
import { copilotModelsForAgent, providerResolvedFromTask } from "../../apps/server/src/provider-config.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { SessionManager } from "../../apps/server/src/session.ts";
import { workerCredentialHooks } from "../../apps/server/src/startup-steps.ts";
import { createTaskLaunchGate } from "../../apps/server/src/task-launch-request.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { encrypt } from "../../apps/server/src/token-cipher.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { GitLabClient, type GitLabMergeRequestDiscussion, type GitLabMergeRequestNote } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import type { CredentialUsageReport } from "../../packages/shared/src/types.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";
import { startIssueGitLab } from "../docker-issue-plan/gitlab.mts";
import { verifyStockTerminal } from "./stock-terminal.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const databaseUrl = process.env.DATABASE_URL;
const image = process.env.SCOPED_COPILOT_FIXTURE_IMAGE;
assert(databaseUrl && new URL(databaseUrl).hostname === "127.0.0.1");
assert(image && /^sha256:[a-f0-9]{64}$/.test(image));
const stockCodex = process.argv.includes("--stock-codex");
const stockTimeout = process.argv.includes("--stock-timeout");
const stockReview = stockCodex || stockTimeout || process.argv.includes("--stock-review");
const stockTerminal = process.argv.includes("--stock-terminal");
const stockCli = stockReview || stockTerminal;
const exerciseMergeRequestAsk = !stockCli;
const reportToGitLab = stockReview || exerciseMergeRequestAsk;
const scopedAgent = stockCodex ? "codex" : "claude";
const codexModel = "gpt-5.2-codex";
const appHost = stockCli ? process.env.SCOPED_COPILOT_STOCK_GATEWAY : "127.0.0.1";
const dockerNetwork = stockCli ? process.env.SCOPED_COPILOT_STOCK_NETWORK : "host";
assert(appHost && isIPv4(appHost));
assert(dockerNetwork && (!stockCli || /^scoped-copilot-[0-9]+-[0-9]+$/.test(dockerNetwork)));

const root = await realpath(await mkdtemp(join(tmpdir(), "docker-scoped-copilot-")));
const authDir = join(root, "provider-auth");
const credentials = join(root, "credentials");
await mkdir(authDir, { mode: 0o700 });
await mkdir(credentials, { mode: 0o700 });
const legacyToken = "synthetic-legacy-proxy-token";
const legacyAccount = "synthetic-legacy-github-identity";
const legacyCredentialFile = join(authDir, "github-copilot.json");
const legacyCredential = JSON.stringify({ githubToken: legacyAccount, connectedAt: "2026-01-01T00:00:00.000Z" });
const legacyRequest = {
  method: "POST", headers: { authorization: `Bearer ${legacyToken}`, "content-type": "application/json" },
  body: JSON.stringify({ model: "legacy-cutover-probe", max_tokens: 1, messages: [{ role: "user", content: "synthetic legacy probe" }] }),
};
const webhookSecret = "synthetic-gitlab-webhook-secret";
await writeFile(join(authDir, "proxy-token"), legacyToken, { mode: 0o600 });
const encryptionKey = Buffer.alloc(32, 59);
const actor = { gitlabUserId: 7, username: "fixture-user" };
const boundProject = { id: 1, pathWithNamespace: "synthetic/project", defaultBranch: "main" };
const unboundProject = { id: 456, pathWithNamespace: "synthetic/unbound", defaultBranch: "main" };
const fixtureAnswer = "synthetic scoped Copilot answer";
const askQuestion = "fixture ordinary Docker merge request question";
const askAnswer = "synthetic Docker merge request answer";
const finding = { category: "issue", severity: "High", title: "Keep the fixture marker stable",
  body: "Changing the marker breaks readers that expect the original text.", path: "seed.txt", line: 1 };
const mergeRequest = { iid: 1, sourceBranch: "feature", targetBranch: "main", title: "Synthetic scoped Copilot review" };
const mrPath = `/api/v4/projects/${boundProject.id}/merge_requests/${mergeRequest.iid}`;
const gitRoot = join(root, "git");
await mkdir(gitRoot);
const fixtureGit = await startIssueGitLab(gitRoot, true, mergeRequest.iid);
const networkFetch = globalThis.fetch;
const bot = { id: 8, username: "fixture-bot" };
const reviewNotes: GitLabMergeRequestNote[] = [];
const reviewDiscussions: GitLabMergeRequestDiscussion[] = [];
const submittedNotes: GitLabMergeRequestNote[] = [];
let unavailableSourceNoteId: number | undefined;
let unavailableSourceNoteReads = 0;
let canonicalSourceNoteReads = 0;

async function readReviewWrite(request: IncomingMessage): Promise<Pick<GitLabMergeRequestNote, "body" | "position">> {
  let text = "";
  for await (const chunk of request) {
    text += String(chunk);
    assert(text.length <= 32_768);
  }
  return JSON.parse(text);
}

const gitlab = createServer(async (request, response) => {
  const path = request.url?.split("?", 1)[0];
  const json = (body: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (path === "/oauth/token" && request.method === "POST") {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (new URLSearchParams(body).get("code") !== "fixture-authorization-code") return response.writeHead(400).end();
    return json({ access_token: "synthetic-gitlab-user", refresh_token: "synthetic-refresh", expires_in: 7200,
      scope: "api write_repository" });
  }
  if (path === "/api/v4/user" && request.headers.authorization === "Bearer synthetic-gitlab-user") {
    return json({ id: actor.gitlabUserId, username: actor.username, state: "active" });
  }
  if (path === "/api/v4/user" && request.headers["private-token"] === "synthetic-gitlab-bot") {
    return json({ ...bot, state: "active" });
  }
  if (path === `/api/v4/users/${actor.gitlabUserId}`) {
    return json({ id: actor.gitlabUserId, username: actor.username, state: "active" });
  }
  for (const project of [boundProject, unboundProject]) {
    if (path === `/api/v4/projects/${project.id}`) {
      return json({ id: project.id, path_with_namespace: project.pathWithNamespace, default_branch: project.defaultBranch,
        web_url: `${fixtureGit.origin}/${project.pathWithNamespace}`, permissions: { project_access: { access_level: 40 } } });
    }
    if (path === `/api/v4/projects/${project.id}/members/all/${actor.gitlabUserId}`) {
      return json({ id: actor.gitlabUserId, username: actor.username, access_level: 40 });
    }
  }
  if (reportToGitLab && request.method === "GET") {
    if (path === `${mrPath}/notes`) return json(reviewNotes);
    if (path === `${mrPath}/discussions`) return json(reviewDiscussions);
    const submitted = submittedNotes.find(note => path === `${mrPath}/notes/${note.id}`);
    if (submitted && request.headers["private-token"] === "synthetic-gitlab-bot") {
      canonicalSourceNoteReads++;
      if (submitted.id === unavailableSourceNoteId) {
        unavailableSourceNoteReads++;
        return response.writeHead(503).end();
      }
      return json(submitted);
    }
  }
  if (reportToGitLab && request.method === "POST" && path === `${mrPath}/notes` &&
      request.headers.authorization === "Bearer synthetic-gitlab-user") {
    const note = { id: 3001 + submittedNotes.length, body: (await readReviewWrite(request)).body,
      author: { id: actor.gitlabUserId, username: actor.username }, system: false };
    submittedNotes.push(note);
    return json(note);
  }
  if (reportToGitLab && request.headers["private-token"] === "synthetic-gitlab-bot") {
    if (request.method === "POST" && path === `${mrPath}/discussions`) {
      const { body, position } = await readReviewWrite(request);
      const id = 2001 + reviewDiscussions.length;
      const discussion = { id: `fixture-review-${id}`, notes: [{ id, body, position, author: bot }] };
      reviewDiscussions.push(discussion);
      return json(discussion);
    }
    if (request.method === "PUT" && path?.startsWith(`${mrPath}/notes/`)) {
      const note = reviewNotes.find(entry => path === `${mrPath}/notes/${entry.id}`);
      if (!note) return response.writeHead(404).end();
      note.body = (await readReviewWrite(request)).body;
      return json(note);
    }
  }
  if (request.method === "POST" && path === `${mrPath}/notes`
      && request.headers["private-token"] === "synthetic-gitlab-bot") {
    if (reportToGitLab) {
      const note = { id: 1001 + reviewNotes.length, body: (await readReviewWrite(request)).body, author: bot };
      reviewNotes.push(note);
      return json(note);
    }
    request.resume();
    return json({ id: 1001 });
  }
  if (request.method === "GET" && path?.startsWith(`/api/v4/projects/${boundProject.id}/merge_requests/`)) {
    const upstream = await networkFetch(`${fixtureGit.origin}${request.url}`, { signal: AbortSignal.timeout(10_000) });
    return response.writeHead(upstream.status, { "content-type": "application/json" }).end(Buffer.from(await upstream.arrayBuffer()));
  }
  return response.writeHead(404).end();
});
gitlab.listen(0, "127.0.0.1");
await once(gitlab, "listening");
const gitlabAddress = gitlab.address();
assert(gitlabAddress && typeof gitlabAddress !== "string");

const config = loadConfig({ PUBLIC_BASE_URL: `http://${appHost}`, GITLAB_URL: `http://127.0.0.1:${gitlabAddress.port}`,
  GITLAB_FE_PR_TOKEN: "synthetic-gitlab-bot", GITLAB_WEBHOOK_SECRET: webhookSecret, GITLAB_OAUTH_CLIENT_ID: "synthetic-client",
  GITLAB_OAUTH_CLIENT_SECRET: "synthetic-client-secret", GITLAB_USER_TOKEN_ENCRYPTION_KEY: encryptionKey.toString("base64"),
  WORKSPACE_ROOT: root, CREDENTIALS_ROOT: credentials, CREDENTIALS_ROOT_HOST: credentials, PROVIDER_AUTH_DIR: authDir,
  PROVIDER_PROXY_LEGACY_TOKEN: "off", RUNNER_BACKEND: "docker", RUNNER_DOCKER_NETWORK: dockerNetwork, RUNNER_IMAGE: image,
  CLAUDE_EXECUTABLE: stockCli ? "/usr/local/bin/claude" : "/opt/scoped-copilot-fixture/claude.mjs",
  CODEGRAPH_INSTALL_ENABLED: "0", CODEGRAPH_INIT_ENABLED: "0" });
const unsignedConfig = { ...config, webhookSecret: undefined, defaultAgent: "claude" as const };

const modelCalls: string[] = [];
let stalledCalls = 0;
let exchanges = 0;
let legacyExchanges = 0;
let legacyForwards = 0;
let embeddingCalls = 0;
const embeddingModel = "fixture-scoped-embedding";
const embeddingInput = ["synthetic profile sample"];
const modelFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const authorization = new Headers(init?.headers).get("authorization");
  if (url.href === "https://api.github.com/copilot_internal/v2/token") {
    if (!stockCli && authorization === `token ${legacyAccount}`) {
      legacyExchanges++;
      return Response.json({ token: "synthetic-legacy-upstream-bearer", expires_at: Math.floor(Date.now() / 1000) + 1800 });
    }
    assert.equal(authorization === "token synthetic-scoped-github-identity", true, "Only the scoped GitHub identity may be exchanged");
    exchanges++;
    return Response.json({ token: "synthetic-scoped-upstream-bearer", expires_at: Math.floor(Date.now() / 1000) + 1800 });
  }
  assert.equal(url.origin, COPILOT_API_BASE);
  if (!stockCli && authorization === "Bearer synthetic-legacy-upstream-bearer") {
    assert.equal(url.pathname, "/v1/messages");
    assert.equal(init?.method, legacyRequest.method);
    assert.equal(await new Response(init?.body).text(), legacyRequest.body);
    legacyForwards++;
    return Response.json({ marker: "legacy deployment request" });
  }
  assert.equal(authorization === "Bearer synthetic-scoped-upstream-bearer", true, "Copilot must receive the exchanged bearer");
  if (url.pathname === "/models") {
    const chatModels = stockCodex
      ? [{ id: codexModel, supported_endpoints: ["/responses"] }, { id: "gpt-4.1", supported_endpoints: ["/chat/completions"] }]
      : copilotModelsForAgent("claude").map(id => ({ id }));
    return Response.json({ data: stockCli ? chatModels : [...chatModels, { id: embeddingModel, capabilities: { type: "embeddings" } }] });
  }
  if (!stockCli && url.pathname === "/embeddings") {
    assert.equal(init?.method, "POST");
    assert.deepEqual(await new Response(init.body).json(), { model: embeddingModel, input: embeddingInput });
    embeddingCalls++;
    return Response.json({ model: embeddingModel, data: [{ index: 0, embedding: [0.5, -0.25] }], usage: { prompt_tokens: 3 } });
  }
  if (stockCodex) {
    assert.equal(url.pathname, "/responses");
    assert.equal(init?.method, "POST");
    assert(init?.body);
    const body = await new Response(init.body).json() as { model: string; stream?: boolean; input?: unknown };
    assert.equal(body.model, codexModel);
    assert.equal(body.stream, true);
    assert(Array.isArray(body.input));
    modelCalls.push("task");
    const answer = JSON.stringify({ changeSummary: fixtureAnswer, comments: [finding] });
    return new Response(responseStream(answer, body.model), { headers: { "content-type": "text/event-stream" } });
  }
  assert.equal(url.pathname, "/v1/messages");
  assert.equal(init?.method, "POST");
  assert(init?.body, "Missing request body for synthetic Copilot");
  const body = await new Response(init.body).json() as { model: string; messages: Array<{ content: unknown }>; stream?: boolean };
  assert(copilotModelsForAgent("claude").includes(body.model));
  assert(body.messages.length > 0);
  const contains = (marker: string) => body.messages.some(message => JSON.stringify(message.content ?? "").includes(marker));
  if (stockTimeout && contains(fixtureGit.head)) {
    if (++stalledCalls > 1) return Response.json({ error: "Unexpected retry" }, { status: 400 });
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
  }
  const interactive = contains("fixture interactive request");
  const ordinaryAsk = contains(askQuestion);
  modelCalls.push(interactive ? "interactive" : ordinaryAsk ? "ask" : "task");
  const text = interactive ? fixtureAnswer : ordinaryAsk ? askAnswer
    : JSON.stringify({ changeSummary: fixtureAnswer, comments: stockReview ? [finding] : [] });
  const message = { id: "msg_fixture", type: "message", role: "assistant", model: body.model,
    content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 4, output_tokens: 5 } };
  if (!body.stream) return Response.json(message);
  const events = [
    { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
};
// Worker and SessionManager also create catalog readers. Redirect only the synthetic provider hosts.
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1" || url.hostname === appHost) return networkFetch(input, init);
  return modelFetch(input, init);
};

const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
const queue = createTaskQueue(undefined);
const delayedDeliveries = new Map<string, number>();
const enqueue = queue.enqueue.bind(queue);
let heldEnqueues: string[] | undefined;
queue.enqueue = (taskId, options) => {
  if (options?.delayMs) delayedDeliveries.set(taskId, (delayedDeliveries.get(taskId) ?? 0) + 1);
  else if (heldEnqueues) {
    heldEnqueues.push(taskId);
    return Promise.resolve();
  }
  return enqueue(taskId, options);
};
const runner = new DockerAgentRunner();
const batch = runner.executePrompt.bind(runner);
const retained = runner.executePromptInContainer.bind(runner);
const interactive = runner.startInteractive.bind(runner);
const authCheck = runner.checkAuth.bind(runner);
let batchStarts = 0;
let terminalStarts = 0;
let authChecks = 0;
runner.checkAuth = (...args) => { authChecks++; return authCheck(...args); };
runner.executePrompt = (...args) => { batchStarts++; return batch(...args); };
runner.executePromptInContainer = (...args) => { batchStarts++; return retained(...args); };
Object.assign(runner, { startInteractive: (...args: Parameters<DockerAgentRunner["startInteractive"]>) => {
  terminalStarts++;
  return interactive(...args);
} });

const gitlabClient = new GitLabClient({ baseUrl: config.gitlabUrl, token: config.gitlabToken });
const workspaceProvider = new WorkspaceProvider({ gitlabUrl: fixtureGit.origin, gitlabToken: config.gitlabToken,
  gitlabUsername: config.botUsername, defaultBranch: boundProject.defaultBranch, workspaceRoot: root });
const copilotAuth = new CopilotAuthManager({ dir: authDir, store, encryptionKey, fetcher: modelFetch });
const gateDeps = { config, store, gitlab: gitlabClient, cache: createCredentialResolverCache() };
const gates = workerCredentialHooks({ ...gateDeps, copilotRoute: createCopilotRouteProbe(copilotAuth) });
const tokens = createProxyTaskTokenService(store);
const credentialDelivery = createCopilotCredentialDelivery({ tokens, config });
const resolve = credentialDelivery.resolve.bind(credentialDelivery);
let captureBearerForTask: string | undefined;
let capturedBearer: string | undefined;
credentialDelivery.resolve = async candidate => {
  const scope = await resolve(candidate);
  if (captureBearerForTask && scope?.taskId === captureBearerForTask) capturedBearer = candidate;
  return scope;
};
const sessions = new SessionManager(store, config, runner, workspaceProvider,
  gates.resolveCredentialAttribution, gates.credentialScopeGate, credentialDelivery);
const reporter = reportToGitLab ? new GitLabReporter(gitlabClient, config.publicBaseUrl) : undefined;
const contextProvider = reportToGitLab ? new GitLabContextProvider(gitlabClient) : undefined;
const worker = createWorkerForQueue({ config, store, queue, runner, workspaceProvider, gitlabClient, credentialDelivery,
  reporter, contextProvider, ...gates });
const serverDeps = { store, queue, runner, gitlabClient, sessions, credentialDelivery, statusReporter: reporter,
  launchGate: createTaskLaunchGate(gateDeps), modelUpstream: { fetch: modelFetch, redactionSecrets: [] } };
let runningApp: Awaited<ReturnType<typeof createServerApp>> | undefined;
let unsignedApp: Awaited<ReturnType<typeof createServerApp>> | undefined;
const sessionTaskIds: string[] = [];
const dockerContainerIds = new Set<string>();
const sockets = new Set<WebSocket>();
const processed = new Map<string, Promise<void>>();
const deliveries = new Map<string, number>();
queue.start({
  processTask(id) {
    deliveries.set(id, (deliveries.get(id) ?? 0) + 1);
    const result = worker.processTask(id);
    processed.set(id, result);
    return result;
  },
  processReportRetry: worker.processReportRetry.bind(worker),
});

function cookie(response: Response, name: string): string {
  const match = response.headers.getSetCookie().find(value => value.startsWith(`${name}=`));
  assert(match, `Missing ${name} cookie`);
  return match.split(";")[0]!;
}

async function until<T>(label: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await delay(25);
  }
  throw new Error(`Did not observe ${label}`);
}

async function openPreexistingUnboundSession() {
  const workspacePath = await mkdtemp(join(root, "workspace-"));
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", workspacePath], { timeout: 5_000 });
  const task = await store.createTask({ trigger: "SESSION_OPEN", project: unboundProject, agent: "claude", workspacePath,
    triggerActor: actor, payload: { providerRequest: { provider: "copilot" } } });
  sessionTaskIds.push(task.id);
  // Represent an existing pending link so attach must still refuse independently of new command admission.
  await sessions.open(task);
  return task;
}

async function verify() {
  const scoped = await store.createCredential({ method: "copilot", label: "fixture-copilot", ownerGitlabUserId: actor.gitlabUserId,
    ownerUsername: actor.username, encryptedMaterial: Buffer.from(encrypt("synthetic-scoped-github-identity", encryptionKey)) });
  const binding = await store.createCredentialBinding({ credentialId: scoped.id, targetKind: "project", targetRef: String(boundProject.id),
    boundByUserId: actor.gitlabUserId, ...(stockCodex ? { runnerAgent: "codex", modelMapping: { model: codexModel } } : {}),
    ...(!stockCli ? { runnerAgent: "claude" } : {}) });
  if (!stockCli) {
    await writeFile(legacyCredentialFile, legacyCredential, { mode: 0o600 });
    const previous = await createServerApp({ ...serverDeps, config: { ...config, providerProxyLegacyToken: true } });
    try {
      const address = await previous.listen({ host: appHost, port: 0 });
      const response = await networkFetch(`${address}/proxy/copilot/v1/messages`, { ...legacyRequest, signal: AbortSignal.timeout(15_000) });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { marker: "legacy deployment request" });
      assert.equal(legacyExchanges, 1);
      assert.equal(legacyForwards, 1);
    } finally {
      await previous.close();
    }
  }
  const app = await createServerApp({ ...serverDeps, config, copilotAuth });
  runningApp = app;
  app.log.level = "silent";
  const address = await app.listen({ host: appHost, port: 0 });
  config.publicBaseUrl = address;
  const get = (path: string, init?: RequestInit) => networkFetch(`${address}${path}`, { ...init, signal: AbortSignal.timeout(15_000) });
  assert.equal(config.providerProxyLegacyToken, false);
  assert.equal(config.providerProxyToken, undefined);
  const proxyPath = stockCodex ? "/proxy/copilot/responses" : "/proxy/copilot/v1/messages";
  const staticRequest = stockCli ? { method: "POST", headers: { authorization: `Bearer ${legacyToken}` } } : legacyRequest;
  const rejectedStatic = await get(proxyPath, staticRequest);
  assert.equal(rejectedStatic.status, 401);
  assert.deepEqual(await rejectedStatic.json(), { error: "Invalid provider proxy token" });
  assert.equal(exchanges, 0);
  assert.deepEqual(modelCalls, []);

  const login = await get("/api/auth/gitlab/start", { redirect: "manual" });
  assert.equal(login.status, 302);
  const state = new URL(login.headers.get("location")!).searchParams.get("state");
  assert(state);
  const callback = await get(`/api/auth/gitlab/callback?${new URLSearchParams({ state, code: "fixture-authorization-code" })}`,
    { redirect: "manual", headers: { cookie: cookie(login, "ci_agent_oauth_state") } });
  assert.equal(callback.status, 302);
  const headers = { cookie: cookie(callback, "ci_agent_gitlab_session"), origin: address };
  if (!stockCli) {
    const catalog = await get(`/api/projects/${boundProject.id}/credential-bindings/${binding.id}/models`, { headers });
    assert.equal(catalog.status, 200);
    const { models } = await catalog.json() as { models: Array<{ id: string }> };
    assert.deepEqual(new Set(models.map(({ id }) => id)), new Set(copilotModelsForAgent("claude")));
    const options = await get(`/api/projects/${boundProject.id}/profile/embedding-options`, { headers });
    assert.equal(options.status, 200);
    const profile = await options.json() as { credentialId?: string; models: Array<{ id: string }> };
    assert.equal(profile.credentialId, scoped.id);
    assert.deepEqual(profile.models, [{ id: embeddingModel }]);
    const port = modelCredentialPort({ store, copilot: copilotAuth, encryptionKey });
    const { credential } = await port.resolveEmbeddingCredential(boundProject.id);
    assert(credential?.kind === "copilot" && credential.credentialId === scoped.id);
    assert.deepEqual(await port.embed(credential, embeddingModel, embeddingInput), { vectors: [[0.5, -0.25]], promptTokens: 3 });
    assert.equal(embeddingCalls, 1);
  }

  let nextNoteId = 1;
  async function createAskNote(note: string): Promise<number> {
    const response = await networkFetch(`${config.gitlabUrl}${mrPath}/notes`, { method: "POST", headers: {
      authorization: "Bearer synthetic-gitlab-user", "content-type": "application/json",
    }, body: JSON.stringify({ body: note }) });
    assert.equal(response.status, 200);
    const created = await response.json() as { id: number };
    assert(Number.isSafeInteger(created.id));
    return created.id;
  }

  async function noteCommand(project: typeof boundProject, note: string, id = nextNoteId++, unsigned = false, system = false) {
    const payload = JSON.stringify({ object_kind: "note", event_type: "note", user: { id: actor.gitlabUserId, username: actor.username },
      project: { id: project.id, path_with_namespace: project.pathWithNamespace, default_branch: project.defaultBranch },
      object_attributes: { id, note, noteable_type: "MergeRequest", action: "create", system },
      merge_request: { iid: mergeRequest.iid, title: mergeRequest.title, state: "opened", last_commit: { id: fixtureGit.head },
        source_branch: mergeRequest.sourceBranch, target_branch: mergeRequest.targetBranch },
    });
    const headers = { "x-gitlab-event": "Note Hook", "content-type": "application/json" };
    type NoteReply = { status: string; taskId?: string; reason?: string; webUrl?: string; deduped?: boolean };
    if (unsigned) {
      assert(unsignedApp);
      const response = await unsignedApp.inject({ method: "POST", url: "/gitlab/webhook", headers, payload });
      assert.equal(response.statusCode, 200);
      return response.json<NoteReply>();
    }
    const response = await get("/gitlab/webhook", { method: "POST", headers: { ...headers, "x-gitlab-token": webhookSecret }, body: payload });
    assert.equal(response.status, 200);
    return await response.json() as NoteReply;
  }

  async function rerun(project: typeof boundProject) {
    const source = await store.createTask({ project, mergeRequest, headSha: fixtureGit.head, trigger: "MR_ASSIGNED_REVIEW",
      agent: scopedAgent, triggerActor: actor, command: { kind: "review", scope: "diff" },
      payload: { providerRequest: { provider: "copilot" } } });
    await store.updateTask(source.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
    return get(`/api/tasks/${source.id}/rerun`, { method: "POST", headers });
  }
  const queued = await rerun(boundProject);
  assert.equal(queued.status, 200);
  const { taskId } = await queued.json() as { taskId: string };
  assert(taskId);
  await until("ordinary queue delivery", () => processed.has(taskId) ? true : undefined);
  await Promise.race([
    processed.get(taskId),
    delay(stockTimeout ? 180_000 : 90_000, undefined, { ref: false }).then(() => { throw new Error("Worker did not settle the bound review"); }),
  ]);
  const completed = await store.getTask(taskId);
  assert(completed);
  if (completed.containerId) dockerContainerIds.add(completed.containerId);
  if (stockTimeout) {
    assert.equal(stalledCalls, 1, "Claude must not replay a Messages request after the proxy deadline");
    assert.equal(completed.status, "FAILED");
    assert.equal(completed.headSha, fixtureGit.head);
    assert(completed.errorMessage?.includes("120 秒内未返回响应头"), "The task did not retain its safe header timeout diagnosis");
    assert.equal(completed.reportStatus, "REPORTED");
    assert.equal(reviewDiscussions.length, 0);
    assert((await db.proxyTaskToken.findFirst({ where: { taskId, credentialId: scoped.id }, select: { revokedAt: true } }))?.revokedAt);
    console.log("Stock Claude stopped after one 120s Messages header deadline and revoked its scoped task token.");
    return;
  }
  assert.equal(completed.status, "COMPLETED",
    `status=${completed.status} native_auth_probes=${authChecks} batch_starts=${batchStarts} provider_calls=${modelCalls.length}`);
  assert.equal(providerResolvedFromTask(completed)?.credentialId, scoped.id);
  assert.equal(providerResolvedFromTask(completed)?.actual, "copilot");
  assert((await store.getLogs(taskId)).some(log => log.stream === "stdout" && log.message.includes(fixtureAnswer)));
  assert.deepEqual(await db.proxyTaskToken.findMany({ where: { taskId }, select: { credentialId: true } }), [{ credentialId: scoped.id }]);
  assert.equal(batchStarts, 1);
  if (stockCli) {
    assert(modelCalls.length > 0 && modelCalls.every(call => call === "task"));
    assert(exchanges > 0);
    if (stockCodex) {
      assert.equal(authChecks, 0, "The scoped Codex gateway must not depend on the native login store");
      assert.equal(providerResolvedFromTask(completed)?.model, codexModel);
      const token = await db.proxyTaskToken.findFirst({ where: { taskId, credentialId: scoped.id }, select: { revokedAt: true } });
      assert(token?.revokedAt, "Finishing the stock Codex task must revoke its scoped token");
      assert.equal(terminalStarts, 0);
      const ledger = await db.tokenUsageEvent.aggregate({
        where: { taskId, credentialId: scoped.id, usageActorGitlabUserId: actor.gitlabUserId }, _sum: { totalTokens: true },
      });
      const total = Number(ledger._sum.totalTokens);
      assert(total > 0, "Stock Codex must write usage for the bound credential and review actor");
      const response = await get(`/api/credentials/${scoped.id}/usage`, { headers });
      assert.equal(response.status, 200);
      const usage = await response.json() as CredentialUsageReport;
      assert.equal(usage.unallocatedTaskCount, 0);
      assert.equal(usage.totalTokens, total);
      assert.equal(usage.tasks.length, 1);
      const [row] = usage.tasks;
      assert(row?.retained && row.taskId === taskId && row.projectPath === boundProject.pathWithNamespace &&
        row.actorUsername === actor.username && row.totalTokens === total, "Credential owner saw different review usage");
      console.log(`Docker credential usage matched PostgreSQL: one actor, one task, ${total} tokens.`);
      console.log("Stock Codex completed an ordinary Docker review with its bound Responses model and revoked its scoped token on exit.");
    } else {
      console.log("Stock Claude completed an ordinary Docker review through scoped Copilot with legacy auth disabled.");
    }
    if (stockReview) {
      assert.equal(completed.headSha, fixtureGit.head);
      const selectedLine = fixtureGit.show("feature", finding.path);
      assert.equal(selectedLine, "synthetic review change");
      assert.notEqual(fixtureGit.show("main", finding.path), selectedLine);
      assert.equal(completed.reportStatus, "REPORTED");
      const notes = await gitlabClient.listMergeRequestNotes(boundProject.id, mergeRequest.iid);
      assert.equal(notes.length, 1);
      const [note] = notes;
      assert(note?.body?.includes("- 状态: `COMPLETED`") && note.body.includes(fixtureAnswer) &&
        note.body.includes(fixtureGit.head) && note.body.includes(`/?task=${encodeURIComponent(taskId)}`));
      assert.equal(String(note.id), completed.statusNoteId);
      const discussions = await gitlabClient.listMergeRequestDiscussions(boundProject.id, mergeRequest.iid);
      assert.equal(discussions.length, 1);
      const [discussion] = discussions;
      assert.equal(discussion?.notes?.length, 1);
      const inline = discussion?.notes?.[0];
      assert(inline?.body?.includes(finding.title) && inline.body.includes(finding.body));
      assert.deepEqual(inline.position, { position_type: "text", base_sha: fixtureGit.targetHead,
        start_sha: fixtureGit.targetHead, head_sha: fixtureGit.head, old_path: finding.path, new_path: finding.path, new_line: finding.line });
      assert.deepEqual(completed.publishedReviewDiscussions?.map(item => item.discussionId), [discussion.id]);
      console.log(`Stock ${stockCodex ? "Codex" : "Claude"} published one ordinary Docker GitLab review status note and one inline finding at the pinned revision.`);
      return;
    }
  } else assert.deepEqual(modelCalls, ["task"]);
  const reviewCallCount = modelCalls.length;

  function attach(id: string) {
    const url = `${address.replace("http:", "ws:")}/api/tasks/${id}/session`;
    const socket = stockTerminal ? new WebSocket(`${url}?terminalResize=1`, "ci-agent-terminal.v2", { headers }) : new WebSocket(url, { headers });
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let output = "";
    if (!stockTerminal) socket.on("message", data => { output += data.toString(); });
    return { socket, output: () => output, closed: once(socket, "close", { signal: AbortSignal.timeout(stockTerminal ? 80_000 : 45_000) }) };
  }
  const opened = await noteCommand(boundProject, "/session open --agent claude");
  assert.equal(opened.status, "session_opened", opened.reason);
  assert(opened.taskId);
  assert(opened.webUrl);
  const sessionTaskId = opened.taskId;
  sessionTaskIds.push(sessionTaskId);
  captureBearerForTask = sessionTaskId;
  const attached = attach(sessionTaskId);
  void attached.closed.catch(() => undefined);
  if (stockTerminal) {
    const geometry = await verifyStockTerminal(attached.socket, "fixture interactive request", fixtureAnswer,
      async () => (await store.getSession(sessionTaskId))?.status ?? "missing");
    assert(modelCalls.slice(reviewCallCount).includes("interactive"));
    console.log(`Stock Claude displayed the scoped reply on the signed-in Docker terminal (${geometry} geometry).`);
  } else {
    await until("signed-in Docker terminal readiness", () => attached.output().includes("fixture terminal ready") || undefined);
    attached.socket.send("fixture interactive request\r");
    await until("scoped answer on the signed-in terminal", () => attached.output().includes(fixtureAnswer) || undefined);
    assert.deepEqual(modelCalls, ["task", "interactive"]);
  }
  assert.equal(terminalStarts, 1);
  captureBearerForTask = undefined;
  assert(capturedBearer, "The authenticated terminal request must use a scoped bearer");
  const [sessionToken, ...otherSessionTokens] = await db.proxyTaskToken.findMany({ where: { taskId: sessionTaskId },
    select: { tokenHash: true, credentialId: true, revokedAt: true } });
  assert(sessionToken);
  assert.equal(otherSessionTokens.length, 0);
  assert.equal(sessionToken.credentialId, scoped.id);
  assert.equal(sessionToken.revokedAt, null);
  const askNote = `/ask ${askQuestion}`;
  const unverifiedAsk = { status: "ask_skipped", reason: "ask_note_unverified" };
  let waitingAsk: { taskId: string; containerName: string; noteId: number } | undefined;
  if (exerciseMergeRequestAsk) {
    unsignedApp = await createServerApp({ ...serverDeps, copilotAuth, config: unsignedConfig });
    const lifecycle = await store.getMergeRequestLifecycle(boundProject.id, mergeRequest.iid);
    assert.equal(completed.reportStatus, "REPORTED");
    assert.equal(lifecycle?.lastReviewedSha, fixtureGit.head, "The ordinary review must already have reported this head");
    const original = await store.getTask(sessionTaskId);
    assert(original?.containerId);
    const containerName = original.containerId;
    const engineId = () => execFileSync("docker", ["container", "inspect", "--format", "{{.Id}}", containerName],
      { encoding: "utf8", timeout: 5_000 }).trim();
    const originalEngine = engineId();
    const terminalPid = /fixture terminal ready (\d+)/.exec(attached.output())?.[1];
    assert(terminalPid);
    const noteId = await createAskNote(askNote);
    const [asked, duplicate] = await Promise.all([noteCommand(boundProject, askNote, noteId), noteCommand(boundProject, askNote, noteId)]);
    assert(asked.status === "queued" && asked.taskId);
    const taskId = asked.taskId;
    assert.equal(duplicate.status, "queued");
    assert.equal(duplicate.taskId, taskId);
    assert.equal(Number(asked.deduped === true) + Number(duplicate.deduped === true), 1);
    const forged = await noteCommand(boundProject, "/ask --agent codex different synthetic question", noteId, true);
    assert.deepEqual(forged, unverifiedAsk);
    assert.deepEqual(await noteCommand(boundProject, askNote, noteId, true, true), unverifiedAsk);
    const waitingTask = await until("ordinary /ask deferred on the live MR workspace", async () => {
      const task = await store.getTask(taskId);
      const log = (await store.getLogs(taskId)).find(entry => entry.stream === "system" && entry.message.startsWith("Workspace is busy"));
      return task?.status === "PENDING" && log && delayedDeliveries.has(taskId) ? task : undefined;
    });
    assert.equal(waitingTask.trigger, "SESSION_ASK");
    assert.equal(waitingTask.agent, original.agent);
    assert.equal(waitingTask.generation, original.generation);
    attached.socket.send("fixture interactive request after queued MR ask\r");
    await until("same native terminal replied while MR /ask waited", () =>
      attached.output().split(`${fixtureAnswer} [terminal pid=${terminalPid}]`).length === 3 || undefined);
    assert.equal(engineId(), originalEngine);
    assert.equal(terminalStarts, 1);
    assert.equal(batchStarts, 1);
    assert.equal(modelCalls.includes("ask"), false);
    waitingAsk = { taskId, containerName, noteId };
    console.log("Ordinary Docker MR /ask waited for the live workspace while the original terminal remained writable");
  }
  const closed = await noteCommand(boundProject, "/session close");
  assert.deepEqual(closed, { status: "session_closed", taskId: sessionTaskId });
  await attached.closed;
  assert.equal((await store.getSession(sessionTaskId))?.status, "CLOSED");
  const revoked = await db.proxyTaskToken.findUnique({ where: { tokenHash: sessionToken.tokenHash }, select: { revokedAt: true } });
  assert(revoked?.revokedAt, "Closing the Docker Session must revoke the original scoped token");

  if (waitingAsk) {
    const taskId = waitingAsk.taskId;
    const result = await until("ordinary Docker /ask Worker reported on the reviewed MR head", async () => {
      const task = await store.getTask(taskId);
      if (task && (["FAILED", "FAILED_POLICY", "CANCELLED", "SUPERSEDED", "IGNORED", "BLOCKED_AUTH", "BLOCKED_CREDENTIAL_SCOPE"].includes(task.status) ||
        task.reportStatus === "SUPPRESSED" || task.reportStatus === "FAILED_FINAL")) {
        throw new Error("Docker /ask could no longer report");
      }
      return task?.status === "COMPLETED" && task.reportStatus === "REPORTED" ? task : undefined;
    }).catch(async error => {
      const task = await store.getTask(taskId);
      const logs = await store.getLogs(taskId);
      const lifecycle = await store.getMergeRequestLifecycle(boundProject.id, mergeRequest.iid);
      const hasSystemLog = (prefix: string) => logs.some(entry => entry.stream === "system" && entry.message.startsWith(prefix));
      console.log("Docker /ask report diagnostic", JSON.stringify({
        status: task?.status, phase: task?.workerPhase, report: task?.reportStatus, reportAttempts: task?.reportAttempts ?? 0,
        deliveries: deliveries.get(taskId) ?? 0, delayedDeliveries: delayedDeliveries.get(taskId) ?? 0,
        acquiredWorkspace: hasSystemLog("Workspace acquired after waiting"),
        preparingWorkspace: hasSystemLog("Preparing merge request workspace"),
        credentialRevalidationRejected: hasSystemLog("Credential launch revalidation rejected binding "),
        reviewedHeadBlocked: task?.errorMessage === "Head SHA already reviewed",
        closedLifecycleBlocked: task?.errorMessage === "Merge request lifecycle is closed",
        generationBlocked: task?.errorMessage === "Merge request lifecycle generation changed",
        runnerExited: task?.errorMessage?.startsWith("Runner exited with code ") ?? false,
        reportEligibilityMissing: task?.lastReportError === "report suppressed because report eligibility token is missing",
        reportHeadMoved: hasSystemLog("Report skipped because newer "),
        lifecycleOpen: lifecycle?.status === "OPEN", sameGeneration: Boolean(lifecycle && task && lifecycle.generation === task.generation),
        reportEligibilityRecorded: task?.reportableGeneration !== undefined,
        answerProduced: logs.some(entry => entry.stream === "stdout" && entry.message.includes(askAnswer)),
        modelCalls: modelCalls.filter(call => call === "ask").length,
        notesWithAnswer: reviewNotes.filter(note => note.body?.includes(askAnswer)).length,
      }));
      throw error;
    });
    assert.equal(result.headSha, fixtureGit.head);
    assert.equal(providerResolvedFromTask(result)?.credentialId, scoped.id);
    await until("the reported Docker question's scoped token was revoked", async () => {
      const taskTokens = await db.proxyTaskToken.findMany({ where: { taskId }, select: { revokedAt: true } });
      assert.equal(taskTokens.length, 1);
      return taskTokens[0]?.revokedAt ?? undefined;
    });
    assert.equal(reviewNotes.filter(note => note.body?.includes(askAnswer)).length, 1);
    assert.equal(modelCalls.filter(call => call === "ask").length, 1);
    assert.notEqual(config.defaultAgent, result.agent, "Closing the Session must change the agent that a fresh default delivery would choose");
    const originalDeliveries = deliveries.get(taskId);
    for (const unsigned of [false, true]) {
      const duplicate = await noteCommand(boundProject, askNote, waitingAsk.noteId, unsigned);
      assert.deepEqual(duplicate, { status: "completed", taskId, deduped: true });
    }
    assert.equal(deliveries.get(taskId), originalDeliveries);
    assert.equal(await db.task.count({ where: { trigger: "SESSION_ASK", projectId: boundProject.id, mergeRequestIid: mergeRequest.iid } }), 1);

    const secondNoteId = await createAskNote(askNote);
    const [second, secondReplay] = await Promise.all([
      noteCommand(boundProject, askNote, secondNoteId, true), noteCommand(boundProject, askNote, secondNoteId, true),
    ]);
    assert(second.status === "queued" && second.taskId && second.taskId !== taskId);
    const secondTaskId = second.taskId;
    assert.equal(secondReplay.taskId, secondTaskId);
    assert.equal(Number(second.deduped === true) + Number(secondReplay.deduped === true), 1);
    const secondResult = await until("a distinct canonical unsigned /ask reported its own answer", async () => {
      const task = await store.getTask(secondTaskId);
      return task?.status === "COMPLETED" && task.reportStatus === "REPORTED" ? task : undefined;
    });
    assert.deepEqual(await noteCommand(boundProject, askNote, secondNoteId, true),
      { status: "completed", taskId: secondResult.id, deduped: true });
    assert.equal(reviewNotes.filter(note => note.body?.includes(askAnswer)).length, 2);
    assert.equal(modelCalls.filter(call => call === "ask").length, 2);
    assert.equal(await db.task.count({ where: { trigger: "SESSION_ASK", projectId: boundProject.id, mergeRequestIid: mergeRequest.iid } }), 2);
    await runner.stopPersistentContainer(waitingAsk.containerName);
    assert.throws(() => execFileSync("docker", ["container", "inspect", waitingAsk.containerName], { stdio: "ignore", timeout: 5_000 }));
    console.log("Ordinary Docker MR /ask reported one answer on the reviewed head after close, and the fixture removed the retained container");
    console.log("Signed concurrent delivery and signed or canonical unsigned replay reused one task, and a distinct canonical note reported its own answer");

    const pendingNote = `/ask --agent claude ${askQuestion}`;
    const pendingNoteId = await createAskNote(pendingNote);
    const intercepted: string[] = [];
    heldEnqueues = intercepted;
    const originalRoute = sessions.substrateSessionsAvailable;
    try {
      const pending = await noteCommand(boundProject, pendingNote, pendingNoteId);
      assert(pending.status === "queued" && pending.taskId);
      const pendingTask = await store.getTask(pending.taskId);
      assert(pendingTask?.status === "PENDING" && pendingTask.generation !== undefined);
      const replay = { status: "queued", taskId: pendingTask.id, deduped: true };
      assert.deepEqual(intercepted, [pendingTask.id]);
      assert.deepEqual(await noteCommand(boundProject, pendingNote, pendingNoteId), replay);
      assert.deepEqual(intercepted, [pendingTask.id, pendingTask.id], "The current route and generation may recover missed queue delivery");

      sessions.substrateSessionsAvailable = projectId => projectId === boundProject.id;
      assert.deepEqual(await noteCommand(boundProject, pendingNote, pendingNoteId, true), replay);
      sessions.substrateSessionsAvailable = originalRoute;
      const currentLifecycle = await store.getMergeRequestLifecycle(boundProject.id, mergeRequest.iid);
      assert(currentLifecycle && currentLifecycle.generation === pendingTask.generation);
      const lifecycle = await store.upsertMergeRequestLifecycle({ projectId: boundProject.id, mergeRequestIid: mergeRequest.iid,
        status: "OPEN", generation: pendingTask.generation + 1,
        containerId: currentLifecycle.containerId, workspacePath: currentLifecycle.workspacePath });
      assert.equal(lifecycle.generation, pendingTask.generation + 1);
      assert.deepEqual(await noteCommand(boundProject, pendingNote, pendingNoteId), replay);
      assert.deepEqual(intercepted, [pendingTask.id, pendingTask.id], "Changing route or generation must not re-enqueue the original pending task");
      assert.equal((await store.getTask(pendingTask.id))?.status, "PENDING");

      unavailableSourceNoteId = waitingAsk.noteId;
      assert.deepEqual(await noteCommand(boundProject, askNote, waitingAsk.noteId, true), unverifiedAsk);
      assert(unavailableSourceNoteReads > 0, "The canonical note read must reach the synthetic GitLab outage");
      unavailableSourceNoteId = undefined;
      const completedReplay = { status: "completed", taskId, deduped: true };
      assert.deepEqual(await noteCommand(boundProject, askNote, waitingAsk.noteId, true), completedReplay);

      let verificationLimited = false;
      for (let attempt = 0; attempt < 9; attempt++) {
        const previouslyRead = canonicalSourceNoteReads;
        const retry = await noteCommand(boundProject, askNote, waitingAsk.noteId, true);
        if (retry.status === "ask_skipped") {
          assert.deepEqual(retry, unverifiedAsk);
          assert.equal(canonicalSourceNoteReads, previouslyRead);
          verificationLimited = true;
          break;
        }
        assert.deepEqual(retry, completedReplay);
      }
      assert(verificationLimited, "Exhausting the verification budget must skip replay without reading GitLab");
      const askCount = () => db.task.count({ where: { trigger: "SESSION_ASK", projectId: boundProject.id, mergeRequestIid: mergeRequest.iid } });
      assert.equal(await askCount(), 3);
      assert.deepEqual(intercepted, [pendingTask.id, pendingTask.id]);
      assert.equal((await store.getTask(taskId))?.reportStatus, "REPORTED");
      assert.equal(reviewNotes.filter(note => note.body?.includes(askAnswer)).length, 2);

      const fresh = await noteCommand(boundProject, askNote, await createAskNote(askNote), true);
      assert(fresh.status === "queued" && fresh.taskId);
      assert.equal(fresh.deduped, undefined);
      assert.equal(await askCount(), 4);
      assert.deepEqual(intercepted, [pendingTask.id, pendingTask.id, fresh.taskId]);
      const closedLifecycle = await store.closeMergeRequestLifecycle(boundProject.id, mergeRequest.iid);
      assert.equal(closedLifecycle?.status, "CLOSED");
      const closedFresh = await noteCommand(boundProject, askNote, await createAskNote(askNote), true);
      assert.equal(closedFresh.reason, "merge_request_lifecycle_closed");
      assert.equal(await askCount(), 4);
      console.log("Pending replay recovered only its current route and generation. Forged, unavailable, and rate-limited existing notes stayed out of the queue; restored verification reused the original answer and fresh-note gates still applied.");
    } finally {
      heldEnqueues = undefined;
      unavailableSourceNoteId = undefined;
      sessions.substrateSessionsAvailable = originalRoute;
    }
  }

  const exchangesBeforeDenial = exchanges;
  const callsBeforeDenial = [...modelCalls];
  const revokedResponse = await get("/proxy/copilot/v1/messages", { method: "POST", headers: { authorization: `Bearer ${capturedBearer}` } });
  capturedBearer = undefined;
  assert.equal(revokedResponse.status, 401);
  const denied = await rerun(unboundProject);
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).reason, "credential_scope_denied");
  const deniedOpen = await noteCommand(unboundProject, "/session open --agent claude");
  assert.equal(deniedOpen.status, "blocked", deniedOpen.reason);
  assert.equal(deniedOpen.reason, "credential_scope_denied");
  assert.equal(deniedOpen.webUrl, undefined);
  if (deniedOpen.taskId) assert.equal(await store.getSession(deniedOpen.taskId), undefined);
  const unbound = await openPreexistingUnboundSession();
  const [closeCode] = await attach(unbound.id).closed;
  assert.equal(closeCode, 4409);
  assert.equal((await store.getSession(unbound.id))?.status, "CLOSED");
  assert.equal(await db.proxyTaskToken.count({ where: { taskId: unbound.id } }), 0);
  assert.equal(batchStarts, exerciseMergeRequestAsk ? 3 : 1);
  assert.equal(terminalStarts, 1);
  assert.deepEqual(modelCalls, callsBeforeDenial);
  assert.equal(exchanges, exchangesBeforeDenial);
  assert(exchanges > 0);
  if (!stockCli) {
    assert.equal(await readFile(join(authDir, "proxy-token"), "utf8"), legacyToken);
    assert.equal(await readFile(legacyCredentialFile, "utf8"), legacyCredential);
    assert.equal(legacyExchanges, 1);
    assert.equal(legacyForwards, 1);
    console.log("The same persisted legacy request changed from 200 to 401 after restart; scoped catalog and profile embedding remained available.");
  }
  console.log("Legacy proxy token rejected. The bound ordinary Docker task and signed-in Docker terminal used scoped Copilot.");
  console.log("Closing the terminal revoked its scoped token. Both unbound launches were refused before execution.");
}

try {
  await verify();
} finally {
  captureBearerForTask = undefined;
  capturedBearer = undefined;
  for (const socket of sockets) socket.terminate();
  await Promise.allSettled(sessionTaskIds.map(id => sessions.close(id)));
  await queue.close();
  const lifecycle = await store.getMergeRequestLifecycle(boundProject.id, mergeRequest.iid).catch(() => undefined);
  if (lifecycle?.containerId) dockerContainerIds.add(lifecycle.containerId);
  await Promise.allSettled([...dockerContainerIds].map(id => runner.stopPersistentContainer(id)));
  await unsignedApp?.close();
  await runningApp?.close();
  await db.$disconnect();
  gitlab.closeAllConnections();
  gitlab.close();
  await fixtureGit.close();
  globalThis.fetch = networkFetch;
  await rm(root, { recursive: true, force: true });
}
