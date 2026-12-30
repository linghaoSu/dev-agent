import assert from "node:assert/strict";
import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync, writeSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { readBrowserArtifacts, type BrowserArtifactsPreview } from "../../apps/server/src/browser-artifacts.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { reconcileRetainedDockerReportRetries } from "../../apps/server/src/reconciliation.ts";
import { hasIsolatedReviewArtifacts } from "../../apps/server/src/docker-playwright-preview.ts";
import { savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import { taskExecutionEvidence } from "../../apps/server/src/task-execution-evidence.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { competingProbe } from "./competing-probe.mts";
import { nativeCredentialKey } from "../../apps/server/src/runtime/native-credential-key.ts";
import { writeCredentialMaterial } from "../../apps/server/src/credential-storage.ts";
import { createCodexApiKeyCredentialDelivery, createCopilotCredentialDelivery, createCredentialDeliveryRegistry } from "../../apps/server/src/credential-delivery.ts";
import { createCopilotRouteProbe } from "../../apps/server/src/credential-gate.ts";
import { createCredentialResolverCache } from "../../apps/server/src/credential-resolver.ts";
import { runnerContextReuseFromPayload } from "../../apps/server/src/context-reuse.ts";
import { planHash } from "../../apps/server/src/plan-artifacts.ts";
import { COPILOT_API_BASE, CopilotAuthManager } from "../../apps/server/src/provider-auth.ts";
import { activePlaywrightPreviewLease } from "../../apps/server/src/ports/playwright-preview.ts";
import { providerResolvedFromTask } from "../../apps/server/src/provider-config.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { workerCredentialHooks } from "../../apps/server/src/startup-steps.ts";
import { createDockerCredentialProbeOwner, createDockerDisposableCredentialOwner, reconcileDockerCredentialReservations } from "../../apps/server/src/runtime/docker/credential-reservation.ts";
import { createDockerMrWorkspaceFence } from "../../apps/server/src/runtime/docker/mr-workspace-fence.ts";
import { prepareDockerRetainedExecAssembly } from "../../apps/server/src/runtime/docker/retained-exec-assembly.ts";
import { dockerApprovedIssuePlanPath } from "../../apps/server/src/runtime/docker/task-runtime.ts";
import { readCommitsPublication } from "../../apps/server/src/runtime/substrate/rebase-publication.ts";
import { hasRecoverableReportState, InMemoryStore, type IssuePlanArtifact } from "../../apps/server/src/store.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createTaskLaunchGate } from "../../apps/server/src/task-launch-request.ts";
import { encrypt } from "../../apps/server/src/token-cipher.ts";
import { createWorkerPreparationDependencies } from "../../apps/server/src/worker.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { reviewViewSnapshotPath } from "../../apps/server/src/workspace-snapshot.ts";
import { extractLatestIssuePlanWorkspaceChanges } from "../../apps/server/src/workspace-changes.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { startDockerCodexOAuthEgress } from "../../packages/runner/src/docker-codex-oauth-egress.ts";
import type { Task, TaskStatus } from "../../packages/shared/src/types.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { verifyNextBrowserClaims } from "../../tests/helpers/issue-preview/project-switch.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";
import { IMPLEMENTATION_FILE_NAME, ISSUE_PLAN_WORKSPACE_OBSERVATION } from "../../tests/e2e/fixtures/fake-agent/scenarios.mjs";
import { startIssueGitLab } from "./gitlab.mts";
import { startFixtureCodexOAuthWire } from "./codex-oauth-wire.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const playwright = process.argv.includes("--playwright");
const dockerRebase = process.argv.includes("--docker-rebase");
const dockerCommits = process.argv.includes("--commits");
const recoverCommits = dockerCommits && process.argv.includes("--recover-commits");
const recoverIssue = process.argv.includes("--recover-issue");
const staleDockerRebase = process.argv.includes("--stale-source");
assert(!staleDockerRebase || dockerRebase);
const rebase = dockerRebase;
if (rebase) assert(!playwright);
const observeIssuePlanWorkspace = !rebase && !playwright;
const cancelPlaywright = process.argv.includes("--cancel-playwright");
if (cancelPlaywright) assert(playwright, "Cancellation requires Playwright");
const dockerPreview = playwright;
const codexRelay = process.argv.includes("--codex-relay");
const dockerReview = process.argv.includes("--mr-review");
assert(!dockerReview || (codexRelay && !cancelPlaywright));
const copilotRelay = process.argv.includes("--copilot-relay");
const nativeOAuth = process.argv.includes("--native-oauth-connect");
const modelRelay = codexRelay || copilotRelay;
assert(!modelRelay || dockerPreview);
assert(!(codexRelay && copilotRelay));
assert(!nativeOAuth || (dockerPreview && !modelRelay));
const fixtureApiKey = randomUUID();
const fixtureAnswer = "The synthetic Codex gateway connection is ready.";
const copilotModel = "gpt-5.4";
const copilotIdentity = "synthetic-playwright-github-identity";
const copilotBearer = randomUUID();
const copilotV1 = process.argv.includes("--copilot-v1");
assert(!copilotV1 || copilotRelay);
const copilotEndpoint = copilotV1 ? "/v1/responses" : "/responses";
const encryptionKey = Buffer.alloc(32, 1);
let modelRequests = 0;
let acceptedModelRequests = 0;
const image = process.env.ISSUE_PLAN_FIXTURE_IMAGE;
assert(image && /^sha256:[a-f0-9]{64}$/.test(image));

const root = await mkdtemp(join(tmpdir(), "docker-issue-plan-"));
const repoRoot = join(root, "git");
const credentialRoot = join(root, "credentials");
const browserRoot = join(root, "browser-artifacts");
const fixtureUid = String(process.getuid!());
await mkdir(repoRoot);
if (playwright) await mkdir(browserRoot);
const codexAuth = join(credentialRoot, enforceCredentialId("codex"));
await mkdir(codexAuth, { recursive: true, mode: 0o700 });
const oauthWire = nativeOAuth ? await startFixtureCodexOAuthWire(root, codexAuth) : undefined;
if (codexRelay) await writeCredentialMaterial(codexAuth, "codex", "apiKey", fixtureApiKey);
const rebaseMode = dockerCommits ? "commits" : staleDockerRebase ? "stale-fork" : rebase ? "fork" : rebase;
const git = await startIssueGitLab(repoRoot, rebase || dockerReview, 1, undefined, rebaseMode);
const reviewPage = dockerReview ? `<p id="head">${git.head}</p><p id="base">${git.targetHead}</p><p id="seed">${git.show("feature", "seed.txt")}</p>` : "";
const fixtureBrowserOrigin = "http://issue-browser.invalid";
const fixtureBrowserHost = new URL(fixtureBrowserOrigin).host;
let browserRequests = 0;
let refusedBrowserRequests = 0;
let lastBrowserRefusal: "origin-form" | "other-origin" | "request-credentials" | undefined;
const browserProxy = dockerPreview ? createServer((request, response) => {
  const base = request.headers.host === fixtureBrowserHost ? fixtureBrowserOrigin : undefined;
  const url = request.url ? URL.parse(request.url, base) : null;
  if (url?.origin !== fixtureBrowserOrigin || url.username || url.password ||
      request.headers.authorization || request.headers.cookie) {
    refusedBrowserRequests++;
    lastBrowserRefusal = request.headers.authorization || request.headers.cookie ? "request-credentials" :
      request.url?.startsWith("/") ? "origin-form" : "other-origin";
    response.writeHead(403).end();
    return;
  }
  if (url.href !== fixtureBrowserOrigin + "/fixture") {
    response.writeHead(204).end();
    return;
  }
  browserRequests++;
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
    reviewPage + '<input id="field" oninput="document.querySelector(&quot;#value&quot;).textContent=this.value"><output id="value"></output>',
  );
}) : undefined;
let browserProxyUrl: string | undefined;
if (browserProxy) {
  const browserHost = "127.0.0.1";
  await once(browserProxy.listen(0, browserHost), "listening");
  const address = browserProxy.address();
  assert(address && typeof address !== "string");
  browserProxyUrl = `http://${browserHost}:${address.port}`;
}

