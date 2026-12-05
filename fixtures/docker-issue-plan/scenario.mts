import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { writeSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { readBrowserArtifacts } from "../../apps/server/src/browser-artifacts.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import { readAxRebasePublication } from "../../apps/server/src/runtime/ax/workspace/ax-rebase-publication.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { taskAxSandboxRef } from "../../apps/server/src/runtime/ax/task/sandbox.ts";
import { claimAxSandboxIdleSuspend, readAxMrAgentResult, releaseAxSandboxIdleSuspend } from "../../apps/server/src/ax-credential-reservation.ts";
import { readAxWorkerCapacityWait } from "../../apps/server/src/runtime/ax/task/refusal.ts";
import { writeCredentialMaterial } from "../../apps/server/src/credential-storage.ts";
import { createCopilotCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import { runnerContextReuseFromPayload } from "../../apps/server/src/context-reuse.ts";
import { planHash } from "../../apps/server/src/plan-artifacts.ts";
import { databaseClock, PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { axBrowserPublisherRef, createBoundAxBrowserPreviewFrames } from "../../apps/server/src/runtime/ax/browser-publisher.ts";
import { loadAxBackend } from "../../apps/server/src/startup-steps.ts";
import { hasRecoverableReportState, hasTerminalStatusNoteRecoveryState, InMemoryStore } from "../../apps/server/src/store.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerPreparationDependencies } from "../../apps/server/src/worker.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { readAxExecutionReceipt } from "../../packages/runner/src/ax/execution.ts";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";
import type { Task, TaskStatus } from "../../packages/shared/src/types.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { startIssueGitLab } from "./gitlab.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const useAx = process.argv.includes("--ax");
const playwright = process.argv.includes("--playwright");
const controlledRebase = process.argv.includes("--controlled-rebase");
const rebase = process.argv.includes("--rebase") || controlledRebase;
if (rebase) assert(useAx && !playwright);
const cancelPlaywright = process.argv.includes("--cancel-playwright");
const axBrowser = useAx && playwright;
if (cancelPlaywright) assert(playwright, "Cancellation requires Playwright");
if (useAx && playwright) assert.equal(process.env.FIXTURE_AX_PLAYWRIGHT, "1");
const dockerPreview = playwright && !useAx;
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
if (controlledRebase) await writeCredentialMaterial(codexAuth, "codex", "apiKey", "fixture-native-api-key");
else if (axHost) await writeFile(join(codexAuth, "auth.json"), "{}", { mode: 0o600 });
// The ordinary case uses a fork; the controlled case retains same-project coverage.
const git = await startIssueGitLab(repoRoot, rebase, 1, axHost, rebase && !controlledRebase ? "fork" : rebase);
const fixtureBrowserOrigin = "http://issue-browser.invalid";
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
if (browserProxy) {
  const browserHost = axBrowser ? axHost : "127.0.0.1";
  assert(browserHost);
  await once(browserProxy.listen(0, browserHost), "listening");
  const address = browserProxy.address();
  assert(address && typeof address !== "string");
  browserProxyUrl = `http://${browserHost}:${address.port}`;
}

const config = loadConfig({
  ...(axHost ? process.env : {}),
  ...(axHost ? { GITLAB_OAUTH_CLIENT_ID: "fixture-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-client-secret" } : {}),
  GITLAB_URL: git.origin, GITLAB_FE_PR_TOKEN: "synthetic-gitlab-token", GITLAB_FE_PR_TOKEN_NAME: "fixture-bot",
  GITLAB_WEBHOOK_SECRET: "synthetic-issue-webhook",
  PUBLIC_BASE_URL: "https://dev-agent.example", DEFAULT_AGENT: "codex", RUNNER_BACKEND: axHost ? "ax" : "docker",
  RUNNER_AX_PROJECTS: "", TASK_CONTROL_ENABLED: controlledRebase ? "true" : "false",
  RUNNER_IMAGE: image, RUNNER_DOCKER_NETWORK: "none", CODEGRAPH_INIT_ENABLED: "0",
  BROWSER_ARTIFACT_ROOT: playwright ? browserRoot : "",
  PLAYWRIGHT_BROWSER_POLICY: browserProxyUrl
    ? JSON.stringify({ proxyUrl: browserProxyUrl, projectOrigins: { 1: [fixtureBrowserOrigin] } }) : "",
  ...(playwright ? {
    CODEGRAPH_INSTALL_ENABLED: "0",
    GITLAB_OAUTH_CLIENT_ID: "fixture-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-client-secret",
    GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  } : {}),
  WORKSPACE_ROOT: join(root, "workspaces"), CREDENTIALS_ROOT: credentialRoot, CREDENTIALS_ROOT_HOST: credentialRoot,
  ...(!controlledRebase ? { CODEX_EXECUTABLE: rebase ? "/opt/fixture/rebase-agent" :
    playwright ? "/opt/fixture/playwright-agent" : "/opt/fixture/fake-codex" } : {}),
  PLANNOTATOR_EXECUTABLE: "/bin/false", PLANNOTATOR_ARTIFACT_DIR: join(root, "artifacts"),
});
assert.equal(config.runnerDockerNetwork, "none");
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
  assert.equal(Boolean(backend.worker.controlled), controlledRebase);
  // Substrate provenance is a fixture read. Keep the normal Issue Worker out of controlled mode.
  const substrate = new AxSubstrateReadClient({ address, caFile, tokenFile, authority });
  return { store, backend, substrate, close: async () => {
    substrate.close();
    await backend.close();
    await db.$disconnect();
  } };
}
const ax = axHost ? await connectAx() : undefined;
const store = ax?.store ?? new InMemoryStore();
if (controlledRebase) {
  const credentialId = enforceCredentialId("codex");
  await store.createCredential({ id: credentialId, agent: "codex", method: "apikey", storageDir: credentialId,
    label: "Synthetic native key", ownerGitlabUserId: 1, ownerUsername: "fixture" });
  await store.createCredentialBinding({ credentialId, runnerAgent: "codex", targetKind: "system", boundByUserId: 1 });
}
const queue = createTaskQueue(undefined);
const runner = ax?.backend.runner ?? new DockerAgentRunner();
const user = { id: 1, username: "fixture", accessToken: "synthetic-oauth", email: "fixture@example.com",
  scopes: ["api", "write_repository"], accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString() };
const ownerCookie = "ci_agent_session=synthetic-ax-task-owner";
const viewerCookie = "ci_agent_session=synthetic-ax-preview-viewer";
const viewer = { ...user, id: 2, username: "preview-viewer", scopes: ["read_api"] };
const userAuth = ax || playwright ? new GitLabUserAuth(config, store) : undefined;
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
const reporter = ax ? new GitLabReporter(client, config.publicBaseUrl) : undefined;
const { enqueueTask, enqueueReportRetry } = createWorkerPreparationDependencies({ queue });
const worker = await createEnforceWorker(store, config, runner, reporter, {
  enqueueTask, enqueueReportRetry,
  workspaceProvider, gitlabClient: client, ...(ax ? { ax: ax.backend.worker } : {}),
  ...(ax && userAuth ? { userAuth: { authenticateUserId: id => userAuth.authenticateUserId(id), hasWriteScope: () => true } } : {}),
});
let deliveredTaskId: string | undefined;
const finishedTasks = new Set<string>();
queue.start({ async processTask(taskId) {
  deliveredTaskId = taskId;
  try {
    await worker.processTask(taskId);
  } finally {
    finishedTasks.add(taskId);
  }
}, processReportRetry: (taskId, now) => worker.processReportRetry(taskId, now) });
const app = await createEnforceServerApp({ config, store, queue, runner, gitlabClient: client, userAuth, statusReporter: reporter,
  ...(ax && axBrowser ? { axPlaywrightPreview: createBoundAxBrowserPreviewFrames(store, ax.backend.worker.client, ax.backend.worker.guest) } : {}),
});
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
  const issueImplementation = note === "/plan approve";
  const expectPreview = dockerPreview && issueImplementation;
  const expectAxPreview = Boolean(ax && playwright && issueImplementation);
  const frameUrl = `/api/tasks/${taskId}/playwright-preview.jpg`;
  const viewerHeaders = { cookie: viewerCookie, origin: config.publicBaseUrl, "sec-fetch-site": "same-origin" };
  for (let attempt = 0; attempt < (ax ? 720 : 240); attempt++) {
    const task = await store.getTask(taskId);
    assert(task);
    if (ax) {
      if (step === "retry-approval" && !firstRetryWait && task.status === "RUNNING" && !task.runOwner) {
        firstRetryWait = true;
        const retention = (task.payload as { axRecoveryRetention?: unknown } | undefined)?.axRecoveryRetention;
        const reason = readAxWorkerCapacityWait(task.payload) ? "worker_capacity" : retention ? "retained_runtime" : "not_recorded";
        console.log(`ax-issue-plan step=retry-approval deferred=${reason}`);
      }
      const progress = JSON.stringify({ status: task.status, route: savedRunnerRoute(task) ?? "absent",
        workerPhase: task.workerPhase ?? null, claimPresent: Boolean(task.runOwner), deliveryEntered: deliveredTaskId === taskId,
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
          const processId = task.runnerExecution.processId;
          assert(processId);
          const guest = ax.backend.worker.guest;
          assert.equal((await guest.getProcess(execution.task, processId)).state, "PROCESS_STATE_RUNNING");
          const cancelUrl = `/api/tasks/${taskId}/cancel`;
          assert.equal((await app.inject({ method: "POST", url: cancelUrl, headers: viewerHeaders })).statusCode, 403);
          const cancel = await app.inject({
            method: "POST", url: cancelUrl, headers: { ...viewerHeaders, cookie: ownerCookie },
          });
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
    if (expectPreview && !previewSeen && task.status === "RUNNING" && task.runOwner) {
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
        if (status === "CANCELLED") {
          step = "cancel-active-browser-task";
          const url = `/api/tasks/${taskId}/cancel`;
          const denied = await app.inject({ method: "POST", url, headers: viewerHeaders });
          assert.equal(denied.statusCode, 403);
          const cancelled = await app.inject({ method: "POST", url, headers: { ...viewerHeaders, cookie: ownerCookie } });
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
      step = "verify-cancelled-publisher-artifacts";
      const detail = await app.inject({ url: `/api/tasks/${taskId}`, headers: { ...viewerHeaders, cookie: ownerCookie } });
      assert.equal(detail.statusCode, 200);
      const opened = detail.json().browserArtifacts.operations.find((operation: { action?: string }) => operation.action === "open");
      if (!opened?.screenshotUrl || !opened.videoUrl) {
        await logBrowserOutcome(task, previewSeen);
      }
      assert(opened?.screenshotUrl && opened?.videoUrl);
      step = "verify-cancelled-recording-playback";
      const denied = await app.inject({ url: opened.videoUrl, headers: viewerHeaders });
      assert.equal(denied.statusCode, 404);
      const playback = await app.inject({ url: opened.videoUrl,
        headers: { ...viewerHeaders, cookie: ownerCookie, range: "bytes=0-3" } });
      assert.equal(playback.statusCode, 206);
      assert.equal(playback.rawPayload.toString("hex"), "1a45dfa3");
      step = "verify-cancelled-browser-visibility";
      assert.equal((await app.inject({ url: frameUrl, headers: viewerHeaders })).statusCode, 404);
      assert.equal(await ax.backend.worker.db.axCredentialReservation.count({ where: { taskId } }), 0);
      assert.deepEqual(git.drafts, []);
      return task;
    }
    if (task.status === status) {
      if (status === "CANCELLED" && !finishedTasks.has(taskId)) {
        await sleep(250);
        continue;
      }
      assert.equal(task.headSha, git.head);
      assert(task.workspacePath);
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
          console.error(`docker-preview stage=${step} task_status=${task.status} browser_entered=${browserEntered} egress=${category}`);
        }
        assert(previewSeen);
        assert.equal((await app.inject({ url: frameUrl, headers: viewerHeaders })).statusCode, 404);
        assert.deepEqual(await readdir(join(browserRoot, ".playwright-preview")), []);
        assert(browserRequests > 0);
        assert.equal(refusedBrowserRequests, 0, "The Docker socket must reject an off-policy origin before reaching the upstream");
        assert.deepEqual(await readdir(join(browserRoot, ".playwright-egress")), [],
          "Task cleanup must remove the egress socket and its directory");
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
  const browserStep = logs.map(log => /Task browser fixture failed step=(proxy|open|fill|read|preview)\b/.exec(log.message)?.[1]).find(Boolean);
  console.error("playwright-preview outcome " + JSON.stringify({
    backend: ax ? "ax" : "docker", status: task.status, workerPhase: task.workerPhase,
    previewSeen, failedPhase, runnerExit, browserStep, browserRequests, refusedBrowserRequests,
    lastBrowserRefusal,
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

async function verifyRebase() {
  assert(ax);
  step = "rebase-webhook";
  const project = { id: 1, path_with_namespace: "synthetic/project", default_branch: "main" };
  const response = await app.inject({ method: "POST", url: "/gitlab/webhook",
    headers: { "x-gitlab-token": "synthetic-issue-webhook" }, payload: {
      object_kind: "note", event_type: "note", user: { id: user.id, username: user.username },
      project, merge_request: { id: 1, iid: 1, project_id: 1, state: "opened",
        source_project_id: git.sourceProjectId, target_project_id: 1, source_branch: "feature", target_branch: "main",
        source: { id: git.sourceProjectId, path_with_namespace: git.sourceProjectPath, default_branch: "main" },
        target: project,
        last_commit: { id: git.head } },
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
  step = "rebase-writeback";
  const budget = AbortSignal.timeout(240_000);
  let lastState: string | undefined;
  for (;;) {
    const task = await store.getTask(queued.taskId);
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
        assert((task.payload as { runnerControlledStop?: unknown }).runnerControlledStop);
        console.log("Controlled AX rebase verified the normal stop before publication");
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
      budget.throwIfAborted();
    }
    try {
      await sleep(250, undefined, { signal: budget });
    } catch (error) {
      if (!controlledRebase || !budget.aborted) throw error;
    }
  }
}

async function verifyIssuePlan() {
  const initial = await command("/plan revise Draft an implementation plan.", 101, "COMPLETED");
  const initialArtifact = await store.getIssuePlanArtifactForTask(initial.id);
  assert(initialArtifact);
  const artifactOnlyLine = `Task: ${initial.id}`;
  assert((await readFile(initialArtifact.sourcePath, "utf8")).split("\n").includes(artifactOnlyLine));
  assert(!(await store.getLogs(initial.id)).some(log => log.message.split("\n").includes(artifactOnlyLine)));
  assert(!git.notes.some(note => note.body.split("\n").includes(artifactOnlyLine)));
  step = "revise-plan";
  const second = await command("/plan revise Include a rollback step.", 102, "COMPLETED");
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

  if (cancelPlaywright) {
    if (ax) {
      step = "release-before-cancellation";
      await releaseProvenActors(actorTasks);
      step = "start-browser-for-cancellation";
      await command("/plan approve", 103, "CANCELLED");
      console.log("AX Issue Worker retired the cancelled publisher and retained protected playback");
    } else {
      step = "approve-before-live-cancellation";
      const cancelled = await command("/plan approve", 103, "CANCELLED");
      assert.equal(cancelled.runOwner, undefined);
      assert.deepEqual(git.drafts, []);
      console.log("Cancelled an ordinary Docker Issue task with an active browser and removed its container, workspace and preview");
    }
  } else {
    if (axBrowser) {
      step = "release-before-publisher";
      await releaseProvenActors(actorTasks);
    }
    step = "first-approval";
    const failed = await command("/plan approve", 103, "FAILED");
    assert((await store.getLogs(failed.id)).some(log => log.message.includes("issue retry fixture stopped before writeback")));
    assert.deepEqual(git.drafts, []);
    if (ax) {
      step = "release-before-retry";
      assert.equal(actorTasks.length, 3);
      await releaseProvenActors(axBrowser ? actorTasks.slice(2) : actorTasks);
    }
    step = "retry-approval";
    const retry = await command("/plan approve", 104, "COMPLETED");
    assert.notEqual(retry.id, failed.id);
    assert((await store.getLogs(retry.id)).some(log => log.message.includes("issue retry observed a clean workspace")));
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
          execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-i", join(taskDir, open.videoPath),
            "-map", "0:v:0", "-f", "null", "-"], { timeout: 30_000, stdio: ["ignore", "ignore", "pipe"] });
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
}

try {
  if (rebase) await verifyRebase();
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
      const fields = ["connect", "denied", "tls", "postResponses", "unauthorized", "rebaseToolCalls", "rebaseToolResults"];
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
    const alwaysClose = [() => worker.shutdown(5_000), () => queue.close(), () => app.close(),
      () => git.close(), () => ax?.close(), () => {
        if (!browserProxy) return;
        browserProxy.closeAllConnections();
        return new Promise<void>(resolve => browserProxy.close(() => resolve()));
      }, () => {
        if (playwright && !ax) execFileSync("sudo", ["chown", "-R", fixtureUid, browserRoot]);
        return rm(root, { recursive: true, force: true });
      }];
    for (const close of alwaysClose) {
      try {
        await close();
      } catch {
        if (!failedScenario) writeSync(1, "issue-plan-fixture shutdown=failed\n");
        process.exitCode = 1;
      }
    }
  } finally {
    clearTimeout(cleanupDeadline);
  }
}
