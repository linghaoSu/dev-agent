import assert from "node:assert/strict";
import { execFileSync, fork, type ExecFileSyncOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync, writeSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { readBrowserArtifacts } from "../../apps/server/src/browser-artifacts.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { resolveCredentialInjection } from "../../apps/server/src/credential-injection.ts";
import { savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import { readAxRebasePublication } from "../../apps/server/src/runtime/ax/workspace/ax-rebase-publication.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { taskAxSandboxRef } from "../../apps/server/src/runtime/ax/task/sandbox.ts";
import { acquireAxManualCredentialReservation, axNativeCredentialKey, AxCredentialBusyError, claimAxSandboxIdleSuspend,
  readAxMrAgentResult, releaseAxManualCredentialReservation, releaseAxSandboxIdleSuspend } from "../../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { persistAxCredentialRefresh } from "../../apps/server/src/runtime/ax/credentials/ax-credential-refresh.ts";
import { readAxWorkerCapacityWait } from "../../apps/server/src/runtime/ax/task/refusal.ts";
import { writeCredentialMaterial } from "../../apps/server/src/credential-storage.ts";
import { createCodexApiKeyCredentialDelivery, createCopilotCredentialDelivery, createCredentialDeliveryRegistry } from "../../apps/server/src/credential-delivery.ts";
import { createCopilotRouteProbe } from "../../apps/server/src/credential-gate.ts";
import { createCredentialResolverCache } from "../../apps/server/src/credential-resolver.ts";
import { runnerContextReuseFromPayload } from "../../apps/server/src/context-reuse.ts";
import { planHash } from "../../apps/server/src/plan-artifacts.ts";
import { COPILOT_API_BASE, CopilotAuthManager } from "../../apps/server/src/provider-auth.ts";
import { activePlaywrightPreviewLease } from "../../apps/server/src/ports/playwright-preview.ts";
import { providerResolvedFromTask } from "../../apps/server/src/provider-config.ts";
import { databaseClock, PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { axBrowserPublisherRef, createBoundAxBrowserPreviewFrames } from "../../apps/server/src/runtime/ax/browser-publisher.ts";
import { AX_WORKSPACE_EXECUTION_PREFIX, readAxPreparedWorkspace } from "../../apps/server/src/runtime/ax/workspace/ax-workspace.ts";
import { axIssueWorkspaceWriterKey, axWorkspaceWriterKey, findAxWorkspaceWriterRow } from "../../apps/server/src/runtime/ax/workspace/ax-workspace-writer.ts";
import type { TaskControlledStopAttestation } from "../../apps/server/src/task-controlled-retention.ts";
import type { ControlledRuntimeRecord } from "../../apps/server/src/task-control-types.ts";
import { projectControlledJournal } from "../../apps/server/src/task-control-coordinator.ts";
import type { TaskControlState } from "../../apps/server/src/task-control.ts";
import type { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import { loadAxBackend, workerCredentialHooks } from "../../apps/server/src/startup-steps.ts";
import { createDockerCredentialProbeOwner, createDockerDisposableCredentialOwner, reconcileDockerCredentialReservations } from "../../apps/server/src/runtime/docker/credential-reservation.ts";
import { dockerApprovedIssuePlanPath } from "../../apps/server/src/runtime/docker/task-runtime.ts";
import { hasRecoverableReportState, hasTerminalStatusNoteRecoveryState, InMemoryStore } from "../../apps/server/src/store.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createTaskLaunchGate } from "../../apps/server/src/task-launch-request.ts";
import { encrypt } from "../../apps/server/src/token-cipher.ts";
import { createWorkerPreparationDependencies } from "../../apps/server/src/worker.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { extractLatestIssuePlanWorkspaceChanges } from "../../apps/server/src/workspace-changes.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { startDockerCodexOAuthEgress } from "../../packages/runner/src/docker-codex-oauth-egress.ts";
import { isAxReadFileNotFoundError, readAxExecutionReceipt } from "../../packages/runner/src/ax/execution.ts";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";
import type { Task, TaskStatus } from "../../packages/shared/src/types.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { enforceCredentialId, enforceWorkerDeps } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";
import { IMPLEMENTATION_FILE_NAME, ISSUE_PLAN_WORKSPACE_OBSERVATION } from "../../tests/e2e/fixtures/fake-agent/scenarios.mjs";
import { startIssueGitLab } from "./gitlab.mts";
import { startFixtureCodexOAuthWire } from "./codex-oauth-wire.mts";
import { startBrowserFixtureSocks } from "./browser-socks.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const useAx = process.argv.includes("--ax");
const playwright = process.argv.includes("--playwright");
const axCredentialExclusion = process.argv.includes("--ax-credential-exclusion");
assert(!axCredentialExclusion || useAx);
const controlledRebase = process.argv.includes("--controlled-rebase");
const controlledSubagents = process.argv.includes("--controlled-subagents");
assert(!controlledSubagents || (controlledRebase && process.env.FIXTURE_AX_CONTROLLED_SUBAGENTS === "1"));
const dockerRebase = process.argv.includes("--docker-rebase");
const staleDockerRebase = process.argv.includes("--stale-source");
assert(!staleDockerRebase || dockerRebase);
const axRebase = process.argv.includes("--rebase") || controlledRebase;
const rebase = axRebase || dockerRebase;
if (rebase) assert(useAx === axRebase && !playwright);
const observeIssuePlanWorkspace = !rebase && !playwright;
const cancelPlaywright = process.argv.includes("--cancel-playwright");
const axBrowser = useAx && playwright;
if (cancelPlaywright) assert(playwright, "Cancellation requires Playwright");
if (useAx && playwright) assert.equal(process.env.FIXTURE_AX_PLAYWRIGHT, "1");
const dockerPreview = playwright && !useAx;
const codexRelay = process.argv.includes("--codex-relay");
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
const axHost = useAx ? process.env.AX_ISSUE_PLAN_HOST : undefined;
if (useAx) assert(axHost, "The disposable AX Issue run requires the verified Kind node gateway");
const image = axHost ? process.env.AX_RUNNER_IMAGE : process.env.ISSUE_PLAN_FIXTURE_IMAGE;
assert(image && (axHost ? /^localhost:5001\/ax-controlled-rollout-native@sha256:[a-f0-9]{64}$/ : /^sha256:[a-f0-9]{64}$/).test(image));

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
if (controlledRebase) await writeCredentialMaterial(codexAuth, "codex", "apiKey", "fixture-native-api-key");
else if (codexRelay) await writeCredentialMaterial(codexAuth, "codex", "apiKey", fixtureApiKey);
else if (axCredentialExclusion) await writeFile(join(codexAuth, "auth.json"), JSON.stringify({ tokens: {
  access_token: "synthetic-initial-access", refresh_token: "synthetic-initial-refresh",
} }), { mode: 0o600 });
else if (axHost) await writeFile(join(codexAuth, "auth.json"), "{}", { mode: 0o600 });

async function hasCanonicalOAuth(stage: "docker" | "ax") {
  const { tokens } = JSON.parse(await readFile(join(codexAuth, "auth.json"), "utf8"));
  return tokens?.access_token === `synthetic-${stage}-access` && tokens.refresh_token === `synthetic-${stage}-refresh`;
}
// The ordinary case uses a fork; the controlled case retains same-project coverage.
const rebaseMode = staleDockerRebase ? "stale-fork" : rebase && !controlledRebase ? "fork" : rebase;
const git = await startIssueGitLab(repoRoot, rebase, 1, axHost, rebaseMode);
const fixtureBrowserOrigin = axBrowser ? "http://localhost" : "http://issue-browser.invalid";
const fixtureBrowserHost = new URL(fixtureBrowserOrigin).host;
let browserRequests = 0;
let refusedBrowserRequests = 0;
let lastBrowserRefusal: "origin-form" | "other-origin" | "request-credentials" | undefined;
const browserProxy = dockerPreview || axBrowser ? createServer((request, response) => {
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
    '<input id="field" oninput="document.querySelector(&quot;#value&quot;).textContent=this.value"><output id="value"></output>',
  );
}) : undefined;
let browserProxyUrl: string | undefined;
let browserSocks: Awaited<ReturnType<typeof startBrowserFixtureSocks>> | undefined;
let browserSocksFile: string | undefined;
if (browserProxy) {
  const browserHost = axBrowser ? axHost : "127.0.0.1";
  assert(browserHost);
  await once(browserProxy.listen(0, browserHost), "listening");
  const address = browserProxy.address();
  assert(address && typeof address !== "string");
  browserProxyUrl = `http://${browserHost}:${address.port}`;
  if (axBrowser && !cancelPlaywright) {
    browserSocks = await startBrowserFixtureSocks(browserHost, fixtureBrowserOrigin, address.port);
    browserSocksFile = join(root, "browser-socks-url");
    await writeFile(browserSocksFile, browserSocks.url, { mode: 0o600 });
  }
}

const mixedAxBrowser = axBrowser && cancelPlaywright;
const runnerDockerNetwork = dockerRebase ? "host" : mixedAxBrowser || codexRelay || copilotV1 || nativeOAuth ? "bridge" : "none";
const config = loadConfig({
  ...(axHost ? process.env : {}),
  ...(axHost || dockerRebase ? {
    GITLAB_OAUTH_CLIENT_ID: "fixture-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-client-secret",
    GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  } : {}),
  GITLAB_URL: git.origin, GITLAB_FE_PR_TOKEN: "synthetic-gitlab-token", GITLAB_FE_PR_TOKEN_NAME: "fixture-bot",
  GITLAB_WEBHOOK_SECRET: "synthetic-issue-webhook",
  PUBLIC_BASE_URL: "https://dev-agent.example", DEFAULT_AGENT: "codex", RUNNER_BACKEND: axHost && !mixedAxBrowser ? "ax" : "docker",
  RUNNER_AX_PROJECTS: mixedAxBrowser ? "1" : "", TASK_CONTROL_ENABLED: controlledRebase || axBrowser ? "true" : "false",
  RUNNER_IMAGE: image, RUNNER_DOCKER_NETWORK: runnerDockerNetwork, CODEGRAPH_INIT_ENABLED: "0",
  BROWSER_ARTIFACT_ROOT: playwright ? browserRoot : "",
  ...(browserSocksFile ? { AX_SOCKS_PROXY_FILE: browserSocksFile, AX_HTTP_PROXY: "" } : {}),
  PLAYWRIGHT_BROWSER_POLICY: browserProxyUrl
    ? JSON.stringify({ proxyUrl: browserProxyUrl, projectOrigins: { 1: [fixtureBrowserOrigin] } }) : "",
  ...(playwright ? {
    CODEGRAPH_INSTALL_ENABLED: "0",
    GITLAB_OAUTH_CLIENT_ID: "fixture-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-client-secret",
    GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  } : {}),
  WORKSPACE_ROOT: join(root, "workspaces"), CREDENTIALS_ROOT: credentialRoot, CREDENTIALS_ROOT_HOST: credentialRoot,
  ...(copilotRelay ? { PROVIDER_AUTH_DIR: join(root, "provider-auth"), PROVIDER_PROXY_LEGACY_TOKEN: "off" } : {}),
  ...(!controlledRebase ? { CODEX_EXECUTABLE: rebase ? "/opt/fixture/rebase-agent" :
    axCredentialExclusion ? "/opt/fixture/ax-credential-agent" : playwright ? "/opt/fixture/playwright-agent" : "/opt/fixture/fake-codex" } : {}),
  PLANNOTATOR_EXECUTABLE: "/bin/false", PLANNOTATOR_ARTIFACT_DIR: join(root, "artifacts"),
});
assert.equal(config.runnerDockerNetwork, runnerDockerNetwork);
const client = new GitLabClient({ baseUrl: git.origin, token: config.gitlabToken });
async function connectAx() {
  const { AX_SUBSTRATE_ADDRESS: address, AX_SUBSTRATE_CA_FILE: caFile,
    AX_SUBSTRATE_TOKEN_FILE: tokenFile, AX_SUBSTRATE_AUTHORITY: authority } = process.env;
  assert(config.databaseUrl && address && /^127[.]0[.]0[.]1:[0-9]+$/.test(address) && caFile && tokenFile && authority);
  const { PrismaClient } = await import("../../apps/server/node_modules/@prisma/client/index.js");
  const db = new PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
  const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
  const credentialDelivery = createCopilotCredentialDelivery({ config, tokens: createProxyTaskTokenService(store) });
  const backend = await loadAxBackend(config, store, { credentialDelivery });
  assert(backend?.runner && backend.worker, "AX backend assembly was not ready");
  assert.equal(Boolean(backend.worker.controlled), controlledRebase || axBrowser);
  // Observe Substrate provenance for both the controlled and ordinary Issue paths.
  const substrate = new AxSubstrateReadClient({ address, caFile, tokenFile, authority });
  return { store, backend, substrate, close: async () => {
    substrate.close();
    await backend.close();
    await db.$disconnect();
  } };
}
const ax = axHost ? await connectAx() : undefined;
async function connectDockerDatabase() {
  const url = process.env.DATABASE_URL;
  if (useAx || !url) return undefined;
  assert.equal(new URL(url).hostname, "127.0.0.1");
  const { PrismaClient } = await import("../../apps/server/node_modules/@prisma/client/index.js");
  return new PrismaClient({ datasources: { db: { url } } });
}
const dockerDatabase = await connectDockerDatabase();
const store = ax?.store ?? (dockerDatabase ? new PrismaTaskStore(dockerDatabase as unknown as PrismaTaskStoreClient) : new InMemoryStore());
const credentialKey = axNativeCredentialKey("codex", enforceCredentialId("codex"));
const ownDockerCredential = dockerDatabase ? createDockerDisposableCredentialOwner(dockerDatabase) : undefined;
let dockerBinds = 0;
if (controlledRebase || codexRelay) {
  const credentialId = enforceCredentialId("codex");
  await store.createCredential({ id: credentialId, agent: "codex", method: "apikey", storageDir: credentialId,
    label: "Synthetic native key", ownerGitlabUserId: 1, ownerUsername: "fixture" });
  await store.createCredentialBinding({ credentialId, runnerAgent: "codex", targetKind: "system", boundByUserId: 1 });
}
const queue = createTaskQueue(undefined);
const runner = !mixedAxBrowser && ax ? ax.backend.runner : new DockerAgentRunner();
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
const ownerCookie = "ci_agent_session=synthetic-ax-task-owner";
const viewerCookie = "ci_agent_session=synthetic-ax-preview-viewer";
const viewer = { ...user, id: 2, username: "preview-viewer", scopes: ["read_api"] };
const userAuth = ax || playwright || dockerRebase ? new GitLabUserAuth(config, store) : undefined;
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
const reporter = ax || dockerRebase || observeIssuePlanWorkspace ? new GitLabReporter(client, config.publicBaseUrl) : undefined;
const { enqueueTask, enqueueReportRetry } = createWorkerPreparationDependencies({ queue });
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
  enqueueTask, enqueueReportRetry,
  workspaceProvider, gitlabClient: client, ...(ax ? { ax: ax.backend.worker } : {}),
  ...(dockerDatabase && ownDockerCredential ? {
    ownDockerDisposableCredential: async claim => {
      const reservation = await ownDockerCredential(claim);
      return { ...reservation, async bind(container) {
        if (!await reservation.bind(container)) return false;
        await assert.rejects(acquireAxManualCredentialReservation(dockerDatabase, credentialKey), AxCredentialBusyError);
        dockerBinds++;
        return true;
      } };
    },
  } : {}),
  ...((ax || dockerRebase) && userAuth ? { userAuth: { authenticateUserId: id => userAuth.authenticateUserId(id), hasWriteScope: () => true } } : {}),
});
const worker = await makeWorker();
const recoveryWorker = axCredentialExclusion ? await makeWorker() : undefined;

async function startDockerCredentialPeer(issueIid: number) {
  assert(ax);
  const image = process.env.DOCKER_CREDENTIAL_FIXTURE_IMAGE;
  assert(image && /^sha256:[a-f0-9]{64}$/.test(image));
  const dockerRepo = join(root, `docker-fixture-git-${issueIid}`);
  await mkdir(dockerRepo);
  const dockerGit = await startIssueGitLab(dockerRepo, false, 1, "127.0.0.1", false, issueIid);
  const interruptedWorkspace = issueIid === 8 ? join(root, "interrupted-docker-worker") : undefined;
  if (interruptedWorkspace) await mkdir(interruptedWorkspace);
  const dockerConfig = { ...config, runnerBackend: "docker" as const,
    runnerImage: image, gitlabUrl: dockerGit.origin, codexExecutable: "/opt/fixture/hold-credential",
    workspaceRoot: interruptedWorkspace ?? config.workspaceRoot };
  const dockerClient = new GitLabClient({ baseUrl: dockerGit.origin, token: dockerConfig.gitlabToken });
  const dockerQueue = createTaskQueue(undefined);
  const dockerRunner = new DockerAgentRunner();
  const db = ax.backend.worker.db;
  const dockerWorker = await createEnforceWorker(store, dockerConfig, dockerRunner, undefined, {
    ...createWorkerPreparationDependencies({ queue: dockerQueue }),
    ...enforceWorkerDeps(store, dockerConfig),
    gitlabClient: dockerClient,
    workspaceProvider: new WorkspaceProvider({
      gitlabUrl: dockerGit.origin, gitlabToken: dockerConfig.gitlabToken, gitlabUsername: dockerConfig.botUsername,
      workspaceRoot: dockerConfig.workspaceRoot, defaultBranch: "main",
    }),
    ownDockerDisposableCredential: createDockerDisposableCredentialOwner(db),
  });
  const interruptible = interruptedWorkspace !== undefined;
  let workerProcess: ReturnType<typeof fork> | undefined;
  let workerExit: Promise<unknown[]> | undefined;
  const interrupt = async (requireLive = false) => {
    if (!workerProcess || workerProcess.exitCode !== null || workerProcess.signalCode !== null) {
      assert(!requireLive, "The original Docker Worker exited before the interruption");
      return;
    }
    assert(workerProcess.kill("SIGKILL"));
    assert.deepEqual(await workerExit, [null, "SIGKILL"]);
  };
  dockerQueue.start(interruptible ? async taskId => {
    const program = fileURLToPath(new URL("./credential-docker-worker.mts", import.meta.url));
    const child = fork(program, [], { execArgv: ["--import", "tsx"], stdio: ["ignore", "inherit", "inherit", "ipc"] });
    workerProcess = child;
    workerExit = once(child, "exit");
    const [ready] = await Promise.race([once(child, "message"), workerExit]);
    assert.equal(ready, "ready");
    child.send({ taskId, image, gitlabUrl: dockerGit.origin, workspaceRoot: dockerConfig.workspaceRoot, credentialRoot });
    await workerExit;
  } : dockerWorker);
  const dockerApp = await createEnforceServerApp({
    config: dockerConfig, store, queue: dockerQueue, runner: dockerRunner, gitlabClient: dockerClient,
  });
  let taskId: string | undefined;
  const close = async () => {
    await interrupt();
    if (taskId) await dockerRunner.cancelTask(taskId);
    await dockerWorker.shutdown(5_000);
    await Promise.all([dockerQueue.close(), dockerApp.close(), dockerGit.close()]);
  };
  try {
    const result = await dockerApp.inject({
      method: "POST", url: "/gitlab/webhook", headers: { "x-gitlab-token": "synthetic-issue-webhook" },
      payload: {
        object_kind: "note", event_type: "note", user: { id: 1, username: "fixture" },
        project: { id: 1, path_with_namespace: "synthetic/project", default_branch: "main" },
        object_attributes: { id: issueIid * 100 + 1, note: `/plan revise Hold the shared credential.${interruptible ? " FIXTURE_REFRESH_DOCKER_OAUTH" :
          issueIid === 10 ? " FIXTURE_READ_AX_OAUTH" : ""}`, action: "create", noteable_type: "Issue" },
        issue: { iid: issueIid, title: "Docker credential holder", description: "Synthetic Issue", state: "opened" },
      },
    });
    assert.equal(result.statusCode, 200);
    const queued = result.json<{ status: string; taskId?: string }>();
    console.log(`Docker credential peer admission=${queued.status === "queued" && queued.taskId ? "queued" : "not_queued"} issue=${issueIid}`);
    assert.equal(queued.status, "queued");
    assert(queued.taskId);
    taskId = queued.taskId;
    return { taskId, close, interrupt, interruptedWorkspace };
  } catch (error) {
    await close();
    throw error;
  }
}

async function holdDockerCredentialForAx(issueIid: number) {
  assert(ax);
  const db = ax.backend.worker.db;
  const marker = join(codexAuth, "fixture-running");
  await rm(marker, { force: true });
  const { taskId: heldTaskId, close, interrupt, interruptedWorkspace } = await startDockerCredentialPeer(issueIid);
  try {
    const deadline = AbortSignal.timeout(30_000);
    while ((await readFile(marker, "utf8").catch(() => "")) !== "running\n") {
      const pending = await store.getTask(heldTaskId);
      if (!pending || !["PENDING", "RUNNING"].includes(pending.status)) {
        const message = pending?.errorMessage ?? "";
        const reasons = {
          workspace: /git clone|workspace|repository/i,
          credential: /credential|凭证/i,
          runnerAuth: /auth check|preflight/i,
          runnerExit: /Runner exited with code/i,
          runtime: /container|Docker/i,
        };
        console.log("Docker credential holder stopped " + JSON.stringify({
          status: pending?.status, route: pending ? savedRunnerRoute(pending) : undefined,
          preparedWorkspace: Boolean(pending?.workspacePath),
          reason: Object.entries(reasons).find(([, pattern]) => pattern.test(message))?.[0] ?? "unknown",
          exitCode: /exit(?:ed with)? code (\d{1,3})/i.exec(message)?.[1],
        }));
        assert.fail("Docker credential holder stopped before launch");
      }
      await sleep(100, undefined, { signal: deadline });
    }
    console.log(`Docker credential holder marker confirmed issue=${issueIid}`);
    const task = await store.getTask(heldTaskId);
    assert(task?.status === "RUNNING" && task.runOwner);
    const row = await db.axCredentialReservation.findUnique({ where: { key: credentialKey } });
    assert(row?.taskId === heldTaskId && row.backend === "docker", "The Docker holder must own the shared credential");
    const identity = row.executionJson;
    assert(identity && typeof identity === "object" && !Array.isArray(identity) && typeof identity.containerId === "string");
    const { containerId } = identity;
    const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", timeout: 15_000 }).trim();
    assert.equal(docker("inspect", "--format", "{{.State.Running}}", containerId), "true");
    const stage = issueIid === 8 ? "docker" : "ax";
    assert(await hasCanonicalOAuth(stage), "The bound Docker process did not observe the expected OAuth state");
    return async () => {
      try {
        if (issueIid === 8) {
          await interrupt(true);
          assert.equal(docker("inspect", "--format", "{{.State.Running}}", containerId), "true");
        }
        assert.equal(await db.$executeRaw`
          UPDATE "Task" SET "runOwner" = ${"abandoned-" + heldTaskId}, "runClaimUntil" = clock_timestamp() - interval '1 second'
          WHERE id = ${heldTaskId} AND "runOwner" = ${task.runOwner}
        `, 1);
        await assert.rejects(acquireAxManualCredentialReservation(db, credentialKey), AxCredentialBusyError);
        await reconcileDockerCredentialReservations(db);
        assert.equal(docker("ps", "-aq", "--no-trunc", "--filter", `id=${containerId}`), "");
        assert.equal(await db.axCredentialReservation.count({ where: { key: credentialKey, taskId: heldTaskId } }), 0);
        if (interruptedWorkspace) {
          // The killed Worker cannot clean the files its root-in-container agent wrote.
          // Retire only this disposable checkout after the exact container is gone.
          execFileSync("sudo", ["chown", "--no-dereference", "-R", fixtureUid, interruptedWorkspace], { timeout: 15_000 });
          await rm(interruptedWorkspace, { recursive: true });
        }
        assert(await hasCanonicalOAuth(stage), "The confirmed Docker retirement did not preserve the expected OAuth state");
        if (issueIid === 8) console.log("Docker Worker interruption preserved its refresh and fenced the key until the original container retired");
        else console.log("The successor Docker Worker read the refreshed AX credential under the same key");
      } finally {
        await close();
      }
    };
  } catch (error) {
    await close();
    throw error;
  }
}

let releaseDockerHolder: (() => Promise<void>) | undefined;
let observedAxHoldingCredential = false;
let deliveredTaskId: string | undefined;
const finishedTasks = new Set<string>();
let originalIssuePreparation: { taskId: string; execution: NonNullable<Task["runnerExecution"]>["execution"] } | undefined;
let loseRevisedPlanStart = false;
let lostPlanStart: { taskId: string; execution: NonNullable<Task["runnerExecution"]>["execution"]; processId: string; runOwner: string } | undefined;
let originalPlanDetached = false;
let recoveryDeliveries = 0;
let staleRefreshRejected = false;
if (ax && recoveryWorker) {
  const guest = ax.backend.worker.guest;
  const startProcess = guest.startProcess.bind(guest);
  const readGuestFile = guest.readFile.bind(guest);
  guest.readFile = async function* (ref, path, signal, timeoutMs) {
    const original = lostPlanStart;
    if (original && !staleRefreshRejected && path === `${original.execution.directory}/private/.codex/auth.json` &&
        ref.name === original.execution.task.name && ref.atespace === original.execution.task.atespace) {
      const current = await store.getTask(original.taskId);
      if (current?.runnerExecution?.phase === "exited" && current.runOwner && current.runOwner !== original.runOwner) {
        const db = ax.backend.worker.db;
        const row = await db.axCredentialReservation.findUnique({ where: { key: credentialKey } });
        assert(row?.backend === "ax" && row.taskId === original.taskId && row.attemptId === original.execution.executionId);
        const binding = { key: credentialKey, token: row.token, taskId: row.taskId, attemptId: row.attemptId, runOwner: original.runOwner };
        const injection = await resolveCredentialInjection({ config, agent: "codex", credentialId: enforceCredentialId("codex"),
          getCredential: id => store.getCredential(id) });
        await assert.rejects(persistAxCredentialRefresh(db, binding, {
          ...binding, store, config, guest, injection, actualProvider: "default",
        }), /requires a live claim and confirmed execution exit/);
        assert(await hasCanonicalOAuth("docker"), "The stale AX Worker changed the canonical OAuth state");
        staleRefreshRejected = true;
      }
    }
    yield* readGuestFile(ref, path, signal, timeoutMs);
  };
  guest.startProcess = async (ref, request, signal) => {
    const observePreparation = observeIssuePlanWorkspace && step === "initial-plan";
    if ((!observePreparation && !loseRevisedPlanStart) || request.command[1] !== "/opt/ci-agent/ax-execute.mjs") {
      return startProcess(ref, request, signal);
    }
    const task = deliveredTaskId ? await store.getTask(deliveredTaskId) : undefined;
    const checkpoint = task?.runnerExecution;
    if (observePreparation && task?.trigger === "ISSUE_PLAN_REVISED" && !task.workspacePath &&
        checkpoint?.execution.executionId.startsWith(AX_WORKSPACE_EXECUTION_PREFIX)) {
      assert.equal(checkpoint.phase, "starting");
      assert.equal(request.command[3], checkpoint.execution.directory);
      assert.deepEqual(ref, checkpoint.execution.task);
      assert(!originalIssuePreparation);
      originalIssuePreparation = { taskId: task.id, execution: checkpoint.execution };
    }
    if (!loseRevisedPlanStart || !checkpoint?.execution.executionId.startsWith("agent-")) return startProcess(ref, request, signal);
    assert(task && task.trigger === "ISSUE_PLAN_REVISED" && task.runOwner);
    assert.equal(checkpoint.phase, "starting");
    assert.equal(request.command[3], checkpoint.execution.directory);
    assert(!lostPlanStart, "Ordinary AX Worker must not start a second agent after an unconfirmed Start");
    const started = await startProcess(ref, request, signal);
    lostPlanStart = { taskId: task.id, execution: checkpoint.execution, processId: started.processId, runOwner: task.runOwner };
    throw new Error("Fixture discarded the successful AX Guest Start reply");
  };
}
queue.start({ async processTask(taskId) {
  deliveredTaskId = taskId;
  try {
    if (recoveryWorker && originalPlanDetached) {
      if (lostPlanStart?.taskId === taskId) recoveryDeliveries++;
      await recoveryWorker.processTask(taskId);
    } else {
      await worker.processTask(taskId);
      if (lostPlanStart?.taskId === taskId) {
        const retained = await store.getTask(taskId);
        assert(retained);
        assert.equal(retained.status, "RUNNING");
        assert.equal(retained.runOwner, undefined);
        assert(retained.runnerExecution);
        assert.equal(retained.runnerExecution.phase, "unconfirmed");
        assert.equal(retained.runnerExecution.processId, undefined);
        assert.deepEqual(retained.runnerExecution.execution, lostPlanStart.execution);
        await worker.shutdown(5_000);
        originalPlanDetached = true;
      }
    }
  } finally {
    finishedTasks.add(taskId);
  }
}, processReportRetry: (taskId, now) => (originalPlanDetached ? recoveryWorker! : worker).processReportRetry(taskId, now) });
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
  ...(ax && axBrowser ? { axPlaywrightPreview: createBoundAxBrowserPreviewFrames(store, ax.backend.worker.client, ax.backend.worker.guest) } : {}),
});
if (modelRelay) {
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert(address && typeof address !== "string");
  config.port = address.port;
}
const containers = () => execFileSync("docker", ["ps", "-aq", "--filter", `ancestor=${image}`], { encoding: "utf8" }).trim();
const actorTasks: Array<{ taskId: string; ref: ReturnType<typeof taskAxSandboxRef>; actorUid: string }> = [];
assert.equal(containers(), "");
let step = "initial-plan";
let failure = "assertion";
let failedScenario = false;
let releaseTarget: { taskId: string; position: number } | undefined;
let releaseStage: "idle_claim" | "actor_identity" | "task_status" | "suspend" | "claim_release" | "placement_readback" | undefined;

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
  if (ax) console.log(`ax-issue-plan step=${step} webhook_status=200 admission=${queued ? "queued" : "not_queued"}`);
  assert(queued);
  let previousProgress = "";
  let firstRetryWait = false;
  let previewSeen = false;
  let previewPublisher: ReturnType<typeof axBrowserPublisherRef>;
  let cancelledExecution: { execution: NonNullable<Task["runnerExecution"]>["execution"]; processId: string } | undefined;
  let lastFrameStatus: number | undefined;
  let recordedCopilotContainer = false;
  const issueImplementation = note === "/plan approve";
  const expectsBoundProvider = modelRelay || nativeOAuth;
  const expectOrdinaryIssueReport = (observeIssuePlanWorkspace && issueImplementation) ||
    note.includes(ISSUE_PLAN_WORKSPACE_OBSERVATION.promptMarker);
  const waitForDelivery = status === "CANCELLED" || (expectsBoundProvider && issueImplementation) || expectOrdinaryIssueReport;
  const expectPreview = dockerPreview && issueImplementation;
  const expectAxPreview = Boolean(ax && playwright && issueImplementation);
  const frameUrl = `/api/tasks/${taskId}/playwright-preview.jpg`;
  const viewerHeaders = { cookie: viewerCookie, origin: config.publicBaseUrl, "sec-fetch-site": "same-origin" };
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
  for (let attempt = 0; attempt < (ax ? 720 : 240); attempt++) {
    const task = await store.getTask(taskId);
    assert(task);
    if (ax) {
      if (releaseDockerHolder && (await store.getLogs(task.id)).some(log =>
        log.message === `AX execution retained for recovery: ${new AxCredentialBusyError().message}`)) {
        assert.equal(task.status, "RUNNING");
        assert(!task.runnerExecution?.execution.executionId.startsWith("agent-"));
        const release = releaseDockerHolder;
        releaseDockerHolder = undefined;
        await release();
        console.log("Ordinary AX Issue waited for retirement of the Docker Worker credential container");
      }
      const execution = task.runnerExecution;
      if (axCredentialExclusion && step === "initial-plan" && !observedAxHoldingCredential && !releaseDockerHolder &&
          execution?.phase === "running" && execution.execution.executionId.startsWith("agent-") && execution.processId &&
          (await ax.backend.worker.guest.getProcess(execution.execution.task, execution.processId)).state === "PROCESS_STATE_RUNNING") {
        assert(task.status === "RUNNING" && task.workspacePath);
        const lease = await ax.backend.worker.db.axCredentialReservation.findUnique({ where: { key: credentialKey } });
        assert.equal(lease?.taskId, task.id);
        console.log("AX credential holder process and reservation confirmed");
        const peer = await startDockerCredentialPeer(9);
        try {
          const deadline = AbortSignal.timeout(30_000);
          for (;;) {
            const contender = await store.getTask(peer.taskId);
            assert(contender);
            if (contender.status === "FAILED") {
              assert.match(contender.errorMessage ?? "", /native Codex credential is already in use/);
              break;
            }
            assert(["PENDING", "RUNNING"].includes(contender.status), "Docker credential contender reached an unexpected status");
            await sleep(100, undefined, { signal: deadline });
          }
          assert.equal((await ax.backend.worker.guest.getProcess(execution.execution.task, execution.processId)).state, "PROCESS_STATE_RUNNING");
          assert.equal((await ax.backend.worker.db.axCredentialReservation.findUnique({ where: { key: credentialKey } }))?.taskId, task.id);
          await ax.backend.worker.guest.writeFile(execution.execution.task,
            join(task.workspacePath, ".fixture-credential-continue"), "continue");
          observedAxHoldingCredential = true;
        } finally {
          await peer.close();
        }
      }
      if (step === "retry-approval" && !firstRetryWait && task.status === "RUNNING" && !task.runOwner) {
        firstRetryWait = true;
        const retention = (task.payload as { axRecoveryRetention?: unknown } | undefined)?.axRecoveryRetention;
        const reason = readAxWorkerCapacityWait(task.payload) ? "worker_capacity" : retention ? "retained_runtime" : "not_recorded";
        console.log(`ax-issue-plan step=retry-approval deferred=${reason}`);
      }
      const progress = JSON.stringify({ status: task.status, route: savedRunnerRoute(task) ?? "absent",
        workerPhase: task.workerPhase ?? null, claimPresent: Boolean(task.runOwner), deliveryEntered: deliveredTaskId === taskId,
        ...(expectOrdinaryIssueReport ? { reportStatus: task.reportStatus ?? null } : {}),
        actorCheckpoint: task.runnerExecution?.backend === "ax" ? task.runnerExecution.phase : "absent" });
      if (progress !== previousProgress) {
        console.log(`ax-issue-plan step=${step} progress ${progress}`);
        previousProgress = progress;
      }
    }
    const boundPublisher = axBrowser && expectAxPreview ? axBrowserPublisherRef(task) : undefined;
    if (ax && expectAxPreview && !previewSeen && task.status === "RUNNING" && task.runnerExecution?.phase === "running" &&
        boundPublisher !== undefined) {
      const { execution } = task.runnerExecution;
      const response = await app.inject({ url: frameUrl, headers: viewerHeaders });
      if (response.statusCode === 200) {
        if (status === "CANCELLED" && !(await store.getLogs(taskId)).some(log =>
          log.message.includes("Task browser fixture confirmed the page operation before preview"))) {
          await sleep(250);
          continue;
        }
        assert.equal(response.headers["content-type"], "image/jpeg");
        assert.equal(response.rawPayload.subarray(0, 2).toString("hex"), "ffd8");
        assert.equal((await app.inject({ url: frameUrl })).statusCode, 401);
        assert.equal((await app.inject({ url: `/api/tasks/${taskId}`, headers: viewerHeaders })).statusCode, 404);
        const detail = await app.inject({ url: `/api/tasks/${taskId}`, headers: { ...viewerHeaders, cookie: ownerCookie } });
        assert.equal(detail.statusCode, 200);
        const { browserPreviewStatus, browserPreviewUrl } = detail.json<{ browserPreviewStatus: string; browserPreviewUrl: string }>();
        assert.equal(browserPreviewStatus, "ready");
        assert.equal(browserPreviewUrl, `/web/tasks/${taskId}/playwright-preview`);
        assert.equal((await app.inject({ url: browserPreviewUrl, headers: viewerHeaders })).statusCode, 200);
        previewPublisher = boundPublisher;
        assert(previewPublisher.name !== execution.task.name);
        if (status === "CANCELLED") {
          step = "cancel-running-browser";
          assert.equal(savedRunnerRoute(task), "ax");
          const processId = task.runnerExecution.processId;
          assert(processId);
          const guest = ax.backend.worker.guest;
          assert.equal((await guest.getProcess(execution.task, processId)).state, "PROCESS_STATE_RUNNING");
          const cancel = await cancelAsOwner();
          console.log(`ax-issue-plan step=${step} cancel_http_status=${cancel.statusCode}`);
          if (cancel.statusCode !== 200) {
            const signal = AbortSignal.timeout(3_000);
            const [process, receipt, tail] = await Promise.all([
              guest.getProcess(execution.task, processId, signal).catch(() => undefined),
              readAxExecutionReceipt(guest, execution, signal).catch(() => "invalid" as const),
              (async () => {
                let bytes = "";
                for await (const chunk of guest.readFile(execution.task, execution.directory + "/stderr.log", signal)) {
                  bytes = (bytes + chunk.toString("utf8")).slice(-4096);
                }
                return bytes;
              })().catch(() => ""),
            ]);
            console.log("ax-playwright-cancel receipt " + JSON.stringify({
              processState: process?.state === "PROCESS_STATE_EXITED" ? "exited" :
                process?.state === "PROCESS_STATE_RUNNING" ? "running" : "unavailable",
              guestExit: process?.state === "PROCESS_STATE_EXITED" ? process.exitCode : null,
              sealedExit: receipt === "invalid" ? "invalid" : receipt?.exitCode ?? "missing",
              ownerFailed: tail.includes("task browser cleanup did not finish"),
              ownerUnconfirmed: tail.includes("AX browser owner did not confirm cleanup"),
            }));
          }
          assert.equal(cancel.statusCode, 200);
          assert.equal(cancel.json<{ cancelled: boolean }>().cancelled, true);
          cancelledExecution = { execution, processId };
        } else {
          assert(task.workspacePath);
          await ax.backend.worker.guest.writeFile(execution.task, join(task.workspacePath, ".fixture-preview-observed"), "observed");
        }
        previewSeen = true;
      } else {
        assert.equal(response.statusCode, 204);
      }
    }
    const previewProvider = expectsBoundProvider ? providerResolvedFromTask(task) : undefined;
    if (expectPreview && !previewSeen && activePlaywrightPreviewLease(task) && (!expectsBoundProvider || previewProvider)) {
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
      const response = await app.inject({ url: frameUrl, headers: viewerHeaders });
      if (response.statusCode !== lastFrameStatus) {
        lastFrameStatus = response.statusCode;
        console.log(`docker-preview stage=${step} frame_status=${lastFrameStatus}`);
      }
      if (response.statusCode === 200) {
        assert.equal(response.headers["content-type"], "image/jpeg");
        assert.equal(response.rawPayload.subarray(0, 2).toString("hex"), "ffd8");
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
        assert.equal(activeContainers.length, 2);
        const inspected = JSON.parse(execFileSync("docker", ["inspect", ...activeContainers], { encoding: "utf8" })) as Array<{
          Config: { Labels: Record<string, string> };
          HostConfig: { NetworkMode: string };
          Mounts: Array<{ Destination: string; RW: boolean }>;
        }>;
        const publisher = inspected.find(container => container.Config.Labels["io.dev-agent.playwright.publisher"] === taskId);
        const agent = inspected.find(container => container.Config.Labels["io.dev-agent.playwright.task"] === taskId);
        assert(publisher && agent);
        assert.equal(publisher.HostConfig.NetworkMode, "none");
        assert.equal(agent.HostConfig.NetworkMode, "none");
        assert(publisher.Mounts.some(mount => mount.Destination === "/run/ci-agent-playwright-preview" && mount.RW));
        assert(!agent.Mounts.some(mount => mount.Destination === "/run/ci-agent-playwright-preview" ||
          mount.Destination === "/run/ci-agent-playwright-egress.sock"));
        assert(agent.Mounts.some(mount => mount.Destination === "/run/ci-agent-playwright-command" && !mount.RW));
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
          assert(agent.Mounts.some(mount => mount.Destination === "/run/ci-agent-approved-issue-plan.md" && !mount.RW));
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
          await writeFile(join(task.workspacePath, ".fixture-preview-observed"), "observed");
        }
      } else {
        assert.equal(response.statusCode, 204);
      }
    }
    if (ax && task.status === "CANCELLED" && status === "CANCELLED") {
      assert(previewSeen && cancelledExecution);
      step = "verify-cancelled-browser-cleanup";
      if (!finishedTasks.has(taskId)) {
        await sleep(250);
        continue;
      }
      const { execution, processId } = cancelledExecution;
      const guest = ax.backend.worker.guest;
      step = "verify-cancelled-agent-exit";
      const stopped = await guest.getProcess(execution.task, processId);
      assert.equal(stopped.state, "PROCESS_STATE_EXITED");
      const receipt = await readAxExecutionReceipt(guest, execution);
      assert(receipt && receipt.exitCode === stopped.exitCode);
      step = "verify-cancelled-publisher-retirement";
      assert(previewPublisher);
      assert.equal(await ax.backend.worker.client.getTask(previewPublisher), undefined);
      assert.equal(await ax.backend.worker.db.axCredentialReservation.count({ where: { taskId } }), 0);
      await assertCancelledBrowserOutcome(task);
      return task;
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
      if (modelRelay && issueImplementation) {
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
      if (ax && expectAxPreview) {
        if (!finishedTasks.has(taskId)) {
          await sleep(250);
          continue;
        }
        if (!previewSeen) await logBrowserOutcome(task, previewSeen);
        assert(previewPublisher);
        assert.equal(await ax.backend.worker.client.getTask(previewPublisher), undefined);
        assert(previewSeen);
        assert.equal((await app.inject({ url: frameUrl, headers: viewerHeaders })).statusCode, 404);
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
        else assert.equal((await app.inject({ url: frameUrl, headers: viewerHeaders })).statusCode, 404);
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
      if (ax) {
        const checkpoint = task.runnerExecution;
        assert(checkpoint && checkpoint.backend === "ax" && checkpoint.phase === "exited");
        const savedResult = (task.payload as { axNativeResult?: unknown }).axNativeResult;
        const execution = readAxMrAgentResult((savedResult ?? null) as Parameters<typeof readAxMrAgentResult>[0]);
        assert(execution);
        assert.equal(execution.exitCode === 0, status === "COMPLETED");
        const ref = taskAxSandboxRef(task);
        assert.deepEqual(checkpoint.execution.task, ref);
        assert.deepEqual(execution.execution.task, ref);
        const actor = await ax.substrate.getActor(ref);
        assert(actor?.metadata.uid && actor.status.workerAssignment?.workerPodUid);
        const template = await ax.substrate.getActorTemplate(actor.actorTemplate);
        assert(template && template.metadata.uid === actor.status.currentActorTemplateUid);
        assert.equal(template.sandboxConfig.sandboxClass, 1);
        assert.equal(template.sandboxConfig.configName, "gvisor-default");
        assert(template.containers.some(container => container.image === image));
        assert.equal(await ax.backend.worker.db.axCredentialReservation.count({ where: { taskId } }), 0);
        actorTasks.push({ taskId, ref, actorUid: actor.metadata.uid });
        console.log(`AX Issue fixture: ${task.trigger} ${status}, actor=${actor.metadata.uid} worker_pod=${actor.status.workerAssignment.workerPodUid}`);
      } else {
        await assert.rejects(access(task.workspacePath), { code: "ENOENT" });
      }
      assert.equal(containers(), "");
      if (!ax) console.log(`Docker Issue fixture: ${task.trigger} ${status}, workspace and container removed`);
      return task;
    }
    if (task.status !== "RUNNING" && task.status !== "PENDING") {
      if (expectPreview || expectAxPreview) {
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
  const failedPhase = /browser publisher|browser command relay|AX browser requires/i.test(reason) ? "publisher" :
    runnerExit !== undefined ? "agent_exit" :
    reason.includes("approved plan artifact") ? "approval" :
    reason.includes("GitLab API") ? "gitlab" : "unclassified";
  const browserFailure = logs.map(log =>
    /Task browser fixture failed step=(proxy|open|fill|read|preview|native-oauth)\b(?: network=(ERR_[A-Z_]+))?(?: status=(\d{3}))?/.exec(log.message)).find(Boolean);
  const [, browserStep, browserNetworkError, browserHttpStatus] = browserFailure ?? [];
  console.error("playwright-preview outcome " + JSON.stringify({
    backend: ax ? "ax" : "docker", status: task.status, workerPhase: task.workerPhase,
    previewSeen, failedPhase, runnerExit, browserStep, browserNetworkError, browserHttpStatus, browserRequests, refusedBrowserRequests,
    lastBrowserRefusal, ...(browserSocks ? { browserSocks: browserSocks.counters() } : {}),
    ...(copilotRelay ? { provider: providerResolvedFromTask(task)?.actual, modelRequests, acceptedModelRequests } : {}),
    ...(oauthWire ? { nativeOAuth: oauthWire.counts } : {}),
    pageOperationConfirmed: hasLog("Task browser fixture confirmed the page operation before preview"),
    browserWorkflowFinished: hasLog("Task browser fixture used the scoped proxy"),
    plannedFirstFailure: hasLog("issue retry fixture stopped before writeback"),
    cleanRetryWorkspace: hasLog("issue retry observed a clean workspace"),
    publisherCleanupFailed: hasLog("task browser cleanup did not finish") ||
      hasLog("AX browser publisher did not finish") || hasLog("AX browser recording finalization failed"),
    draftCount: git.drafts.length,
  }));
}

async function releaseProvenActors(targets: typeof actorTasks) {
  if (!ax) return;
  const db = ax.backend.worker.db;
  const budget = AbortSignal.timeout(120_000);
  const pending = [...targets];
  let claimWaitRecorded = false;
  while (pending.length) {
    budget.throwIfAborted();
    const target = pending[0]!;
    releaseTarget = { taskId: target.taskId, position: targets.length - pending.length + 1 };
    // Use the production idle-suspend fence, scoped to a completed fixture
    // Task. The fixture supplies a current cutoff instead of an idle delay.
    releaseStage = "idle_claim";
    const claimed = await claimAxSandboxIdleSuspend(db, target.taskId, await databaseClock(db));
    if (claimed) {
      let failedBeforeRelease = false;
      try {
        releaseStage = "actor_identity";
        assert.deepEqual(taskAxSandboxRef(claimed.task), target.ref);
        assert.equal(claimed.task.runnerExecution?.phase, "exited");
        const before = await ax.substrate.getActor(target.ref, budget);
        assert.equal(before?.metadata.uid, target.actorUid);
        releaseStage = "task_status";
        const task = await ax.backend.worker.client.getTask(target.ref, budget);
        assert(task);
        if (task.status?.phase === "Running") {
          releaseStage = "suspend";
          const suspended = await ax.backend.worker.client.suspendTask(target.ref, { timeoutMs: 30_000, signal: budget });
          assert.equal(suspended.status?.phase, "Suspended");
        }
      } catch (error) {
        failedBeforeRelease = true;
        throw error;
      } finally {
        if (!failedBeforeRelease) releaseStage = "claim_release";
        try {
          await releaseAxSandboxIdleSuspend(db, claimed);
        } catch (error) {
          if (!failedBeforeRelease) throw error;
          writeSync(1, "ax-issue-plan release_guard=failed\n");
        }
      }
      releaseStage = "placement_readback";
      const [task, actor] = await Promise.all([ax.backend.worker.client.getTask(target.ref, budget), ax.substrate.getActor(target.ref, budget)]);
      if (task?.status?.phase === "Suspended" && actor?.metadata.uid === target.actorUid && !actor.status.workerAssignment?.workerPodUid) {
        pending.shift();
        continue;
      }
    } else if (!claimWaitRecorded) {
      claimWaitRecorded = true;
      const task = await store.getTask(target.taskId);
      console.log("ax-issue-plan release_wait " + JSON.stringify({
        seen: Boolean(task), reportPending: task ? hasRecoverableReportState(task.reportStatus) || hasTerminalStatusNoteRecoveryState(task) : null,
        liveClaim: task ? Boolean(task.runOwner && task.runClaimUntil && Date.parse(task.runClaimUntil) > Date.now()) : null,
      }));
    }
    await sleep(1_000, undefined, { signal: budget });
  }
  releaseStage = undefined;
  releaseTarget = undefined;
  console.log(`ax-issue-plan actor_release=verified count=${targets.length}`);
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
        await assert.rejects(acquireAxManualCredentialReservation(db, credentialKey), AxCredentialBusyError);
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
    const axReservation = await acquireAxManualCredentialReservation(db, credentialKey);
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
      await releaseAxManualCredentialReservation(db, axReservation);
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
    await assert.rejects(acquireAxManualCredentialReservation(db, credentialKey), AxCredentialBusyError);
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

function rebaseMergeRequest(head: string) {
  const project = { id: 1, path_with_namespace: "synthetic/project", default_branch: "main" };
  const mergeRequest = {
    id: 1, iid: 1, project_id: 1,
    source_project_id: git.sourceProjectId, target_project_id: project.id, source_branch: "feature", target_branch: "main",
    source: { id: git.sourceProjectId, path_with_namespace: git.sourceProjectPath, default_branch: "main" },
    target: project, last_commit: { id: head },
  };
  return { project, mergeRequest };
}

async function queueRebase() {
  step = "rebase-webhook";
  const { project, mergeRequest } = rebaseMergeRequest(git.head);
  const response = await app.inject({ method: "POST", url: "/gitlab/webhook",
    headers: { "x-gitlab-token": "synthetic-issue-webhook" }, payload: {
      object_kind: "note", event_type: "note", user: { id: user.id, username: user.username },
      project, merge_request: { ...mergeRequest, state: "opened" },
      object_attributes: { id: 101, note: "/ci-rebase --no-inherit-context", action: "create", noteable_type: "MergeRequest" },
    } });
  assert.equal(response.statusCode, 200);
  const queued = response.json<{ status: string; taskId?: string }>();
  assert.equal(queued.status, "queued", response.body);
  assert(queued.taskId);
  step = "rebase-source-project";
  const queuedTask = await store.getTask(queued.taskId);
  assert.equal(queuedTask?.mergeRequest?.sourceProject?.id, git.sourceProjectId);
  assert.equal(queuedTask?.mergeRequest?.sourceProject?.pathWithNamespace, git.sourceProjectPath);
  return queued.taskId;
}

async function controlledRebaseDiagnostic(guest: AxGuestClient, record: ControlledRuntimeRecord | undefined, control: TaskControlState | undefined) {
  const saved = control?.journal, committed = saved?.batches.at(-1);
  const cursor = { afterSequence: saved?.lastSequence ?? 0, afterOffset: saved?.offset ?? "0",
    committedAfterSequence: committed?.afterSequence, committedNextSequence: committed?.nextSequence,
    committedAfterOffset: committed?.afterOffset, committedNextOffset: committed?.nextOffset };
  if (!record?.processId) return { cursor, journal: "missing_checkpoint" };
  const owner = await guest.getProcess(record.plan.execution.task, record.processId, AbortSignal.timeout(3_000)).catch(() => undefined);
  const progress = { cursor, ownerState: owner?.state, sameOwner: owner?.processId === record.processId && owner?.pid === record.ownerPid };
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of guest.readFile(record.plan.execution.task, `${record.plan.root}/events.ndjson`, AbortSignal.timeout(5_000))) {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) return { ...progress, journal: "over_fixture_budget" };
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks), completeBytes = raw.lastIndexOf(10) + 1;
    const lines = raw.subarray(0, completeBytes).toString("utf8").split("\n").filter(Boolean);
    const rows = lines.map(line => JSON.parse(line));
    const watchedMethods = ["turn/started", "turn/completed", "thread/status/changed", "thread/closed", "item/started", "item/completed"];
    const bridgeFaults = new Set([
      "native_child_activity_invalid", "native_child_activity_limit", "native_child_after_quiet_fence", "native_child_binding_mismatch",
      "native_child_event_invalid", "native_child_evidence_limit", "native_child_item_mismatch", "native_child_read_limit", "native_child_read_unconfirmed",
      "native_child_status_unknown", "native_child_turn_mismatch", "native_exit_with_pending_operation", "native_input_unknown", "native_partial_frame",
      "native_process_error", "native_protocol_or_frame_error", "native_thread_binding_mismatch", "native_turn_binding_mismatch",
      "native_turn_identity_mismatch", "native_turn_not_requested", "pending_turn_projection_limit", "rejected_turn_with_notifications", "unsupported_native_server_request",
    ]);
    const childReadFailures = new Set([
      "pending_metadata", "cwd_encoding", "stored_metadata_query", "rollout_header_thread_mismatch", "rollout_header_empty",
      "rollout_header_out_of_order", "rollout_header_missing_file", "rollout_header_permission_denied", "rollout_header_read",
      "rollout_thread_id", "stored_thread_other", "other",
    ]);
    const childReadDiagnostics = rows.filter(row => row.kind === "native-child-read-diagnostic").slice(-16)
      .map(row => ({
        sequence: row.sequence,
        purpose: ["ownership", "refresh"].includes(row.purpose) ? row.purpose : "unclassified",
        attempt: Number.isInteger(row.attempt) && row.attempt >= 1 && row.attempt <= 4 ? row.attempt : undefined,
        outcome: ["timeout", "not_visible", "rpc_error"].includes(row.outcome) ? row.outcome : "unclassified",
        rpcCode: [-32600, -32601, -32602, -32603, -32001].includes(row.rpcCode) ? row.rpcCode : undefined,
        readFailure: childReadFailures.has(row.readFailure) ? row.readFailure : undefined,
        retry: typeof row.retry === "boolean" ? row.retry : undefined,
      }));
    const labels = rows.filter(row => row.kind === "turn-ended" || row.kind === "runtime-unknown"
      || row.kind === "native-child-evidence" && watchedMethods.includes(row.method)
      || ["native-notification", "controlled-notification"].includes(row.kind) && row.message?.method === "turn/completed").slice(-16)
      .map(row => ({ sequence: row.sequence, kind: row.kind,
        ...(watchedMethods.includes(row.method ?? row.message?.method) ? { method: row.method ?? row.message.method } : {}),
        ...(row.kind === "runtime-unknown" ? { code: bridgeFaults.has(row.code) ? row.code : "unclassified_bridge_fault" } : {}),
      }));
    const afterByte = Number(cursor.afterOffset);
    const bounded = raw.subarray(afterByte, Math.min(completeBytes, afterByte + 1024 * 1024));
    const slice = bounded.subarray(0, bounded.lastIndexOf(10) + 1).toString("utf8").split("\n").filter(Boolean).slice(0, 100);
    const window = slice.map(line => JSON.parse(line));
    let projection;
    if (control && window.length) {
      const end = cursor.afterSequence + window.length;
      const nextOffset = String(afterByte + Buffer.byteLength(slice.join("\n")) + 1);
      try {
        projectControlledJournal(control, { kind: "observe", records: window, nextOffset, hasMore: end < rows.length },
          { offset: cursor.afterOffset, sequence: cursor.afterSequence }, () => "{}\n");
        projection = { nextOffset, nextSequence: end, classification: "accepted_without_store_write" };
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        projection = { nextOffset, nextSequence: end, classification: typeof code === "string" && /^[a-z][a-z0-9_]{1,80}$/.test(code) ? code : "unclassified_failure" };
      }
    }
    return { ...progress, nextSequence: rows.at(-1)?.sequence ?? 0, nextOffset: String(completeBytes), projection,
      rootNativeTurnCompleted: rows.some(row => row.kind === "native-notification" && row.message?.method === "turn/completed"),
      rootControlledTurnEnded: rows.some(row => row.kind === "turn-ended"),
      childOwnershipReceipts: rows.filter(row => row.kind === "native-child-bound").length, childReadDiagnostics, labels };
  } catch { return { ...progress, journal: "read_or_parse_unavailable" }; }
}

async function verifyRebase() {
  assert(ax);
  const taskId = await queueRebase();
  step = "rebase-writeback";
  const budget = AbortSignal.timeout(240_000);
  let lastState: string | undefined;
  const wireAddress = process.env.FIXTURE_NATIVE_RECEIPT_ADDRESS;
  if (controlledSubagents) assert(wireAddress && /^127[.]0[.]0[.]1:[0-9]+$/.test(wireAddress));
  const wireOrigin = `http://${wireAddress}`;
  const diagnostics = async () => {
    const response = await fetch(`${wireOrigin}/diagnostics`, { signal: AbortSignal.timeout(3_000) });
    assert(response.ok);
    return response.json() as Promise<Record<string, number>>;
  };
  let held: { processId: string; executionId: string; requestHash: string; writerKey: string } | undefined;
  for (;;) {
    const task = await store.getTask(taskId);
    assert(task);
    const execution = task.runnerExecution;
    const publication = readAxRebasePublication(task);
    const state = JSON.stringify({
      status: task.status, workerPhase: task.workerPhase, executionPhase: task.runnerExecution?.phase,
      executionRole: execution?.execution.executionId.split("-", 1)[0],
      exitCode: execution?.exitCode,
      publication: publication?.published ? "published" : publication ? "candidate-recorded" : "none",
      reportStatus: task.reportStatus, authenticatedPushes: git.authorizedPushes,
      sourceChanged: git.revision("feature") !== git.head, noteCount: git.notes.length,
    });
    if (state !== lastState) {
      writeSync(1, `ax-rebase progress ${state}\n`);
      lastState = state;
    }
    if (controlledSubagents && !held && task.status === "RUNNING") {
      const control = await ax.backend.worker.controlled?.store.get(taskId);
      const wire = control?.activeTurn?.status === "completed" ? await diagnostics() : undefined;
      if (control && wire?.subagentFollowupThreads === 1) {
        step = "rebase-subagent-holds-original-reservations";
        const checkpoint = execution as (typeof execution & { controlledRuntime?: ControlledRuntimeRecord });
        const original = checkpoint?.controlledRuntime, writerKey = axWorkspaceWriterKey(task);
        assert(original?.processId && writerKey && original.phase === "running" && !original.shutdown && !control.completion);
        assert.equal(wire.subagentParentResults, 1);
        assert.equal(wire.subagentFollowupResults, 0);
        assert((await store.getLogs(taskId)).some(log => log.message.includes("rebase 候选已准备")));
        const originalOwner = await ax.backend.worker.guest.getProcess(original.plan.execution.task, original.processId);
        assert.equal(originalOwner.processId, original.processId);
        assert.equal(originalOwner.pid, original.ownerPid);
        assert.equal(originalOwner.state, "PROCESS_STATE_RUNNING");
        const [credential, writer] = await Promise.all([
          ax.backend.worker.db.axCredentialReservation.findUnique({ where: { key: credentialKey } }),
          findAxWorkspaceWriterRow(ax.backend.worker.db, writerKey),
        ]);
        for (const reservation of [credential, writer]) {
          assert.equal(reservation?.taskId, taskId);
          assert.equal(reservation?.attemptId, original.plan.execution.executionId);
        }
        assert.equal(original.processId, control.native?.processId);
        const journal = await controlledRebaseDiagnostic(ax.backend.worker.guest, original, control);
        assert(journal.rootNativeTurnCompleted && journal.rootControlledTurnEnded && journal.childOwnershipReceipts === 1);
        console.log(`Controlled AX child ownership after AUTO ended ${JSON.stringify(journal.childReadDiagnostics)}`);
        assert.equal(git.authorizedPushes, 0);
        held = { processId: original.processId, executionId: original.plan.execution.executionId,
          requestHash: original.plan.execution.requestHash, writerKey };
        console.log("Controlled AX subagent follow-up held both reservations after AUTO ended");
        const released = await fetch(`${wireOrigin}/release-subagent-followup`, { method: "POST", signal: AbortSignal.timeout(3_000) });
        assert.equal(released.status, 204);
      }
    }
    if (task.status === "COMPLETED" && task.reportStatus === "REPORTED") {
      step = "rebase-completed-task";
      assert.equal(savedRunnerRoute(task), "ax");
      assert.equal(task.trigger, "CI_REBASE");
      assert.equal(task.headSha, git.head);
      assert.equal(task.reportableHeadSha, git.revision("feature"));
      assert.notEqual(task.reportableHeadSha, git.head);
      step = "rebase-published-content";
      assert.equal(git.targetRevision("main"), git.targetHead);
      if (git.sourceProjectId !== 1) {
        assert.equal(publication?.sourceProject.id, git.sourceProjectId);
        assert.equal(publication?.targetProject.id, 1);
        assert.equal(git.targetRevision("feature"), git.head);
        console.log("AX rebase updated the fork and preserved both target repository refs");
      }
      assert.equal(git.show("feature", "target-only.txt"), "target-only change");
      assert.equal(git.show("feature", "seed.txt"), "synthetic review change");
      assert.equal(git.authorizedPushes, 1);
      step = "rebase-report-and-release";
      assert(git.notes.some(note => note.body.includes(task.id) && note.body.includes(task.reportableHeadSha!)));
      assert.equal(await ax.backend.worker.db.axCredentialReservation.count({ where: { taskId: task.id } }), 0);
      if (controlledRebase) {
        step = "rebase-controlled-completion";
        const control = await ax.backend.worker.controlled?.store.get(task.id);
        assert(control?.completion && !control.launch.writeScope);
        const stop = (task.payload as { runnerControlledStop?: TaskControlledStopAttestation }).runnerControlledStop;
        assert(stop);
        console.log("Controlled AX rebase verified the normal stop before publication");
        if (controlledSubagents) {
          step = "rebase-subagent-terminal-proof-and-release";
          assert(held && control.completion.terminalStopCursor && !control.activeTurn?.quiescence);
          const shutdown = stop.record.shutdown;
          assert(shutdown?.quietFence.terminalOnly && shutdown.state === "CONFIRMED" && shutdown.receipt);
          assert.equal(stop.record.phase, "exited");
          assert.equal(stop.record.processId, held.processId);
          assert.equal(shutdown.receipt.owner.processId, held.processId);
          assert.equal(shutdown.receipt.owner.executionId, held.executionId);
          assert.equal(shutdown.receipt.owner.requestHash, held.requestHash);
          assert.match(shutdown.receipt.nativeExitHash, /^[a-f0-9]{64}$/);
          assert.match(shutdown.receipt.postCensusHash, /^[a-f0-9]{64}$/);
          assert.equal(await findAxWorkspaceWriterRow(ax.backend.worker.db, held.writerKey), null);
          assert.equal(await ax.backend.worker.db.axCredentialReservation.findUnique({ where: { key: credentialKey } }), null);
          assert.equal(git.notes.filter(note => note.body.includes(taskId) && note.body.includes(task.reportableHeadSha!)).length, 1);
          const wire = await diagnostics();
          for (const field of ["rebaseToolCalls", "subagentSpawnCalls", "subagentInitialRequests", "subagentWaitCalls", "subagentFollowupCalls",
            "subagentFollowupThreads", "subagentFollowupReleased", "subagentFollowupResults", "subagentParentResults"]) assert.equal(wire[field], 1, field);
          const logs = await store.getLogs(taskId);
          assert(!logs.some(log => log.message.includes("FIXTURE_PRIVATE_SUBAGENT_")));
          console.log("Controlled AX subagent follow-up drained before the original execution stopped, released and reported once");
        }
      }
      console.log("AX rebase verified the webhook, the actor-authorized Git push and the published source revision");
      return;
    }
    if (!["PENDING", "RUNNING", "COMPLETED"].includes(task.status)) {
      const logs = await store.getLogs(task.id);
      const marker = (text: string) => logs.some(log => log.message.includes(text));
      const worktree = logs.flatMap(log => log.message.match(
        /fixture rebase worktree before=\d+,\d+,[01]{7} after=\d+,\d+,[01]{7}/,
      ) ?? [])[0];
      if (worktree) writeSync(1, `${worktree}\n`);
      const reasons = {
        changedProjectOrBranch: "The AX rebase merge request or its branches changed",
        wrongBranch: "AX rebase candidate is on the wrong source branch",
        missingCommit: "AX rebase proof did not resolve a frozen commit",
        targetAbsent: "AX rebase candidate does not contain the frozen target",
        dirtyWorkspace: "AX rebase workspace changed during verification",
        remoteMoved: "AX rebase remote source or target changed before publication",
        remoteRef: "AX rebase remote ref did not resolve exactly",
        failedPublication: "AX rebase publication did not confirm the recorded candidate",
        workspaceGit: "Controlled MR postflight Git evidence is unavailable",
      };
      writeSync(1, `ax-rebase terminal ${JSON.stringify({
        preparedCandidate: marker("rebase 候选已准备"),
        reason: Object.entries(reasons).find(([, text]) => marker(text))?.[0] ?? "unclassified",
      })}\n`);
      assert.fail("AX rebase reached an unexpected terminal task status");
    }
    if (controlledRebase && budget.aborted) {
      const control = await ax.backend.worker.controlled?.store.get(task.id);
      const checkpoint = execution as typeof execution & {
        controlledRuntime?: import("../../apps/server/src/task-control-types.ts").ControlledRuntimeRecord;
      };
      const logs = await store.getLogs(task.id);
      const recovery = logs.filter(log => log.message.startsWith("AX execution retained for recovery:")).at(-1)?.message;
      const categories = {
        stopBinding: /exact confirmed normal stop|original stopped checkpoint|stop attestation changed/,
        stopClaim: /stop persistence.*(?:Task claim|control state)/,
        credential: /controlled.*(?:synchronization|reservation|credential).*unconfirmed|controlled native reservation changed/,
        credentialLayout: /AX controlled credential request (?:requires its trusted checkpoint|differs from its runtime)/,
        quiescence: /quiescence|quiet fence/,
      };
      writeSync(1, `ax-rebase controlled stop ${JSON.stringify({
        turn: control?.activeTurn?.status, quiescent: Boolean(control?.activeTurn?.quiescence),
        completed: Boolean(control?.completion), shutdown: checkpoint?.controlledRuntime?.shutdown?.state,
        stopAttested: Boolean((task.payload as { runnerControlledStop?: unknown } | undefined)?.runnerControlledStop),
        recovery: recovery ? Object.entries(categories).find(([, pattern]) => pattern.test(recovery))?.[0] ?? "other" : "none",
      })}\n`);
      if (controlledSubagents) {
        const failures = [...new Set(logs.flatMap(log => /^AX execution retained for recovery:/.test(log.message)
          ? [...log.message.matchAll(/\b(?:controlled_worker|controlled_journal|controlled_native|runtime|journal|native_child|turn)_\w{1,80}\b/g)].map(match => match[0]) : []))].slice(-8);
        const diagnostic = await controlledRebaseDiagnostic(ax.backend.worker.guest, checkpoint?.controlledRuntime, control);
        writeSync(1, `ax-rebase controlled journal ${JSON.stringify({ ...diagnostic, failures })}\n`);
      }
      budget.throwIfAborted();
    }
    try {
      await sleep(250, undefined, { signal: budget });
    } catch (error) {
      if (!controlledRebase || !budget.aborted) throw error;
    }
  }
}

async function assertIssueImplementationCleanup(task: Task, fileName: string) {
  assert(task.workspacePath);
  const filePath = join(task.workspacePath, fileName);
  step = "verify-implementation-workspace-discard";
  if (ax) {
    await assert.rejects(async () => {
      const file = ax.backend.worker.guest.readFile(taskAxSandboxRef(task), filePath);
      await file[Symbol.asyncIterator]().next();
    }, isAxReadFileNotFoundError);
    step = "verify-implementation-writer-release";
    assert.equal(await findAxWorkspaceWriterRow(ax.backend.worker.db, axIssueWorkspaceWriterKey(task.id)), null);
  } else {
    await assert.rejects(access(filePath), { code: "ENOENT" });
  }
  step = "verify-implementation-gitlab-report";
  const reported = await store.getTask(task.id);
  assert(reported?.status === task.status);
  assert.equal(reported.reportStatus, "REPORTED");
  const note = git.notes.find(note => String(note.id) === reported.statusNoteId);
  assert(note?.body.includes(task.id) && note.body.includes(`- 状态: \`${task.status}\``));
  console.log(`Ordinary ${ax ? "AX" : "Docker"} Issue implementation ${task.status} discarded its workspace${ax ? ", released its writer," : ""} and reported on its original note`);
}

async function verifyIssuePlan() {
  if (dockerDatabase) {
    await verifyConsoleProbe(dockerDatabase);
    step = "reject-docker-while-ax-owns-credential";
    const axReservation = await acquireAxManualCredentialReservation(dockerDatabase, credentialKey);
    try {
      const blocked = await command("/plan revise Verify credential exclusion.", 100, "FAILED");
      assert.match(blocked.errorMessage ?? "", /native Codex credential is already in use/);
      assert.equal(dockerBinds, 0);
    } finally {
      await releaseAxManualCredentialReservation(dockerDatabase, axReservation);
    }
  }
  step = "initial-plan";
  if (axCredentialExclusion) releaseDockerHolder = await holdDockerCredentialForAx(8);
  const initialPlan = axCredentialExclusion
    ? "/plan revise Draft an implementation plan. WAIT_FOR_AX_CREDENTIAL_PEER"
    : "/plan revise Draft an implementation plan.";
  const initial = await command(observeIssuePlanWorkspace
    ? `${initialPlan} ${ISSUE_PLAN_WORKSPACE_OBSERVATION.promptMarker}` : initialPlan, 101, "COMPLETED");
  assert.equal(releaseDockerHolder, undefined);
  if (axCredentialExclusion) {
    assert(observedAxHoldingCredential);
  }
  if (observeIssuePlanWorkspace) {
    step = "verify-plan-prepared-workspace";
    assert(initial.issue && initial.workspacePath);
    assert.equal(basename(initial.workspacePath), `${initial.project.id}-issue-${initial.issue.iid}-${initial.id}`);
    if (ax && recoveryWorker) {
      const preparation = originalIssuePreparation;
      assert(preparation && preparation.taskId === initial.id);
      assert.deepEqual(preparation.execution.task, taskAxSandboxRef(initial));
      assert.deepEqual(await readAxPreparedWorkspace(ax.backend.worker.guest, preparation.execution, git.head),
        { workspacePath: initial.workspacePath, headSha: initial.headSha });
      console.log("Ordinary AX Issue plan confirmed its original Guest preparation receipt and owned checkout");
    }
    step = "verify-plan-route-and-report";
    assert.equal(initial.reportStatus, "REPORTED");
    assert.equal(savedRunnerRoute(initial) === "ax", Boolean(ax));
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
    if (ax) {
      step = "verify-plan-guest-workspace-discard";
      const ref = taskAxSandboxRef(initial);
      await assert.rejects(async () => {
        const file = ax.backend.worker.guest.readFile(ref, join(initial.workspacePath!, fileName));
        await file[Symbol.asyncIterator]().next();
      }, isAxReadFileNotFoundError);
    }
    console.log(`Ordinary ${ax ? "AX" : "Docker"} Issue plan observed the pinned workspace, reported its change and discarded the workspace`);
  }
  const initialArtifact = await store.getIssuePlanArtifactForTask(initial.id);
  assert(initialArtifact);
  const artifactOnlyLine = `Task: ${initial.id}`;
  assert((await readFile(initialArtifact.sourcePath, "utf8")).split("\n").includes(artifactOnlyLine));
  assert(!(await store.getLogs(initial.id)).some(log => log.message.split("\n").includes(artifactOnlyLine)));
  assert(!git.notes.some(note => note.body.split("\n").includes(artifactOnlyLine)));
  step = "revise-plan";
  loseRevisedPlanStart = Boolean(recoveryWorker);
  const second = await command(`/plan revise Include a rollback step.${axCredentialExclusion ? " FIXTURE_REFRESH_AX_OAUTH" : ""}`, 102, "COMPLETED");
  loseRevisedPlanStart = false;
  if (ax && recoveryWorker) {
    step = "verify-revised-plan-claim-handoff";
    assert(lostPlanStart && originalPlanDetached);
    assert.equal(lostPlanStart.taskId, second.id);
    assert.equal(recoveryDeliveries, 1);

    // Applying the plan can checkpoint a later workspace operation. The native
    // result is the durable receipt for the Agent execution we interrupted.
    step = "verify-revised-plan-agent-result";
    const payload = second.payload as { axNativeResult?: Parameters<typeof readAxMrAgentResult>[0] } | undefined;
    const result = readAxMrAgentResult(payload?.axNativeResult ?? null);
    assert(result);
    assert.deepEqual(result.execution, lostPlanStart.execution);
    assert.equal(result.exitCode, 0);

    step = "verify-revised-plan-original-exit";
    const { execution, processId } = lostPlanStart;
    const original = await ax.backend.worker.guest.getProcess(execution.task, processId);
    assert.equal(original.state, "PROCESS_STATE_EXITED");
    assert.equal(original.exitCode, 0);

    step = "verify-single-revised-plan-artifact";
    assert.equal(await ax.backend.worker.db.issuePlanArtifact.count({ where: { taskId: second.id } }), 1);
    console.log("Ordinary AX Issue Worker recovered the original Guest Start and persisted one plan");

    step = "verify-recovered-native-refresh";
    assert(staleRefreshRejected, "The stale AX Worker's real claim was not checked during refresh");
    assert(await hasCanonicalOAuth("ax"), "The replacement AX Worker did not publish the original execution's OAuth refresh");
    console.log("Only the replacement AX Worker published the original Guest credential refresh");
    const releaseDockerSuccessor = await holdDockerCredentialForAx(10);
    await releaseDockerSuccessor();
    console.log("Ordinary Docker Issue waited for release of the AX Worker credential");
  }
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
    if (ax) {
      step = "release-before-cancellation";
      await releaseProvenActors(actorTasks);
      step = "start-browser-for-cancellation";
      await command("/plan approve", 103, "CANCELLED");
      console.log("AX Issue Worker retired the cancelled publisher and retained protected playback");
    } else {
      step = "approve-before-live-cancellation";
      await command("/plan approve", 103, "CANCELLED");
      console.log("Docker Issue Worker removed the cancelled browser and retained protected playback");
    }
  } else {
    if (axBrowser) {
      step = "release-before-publisher";
      await releaseProvenActors(actorTasks);
    }
    step = "first-approval";
    const failed = await command("/plan approve", 103, "FAILED");
    const expectedFailure = (await store.getLogs(failed.id)).some(log => log.message.includes("issue retry fixture stopped before writeback"));
    if (playwright && !expectedFailure) await logBrowserOutcome(failed, true);
    assert(expectedFailure);
    assert.deepEqual(git.drafts, []);
    if (observeIssuePlanWorkspace) await assertIssueImplementationCleanup(failed, ".failed-issue-implementation");
    if (ax) {
      step = "release-before-retry";
      assert.equal(actorTasks.length, 3);
      await releaseProvenActors(axBrowser ? actorTasks.slice(2) : actorTasks);
    }
    step = "retry-approval";
    const retry = await command("/plan approve", 104, "COMPLETED");
    assert.notEqual(retry.id, failed.id);
    assert((await store.getLogs(retry.id)).some(log => log.message.includes("issue retry observed a clean workspace")));
    if (observeIssuePlanWorkspace) await assertIssueImplementationCleanup(retry, IMPLEMENTATION_FILE_NAME);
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
    if (observeIssuePlanWorkspace) console.log(`Ordinary ${ax ? "AX" : "Docker"} Issue approval retry published exactly one Draft MR`);
    if (playwright) {
      step = "verify-task-browser-artifacts";
      for (const task of [failed, retry]) {
        step = "verify-task-browser-action";
        assert((await store.getLogs(task.id)).some(log => log.message.includes("Task browser fixture used the scoped proxy")));
        if (ax) {
          step = "verify-native-browser-exit";
          const saved = (task.payload as { axNativeResult?: unknown }).axNativeResult;
          const agent = readAxMrAgentResult((saved ?? null) as Parameters<typeof readAxMrAgentResult>[0]);
          // A later repo/commit stage owns the latest generic Guest checkpoint.
          assert.notEqual(agent?.execution.playwright, true);
          assert.equal(agent?.exitCode === 0, task === retry);
        }
        const browserStage = task === failed ? "first" : "retry";
        step = "verify-browser-manifest-" + browserStage;
        const taskDir = join(browserRoot, task.id);
        if (!ax) execFileSync("sudo", ["chown", "-R", fixtureUid, taskDir]);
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
          const playbackImage = !ax ? process.env.ISSUE_PLAN_PLAYBACK_IMAGE : undefined;
          const decode = (input: string) => ["-nostdin", "-v", "error", "-xerror", "-i", input, "-map", "0:v:0", "-f", "null", "-"];
          const decodeOptions: ExecFileSyncOptions = { timeout: 30_000, stdio: ["ignore", "ignore", "pipe"] };
          if (playbackImage) {
            assert.match(playbackImage, /^docker\.io\/selenium\/video@sha256:[a-f0-9]{64}$/);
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
      if (browserSocks) {
        assert(browserSocks.accepted() >= 4, "The ordinary AX browser did not use the scoped SOCKS proxy for each page");
        console.log("AX Issue Worker used authenticated SOCKS for its task-owned browser publishers");
      }
      console.log(axBrowser ? "AX Issue Worker served preview and retained both recordings after publisher retirement" :
        "Docker task browser fixture finalized two task-owned recordings before removing their containers");
    }
    if (ax) {
      step = "release-actors";
      assert.equal(actorTasks.length, 4);
      await releaseProvenActors(actorTasks.slice(3));
    }
    console.log(`${ax ? "AX" : "Docker"} Issue fixture completed image=${image} base=${git.head} drafts=1`);
  }
  if (dockerDatabase) {
    assert(dockerBinds >= 4);
    assert.equal(await dockerDatabase.axCredentialReservation.count({ where: { key: credentialKey } }), 0);
    console.log("Ordinary Docker Issue workers bound and released the shared AX credential key");
  }
}

async function verifyDockerRebase() {
  assert(dockerDatabase);
  const taskId = await queueRebase();
  const deadline = AbortSignal.timeout(120_000);
  step = "docker-rebase-execution";
  while (!finishedTasks.has(taskId)) await sleep(250, undefined, { signal: deadline });
  const task = await store.getTask(taskId);
  assert(task);
  if (task.status !== "COMPLETED" || !task.containerId) {
    const logs = await store.getLogs(taskId);
    const diagnostics = logs.filter(log => log.stream === "system" || log.stream === "stderr").slice(-8).map(log =>
      log.message.replaceAll(user.accessToken, "[fixture credential]").replaceAll(config.gitlabToken, "[fixture credential]").slice(0, 240));
    console.log("Docker rebase terminal", JSON.stringify({
      route: savedRunnerRoute(task), status: task.status, reportStatus: task.reportStatus, diagnostics,
    }));
  }
  assert.equal(task.trigger, "CI_REBASE");
  assert.equal(task.status, "COMPLETED");
  step = "docker-rebase-placement";
  assert.notEqual(savedRunnerRoute(task), "ax");
  assert(task.containerId);
  const containerImage = execFileSync("docker", ["container", "inspect", "--format", "{{.Image}}", task.containerId], {
    encoding: "utf8",
  }).trim();
  assert.equal(containerImage, image);
  step = "docker-rebase-push";
  const pushed = git.revision("feature");
  assert.equal(git.targetRevision("main"), git.targetHead);
  assert.equal(git.targetRevision("feature"), git.head);
  assert.equal(git.show("feature", "seed.txt"), "synthetic review change");
  if (staleDockerRebase) {
    assert(git.sourceMoved && git.concurrentHead);
    assert.equal(pushed, git.concurrentHead);
    assert.equal(git.authorizedPushes, 0);
  } else {
    assert.notEqual(pushed, git.head);
    assert.equal(git.sourceParent(), git.targetHead);
    assert.equal(git.show("feature", "target-only.txt"), "target-only change");
    assert.equal(git.authorizedPushes, 1);
  }
  step = "docker-rebase-report";
  assert.equal(task.reportStatus, "REPORTED");
  assert(git.notes.some(note => note.body.includes(staleDockerRebase ? "无法安全 rebase:" : `已完成 rebase: ${pushed}`)));
  assert.equal(await dockerDatabase.axCredentialReservation.count({ where: { taskId } }), 0);
  step = "docker-rebase-close-webhook";
  const { project, mergeRequest } = rebaseMergeRequest(pushed);
  const close = await app.inject({
    method: "POST", url: "/gitlab/webhook",
    headers: { "x-gitlab-token": "synthetic-issue-webhook" },
    payload: {
      object_kind: "merge_request", event_type: "merge_request", user: { id: user.id, username: user.username },
      project, object_attributes: { ...mergeRequest, state: "closed", action: "close" },
    },
  });
  if (close.statusCode !== 200) console.log(`Docker rebase close webhook HTTP ${close.statusCode}`);
  assert.equal(close.statusCode, 200);
  assert.equal(close.json().status, "lifecycle_closed");
  step = "docker-rebase-cleanup";
  assert.equal(containers(), "");
  console.log(staleDockerRebase ? "Docker rebase reported a stale lease without pushing and retired the workspace"
    : "Docker rebase verified the ordinary comment, one authorized fork push, report, and cleanup");
}

try {
  if (dockerRebase) await verifyDockerRebase();
  else if (axRebase) await verifyRebase();
  else await verifyIssuePlan();
} catch (error) {
  failedScenario = true;
  const category = error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name) ? "deadline" : failure;
  writeSync(1, `issue-plan-fixture failure step=${step} category=${category}\n`);
  const wireAddress = process.env.FIXTURE_NATIVE_RECEIPT_ADDRESS;
  if (controlledRebase && wireAddress && /^127[.]0[.]0[.]1:[0-9]+$/.test(wireAddress)) {
    const wire = await fetch(`http://${wireAddress}/diagnostics`, { signal: AbortSignal.timeout(2_000) })
      .then(response => response.json()).catch(() => undefined) as Record<string, unknown> | undefined;
    if (wire) {
      const fields = ["connect", "denied", "tls", "postResponses", "unauthorized", "rebaseToolCalls", "rebaseToolResults",
        "subagentSpawnCalls", "subagentInitialRequests", "subagentWaitCalls", "subagentFollowupCalls", "subagentFollowupRequests", "subagentFollowupThreads", "subagentFollowupResults", "subagentParentResults"];
      writeSync(1, `ax-rebase native-wire ${JSON.stringify(Object.fromEntries(
        fields.map(key => [key, Number.isSafeInteger(wire[key]) ? wire[key] : null]),
      ))}\n`);
    }
  }
  if (releaseStage) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    const grpcCode = typeof code === "number" && Number.isInteger(code) && code >= 1 && code <= 16 ? code : null;
    const task = releaseTarget && await store.getTask(releaseTarget.taskId).catch(() => undefined);
    const owner = task?.runOwner;
    const claim = owner?.startsWith("ax-cleanup-") ? "terminal_cleanup"
      : owner?.startsWith("ax-sandbox-suspend-") ? "idle_suspend" : owner ? "other" : "none";
    writeSync(1, "ax-issue-plan release_failure " + JSON.stringify({
      releaseStage, grpcCode, position: releaseTarget?.position, claim,
      claimRemainingMs: task?.runClaimUntil ? Math.max(0, Date.parse(task.runClaimUntil) - Date.now()) : 0,
      reportStatus: task?.reportStatus, deliveryFinished: releaseTarget && finishedTasks.has(releaseTarget.taskId),
    }) + "\n");
  }
  process.exitCode = 1;
} finally {
  // Job teardown owns the isolated cluster. Preserve the scenario verdict
  // even if a stuck Worker cannot complete its client shutdown.
  const cleanupDeadline = setTimeout(() => {
    writeSync(1, "issue-plan-fixture shutdown=deadline\n");
    process.exit(1);
  }, 15_000);
  try {
    const alwaysClose = [() => releaseDockerHolder?.(), () => worker.shutdown(5_000), () => recoveryWorker?.shutdown(5_000), () => queue.close(), () => app.close(),
      () => git.close(), () => ax?.close(), () => dockerDatabase?.$disconnect(), () => oauthWire?.close(), () => browserSocks?.close(), () => {
        if (!browserProxy) return;
        browserProxy.closeAllConnections();
        return new Promise<void>(resolve => browserProxy.close(() => resolve()));
      }, async () => {
        if (playwright && !ax) execFileSync("sudo", ["chown", "-R", fixtureUid, browserRoot]);
        if (dockerRebase && existsSync(config.workspaceRoot)) {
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