const runnerDockerNetwork = dockerRebase && !dockerCommits ? "host" : codexRelay || copilotV1 || nativeOAuth ? "bridge" : "none";
const config = loadConfig({
  ...(dockerRebase ? {
    GITLAB_OAUTH_CLIENT_ID: "fixture-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-client-secret",
    GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  } : {}),
  GITLAB_URL: git.origin, GITLAB_FE_PR_TOKEN: "synthetic-gitlab-token", GITLAB_FE_PR_TOKEN_NAME: "fixture-bot",
  GITLAB_WEBHOOK_SECRET: "synthetic-issue-webhook",
  PUBLIC_BASE_URL: "https://dev-agent.example", DEFAULT_AGENT: "codex", RUNNER_BACKEND: "docker",
  RUNNER_IMAGE: image, RUNNER_DOCKER_NETWORK: runnerDockerNetwork, CODEGRAPH_INIT_ENABLED: "0",
  BROWSER_ARTIFACT_ROOT: playwright ? browserRoot : "",
  PLAYWRIGHT_BROWSER_POLICY: browserProxyUrl
    ? JSON.stringify({ proxyUrl: browserProxyUrl, projectOrigins: { 1: [fixtureBrowserOrigin] } }) : "",
  ...(playwright ? {
    CODEGRAPH_INSTALL_ENABLED: "0",
    GITLAB_OAUTH_CLIENT_ID: "fixture-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-client-secret",
    GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  } : {}),
  WORKSPACE_ROOT: join(root, "workspaces"), CREDENTIALS_ROOT: credentialRoot, CREDENTIALS_ROOT_HOST: credentialRoot,
  ...(copilotRelay ? { PROVIDER_AUTH_DIR: join(root, "provider-auth"), PROVIDER_PROXY_LEGACY_TOKEN: "off" } : {}),
  CODEX_EXECUTABLE: rebase ? "/opt/fixture/rebase-agent" : playwright ? "/opt/fixture/playwright-agent" : "/opt/fixture/fake-codex",
  PLANNOTATOR_EXECUTABLE: "/bin/false", PLANNOTATOR_ARTIFACT_DIR: join(root, "artifacts"),
});
assert.equal(config.runnerDockerNetwork, runnerDockerNetwork);
const client = new GitLabClient({ baseUrl: git.origin, token: config.gitlabToken });
async function connectDockerDatabase() {
  const url = process.env.DATABASE_URL;
  if (!url) return undefined;
  assert.equal(new URL(url).hostname, "127.0.0.1");
  const { PrismaClient } = await import("../../apps/server/node_modules/@prisma/client/index.js");
  return new PrismaClient({ datasources: { db: { url } } });
}
const dockerDatabase = await connectDockerDatabase();
const store = dockerDatabase ? new PrismaTaskStore(dockerDatabase as unknown as PrismaTaskStoreClient) : new InMemoryStore();
const credentialKey = nativeCredentialKey("codex", enforceCredentialId("codex"));
const ownDockerCredential = dockerDatabase ? createDockerDisposableCredentialOwner(dockerDatabase) : undefined;
let dockerBinds = 0;
if (codexRelay) {
  const credentialId = enforceCredentialId("codex");
  await store.createCredential({ id: credentialId, agent: "codex", method: "apikey", storageDir: credentialId,
    label: "Synthetic native key", ownerGitlabUserId: 1, ownerUsername: "fixture" });
  await store.createCredentialBinding({ credentialId, runnerAgent: "codex", targetKind: "system", boundByUserId: 1 });
}
const queue = createTaskQueue(undefined);
const retained = dockerCommits && dockerDatabase ? await prepareDockerRetainedExecAssembly({
  workspaceRoot: config.workspaceRoot, db: dockerDatabase as unknown as PrismaTaskStoreClient,
}) : undefined;
if (dockerCommits) assert(retained, "Expected the default Docker Engine to match the trusted local socket");
const runner = retained?.runner ?? new DockerAgentRunner();
const ownWorkspace = dockerDatabase && retained ? createDockerMrWorkspaceFence(dockerDatabase) : undefined;
const oauthStaging = new Map<string, { paths: string[]; responsesBefore: number }>();
if (oauthWire) {
  assert(runner instanceof DockerAgentRunner);
  const execute = runner.executePrompt.bind(runner);
  runner.executePrompt = async (options, events) => {
    if (!options.playwrightBrowser) return execute(options, events);
    const task = await store.getTask(options.taskId);
    assert(task?.runOwner && task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" && options.dockerNetwork === "none");
    const expected = providerResolvedFromTask(task);
    assert(expected?.actual === "default" && expected.nativeMethod === "oauth" && expected.credentialId === enforceCredentialId("codex"));
    const transport = options.providerTransport;
    const approved = options.volumeMounts?.find(mount => mount.destination === dockerApprovedIssuePlanPath);
    assert(transport?.kind === "codex-oauth-connect" && approved?.readOnly);
    const productionSocket = transport.socketPath;
    await access(productionSocket);
    await access(approved.source);
    // Exercise the production relay against the local wire instead of dialing either public origin.
    const relay = await startDockerCodexOAuthEgress({ root, signal: options.abortSignal, connect: oauthWire.connect,
      async stillCurrent() {
        const current = await store.getTask(task.id);
        return current?.status === "RUNNING" && current.runOwner === task.runOwner &&
          (current.generation ?? 1) === (task.generation ?? 1) && Date.parse(current.runClaimUntil ?? "") > Date.now();
      },
    });
    oauthStaging.set(task.id, {
      paths: [productionSocket, approved.source, relay.socketPath],
      responsesBefore: oauthWire.counts.responses,
    });
    try {
      await oauthWire.assertRejectsMismatchedServerName(relay.socketPath);
      return await execute({ ...options, providerTransport: { ...transport, socketPath: relay.socketPath },
        env: { ...options.env, CODEX_CA_CERTIFICATE: "/run/ci-agent-codex-fixture-ca.pem" },
        volumeMounts: [...(options.volumeMounts ?? []),
          { source: oauthWire.ca, destination: "/run/ci-agent-codex-fixture-ca.pem", readOnly: true }],
      }, events);
    } finally {
      await relay.close();
    }
  };
}
const user = { id: 1, username: "fixture", accessToken: "synthetic-oauth", email: "fixture@example.com",
  scopes: ["api", "write_repository"], accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString() };
const ownerCookie = "ci_agent_session=synthetic-task-owner";
const viewerCookie = "ci_agent_session=synthetic-preview-viewer";
const viewer = { ...user, id: 2, username: "preview-viewer", scopes: ["read_api"] };
const userAuth = playwright || dockerRebase ? new GitLabUserAuth(config, store) : undefined;
if (userAuth) {
  if (playwright) {
    userAuth.authenticate = async request => {
      if (request.headers.cookie === ownerCookie) return user;
      if (request.headers.cookie === viewerCookie) return viewer;
    };
  }
  userAuth.authenticateUserId = async id => id === user.id ? user : undefined;
  userAuth.hasProjectAccess = async actor => actor.id === user.id;
}
const workspaceProvider = new WorkspaceProvider({
  gitlabUrl: git.origin, gitlabToken: config.gitlabToken, gitlabUsername: config.botUsername,
  workspaceRoot: config.workspaceRoot, defaultBranch: "main",
});
const reporter = dockerRebase || observeIssuePlanWorkspace ? new GitLabReporter(client, config.publicBaseUrl) : undefined;
const { enqueueTask } = createWorkerPreparationDependencies({ queue });
let droppedReport = false;
const proxyTaskTokens = createProxyTaskTokenService(store);
const codexDelivery = createCodexApiKeyCredentialDelivery({ config, tokens: proxyTaskTokens });
const copilotDelivery = createCopilotCredentialDelivery({ config, tokens: proxyTaskTokens });
const issuedCopilotTokens = new Map<string, string>();
if (copilotRelay) {
  const issueCopilotToken = copilotDelivery.issue;
  copilotDelivery.issue = async input => {
    const issued = await issueCopilotToken(input);
    issuedCopilotTokens.set(input.taskId, issued.token);
    return issued;
  };
}
const networkFetch = globalThis.fetch;
const copilotFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const authorization = new Headers(init?.headers).get("authorization");
  if (url.href === "https://api.github.com/copilot_internal/v2/token") {
    assert(authorization === `token ${copilotIdentity}`, "Expected the scoped GitHub credential");
    return Response.json({ token: copilotBearer, expires_at: Math.floor(Date.now() / 1_000) + 1_800 });
  }
  assert.equal(url.origin, COPILOT_API_BASE);
  assert(authorization === `Bearer ${copilotBearer}`, "Expected the exchanged Copilot bearer");
  if (url.pathname === "/models") return Response.json({ data: [{ id: copilotModel, supported_endpoints: [copilotEndpoint] }] });
  modelRequests++;
  assert.equal(url.pathname, copilotEndpoint);
  assert.equal(init?.method, "POST");
  assert(init.body);
  const body = await new Response(init.body).json();
  assert.equal(body.model, copilotModel);
  assert(JSON.stringify(body.input).includes("Confirm the synthetic Codex gateway connection."));
  acceptedModelRequests++;
  return new Response(responseStream(fixtureAnswer, body.model), { headers: { "content-type": "text/event-stream" } });
};
if (copilotRelay) {
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return (url.hostname === "api.github.com" || url.origin === COPILOT_API_BASE ? copilotFetch : networkFetch)(input, init);
  };
}
const copilotAuth = copilotRelay ? new CopilotAuthManager({ dir: config.providerAuthDir, store, encryptionKey, fetcher: copilotFetch }) : undefined;
const gateDeps = { config, store, gitlab: client, cache: createCredentialResolverCache() };
let copilotCredentialId: string | undefined;
const makeWorker = () => createEnforceWorker(store, config, runner, reporter, {
  ...(codexRelay ? { credentialDeliveries: createCredentialDeliveryRegistry([codexDelivery]) } : {}),
  ...(copilotAuth ? {
    ...workerCredentialHooks({ ...gateDeps, copilotRoute: createCopilotRouteProbe(copilotAuth) }),
    credentialDelivery: copilotDelivery,
    credentialDeliveries: createCredentialDeliveryRegistry([copilotDelivery]),
  } : {}),
  enqueueTask,
  enqueueReportRetry: async (id, delayMs) => {
    if (recoverCommits && delayMs === 0 && !droppedReport) {
      droppedReport = true;
      throw new Error("Fixture dropped the first report job");
    }
    await queue.enqueueReportRetry(id, delayMs);
  },
  workspaceProvider, gitlabClient: client,
  ...(ownWorkspace && retained ? {
    retainedDockerReceipts: retained,
    ownDockerMrWorkspace: async (task, runOwner) => {
      const release = await ownWorkspace(task, runOwner);
      return recoverCommits && release ? async () => { throw new Error("Fixture lost the writer release"); } : release;
    },
  } : {}),
  ...(dockerDatabase && ownDockerCredential ? {
    ownDockerDisposableCredential: async claim => {
      const reservation = await ownDockerCredential(claim);
      return { ...reservation, async bind(container) {
        if (!await reservation.bind(container)) return false;
        await assert.rejects(competingProbe(dockerDatabase, enforceCredentialId("codex")), { code: "credential_in_use" });
        dockerBinds++;
        return true;
      } };
    },
  } : {}),
  ...(dockerRebase && userAuth ? { userAuth: { authenticateUserId: id => userAuth.authenticateUserId(id), hasWriteScope: () => true } } : {}),
});
const worker = await makeWorker();
const finishedTasks = new Set<string>();
let interrupted: string | undefined;
let recoveryTaskId: string | undefined;
if (recoverIssue) git.interruptIssueWrites(async write => {
  assert(recoveryTaskId);
  const task = await store.getTask(recoveryTaskId);
  assert(task?.runOwner && task.workspacePath && task.status === "RUNNING");
  const branch = `ci-agent/issue-7-task-${task.id.slice(0, 8)}`;
  const head = git.revision(branch);
  assert.equal(git.revision(branch + "^"), task.headSha);
  assert.equal(git.revision(branch + "^{tree}"), execFileSync("git", ["rev-parse", "HEAD^{tree}"],
    { cwd: task.workspacePath, encoding: "utf8" }).trim());
  console.log(`Docker Issue receiver accepted ${write} head=${head} tree=${git.revision(branch + "^{tree}")}. Dropping response and expiring owner.`);
  await store.updateTask(task.id, { runOwner: "lost-" + write, runClaimUntil: "2000-01-01T00:00:00Z" });
  interrupted = task.id;
});
queue.start({ async processTask(taskId) {
  try {
    await worker.processTask(taskId);
    for (let attempt = 1; interrupted === taskId && attempt <= 2; attempt++) {
      interrupted = undefined;
      const replacement = await makeWorker();
      try {
        await replacement.processTask(taskId);
      } finally {
        await replacement.shutdown(5_000);
        console.log(`Docker Issue replacement ${attempt}: ${git.issueEvents.join(" ")}; credential bindings=${dockerBinds}`);
      }
    }
  } finally {
    finishedTasks.add(taskId);
  }
}, processReportRetry: (taskId, now) => worker.processReportRetry(taskId, now) });
const app = await createEnforceServerApp({ config, store, queue, runner, gitlabClient: client, userAuth, statusReporter: reporter,
  ...(copilotAuth ? {
    copilotAuth, proxyTaskTokens, credentialDelivery: copilotDelivery, launchGate: createTaskLaunchGate(gateDeps),
    modelUpstream: { fetch: copilotFetch, redactionSecrets: [copilotIdentity, copilotBearer] },
  } : {}),
  ...(codexRelay ? { proxyTaskTokens, credentialDelivery: codexDelivery, modelUpstream: { redactionSecrets: [fixtureApiKey], fetch: async (url, init) => {
    modelRequests++;
    assert(url === "https://api.openai.com/v1/responses", "Unexpected synthetic upstream route");
    assert(new Headers(init?.headers).get("authorization") === `Bearer ${fixtureApiKey}`, "Unexpected synthetic upstream authorization");
    const body = JSON.parse(Buffer.from(init?.body as Uint8Array).toString());
    assert(body.model === "gpt-5", "Unexpected synthetic upstream model");
    assert(JSON.stringify(body.input).includes("Confirm the synthetic Codex gateway connection."), "Unexpected synthetic upstream prompt");
    acceptedModelRequests++;
    return new Response(responseStream(fixtureAnswer, body.model), { headers: { "content-type": "text/event-stream" } });
  } } } : {}),
});
if (modelRelay) {
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert(address && typeof address !== "string");
  config.port = address.port;
}
const containers = () => execFileSync("docker", ["ps", "-aq", "--filter", `ancestor=${image}`], { encoding: "utf8" }).trim();
assert.equal(containers(), "");
let step = "initial-plan";
let failure = "assertion";
let failedScenario = false;

