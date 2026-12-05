import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { browserArtifactsWithUrls, readBrowserArtifacts } from "../../apps/server/src/browser-artifacts.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { taskAxSandboxRef } from "../../apps/server/src/runtime/ax/task/sandbox.ts";
import { acquireAxManualCredentialReservation, axNativeCredentialKey, AxCredentialBusyError, claimAxSandboxIdleSuspend,
  readAxMrAgentResult, releaseAxManualCredentialReservation, releaseAxSandboxIdleSuspend } from "../../apps/server/src/ax-credential-reservation.ts";
import { readAxWorkerCapacityWait } from "../../apps/server/src/runtime/ax/task/refusal.ts";
import { createCopilotCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import { runnerContextReuseFromPayload } from "../../apps/server/src/context-reuse.ts";
import { planHash } from "../../apps/server/src/plan-artifacts.ts";
import { databaseClock, PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { loadAxBackend } from "../../apps/server/src/startup-steps.ts";
import { createDockerCredentialProbeOwner, createDockerDisposableCredentialOwner, reconcileDockerCredentialReservations } from "../../apps/server/src/runtime/docker/credential-reservation.ts";
import { hasRecoverableReportState, hasTerminalStatusNoteRecoveryState, InMemoryStore } from "../../apps/server/src/store.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerPreparationDependencies } from "../../apps/server/src/worker.ts";
import { stageAxPlaywrightTimeline } from "../../apps/server/src/runtime/ax/playwright-timeline.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";
import type { Task, TaskStatus } from "../../packages/shared/src/types.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { enforceCredentialId, enforceWorkerDeps } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { startIssueGitLab } from "./gitlab.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const useAx = process.argv.includes("--ax");
const playwright = process.argv.includes("--playwright");
const axCredentialExclusion = process.argv.includes("--ax-credential-exclusion");
assert(!axCredentialExclusion || useAx);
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
  CODEX_EXECUTABLE: axCredentialExclusion ? "/opt/fixture/ax-credential-agent" :
    playwright ? "/opt/fixture/playwright-agent" : "/opt/fixture/fake-codex",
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
const queue = createTaskQueue(undefined);
const runner = ax?.backend.runner ?? new DockerAgentRunner();
const user = { id: 1, username: "fixture", accessToken: "synthetic-oauth", email: "fixture@example.com",
  scopes: ["api", "write_repository"], accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString() };
const userAuth = ax ? new GitLabUserAuth(config, store) : undefined;
const viewerCookie = "ci_agent_session=synthetic-browser-viewer";
if (userAuth) {
  if (playwright) userAuth.authenticate = async request => request.headers.cookie === viewerCookie ? user : undefined;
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
  ...(playwright ? { [useAx ? "axPlaywrightBrowser" : "dockerPlaywrightBrowser"]: (task: Task) => {
    assert.equal(task.project.id, 1);
    assert.equal(task.issue?.iid, 7);
    // The disposable Docker or gVisor sandbox uses its own loopback fixture.
    return { origins: ["http://issue-browser.invalid"], proxyUrl: "http://127.0.0.1:17891", chromiumSandbox: false };
  } } : {}),
  ...(userAuth ? { userAuth: { authenticateUserId: id => userAuth.authenticateUserId(id), hasWriteScope: () => true } } : {}),
});
async function startDockerCredentialPeer(issueIid: number) {
  assert(ax);
  const image = process.env.DOCKER_CREDENTIAL_FIXTURE_IMAGE;
  assert(image && /^sha256:[a-f0-9]{64}$/.test(image));
  const dockerRepo = join(root, `docker-fixture-git-${issueIid}`);
  await mkdir(dockerRepo);
  const dockerGit = await startIssueGitLab(dockerRepo, false, 1, "127.0.0.1", issueIid);
  const dockerConfig = { ...config, runnerBackend: "docker" as const,
    runnerImage: image, gitlabUrl: dockerGit.origin, codexExecutable: "/opt/fixture/hold-credential" };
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
  dockerQueue.start(dockerWorker);
  const dockerApp = await createEnforceServerApp({
    config: dockerConfig, store, queue: dockerQueue, runner: dockerRunner, gitlabClient: dockerClient,
  });
  let taskId: string | undefined;
  const close = async () => {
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
        object_attributes: { id: issueIid * 100 + 1, note: "/plan revise Hold the shared credential.", action: "create", noteable_type: "Issue" },
        issue: { iid: issueIid, title: "Docker credential holder", description: "Synthetic Issue", state: "opened" },
      },
    });
    assert.equal(result.statusCode, 200);
    const queued = result.json<{ status: string; taskId?: string }>();
    console.log(`Docker credential peer admission=${queued.status === "queued" && queued.taskId ? "queued" : "not_queued"} issue=${issueIid}`);
    assert.equal(queued.status, "queued");
    assert(queued.taskId);
    taskId = queued.taskId;
    return { taskId, close };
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
  const { taskId: heldTaskId, close } = await startDockerCredentialPeer(issueIid);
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
    assert(task?.status === "RUNNING" && savedRunnerRoute(task) === "docker" && task.runOwner);
    const row = await db.axCredentialReservation.findUnique({ where: { key: credentialKey } });
    assert.equal(row?.taskId, heldTaskId);
    const identity = row?.executionJson;
    assert(identity && typeof identity === "object" && !Array.isArray(identity) && typeof identity.containerId === "string");
    const { containerId } = identity;
    const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", timeout: 15_000 }).trim();
    assert.equal(docker("inspect", "--format", "{{.State.Running}}", containerId), "true");
    return async () => {
      try {
        assert.equal(await db.$executeRaw`
          UPDATE "Task" SET "runOwner" = ${"abandoned-" + heldTaskId}, "runClaimUntil" = clock_timestamp() - interval '1 second'
          WHERE id = ${heldTaskId} AND "runOwner" = ${task.runOwner}
        `, 1);
        await reconcileDockerCredentialReservations(db);
        assert.equal(docker("ps", "-aq", "--no-trunc", "--filter", `id=${containerId}`), "");
        assert.equal(await db.axCredentialReservation.count({ where: { key: credentialKey, taskId: heldTaskId } }), 0);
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
queue.start({ processTask(taskId) {
  deliveredTaskId = taskId;
  return worker.processTask(taskId);
}, processReportRetry: (taskId, now) => worker.processReportRetry(taskId, now) });
const app = await createEnforceServerApp({ config, store, queue, runner, gitlabClient: client, userAuth, statusReporter: reporter });
const containers = () => execFileSync("docker", ["ps", "-aq", "--filter", `ancestor=${image}`], { encoding: "utf8" }).trim();
const actorTasks: Array<{ taskId: string; ref: ReturnType<typeof taskAxSandboxRef>; actorUid: string }> = [];
assert.equal(containers(), "");
let step = "initial-plan";
let failure = "assertion";
let failedScenario = false;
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
      if (axCredentialExclusion && step === "initial-plan" && !observedAxHoldingCredential &&
          !releaseDockerHolder && (await store.getLogs(task.id)).some(log => log.message === "AX Issue credential holder is running")) {
        assert(task.status === "RUNNING" && task.workspacePath && task.runnerExecution?.processId);
        const execution = task.runnerExecution;
        const lease = await ax.backend.worker.db.axCredentialReservation.findUnique({ where: { key: credentialKey } });
        assert.equal(lease?.taskId, task.id);
        const peer = await startDockerCredentialPeer(9);
        try {
          const deadline = AbortSignal.timeout(30_000);
          for (;;) {
            const contender = await store.getTask(peer.taskId);
            assert(contender);
            if (contender.status === "FAILED") {
              assert.equal(savedRunnerRoute(contender), "docker");
              assert.match(contender.errorMessage ?? "", /native Codex credential is already in use/);
              break;
            }
            assert(["PENDING", "RUNNING"].includes(contender.status), "Docker credential contender reached an unexpected status");
            await sleep(100, undefined, { signal: deadline });
          }
          assert.equal((await ax.backend.worker.guest.getProcess(execution.execution.task, execution.processId!)).state, "PROCESS_STATE_RUNNING");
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
        actorCheckpoint: task.runnerExecution?.backend === "ax" ? task.runnerExecution.phase : "absent" });
      if (progress !== previousProgress) {
        console.log(`ax-issue-plan step=${step} progress ${progress}`);
        previousProgress = progress;
      }
    }
    if (task.status === status) {
      assert.equal(task.headSha, git.head);
      assert(task.workspacePath);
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

try {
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
  const initial = await command(axCredentialExclusion
    ? "/plan revise Draft an implementation plan. WAIT_FOR_AX_CREDENTIAL_PEER"
    : "/plan revise Draft an implementation plan.", 101, "COMPLETED");
  assert.equal(releaseDockerHolder, undefined);
  if (axCredentialExclusion) {
    assert(observedAxHoldingCredential);
    const releaseDockerSuccessor = await holdDockerCredentialForAx(10);
    await releaseDockerSuccessor();
    console.log("Ordinary Docker Issue waited for release of the AX Worker credential");
  }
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

  step = "first-approval";
  const failed = await command("/plan approve", 103, "FAILED");
  assert((await store.getLogs(failed.id)).some(log => log.message.includes("issue retry fixture stopped before writeback")));
  assert.deepEqual(git.drafts, []);
  if (ax) {
    step = "release-before-retry";
    assert.equal(actorTasks.length, 3);
    await releaseProvenActors(actorTasks);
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
        assert.equal(agent?.execution.playwright, true);
        assert.equal(agent?.exitCode === 0, task === retry);
        if (task === failed) continue;
      }
      step = "verify-published-browser-artifacts";
      const taskDir = join(browserRoot, task.id);
      if (!ax) execFileSync("sudo", ["chown", "-R", fixtureUid, taskDir]);
      const receipt = await readBrowserArtifacts(taskDir);
      assert(receipt.available);
      const open = receipt.operations.find(operation => operation.action === "open");
      assert(open?.screenshotPath);
      assert.equal((await readFile(join(taskDir, open.screenshotPath))).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert(open.videoPath?.endsWith("/videos/session.webm"));
      const video = join(taskDir, open.videoPath);
      assert.equal((await readFile(video)).subarray(0, 4).toString("hex"), "1a45dfa3");
      if (ax) {
        const sessions = new Set(receipt.operations.map(operation => operation.sessionId));
        assert.equal(sessions.size, 2);
        const opens = receipt.operations.filter(operation => operation.action === "open");
        assert.equal(opens.length, 2);
        for (const open of opens) {
          assert(open.screenshotPath && open.videoPath);
          assert.equal((await readFile(join(taskDir, open.screenshotPath))).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
          assert.equal((await readFile(join(taskDir, open.videoPath))).subarray(0, 4).toString("hex"), "1a45dfa3");
          assert(receipt.operations.some(operation => operation.sessionId === open.sessionId && operation.action === "end"));
        }
        assert(receipt.operations.some(operation => operation.action === "fill" && Number.isFinite(operation.videoTimeMs)));
        execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-i", video, "-map", "0:v:0", "-f", "null", "-"],
          { timeout: 30_000, stdio: ["ignore", "ignore", "pipe"] });
        const headers = { cookie: viewerCookie };
        const detail = await app.inject({ url: `/api/tasks/${task.id}`, headers });
        assert.equal(detail.statusCode, 200);
        const url = detail.json().browserArtifacts.operations.find((operation: { videoUrl?: string }) => operation.videoUrl)?.videoUrl;
        assert.equal(typeof url, "string");
        assert.equal((await app.inject({ url })).statusCode, 401);
        const partial = await app.inject({ url, headers: { ...headers, range: "bytes=0-3" } });
        assert.equal(partial.statusCode, 206);
        assert.equal(partial.headers["content-type"], "video/webm");
        assert.match(String(partial.headers["content-range"]), /^bytes 0-3\/[1-9][0-9]+$/);
        assert.equal(partial.rawPayload.toString("hex"), "1a45dfa3");
        step = "verify-oversized-recording-keeps-screenshot";
        const saved = (task.payload as { axNativeResult?: Parameters<typeof readAxMrAgentResult>[0] }).axNativeResult;
        const agent = readAxMrAgentResult(saved ?? null);
        assert(agent && ax.backend.worker);
        const guest = ax.backend.worker.guest;
        const execution = agent.execution;
        const sessionRoot = execution.directory + "/browser-artifacts/sessions";
        const oversizedVideoCapture = `
          const { truncateSync } = require("node:fs");
          const { join } = require("node:path");
          const { execFileSync } = require("node:child_process");
          const [root, id, session] = process.argv.slice(1);
          truncateSync(join(root, session, "videos", "session.webm"), 32 * 1024 * 1024 + 1);
          execFileSync("/usr/local/bin/node", ["/opt/ci-agent/ax-browser-screenshot.mjs", id, "playwright-v2"], { stdio: "inherit" });
        `;
        const capture = await guest.startProcess(execution.task, {
          command: ["/usr/local/bin/node", "-e", oversizedVideoCapture, sessionRoot, execution.executionId, open.sessionId],
          cwd: "/workspace", timeoutMs: 10_000,
        });
        const chunks: Buffer[] = [];
        const { process } = await guest.followProcess(execution.task, capture.processId, {
          timeoutMs: 10_000,
          onOutput(stream, chunk) {
            assert.equal(stream, "stdout");
            chunks.push(chunk);
          },
        });
        assert.equal(process.exitCode, 0);
        const staged = await mkdtemp(join(root, "oversized-recording-"));
        const capturePath = join(staged, "receipt");
        await writeFile(capturePath, Buffer.concat(chunks));
        assert(await stageAxPlaywrightTimeline(capturePath, staged));
        const updated = await browserArtifactsWithUrls(staged, await readBrowserArtifacts(staged), path => path);
        assert(updated.available);
        const affected = updated.operations.find(operation => operation.sessionId === open.sessionId && operation.action === "open");
        assert.equal(affected?.screenshotUrl, open.screenshotPath);
        assert.equal(affected?.videoUrl, undefined);
        assert(updated.operations.some(operation => operation.sessionId !== open.sessionId && operation.videoUrl));
      } else {
        assert(receipt.operations.some(operation => operation.action === "end" && operation.status === "ok"));
      }
    }
    console.log(ax ? "AX task browser fixture published both operation timelines after the sealed Guest browser close" :
      "Docker task browser fixture finalized two task-owned recordings before removing their containers");
  }
  if (ax) {
    step = "release-actors";
    assert.equal(actorTasks.length, 4);
    await releaseProvenActors(actorTasks.slice(3));
  }
  if (dockerDatabase) {
    assert(dockerBinds >= 4);
    assert.equal(await dockerDatabase.axCredentialReservation.count({ where: { key: credentialKey } }), 0);
    console.log("Ordinary Docker Issue workers bound and released the shared AX credential key");
  }
  console.log(`${ax ? "AX" : "Docker"} Issue fixture completed image=${image} base=${git.head} drafts=1`);
} catch (error) {
  failedScenario = true;
  const category = error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name) ? "deadline" : failure;
  writeSync(1, `issue-plan-fixture failure step=${step} category=${category}\n`);
  if (releaseStage) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    const grpcCode = typeof code === "number" && Number.isInteger(code) && code >= 1 && code <= 16 ? code : null;
    writeSync(1, "ax-issue-plan release_failure " + JSON.stringify({ releaseStage, grpcCode }) + "\n");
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
    const alwaysClose = [() => releaseDockerHolder?.(), () => worker.shutdown(5_000), () => queue.close(), () => app.close(),
      () => git.close(), () => ax?.close(), () => dockerDatabase?.$disconnect(), () => {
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
