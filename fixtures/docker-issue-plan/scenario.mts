import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { writeSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { createAxPlaywrightPreviewFrames } from "../../apps/server/src/ax-playwright-preview.ts";
import { readBrowserArtifacts } from "../../apps/server/src/browser-artifacts.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { taskAxSandboxRef } from "../../apps/server/src/ax-task-sandbox.ts";
import { claimAxSandboxIdleSuspend, readAxMrAgentResult, releaseAxSandboxIdleSuspend } from "../../apps/server/src/ax-credential-reservation.ts";
import { readAxWorkerCapacityWait } from "../../apps/server/src/ax-refusal.ts";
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
import { isAxReadFileNotFoundError, readAxExecutionReceipt } from "../../packages/runner/src/ax/execution.ts";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";
import type { Task, TaskStatus } from "../../packages/shared/src/types.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { startIssueGitLab } from "./gitlab.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const useAx = process.argv.includes("--ax");
const playwright = process.argv.includes("--playwright");
const cancelPlaywright = process.argv.includes("--cancel-playwright");
const independent = process.argv.includes("--independent-publisher");
assert(!independent || (useAx && playwright && !cancelPlaywright));
if (cancelPlaywright) assert(useAx && playwright, "Cancellation requires the AX Playwright fixture");
if (useAx && playwright) assert.equal(process.env.FIXTURE_AX_PLAYWRIGHT, "1");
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
if (axHost) await writeFile(join(codexAuth, "auth.json"), "{}", { mode: 0o600 });
const git = await startIssueGitLab(repoRoot, false, 1, axHost);
const config = loadConfig({
  ...(axHost ? process.env : {}),
  ...(axHost ? { GITLAB_OAUTH_CLIENT_ID: "fixture-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-client-secret" } : {}),
  GITLAB_URL: git.origin, GITLAB_FE_PR_TOKEN: "synthetic-gitlab-token", GITLAB_FE_PR_TOKEN_NAME: "fixture-bot",
  GITLAB_WEBHOOK_SECRET: "synthetic-issue-webhook",
  PUBLIC_BASE_URL: "https://dev-agent.example", DEFAULT_AGENT: "codex", RUNNER_BACKEND: axHost ? "ax" : "docker",
  RUNNER_AX_PROJECTS: "", TASK_CONTROL_ENABLED: "false",
  RUNNER_IMAGE: image, RUNNER_DOCKER_NETWORK: "none", CODEGRAPH_INIT_ENABLED: "0",
  BROWSER_ARTIFACT_ROOT: playwright ? browserRoot : "",
  ...(playwright ? { CODEGRAPH_INSTALL_ENABLED: "0" } : {}),
  WORKSPACE_ROOT: join(root, "workspaces"), CREDENTIALS_ROOT: credentialRoot, CREDENTIALS_ROOT_HOST: credentialRoot,
  CODEX_EXECUTABLE: playwright ? "/opt/fixture/playwright-agent" : "/opt/fixture/fake-codex",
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
  assert(backend?.runner && backend.worker && !backend.worker.controlled, "Ordinary AX backend assembly was not ready");
  // Substrate provenance is a fixture read. Keep the normal Issue Worker out of controlled mode.
  const substrate = new AxSubstrateReadClient({ address, caFile, tokenFile, authority });
  return { store, backend, substrate, close: async () => {
    substrate.close();
    await backend.close();
    await db.$disconnect();
  } };
}
const proxy = independent ? createServer((request, reply) => {
  if (request.url !== "http://issue-browser.invalid/fixture" || request.headers.authorization || request.headers.cookie) {
    reply.writeHead(403).end();
    return;
  }
  reply.setHeader("Content-Type", "text/html");
  reply.end('<input id="field" oninput="document.querySelector(&quot;#value&quot;).textContent=this.value"><output id="value"></output>');
}) : undefined;
let proxyUrl = "http://127.0.0.1:17891";
if (proxy) {
  const listening = once(proxy, "listening");
  proxy.listen(0, axHost);
  await listening;
  const address = proxy.address();
  assert(address && typeof address !== "string");
  proxyUrl = `http://${axHost}:${address.port}`;
}
const ax = axHost ? await connectAx() : undefined;
const store = ax?.store ?? new InMemoryStore();
const queue = createTaskQueue(undefined);
const runner = ax?.backend.runner ?? new DockerAgentRunner();
const user = { id: 1, username: "fixture", accessToken: "synthetic-oauth", email: "fixture@example.com",
  scopes: ["api", "write_repository"], accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString() };
const ownerCookie = "ci_agent_session=synthetic-ax-task-owner";
const viewerCookie = "ci_agent_session=synthetic-ax-preview-viewer";
const viewer = { ...user, id: 2, username: "preview-viewer", scopes: ["read_api"] };
const userAuth = ax ? new GitLabUserAuth(config, store) : undefined;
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
  ...(playwright ? { [independent ? "axPublisherBrowser" : useAx ? "axPlaywrightBrowser" : "dockerPlaywrightBrowser"]: (task: Task) => {
    assert.equal(task.project.id, 1);
    assert.equal(task.issue?.iid, 7);
    // The disposable Docker or gVisor sandbox uses its own loopback fixture.
    return { origins: ["http://issue-browser.invalid"], proxyUrl, chromiumSandbox: false, ...(independent ? { recordVideo: true } : {}), ...(useAx ? { preview: true as const } : {}) };
  } } : {}),
  ...(userAuth ? { userAuth: { authenticateUserId: id => userAuth.authenticateUserId(id), hasWriteScope: () => true } } : {}),
});
let deliveredTaskId: string | undefined;
const finishedTasks = new Set<string>();
queue.start({ async processTask(taskId) {
  deliveredTaskId = taskId;
  await worker.processTask(taskId);
  finishedTasks.add(taskId);
}, processReportRetry: (taskId, now) => worker.processReportRetry(taskId, now) });
const app = await createEnforceServerApp({ config, store, queue, runner, gitlabClient: client, userAuth, statusReporter: reporter,
  ...(ax && playwright ? { axPlaywrightPreview: independent
    ? createBoundAxBrowserPreviewFrames(store, ax.backend.worker.client, ax.backend.worker.guest)
    : createAxPlaywrightPreviewFrames(store, ax.backend.worker.guest) } : {}),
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
    if (ax && playwright && !previewSeen && task.status === "RUNNING" &&
        task.runnerExecution?.phase === "running" && (independent || task.runnerExecution.execution.playwright)) {
      const { execution } = task.runnerExecution;
      const response = await app.inject({ url: frameUrl, headers: viewerHeaders });
      if (response.statusCode === 200) {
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
          if (independent) {
            previewPublisher = axBrowserPublisherRef(task);
            assert(previewPublisher && previewPublisher.name !== execution.task.name && task.workspacePath);
            await ax.backend.worker.guest.writeFile(execution.task, join(task.workspacePath, ".fixture-preview-observed"), "observed");
          } else {
            await ax.backend.worker.guest.writeFile(execution.task, execution.directory + "/browser-artifacts/.fixture-preview-observed", "observed");
          }
        }
        previewSeen = true;
      } else {
        assert.equal(response.statusCode, 204);
      }
    }
    if (task.status === "CANCELLED" && status === "CANCELLED") {
      assert(ax && previewSeen && cancelledExecution);
      step = "verify-cancelled-browser-cleanup";
      if (!finishedTasks.has(taskId)) {
        await sleep(250);
        continue;
      }
      const { execution, processId } = cancelledExecution;
      const guest = ax.backend.worker.guest;
      const stopped = await guest.getProcess(execution.task, processId);
      assert.equal(stopped.state, "PROCESS_STATE_EXITED");
      const receipt = await readAxExecutionReceipt(guest, execution);
      assert(receipt && receipt.exitCode === stopped.exitCode);
      await assert.rejects(async () => {
        for await (const _ of guest.readFile(execution.task, execution.directory + "/browser-artifacts/.live-frame.jpg")) {
          assert.fail("The cancelled browser still has a live frame");
        }
      }, isAxReadFileNotFoundError);
      assert.equal((await app.inject({ url: frameUrl, headers: viewerHeaders })).statusCode, 404);
      assert.equal(await ax.backend.worker.db.axCredentialReservation.count({ where: { taskId } }), 0);
      assert.deepEqual(git.drafts, []);
      return task;
    }
    if (task.status === status) {
      assert.equal(task.headSha, git.head);
      assert(task.workspacePath);
      if (ax && playwright && note === "/plan approve") {
        if (independent && !finishedTasks.has(taskId)) {
          await sleep(250);
          continue;
        }
        if (independent) {
          assert(previewPublisher);
          assert.equal(await ax.backend.worker.client.getTask(previewPublisher), undefined);
        }
        assert(previewSeen);
        assert.equal((await app.inject({ url: frameUrl, headers: viewerHeaders })).statusCode, 404);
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
      failure = "unexpected_terminal";
      throw new Error("Issue fixture reached an unexpected terminal status");
    }
    await sleep(250);
  }
  failure = "terminal_wait";
  throw new Error("Issue fixture Task exceeded the terminal wait");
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

try {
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
    step = "release-before-cancellation";
    await releaseProvenActors(actorTasks);
    step = "start-browser-for-cancellation";
    await command("/plan approve", 103, "CANCELLED");
    console.log("AX task browser fixture cancelled after a signed-in preview and verified the sealed browser exit");
  } else {
    if (independent) {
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
      await releaseProvenActors(independent ? actorTasks.slice(2) : actorTasks);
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
          assert.equal(agent?.execution.playwright === true, !independent);
          assert.equal(agent?.exitCode === 0, task === retry);
          if (task === failed && !independent) continue;
        }
        step = "verify-published-browser-artifacts";
        const taskDir = join(browserRoot, task.id);
        if (!ax) execFileSync("sudo", ["chown", "-R", fixtureUid, taskDir]);
        const receipt = await readBrowserArtifacts(taskDir);
        assert(receipt.available);
        const open = receipt.operations.find(operation => operation.action === (ax && !independent ? "screenshot" : "open"));
        assert(open?.screenshotPath);
        assert.equal((await readFile(join(taskDir, open.screenshotPath))).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
        if (!ax || independent) {
          assert(open.videoPath?.endsWith("/videos/session.webm"));
          assert(receipt.operations.some(operation => operation.action === "end" && operation.status === "ok"));
          assert.equal((await readFile(join(taskDir, open.videoPath))).subarray(0, 4).toString("hex"), "1a45dfa3");
        }
      }
      console.log(independent ? "AX Issue Worker served preview and retained both recordings after publisher retirement" :
        ax ? "AX task browser fixture published a PNG after the sealed Guest browser close" :
          "Docker task browser fixture finalized two task-owned recordings before removing their containers");
    }
    if (ax) {
      step = "release-actors";
      assert.equal(actorTasks.length, 4);
      await releaseProvenActors(actorTasks.slice(3));
    }
    console.log(`${ax ? "AX" : "Docker"} Issue fixture completed image=${image} base=${git.head} drafts=1`);
  }
} catch (error) {
  failedScenario = true;
  const category = error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name) ? "deadline" : failure;
  writeSync(1, `issue-plan-fixture failure step=${step} category=${category}\n`);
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
        if (!proxy) return;
        proxy.closeAllConnections();
        return new Promise<void>(resolve => proxy.close(() => resolve()));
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