async function command(note: string, id: number, status: TaskStatus) {
  const result = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: { "x-gitlab-token": "synthetic-issue-webhook" }, payload: {
    object_kind: "note", event_type: "note", user: { id: 1, username: "fixture" },
    project: { id: 1, path_with_namespace: "synthetic/project", web_url: `${git.origin}/synthetic/project`, default_branch: "main" },
    object_attributes: { id, note },
    issue: { iid: 7, title: "E2E issue retry scenario", description: "Synthetic Issue", state: "opened" },
  } });
  assert.equal(result.statusCode, 200);
  const { status: outcome, taskId } = result.json<{ status: string; taskId: string }>();
  const queued = outcome === "queued" && typeof taskId === "string" && taskId.length > 0;
  assert(queued);
  if (recoverIssue && id === 104) recoveryTaskId = taskId;
  return waitForTask(taskId, note, status);
}

async function waitForTask(taskId: string, note: string, status: TaskStatus) {
  let previewSeen = false;
  let lastFrameStatus: number | undefined;
  let recordedCopilotContainer = false;
  const browserTask = note === "/plan approve" || dockerReview;
  const expectsBoundProvider = modelRelay || nativeOAuth;
  const expectOrdinaryIssueReport = (observeIssuePlanWorkspace && note === "/plan approve") ||
    note.includes(ISSUE_PLAN_WORKSPACE_OBSERVATION.promptMarker);
  const waitForDelivery = status === "CANCELLED" || (expectsBoundProvider && browserTask) || expectOrdinaryIssueReport;
  const expectPreview = dockerPreview && browserTask;
  const frameUrl = `/api/tasks/${taskId}/playwright-preview.jpg`;
  const viewerHeaders = { cookie: viewerCookie, origin: config.publicBaseUrl, "sec-fetch-site": "same-origin" };
  const frameHeaders = dockerReview ? { ...viewerHeaders, cookie: ownerCookie } : viewerHeaders;
  async function cancelAsOwner() {
    const url = `/api/tasks/${taskId}/cancel`;
    assert.equal((await app.inject({ method: "POST", url, headers: viewerHeaders })).statusCode, 403);
    return app.inject({ method: "POST", url, headers: { ...viewerHeaders, cookie: ownerCookie } });
  }
  async function assertCancelledBrowserOutcome(task: Task) {
    step = "verify-cancelled-browser-visibility";
    assert.equal(task.status, "CANCELLED");
    assert.equal(task.runOwner, undefined);
    assert.deepEqual(git.drafts, []);
    assert.equal((await app.inject({ url: frameUrl, headers: viewerHeaders })).statusCode, 404);
    step = "verify-cancelled-browser-artifacts";
    const detail = await app.inject({ url: `/api/tasks/${taskId}`, headers: { ...viewerHeaders, cookie: ownerCookie } });
    assert.equal(detail.statusCode, 200);
    const opened = detail.json<{
      browserArtifacts: { operations: Array<{ action: string; screenshotUrl?: string; videoUrl?: string }> };
    }>().browserArtifacts.operations.find(operation => operation.action === "open");
    if (!opened?.screenshotUrl || !opened.videoUrl) await logBrowserOutcome(task, previewSeen);
    assert(opened?.screenshotUrl && opened?.videoUrl);
    step = "verify-cancelled-recording-playback";
    assert.equal((await app.inject({ url: opened.videoUrl, headers: viewerHeaders })).statusCode, 404);
    const playback = await app.inject({ url: opened.videoUrl,
      headers: { ...viewerHeaders, cookie: ownerCookie, range: "bytes=0-3" } });
    assert.equal(playback.statusCode, 206);
    assert.equal(playback.rawPayload.toString("hex"), "1a45dfa3");
  }
  for (let attempt = 0; attempt < 240; attempt++) {
    const task = await store.getTask(taskId);
    assert(task);
    const previewProvider = expectsBoundProvider ? providerResolvedFromTask(task) : undefined;
    if (expectPreview && !previewSeen && activePlaywrightPreviewLease(task) && (!expectsBoundProvider || previewProvider) &&
        (!dockerReview || hasIsolatedReviewArtifacts(task))) {
      if (codexRelay) {
        assert.equal(previewProvider?.gateway, "codex-apikey");
        assert.equal(previewProvider?.credentialId, enforceCredentialId("codex"));
      }
      if (copilotRelay) {
        assert.equal(previewProvider?.actual, "copilot");
        assert.equal(previewProvider?.credentialId, copilotCredentialId);
        assert.equal(previewProvider?.model, copilotModel);
        if (!recordedCopilotContainer) {
          const id = execFileSync("docker", ["ps", "-q", "--filter", `label=io.dev-agent.playwright.task=${taskId}`], { encoding: "utf8" }).trim();
          if (id) {
            const network = execFileSync("docker", ["inspect", "--format", "{{.HostConfig.NetworkMode}}", id], { encoding: "utf8" }).trim();
            assert.equal(network, "none");
            recordedCopilotContainer = true;
            console.log(`Docker Issue Worker selected the scoped Copilot model in an actual network-none container (default=${runnerDockerNetwork})`);
          }
        }
      }
      const response = await app.inject({ url: frameUrl, headers: frameHeaders });
      if (response.statusCode !== lastFrameStatus) {
        lastFrameStatus = response.statusCode;
        console.log(`docker-preview stage=${step} frame_status=${lastFrameStatus}`);
      }
      if (response.statusCode === 200) {
        assert.equal(response.headers["content-type"], "image/jpeg");
        assert.equal(response.rawPayload.subarray(0, 2).toString("hex"), "ffd8");
        if (dockerReview) await store.updateProjectSettings(task.project.id, { reviewVisualVerification: false });
        const ownerDetail = await app.inject({ url: `/api/tasks/${taskId}`, headers: { ...viewerHeaders, cookie: ownerCookie } });
        assert.equal(ownerDetail.statusCode, 200);
        assert.deepEqual({
          url: ownerDetail.json().browserPreviewUrl, status: ownerDetail.json().browserPreviewStatus,
        }, { url: `/web/tasks/${taskId}/playwright-preview`, status: "ready" });
        const anonymous = (await app.inject({ url: frameUrl })).statusCode;
        const detail = (await app.inject({ url: `/api/tasks/${taskId}`, headers: viewerHeaders })).statusCode;
        console.log(`docker-preview stage=${step} anonymous_status=${anonymous} nonmember_detail_status=${detail}`);
        assert.equal(anonymous, 401);
        assert.equal(detail, 404);
        previewSeen = true;
        const activeContainers = containers().split(/\s+/);
        assert.equal(activeContainers.length, dockerReview ? 3 : 2);
        const inspected = JSON.parse(execFileSync("docker", ["inspect", ...activeContainers], { encoding: "utf8" })) as Array<{
          Config: { Labels: Record<string, string>; Env: string[] };
          HostConfig: { NetworkMode: string };
          Mounts: Array<{ Source: string; Destination: string; RW: boolean }>;
        }>;
        const publisher = inspected.find(container => container.Config.Labels["io.dev-agent.playwright.publisher"] === taskId);
        const agent = inspected.find(container => container.Config.Labels["io.dev-agent.playwright.task"] === taskId);
        assert(publisher && agent);
        assert.equal(publisher.HostConfig.NetworkMode, "none");
        assert.equal(agent.HostConfig.NetworkMode, "none");
        assert(publisher.Mounts.some(mount => mount.Destination === "/run/ci-agent-playwright-preview" && mount.RW));
        assert(!agent.Mounts.some(mount => mount.Destination === "/run/ci-agent-playwright-preview" ||
          mount.Destination === "/run/ci-agent-playwright-egress.sock"));
        assert(agent.Mounts.some(mount => mount.Destination === "/run/ci-agent-playwright-command" && mount.RW));
        if (oauthWire) {
          assert(agent.Mounts.some(mount => mount.Destination === "/run/ci-agent-codex-oauth.sock" && !mount.RW));
          assert(agent.Mounts.some(mount => mount.Destination === dockerApprovedIssuePlanPath && !mount.RW));
          assert(!publisher.Mounts.some(mount => mount.Destination === "/run/ci-agent-codex-oauth.sock" || mount.Destination === dockerApprovedIssuePlanPath));
          assert(oauthWire.counts.accountChecks > 0);
          assert.equal(oauthWire.counts.refreshes, 1);
          const staging = oauthStaging.get(taskId);
          assert(staging);
          assert.equal(oauthWire.counts.responses, staging.responsesBefore + 1);
          console.log("Stock Codex completed native OAuth Responses with the refreshed credential and both task containers in network-none");
        }
        if (modelRelay) {
          assert(acceptedModelRequests > 0);
          assert(agent.Mounts.some(mount => mount.Destination === "/run/ci-agent-codex-responses.sock" && !mount.RW));
          if (dockerReview) {
            assert.equal((await app.inject({ url: frameUrl, headers: viewerHeaders })).statusCode, 404);
            for (const container of [agent, publisher]) {
              assert(!container.Config.Env.some(entry => [fixtureApiKey, user.accessToken, config.gitlabToken].some(secret => entry.includes(secret))));
            }
            assert(agent.Mounts.some(mount => mount.Source === reviewViewSnapshotPath(config.workspaceRoot, task)));
            assert(!agent.Mounts.some(mount => mount.Source === task.workspacePath || mount.Destination === dockerApprovedIssuePlanPath));
            assert(publisher.Mounts.some(mount => mount.Source === join(browserRoot, task.id) && mount.RW));
          } else {
            assert(agent.Mounts.some(mount => mount.Destination === dockerApprovedIssuePlanPath && !mount.RW));
          }
          assert(!publisher.Mounts.some(mount => mount.Destination === "/run/ci-agent-codex-responses.sock" ||
            mount.Destination === "/run/ci-agent-approved-issue-plan.md"));
        }
        if (copilotRelay) {
          assert(agent.Mounts.some(mount => mount.Destination === "/run/ci-agent/proxy-token" && !mount.RW));
          const scopedToken = issuedCopilotTokens.get(taskId);
          assert(scopedToken);
          assert.equal((await proxyTaskTokens.resolve(scopedToken))?.taskId, taskId);
        }
        if (status === "CANCELLED") {
          step = "cancel-active-browser-task";
          const cancelled = await cancelAsOwner();
          assert.equal(cancelled.statusCode, 200);
          assert.equal(cancelled.json().cancelled, true);
        } else {
          assert(task.workspacePath);
          const checkout = dockerReview ? reviewViewSnapshotPath(config.workspaceRoot, task) : task.workspacePath;
          await writeFile(join(checkout, ".fixture-preview-observed"), "observed");
        }
      } else {
        assert.equal(response.statusCode, 204);
      }
    }
    if (task.status === status) {
      // An earlier delivery can return while the replacement still has to report this task.
      const reportPending = expectOrdinaryIssueReport && hasRecoverableReportState(task.reportStatus);
      if (expectOrdinaryIssueReport && !reportPending) assert.equal(task.reportStatus, "REPORTED");
      if (reportPending || (waitForDelivery && !finishedTasks.has(taskId))) {
        await sleep(250);
        continue;
      }
      assert.equal(task.headSha, git.head);
      assert(task.workspacePath);
      if (modelRelay && browserTask) {
        assert(!(await readdir(config.workspaceRoot)).some(name => name.startsWith(".responses-")));
        if (copilotRelay) {
          const scopedToken = issuedCopilotTokens.get(taskId);
          assert(scopedToken);
          const replay = await app.inject({ method: "POST", url: `/proxy/copilot${copilotEndpoint}`,
            headers: { authorization: `Bearer ${scopedToken}` } });
          assert.equal(replay.statusCode, 401);
          console.log(`Docker Issue Worker revoked the scoped Copilot token after ${status}`);
        }
      }
      if (expectPreview) {
        if (!previewSeen) {
          const logs = await store.getLogs(taskId);
          const browserEntered = logs.some(log => log.message.includes("Task browser fixture used the scoped proxy"));
          const reasons = {
            staging: /browser egress staging|(?:ENOENT|EACCES).*?(?:realpath|mkdtemp)/i,
            bind: /invalid mount config|bind source path does not exist/i,
            owner: /could not start the task browser owner/,
          };
          const category = Object.entries(reasons).find(([, pattern]) => logs.some(log => pattern.test(log.message)))?.[0] ?? "unknown";
          const modelStage = logs.some(log => log.message.includes("failed step=stock-codex")) ? "stock-codex"
            : logs.some(log => log.message.includes("failed step=codex-gateway")) ? "codex-gateway" : "unknown";
          console.error(`docker-preview stage=${step} task_status=${task.status} browser_entered=${browserEntered} egress=${category}` +
            (modelRelay ? ` provider=${previewProvider?.actual ?? "unresolved"} model_stage=${modelStage}` +
              ` model_requests=${modelRequests} accepted_model_requests=${acceptedModelRequests}` : ""));
        }
        assert(previewSeen);
        assert.deepEqual(await readdir(join(browserRoot, ".playwright-preview")), []);
        assert(browserRequests > 0);
        assert.equal(refusedBrowserRequests, 0, "The Docker socket must reject an off-policy origin before reaching the upstream");
        assert.deepEqual(await readdir(join(browserRoot, ".playwright-egress")), [],
          "Task cleanup must remove the egress socket and its directory");
        if (status === "CANCELLED") await assertCancelledBrowserOutcome(task);
        else assert.equal((await app.inject({ url: frameUrl, headers: frameHeaders })).statusCode, 404);
        if (oauthWire) {
          step = "verify-native-oauth-staging-retirement";
          const staging = oauthStaging.get(taskId);
          assert(staging);
          for (const path of staging.paths) await assert.rejects(access(path), { code: "ENOENT" });
          assert((await store.getLogs(taskId)).some(log => log.message.includes(
            "Stock Codex used its native OAuth route and unrelated CONNECT origins were refused")));
          await oauthWire.assertRefreshed();
          console.log(`Ordinary isolated Docker Issue retired its stock native OAuth tunnel after ${status}`);
        }
      }
      if (dockerReview) return task;
      await assert.rejects(access(task.workspacePath), { code: "ENOENT" });
      assert.equal(containers(), "");
      console.log(`Docker Issue fixture: ${task.trigger} ${status}, workspace and container removed`);
      return task;
    }
    if (task.status !== "RUNNING" && task.status !== "PENDING") {
      if (expectPreview) {
        await logBrowserOutcome(task, previewSeen);
      }
      failure = "unexpected_terminal";
      throw new Error("Issue fixture reached an unexpected terminal status");
    }
    await sleep(250);
  }
  failure = "terminal_wait";
  throw new Error("Issue fixture Task exceeded the terminal wait");
}

async function logBrowserOutcome(task: Task, previewSeen: boolean): Promise<void> {
  const logs = await store.getLogs(task.id);
  const hasLog = (marker: string) => logs.some(log => log.message.includes(marker));
  const reason = task.errorMessage ?? "";
  const runnerExit = /^Runner exited with code (\d{1,3})(?::|$)/.exec(reason)?.[1];
  const failedPhase = /browser publisher|browser command relay/i.test(reason) ? "publisher" :
    runnerExit !== undefined ? "agent_exit" :
    reason.includes("approved plan artifact") ? "approval" :
    reason.includes("GitLab API") ? "gitlab" : "unclassified";
  const browserFailure = logs.map(log =>
    /Task browser fixture failed step=(proxy|open|fill|read|preview|native-oauth|review-isolation|review-commit|stock-codex|codex-gateway)\b(?: network=(ERR_[A-Z_]+))?(?: status=(\d{3}))?/.exec(log.message)).find(Boolean);
  const [, browserStep, browserNetworkError, browserHttpStatus] = browserFailure ?? [];
  console.error("playwright-preview outcome " + JSON.stringify({
    backend: "docker",
    previewSeen, failedPhase, runnerExit, browserStep, browserNetworkError, browserHttpStatus, browserRequests, refusedBrowserRequests,
    lastBrowserRefusal,
    ...(copilotRelay ? { provider: providerResolvedFromTask(task)?.actual, modelRequests, acceptedModelRequests } : {}),
    ...(oauthWire ? { nativeOAuth: oauthWire.counts } : {}),
    pageOperationConfirmed: hasLog("Task browser fixture confirmed the page operation before preview"),
    browserWorkflowFinished: hasLog("Task browser fixture used the scoped proxy"),
    plannedFirstFailure: hasLog("issue retry fixture stopped before writeback"),
    cleanRetryWorkspace: hasLog("issue retry observed a clean workspace"),
    publisherCleanupFailed: hasLog("task browser cleanup did not finish"),
    draftCount: git.drafts.length,
  }));
}

async function verifyConsoleProbe(db: NonNullable<typeof dockerDatabase>) {
  step = "verify-live-docker-credential-probe";
  const configForProbe = { ...config, codexExecutable: "/opt/fixture/hold-credential", gitlabOAuthClientId: "fixture-client",
    gitlabOAuthClientSecret: "synthetic-oauth-client-secret", gitlabUserTokenEncryptionKey: Buffer.alloc(32, 1).toString("base64") };
  const probeUser = new GitLabUserAuth(configForProbe, store);
  probeUser.authenticate = async () => user;
  const owner = createDockerCredentialProbeOwner(db);
  let starts = 0;
  const probeApp = await createEnforceServerApp({ config: configForProbe, store, queue, runner, userAuth: probeUser,
    dockerCredentialProbeOwner: async (claim, timeoutMs) => {
      const reservation = await owner(claim, timeoutMs);
      return { ...reservation, async bind(container) {
        if (!await reservation.bind(container)) return false;
        await reconcileDockerCredentialReservations(db);
        await assert.rejects(competingProbe(db, enforceCredentialId("codex")), { code: "credential_in_use" });
        starts++;
        return true;
      } };
    } });
  const credentialId = enforceCredentialId("codex");
  const headers = { cookie: viewerCookie, origin: configForProbe.publicBaseUrl };
  const verify = () => probeApp.inject({ method: "POST", url: `/api/credentials/${credentialId}/verify`, headers });
  const loginUrl = `/api/credentials/${credentialId}/interactive-login`;
  const login = () => probeApp.inject({ method: "POST", url: loginUrl, headers });
  try {
    const before = await store.getCredential(credentialId);
    const manualReservation = await competingProbe(db, enforceCredentialId("codex"));
    try {
      const blocked = await verify();
      assert.equal(blocked.statusCode, 409);
      assert.equal(blocked.json().code, "credential_in_use");
      const blockedLogin = await login();
      assert.equal(blockedLogin.statusCode, 409);
      assert.equal(blockedLogin.json().code, "credential_in_use");
      assert.equal(starts, 0);
      assert.equal(containers(), "");
      assert.deepEqual(await store.getCredential(credentialId), before);
    } finally {
      assert.equal(await manualReservation.releaseUnbound(), true);
    }
    const accepted = await verify();
    assert.equal(accepted.statusCode, 200);
    assert.equal(accepted.json().verified.ok, true);
    assert.equal(starts, 1);
    assert.equal(await db.axCredentialReservation.count({ where: { key: credentialKey } }), 0);
    assert.equal(containers(), "");
    console.log("Docker OAuth console probe verified shared ownership and exact retirement");
    const live = await login();
    assert.equal(live.statusCode, 201);
    assert.equal(starts, 2);
    await assert.rejects(competingProbe(db, enforceCredentialId("codex")), { code: "credential_in_use" });
    assert.equal((await verify()).statusCode, 409);
    const stopped = await probeApp.inject({ method: "DELETE", url: loginUrl + "?abandon=1", headers });
    assert.equal(stopped.statusCode, 204);
    assert.equal(await db.axCredentialReservation.count({ where: { key: credentialKey } }), 0);
    assert.equal(containers(), "");
    const result = await probeApp.inject({ method: "GET", url: loginUrl, headers });
    assert.equal(result.json().session?.verified?.code, "login_abandoned");
    console.log("Docker interactive OAuth login verified shared ownership and exact retirement");
  } finally {
    await probeApp.interactiveLogin.closeAll();
    await probeApp.close();
  }
}

function fixtureMergeRequest(head: string) {
  const project = { id: 1, path_with_namespace: "synthetic/project", default_branch: "main" };
  const mergeRequest = {
    id: 1, iid: 1, project_id: 1,
    source_project_id: git.sourceProjectId, target_project_id: project.id, source_branch: "feature", target_branch: "main",
    source: { id: git.sourceProjectId, path_with_namespace: git.sourceProjectPath, default_branch: "main" },
    target: project, last_commit: { id: head },
  };
  return { project, mergeRequest };
}

async function queueMergeRequestNote(note: string) {
  step = "mr-webhook";
  const { project, mergeRequest } = fixtureMergeRequest(git.head);
  const response = await app.inject({ method: "POST", url: "/gitlab/webhook",
    headers: { "x-gitlab-token": "synthetic-issue-webhook" }, payload: {
      object_kind: "note", event_type: "note", user: { id: user.id, username: user.username },
      project, merge_request: { ...mergeRequest, state: "opened" },
      object_attributes: { id: 101, note, action: "create", noteable_type: "MergeRequest" },
    } });
  assert.equal(response.statusCode, 200);
  const queued = response.json<{ status: string; taskId?: string }>();
  assert.equal(queued.status, "queued", response.body);
  assert(queued.taskId);
  return queued.taskId;
}

async function assertIssueImplementationCleanup(task: Task, fileName: string, approved: IssuePlanArtifact) {
  assert(task.workspacePath);
  const filePath = join(task.workspacePath, fileName);
  step = "verify-implementation-workspace-discard";
  await assert.rejects(access(filePath), { code: "ENOENT" });
  step = "verify-implementation-gitlab-report";
  const reported = await store.getTask(task.id);
  assert(reported?.status === task.status);
  assert.equal(reported.reportStatus, "REPORTED");
  const note = git.notes.find(note => String(note.id) === reported.statusNoteId);
  assert(note?.body.includes(task.id) && note.body.includes(`- 状态: \`${task.status}\``));
  step = "verify-implementation-plan-links";
  const detail = await app.inject({ url: `/api/tasks/${task.id}?expectedBackend=docker` });
  assert.equal(detail.statusCode, 200);
  const visible = detail.json().task;
  assert.equal(visible.id, task.id);
  assert.equal(visible.headSha, task.headSha);
  assert.equal(visible.payload.approvedPlan.publicSourceUrl, approved.publicSourceUrl);
  const archivePath = `/web/plans/${approved.id}`;
  assert.deepEqual(visible.approvedIssuePlan, { artifactId: approved.id, planHash: approved.planHash, archivePath });
  assert(note.body.includes(`[已批准计划 · ${approved.planHash.slice(0, 8)}](${config.publicBaseUrl}${archivePath})`));
  assert(!note.body.includes(approved.publicSourceUrl));
  console.log(`Ordinary Docker Issue implementation ${task.status} discarded its workspace and retained the approved version in the original note and task detail`);
}

async function verifyIssuePlan() {
  if (dockerDatabase) {
    await verifyConsoleProbe(dockerDatabase);
    step = "reject-docker-while-probe-owns-credential";
    const manualReservation = await competingProbe(dockerDatabase, enforceCredentialId("codex"));
    try {
      const blocked = await command("/plan revise Verify credential exclusion.", 100, "FAILED");
      assert.match(blocked.errorMessage ?? "", /native Codex credential is already in use/);
      assert.equal(dockerBinds, 0);
    } finally {
      assert.equal(await manualReservation.releaseUnbound(), true);
    }
  }
  step = "initial-plan";
  const initialPlan = "/plan revise Draft an implementation plan.";
  const initial = await command(observeIssuePlanWorkspace
    ? `${initialPlan} ${ISSUE_PLAN_WORKSPACE_OBSERVATION.promptMarker}` : initialPlan, 101, "COMPLETED");
  if (observeIssuePlanWorkspace) {
    step = "verify-plan-prepared-workspace";
    assert(initial.issue && initial.workspacePath);
    assert.equal(basename(initial.workspacePath), `${initial.project.id}-issue-${initial.issue.iid}-${initial.id}`);
    step = "verify-plan-route-and-report";
    assert.equal(initial.reportStatus, "REPORTED");
    assert.equal(taskExecutionEvidence(initial, await store.listAuditEvents({ taskId: initial.id })).backend, "docker");
    step = "verify-plan-persisted-workspace-observation";
    const observation = extractLatestIssuePlanWorkspaceChanges(await store.getLogs(initial.id));
    const fileName = ISSUE_PLAN_WORKSPACE_OBSERVATION.fileName;
    assert(observation);
    assert.equal(observation.preparedHeadSha, initial.headSha);
    assert.equal(observation.currentHeadSha, initial.headSha);
    assert(!observation.headChanged && observation.entries.some(entry => entry.path === fileName && entry.status === "??"));
    step = "verify-plan-gitlab-workspace-observation";
    const note = git.notes.find(note => String(note.id) === initial.statusNoteId);
    assert(note?.body.includes(initial.id) && note.body.includes("计划阶段工作区变更") && note.body.includes(fileName));
    console.log(`Ordinary Docker Issue plan observed the pinned workspace, reported its change and discarded the workspace`);
  }
  const initialArtifact = await store.getIssuePlanArtifactForTask(initial.id);
  assert(initialArtifact);
  const artifactOnlyLine = `Task: ${initial.id}`;
  assert((await readFile(initialArtifact.sourcePath, "utf8")).split("\n").includes(artifactOnlyLine));
  assert(!(await store.getLogs(initial.id)).some(log => log.message.split("\n").includes(artifactOnlyLine)));
  assert(!git.notes.some(note => note.body.split("\n").includes(artifactOnlyLine)));
  step = "revise-plan";
  const second = await command(`/plan revise Include a rollback step.`, 102, "COMPLETED");
  const secondArtifact = await store.getIssuePlanArtifactForTask(second.id);
  assert(secondArtifact && secondArtifact.id !== initialArtifact.id);
  assert.deepEqual(runnerContextReuseFromPayload(second.payload)?.previous?.artifactId, initialArtifact.id);
  assert((await store.getLogs(second.id)).some(log => log.message.includes("issue revision received the prior Markdown")),
    "The second revision received the artifact reference but not the prior Markdown-only line");
  const marker = "# Issue #7 Implementation Plan";
  const markdown = await readFile(secondArtifact.sourcePath, "utf8");
  assert(markdown.startsWith(marker));
  assert.equal(planHash(markdown), secondArtifact.planHash);
  assert(!(await store.getLogs(second.id)).some(log => log.stream === "stdout" && log.message.includes(marker)));

  if (copilotRelay) {
    const credential = await store.createCredential({ method: "copilot", label: "Synthetic Playwright Copilot", ownerGitlabUserId: user.id,
      ownerUsername: user.username, encryptedMaterial: Buffer.from(encrypt(copilotIdentity, encryptionKey)) });
    copilotCredentialId = credential.id;
    await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: "codex", targetKind: "project", targetRef: "1",
      boundByUserId: user.id, modelMapping: { model: copilotModel } });
  }

  if (cancelPlaywright) {
    step = "approve-before-live-cancellation";
    await command("/plan approve", 103, "CANCELLED");
    console.log("Docker Issue Worker removed the cancelled browser and retained protected playback");
  } else {
    step = "first-approval";
    const failed = await command("/plan approve", 103, "FAILED");
    const expectedFailure = (await store.getLogs(failed.id)).some(log => log.message.includes("issue retry fixture stopped before writeback"));
    if (playwright && !expectedFailure) await logBrowserOutcome(failed, true);
    assert(expectedFailure);
    assert.deepEqual(git.drafts, []);
    if (observeIssuePlanWorkspace) await assertIssueImplementationCleanup(failed, ".failed-issue-implementation", secondArtifact);
    step = "retry-approval";
    const boundBefore = dockerBinds;
    const retry = await command("/plan approve", 104, "COMPLETED");
    assert.notEqual(retry.id, failed.id);
    assert((await store.getLogs(retry.id)).some(log => log.message.includes("issue retry observed a clean workspace")));
    if (observeIssuePlanWorkspace) await assertIssueImplementationCleanup(retry, IMPLEMENTATION_FILE_NAME, secondArtifact);
    for (const task of [failed, retry]) {
      const approved = (task.payload as { approvedPlan: { artifactId: string; planHash: string; previousTaskId?: string } }).approvedPlan;
      assert.equal(approved.artifactId, secondArtifact.id);
      assert.equal(approved.planHash, secondArtifact.planHash);
      assert.equal(approved.previousTaskId, task.id === retry.id ? failed.id : undefined);
    }
    assert.equal(git.drafts.length, 1);
    const branch = `ci-agent/issue-7-task-${retry.id.slice(0, 8)}`;
    assert.equal(git.drafts[0]?.source_branch, branch);
    assert.match(git.show(branch, "E2E_IMPLEMENTATION.md"), /Generated deterministically by fake-codex/);
    assert.equal((await store.getIssuePlanArtifact(secondArtifact.id))?.draftMergeRequestIid, 1);
    if (recoverIssue) {
      step = "verify-recovered-issue";
      assert.equal(dockerBinds - boundBefore, 1);
      assert.equal(git.drafts[0]?.sha, git.revision(branch));
      assert(String(git.drafts[0]?.description).includes(`Approved plan: \`${secondArtifact.planHash}\``));
      assert(String(git.drafts[0]?.description).includes(`Implementation task: \`${retry.id}\``));
      const events = git.issueEvents;
      for (const write of ["push-attempt", "push", "draft"]) assert.equal(events.filter(event => event === write).length, 1);
      assert(events.slice(events.indexOf("push") + 1, events.indexOf("draft")).includes("read-head"));
      assert(events.slice(events.indexOf("draft") + 1).includes("read-draft"));
      console.log("Docker Issue recovered both lost replies on the original approved task with one execution, one push and one Draft.");
    }
    if (observeIssuePlanWorkspace) console.log(`Ordinary Docker Issue approval retry published exactly one Draft MR`);
    if (playwright) {
      step = "verify-task-browser-artifacts";
      for (const task of [failed, retry]) {
        step = "verify-task-browser-action";
        assert((await store.getLogs(task.id)).some(log => log.message.includes("Task browser fixture used the scoped proxy")));
        const browserStage = task === failed ? "first" : "retry";
        step = "verify-browser-manifest-" + browserStage;
        const taskDir = join(browserRoot, task.id);
        execFileSync("sudo", ["chown", "-R", fixtureUid, taskDir]);
        const receipt = await readBrowserArtifacts(taskDir);
        assert(receipt.available);
        step = "verify-two-browser-recordings-" + browserStage;
        const opens = receipt.operations.filter(operation => operation.action === "open");
        assert.equal(opens.length, 2);
        assert.equal(new Set(opens.map(operation => operation.sessionId)).size, 2);
        const headers = { cookie: ownerCookie };
        const detail = await app.inject({ url: `/api/tasks/${task.id}`, headers });
        assert.equal(detail.statusCode, 200);
        const published = detail.json().browserArtifacts.operations as Array<{ action: string; sessionId: string; videoUrl?: string }>;
        for (const open of opens) {
          assert(open.screenshotPath && open.videoPath?.endsWith("/videos/session.webm"));
          const timeline = receipt.operations.filter(operation => operation.sessionId === open.sessionId);
          assert(timeline.some(operation => operation.action === "end" && operation.status === "ok"));
          assert(timeline.some(operation => operation.action === "fill" && Number.isFinite(operation.videoTimeMs)));
          const png = await readFile(join(taskDir, open.screenshotPath));
          assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
          const recording = join(taskDir, open.videoPath);
          const playbackImage = process.env.ISSUE_PLAN_PLAYBACK_IMAGE;
          const decode = (input: string) => ["-nostdin", "-v", "error", "-xerror", "-i", input, "-map", "0:v:0", "-f", "null", "-"];
          const decodeOptions: ExecFileSyncOptions = { timeout: 30_000, stdio: ["ignore", "ignore", "pipe"] };
          if (playbackImage) {
            assert.match(playbackImage, /^sha256:[a-f0-9]{64}$/);
            execFileSync("docker", ["run", "--rm", "--pull=never", "--network", "none", "--read-only",
              "--cap-drop", "ALL", "--user", fixtureUid, "--mount", `type=bind,source=${recording},target=/recording.webm,readonly`,
              "--entrypoint", "ffmpeg", playbackImage, ...decode("/recording.webm")], decodeOptions);
          } else {
            execFileSync("ffmpeg", decode(recording), decodeOptions);
          }
          const url = published.find(operation => operation.sessionId === open.sessionId && operation.action === "open")?.videoUrl;
          assert(url);
          assert.equal((await app.inject({ url })).statusCode, 401);
          assert.equal((await app.inject({ url, headers: { cookie: viewerCookie } })).statusCode, 404);
          const playback = await app.inject({ url, headers: { ...headers, range: "bytes=0-3" } });
          assert.equal(playback.statusCode, 206);
          assert.equal(playback.headers["content-type"], "video/webm");
          assert.match(String(playback.headers["content-range"]), /^bytes 0-3\/[1-9][0-9]+$/);
          assert.equal(playback.rawPayload.toString("hex"), "1a45dfa3");
        }
      }
      console.log(
        "Docker task browser fixture finalized two task-owned recordings before removing their containers");
    }
    console.log(`Docker Issue fixture completed image=${image} base=${git.head} drafts=1`);
  }
  if (dockerDatabase) {
    assert(dockerBinds >= 4);
    assert.equal(await dockerDatabase.axCredentialReservation.count({ where: { key: credentialKey } }), 0);
    console.log("Ordinary Docker Issue workers bound and released the shared native credential key");
  }
}

async function verifyDockerReview() {
  await store.updateProjectSettings(1, { reviewVisualVerification: true, reviewVisualRules: {
    all: true, promptKeywords: [], mrKeywords: [], mrLabels: [], issueLabels: [],
  } });
  const note = "/review --integration";
  const taskId = await queueMergeRequestNote(note);
  step = "docker-review-browser";
  const task = await waitForTask(taskId, note, "COMPLETED");
  assert.equal(task.trigger, "SLASH_REVIEW");
  assert(task.workspacePath && task.containerId);
  await assert.rejects(access(reviewViewSnapshotPath(config.workspaceRoot, task)), { code: "ENOENT" });
  assert.equal((await readFile(join(task.workspacePath, "seed.txt"), "utf8")).trim(), git.show("feature", "seed.txt"));
  const retained = await store.getMergeRequestLifecycle(1, 1);
  assert.equal(retained?.containerId, task.containerId);
  assert.equal(retained?.workspacePath, task.workspacePath);
  const remaining = execFileSync("docker", ["ps", "-a", "--filter", `ancestor=${image}`, "--format", "{{.Names}}"], { encoding: "utf8" });
  assert.equal(remaining.trim(), task.containerId);

  step = "docker-review-screenshot";
  const headers = { cookie: ownerCookie };
  const detail = await app.inject({ url: `/api/tasks/${taskId}`, headers });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().substrateVisualVerification, "enabled");
  assert.equal(detail.json().substrateVisualVerificationTrigger, "all");
  const { operations } = detail.json<{ browserArtifacts: BrowserArtifactsPreview }>().browserArtifacts;
  const opened = operations.find(operation => operation.action === "open");
  assert(opened?.screenshotUrl && opened.videoUrl);
  assert(operations.some(op => op.sessionId === opened.sessionId && op.action === "end" && op.status === "ok"));
  assert.equal((await app.inject({ url: opened.screenshotUrl, headers: { cookie: viewerCookie } })).statusCode, 404);
  const png = await app.inject({ url: opened.screenshotUrl, headers });
  assert.equal(png.statusCode, 200);
  assert.equal(png.rawPayload.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  await verifyNextBrowserClaims(store, taskId, "docker");
  await closeMergeRequest(git.head);
  console.log("Docker MR review verified the pinned checkout, private preview, task PNG and browser shutdown");
}

async function verifyDockerRebase() {
  assert(dockerDatabase);
  const unchanged = dockerCommits && process.argv.includes("--unchanged");
  const recover = recoverCommits;
  const tree = git.sourceTree();
  let prepared: ReturnType<typeof readCommitsPublication>;
  let publications = 0;
  if (dockerCommits) {
    assert.equal(git.sourceCount(), 2);
    git.beforePush(async () => {
      const running = await store.getTask(taskId);
      assert(running?.runOwner && running.status === "RUNNING");
      assert.equal(await dockerDatabase.axCredentialReservation.count({ where: {
        taskId, key: "docker-mr-worker:" + running.runOwner, dockerWorkspaceProjectId: 1, dockerWorkspaceMergeRequestIid: 1,
      } }), 1);
      prepared = readCommitsPublication(running);
      assert(prepared && prepared.key === "dockerCommitsPublication" && !prepared.published);
      assert.equal(prepared.intent.actorId, user.id);
      assert.equal(prepared.intent.projectId, 1);
      assert.equal(prepared.intent.sourceProjectId, git.sourceProjectId);
      assert.equal(prepared.sourceBranch, "feature");
      assert.equal(prepared.targetBranch, "main");
      assert.equal(prepared.sourceSha, git.head);
      assert.equal(prepared.targetSha, git.targetHead);
      assert.equal(prepared.intent.candidateTree, tree);
      assert.equal(git.revision("feature"), git.head);
    });
    const publish = workspaceProvider.publishVerifiedRebase.bind(workspaceProvider);
    workspaceProvider.publishVerifiedRebase = async input => {
      publications++;
      assert(input.auth.token === user.accessToken);
      const result = await publish(input);
      if (recover) throw new TypeError("Fixture dropped the successful push acknowledgement");
      return result;
    };
  }
  const taskId = await queueMergeRequestNote(unchanged ? "/ci-commits fixture-unchanged"
    : recover ? "/ci-commits 合并为一笔提交" : dockerCommits ? "/ci-commits" : "/ci-rebase --no-inherit-context");
  step = "rebase-source-project";
  const queuedTask = await store.getTask(taskId);
  assert.equal(queuedTask?.mergeRequest?.sourceProject?.id, git.sourceProjectId);
  assert.equal(queuedTask?.mergeRequest?.sourceProject?.pathWithNamespace, git.sourceProjectPath);
  const deadline = AbortSignal.timeout(120_000);
  step = "docker-rebase-execution";
  while (!finishedTasks.has(taskId)) await sleep(250, undefined, { signal: deadline });
  if (recover) {
    assert(droppedReport);
    assert.equal((await store.getTask(taskId))?.reportStatus, "PENDING");
    await reconcileRetainedDockerReportRetries(dockerDatabase, queue);
    while (hasRecoverableReportState((await store.getTask(taskId))?.reportStatus)) await sleep(250, undefined, { signal: deadline });
    await worker.processTask(taskId);
    await worker.processReportRetry(taskId, new Date());
  }
  const task = await store.getTask(taskId);
  assert(task);
  if (dockerCommits) {
    const corrections = (await store.getLogs(taskId)).filter(log => log.stream === "system" && log.message.includes("正在自动纠正提交整理结果"));
    assert.equal(corrections.length, unchanged ? 2 : recover ? 1 : 0);
  }
  if (unchanged) {
    assert.equal(task.status, "FAILED");
    assert.equal(task.reportStatus, "REPORTED");
    assert.equal(publications, 0);
    assert.equal(readCommitsPublication(task), undefined);
    assert.equal(git.authorizedPushes, 0);
    assert.equal(git.revision("feature"), git.head);
    assert.equal(git.sourceCount(), 2);
    assert.equal(git.notes.length, 1);
    assert(git.notes.some(note => note.body.includes("源分支提交未变化")));
    assert(!git.notes.some(note => note.body.includes("已整理提交:")));
    assert.equal(await dockerDatabase.axCredentialReservation.count({ where: { taskId } }), 0);
    await closeMergeRequest(git.head);
    console.log("Docker /ci-commits refused false success and reported the unchanged fork");
    return;
  }
  if (task.status !== "COMPLETED" || !task.containerId) {
    const logs = await store.getLogs(taskId);
    const diagnostics = logs.filter(log => log.stream === "system" || log.stream === "stderr").slice(-8).map(log =>
      log.message.replaceAll(user.accessToken, "[fixture credential]").replaceAll(config.gitlabToken, "[fixture credential]").slice(0, 240));
    console.log("Docker rebase terminal", JSON.stringify({
      route: savedRunnerRoute(task), status: task.status, reportStatus: task.reportStatus, diagnostics,
    }));
  }
  assert.equal(task.trigger, dockerCommits ? "CI_COMMITS" : "CI_REBASE");
  assert.equal(task.status, "COMPLETED");
  step = "docker-rebase-placement";
  assert.equal(taskExecutionEvidence(task, await store.listAuditEvents({ taskId: task.id })).backend, "docker");
  assert(task.containerId);
  const containerImage = execFileSync("docker", ["container", "inspect", "--format", "{{.Image}}", task.containerId], {
    encoding: "utf8",
  }).trim();
  assert.equal(containerImage, image);
  step = "docker-rebase-push";
  const pushed = git.revision("feature");
  if (dockerCommits) {
    assert.equal(execFileSync("docker", ["container", "inspect", "--format", "{{.HostConfig.NetworkMode}}", task.containerId],
      { encoding: "utf8" }).trim(), "none");
    assert.equal(publications, 1);
    assert(prepared && prepared.candidateSha === pushed);
    assert.deepEqual(readCommitsPublication(task), { ...prepared, published: true });
    assert.equal(task.reportableHeadSha, pushed);
    assert.equal(task.reportableGeneration, task.generation);
    assert.equal(git.sourceTree(), tree);
    assert.equal(git.sourceCount(), 1);
    assert.equal(git.notes.length, 1);
    assert(git.notes[0]?.body.includes(`<!-- ci-agent:commits-task=${taskId} -->`));
  }
  assert.equal(git.targetRevision("main"), git.targetHead);
  assert.equal(git.targetRevision("feature"), git.head);
  assert.equal(git.show("feature", "seed.txt"), "synthetic review change");
  if (staleDockerRebase) {
    assert(git.sourceMoved && git.concurrentHead);
    assert.equal(pushed, git.concurrentHead);
    assert.equal(git.authorizedPushes, 0);
  } else {
    assert.notEqual(pushed, git.head);
    assert.equal(git.sourceParent(), dockerCommits ? git.base : git.targetHead);
    if (!dockerCommits) assert.equal(git.show("feature", "target-only.txt"), "target-only change");
    assert.equal(git.authorizedPushes, 1);
  }
  step = "docker-rebase-report";
  assert.equal(task.reportStatus, "REPORTED");
  const expectedReport = dockerCommits ? `已发布整理后的提交 \`${pushed}\`` : staleDockerRebase ? "无法安全 rebase:" : `已完成 rebase: ${pushed}`;
  assert(git.notes.some(note => note.body.includes(expectedReport)));
  if (recover) {
    step = "docker-commits-writer-recovery";
    assert.equal(await dockerDatabase.axCredentialReservation.count({ where: {
      taskId, backend: "docker", executionJson: { equals: { workspaceWriter: "worker" } },
    } }), 1);
    await reconcileDockerCredentialReservations(dockerDatabase);
    assert.equal(git.authorizedPushes, 1);
    assert.equal(git.notes.length, 1);
  }
  assert.equal(await dockerDatabase.axCredentialReservation.count({ where: { taskId } }), 0);
  await closeMergeRequest(pushed);
  if (recover) console.log("Docker /ci-commits corrected the unchanged first attempt and recovered a lost push acknowledgement without duplicate pushes or notes");
  console.log(dockerCommits ? `Docker /ci-commits verified MR webhook, two commits to one, same tree, original base, fork push and report ${pushed}`
    : staleDockerRebase ? "Docker rebase reported a stale lease without pushing and retired the workspace"
    : "Docker rebase verified the ordinary comment, one authorized fork push, report, and cleanup");
}

async function closeMergeRequest(head: string) {
  step = "docker-mr-close-webhook";
  const { project, mergeRequest } = fixtureMergeRequest(head);
  const close = await app.inject({
    method: "POST", url: "/gitlab/webhook",
    headers: { "x-gitlab-token": "synthetic-issue-webhook" },
    payload: {
      object_kind: "merge_request", event_type: "merge_request", user: { id: user.id, username: user.username },
      project, object_attributes: { ...mergeRequest, state: "closed", action: "close" },
    },
  });
  if (close.statusCode !== 200) console.log(`Docker MR close webhook HTTP ${close.statusCode}`);
  assert.equal(close.statusCode, 200);
  assert.equal(close.json().status, "lifecycle_closed");
  step = "docker-mr-cleanup";
  assert.equal(containers(), "");
}

try {
  if (dockerRebase) await verifyDockerRebase();
  else if (dockerReview) await verifyDockerReview();
  else await verifyIssuePlan();
} catch (error) {
  failedScenario = true;
  const category = error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name) ? "deadline" : failure;
  writeSync(1, `issue-plan-fixture failure step=${step} category=${category}\n`);
  process.exitCode = 1;
} finally {
  // Job teardown owns the isolated cluster. Preserve the scenario verdict
  // even if a stuck Worker cannot complete its client shutdown.
  const cleanupDeadline = setTimeout(() => {
    writeSync(1, "issue-plan-fixture shutdown=deadline\n");
    process.exit(1);
  }, 15_000);
  try {
    const alwaysClose = [() => worker.shutdown(5_000), () => queue.close(), () => app.close(),
      () => git.close(), () => dockerDatabase?.$disconnect(), () => oauthWire?.close(), () => {
        if (!browserProxy) return;
        browserProxy.closeAllConnections();
        return new Promise<void>(resolve => browserProxy.close(() => resolve()));
      }, async () => {
        if (playwright) execFileSync("sudo", ["chown", "-R", fixtureUid, browserRoot]);
        if ((dockerRebase || dockerReview) && existsSync(config.workspaceRoot)) {
          // Git can create .git directories as root inside the bind mount.
          execFileSync("sudo", ["chown", "--no-dereference", "-R", fixtureUid, config.workspaceRoot]);
        }
        try {
          await rm(root, { recursive: true, force: true });
        } catch (error) {
          if (!oauthWire) throw error;
          const { code, path } = error as NodeJS.ErrnoException;
          const isWithin = (directory: string) => path === directory || path?.startsWith(directory + "/");
          if (code === "EACCES" && isWithin(codexAuth)) {
            // Stock Codex can create private directories as the Runner UID in the mounted fixture home.
            execFileSync("sudo", ["chown", "--no-dereference", "-R", fixtureUid, codexAuth], { stdio: "ignore", timeout: 5_000 });
            console.log("Fixture cleanup recovered host ownership in the synthetic native OAuth home");
            return await rm(root, { recursive: true, force: true });
          }
          const area = isWithin(codexAuth) ? "native-oauth" : isWithin(browserRoot) ? "browser" :
            isWithin(config.workspaceRoot) ? "workspace" : "staging";
          if (!failedScenario) writeSync(1, `issue-plan-fixture shutdown_area=${area}\n`);
          throw error;
        }
      }];
    for (const close of alwaysClose) {
      try {
        await close();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const errno = typeof code === "string" && /^[A-Z0-9_]{2,32}$/.test(code) ? code : "unknown";
        if (!failedScenario) writeSync(1, `issue-plan-fixture shutdown=failed errno=${errno}\n`);
        process.exitCode = 1;
      }
    }
  } finally {
    clearTimeout(cleanupDeadline);
  }
}
