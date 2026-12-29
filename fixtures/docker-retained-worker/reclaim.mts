import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCopilotCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import type { CredentialAttributionWithMethod } from "../../apps/server/src/credential-gate.ts";
import { cancelMergeRequestReviewTask } from "../../apps/server/src/http/task-enqueue.ts";
import { planHash } from "../../apps/server/src/plan-artifacts.ts";
import { createDockerMrWorkspaceFence } from "../../apps/server/src/runtime/docker/mr-workspace-fence.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { createLocalDockerControlledDriver } from "../../apps/server/src/task-control-runtime.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { reconcileOpenMergeRequestLifecycles, reconcileProcessTasks, reconcileRetainedDockerReportRetries } from "../../apps/server/src/reconciliation.ts";
import type { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { prepareDockerRetainedExecAssembly } from "../../apps/server/src/runtime/docker/retained-exec-assembly.ts";
import { retainedExecCommandHash } from "../../apps/server/src/runtime/docker/retained-exec-receipt.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { CODEX_USAGE_V2_LOG } from "../../packages/shared/src/agent-transcript.ts";
import type { AgentLog } from "../../packages/shared/src/types.ts";
import { enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { startIssueGitLab } from "../docker-issue-plan/gitlab.mts";
import { assertRecoveredReviewOutcome } from "../incremental-review-parity/recovery-outcome.mts";
import { dropRetainedStartReply } from "./start-reply-loss.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const databaseUrl = process.env.DATABASE_URL;
const baseImage = process.env.FIXTURE_RUNNER_IMAGE;
const workerImage = process.env.FIXTURE_SERVER_IMAGE;
assert(databaseUrl && new URL(databaseUrl).hostname === "127.0.0.1");
assert(baseImage && /^ghcr\.io\/linghaosu\/dev-agent-runner@sha256:[a-f0-9]{64}$/.test(baseImage));
const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const storeClient = db as unknown as PrismaTaskStoreClient;
const store = new PrismaTaskStore(storeClient);
const copilotCredential = { id: "retained-receipt-copilot", method: "copilot" as const, label: "fixture Copilot",
  ownerGitlabUserId: 1, ownerUsername: "fixture" };

async function runReceiptWorker(config: ReturnType<typeof loadConfig>, workspaceProvider: WorkspaceProvider, gitlabClient: GitLabClient,
  root: string, taskId: string, mode: string) {
  const paired = await prepareDockerRetainedExecAssembly({ workspaceRoot: config.workspaceRoot, db: storeClient });
  if (!paired) {
    const workspace = await lstat(config.workspaceRoot);
    const socket = await lstat("/var/run/docker.sock");
    const context = docker("context", "show");
    const endpoint = "unix:///var/run/docker.sock";
    const info = ["info", "--format", "{{.ID}}"];
    const diagnostics = {
      privateWorkspace: (workspace.mode & 0o022) === 0 && workspace.uid === process.getuid?.(),
      canonicalWorkspace: await realpath(config.workspaceRoot) === config.workspaceRoot,
      localSocket: socket.isSocket(),
      defaultContext: context === "default",
      defaultEndpoint: docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}", context) === endpoint,
      sameEngine: docker(...info) === docker("--host", endpoint, ...info),
    };
    throw new Error(`Fixture requires the local Engine and private v2 receipt spool: ${JSON.stringify(diagnostics)}`);
  }
  const original = mode === "receipt-owner";
  const closed = mode === "receipt-closed";
  if (original) {
    const execute = paired.runner.executePromptInContainer.bind(paired.runner);
    paired.runner.executePromptInContainer = async (...args) => {
      assert.equal(await execute(...args), 0);
      // Pause the original Worker between exact receipt publication and its ordinary finalization.
      const disconnected = once(process, "disconnect");
      process.channel?.ref();
      assert(process.send);
      process.send("receipt-sealed");
      await disconnected;
      throw new Error("Fixture parent disconnected before stopping the original Worker");
    };
  } else {
    paired.runner.executePromptInContainer = async () => { throw new Error("Recovery must not start another retained Exec"); };
    paired.runner.executePrompt = async () => { throw new Error("Recovery must not start a new container"); };
  }
  const reporter = { async reportSuccess(_task: unknown, logs: AgentLog[]) {
    await appendFile(join(root, "recovered-report.jsonl"), `${JSON.stringify(logs)}\n`, { mode: 0o600 });
  } } as unknown as GitLabReporter;
  const queue = createTaskQueue(undefined);
  const enqueueReportRetry = queue.enqueueReportRetry.bind(queue);
  let reportEnqueueAttempts = 0;
  if (!original) queue.enqueueReportRetry = async (id, delayMs, options) => {
    if (id === taskId && delayMs === 0) {
      assert.equal((await store.getTask(id))?.reportStatus, "PENDING");
      assert.equal(await db.dockerRetainedReviewTranscript.count({ where: { taskId: id } }), 1);
      if (++reportEnqueueAttempts === 1) throw new Error("Synthetic loss of first post-commit report enqueue");
      assert.deepEqual(options, { recover: true });
    }
    await enqueueReportRetry(id, delayMs, options);
  };
  const worker = createWorkerForQueue({
    config, store, runner: new DockerAgentRunner(), reporter, workspaceProvider, gitlabClient, queue, retainedDockerReceipts: paired,
    resolveCredentialAttribution: async (): Promise<CredentialAttributionWithMethod> => ({ credentialId: copilotCredential.id,
      method: copilotCredential.method, label: copilotCredential.label, source: "system", ownerUsername: copilotCredential.ownerUsername }),
    credentialDelivery: createCopilotCredentialDelivery({ tokens: createProxyTaskTokenService(store), config }),
  });
  const reported = Promise.withResolvers<void>();
  queue.start({
    async processTask(id) {
      await worker.processTask(id);
      if (original || id !== taskId) return;
      if (closed) {
        assert.equal((await store.getTask(id))?.status, "CANCELLED");
        reported.resolve();
        return;
      }
      assert.equal(reportEnqueueAttempts, 1);
      await reconcileRetainedDockerReportRetries(db, queue);
    },
    async processReportRetry(id, now) {
      await worker.processReportRetry(id, now);
      if (id === taskId && (await store.getTask(id))?.reportStatus === "REPORTED") reported.resolve();
    },
  });
  try {
    if (original) {
      await queue.enqueue(taskId);
    } else {
      if (!closed) {
        const running = await store.getTask(taskId);
        assert(running?.containerId && running.mergeRequest);
        const lifecycle = await store.getMergeRequestLifecycle(running.project.id, running.mergeRequest.iid);
        assert.equal(lifecycle?.containerId, running.containerId);
        const scopedStore = Object.create(store) as typeof store;
        scopedStore.listOpenMergeRequestLifecycles = async () => lifecycle ? [lifecycle] : [];
        await reconcileOpenMergeRequestLifecycles({
          store: scopedStore,
          config,
          runner: { async ensurePersistentContainer() { throw new Error("Startup must preserve the original retained container"); } },
          containersPendingRecovery: await paired.containersPendingRecovery(),
        });
      }
      await reconcileProcessTasks({ store: { listRecoverableProcessTasks: async now =>
        (await store.listRecoverableProcessTasks(now)).filter(task => task.id === taskId) }, queue });
    }
    await reported.promise;
    assert.equal(reportEnqueueAttempts, closed ? 0 : 2);
    await worker.processTask(taskId);
    await worker.processReportRetry(taskId, new Date());
  } finally {
    await queue.close();
  }
}

async function runWorker(root: string, origin: string, image: string, taskId: string, mode: string) {
  const credentialsRoot = join(root, "credentials");
  const config = loadConfig({
    GITLAB_URL: origin, GITLAB_FE_PR_TOKEN: "synthetic-retained-token", GITLAB_FE_PR_TOKEN_NAME: "fixture-bot",
    PUBLIC_BASE_URL: "https://dev-agent.example", RUNNER_BACKEND: "docker", DEFAULT_AGENT: "codex",
    RUNNER_IMAGE: image, RUNNER_DOCKER_NETWORK: "none", CODEGRAPH_INIT_ENABLED: "0",
    CODEX_EXECUTABLE: "/opt/retained-fixture/codex.mjs", WORKSPACE_ROOT: join(root, "workspaces"),
    CREDENTIALS_ROOT: credentialsRoot, CREDENTIALS_ROOT_HOST: credentialsRoot,
  });
  const gitlabClient = new GitLabClient({ baseUrl: origin, token: config.gitlabToken });
  const workspaceProvider = new WorkspaceProvider({ gitlabUrl: origin, gitlabToken: config.gitlabToken,
    gitlabUsername: config.botUsername, defaultBranch: "main", workspaceRoot: config.workspaceRoot });
  if (mode === "receipt-owner" || mode === "receipt-recover" || mode === "receipt-closed") {
    return runReceiptWorker(config, workspaceProvider, gitlabClient, root, taskId, mode);
  }
  const engine = createLocalDockerControlledDriver("/var/run/docker.sock");
  const router = new DockerAgentRunner(undefined, {
    ...engine,
    async runAttachedOutput(execId, options, output) {
      const [row] = await db.$queryRaw<Array<{ bound: boolean }>>`SELECT
        "dockerRetainedExecutionJson" ->> 'execId' = ${execId} AND
        "dockerRetainedExecutionJson" ->> 'runOwner' = "runOwner" AND
        "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC') AS bound
        FROM "Task" WHERE id = ${taskId} AND status = 'RUNNING' AND "workerPhase" = 'EXECUTING'`;
      assert.equal(row?.bound, true, "The live Worker claim must bind the original Engine Exec before Start");
      assert.equal((await engine.inspectExec(execId)).Running, false);
      console.log("Retained Docker Engine Exec bound before Start");
      if (mode === "start-reply-loss") {
        await dropRetainedStartReply(root, execId, options);
        await writeFile(join(root, "dropped-exec-start"), execId, { flag: "wx" });
        throw new Error("Fixture discarded the attached Engine Start reply");
      }
      if (mode !== "stream-loss") return engine.runAttachedOutput(execId, options, output);

      const connection = new AbortController();
      const signal = AbortSignal.any([options.signal, connection.signal]);
      const attached = engine.runAttachedOutput(execId, { ...options, signal }, () => connection.abort());
      await assert.rejects(attached);
      assert(connection.signal.aborted, "The Engine must return a real output frame before the fixture drops the stream");
      await writeFile(join(root, "dropped-exec-stream"), execId, { flag: "wx" });
      throw new Error("Fixture dropped the ordinary retained Exec stream");
    },
  });
  const run = router.executePromptInContainer.bind(router);
  router.executePromptInContainer = (...args) => {
    assert.equal(args[0].taskId, taskId);
    console.log("ordinary retained execution requested");
    return run(...args);
  };
  router.executePrompt = async () => { throw Error("Unexpected one-shot execution"); };
  const worker = await createEnforceWorker(store, config, router, undefined, { workspaceProvider, gitlabClient,
    ...(origin.startsWith("https:") ? {
      ownDockerMrWorkspace: createDockerMrWorkspaceFence(db),
      userAuth: { hasWriteScope: () => true, authenticateUserId: async (id: number) => id === 1 ? {
        id, username: "fixture", name: "Fixture", email: "fixture@example.com", accessToken: "synthetic-oauth",
        scopes: ["api", "write_repository"], accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      } : undefined },
    } : {}) });
  const queue = createTaskQueue(undefined);
  let done!: () => void;
  const completed = new Promise<void>(resolve => { done = resolve; });
  queue.start(async id => {
    try { await worker.processTask(id); } finally { done(); }
  });
  try {
    if (mode === "recover") await reconcileProcessTasks({ store, queue });
    else await queue.enqueue(taskId);
    await completed;
  } finally {
    await queue.close();
  }
}

async function observe<T>(label: string, read: () => Promise<T | undefined>, timeoutMs = 35_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await sleep(250);
  } while (Date.now() < deadline);
  throw Error(`Timed out observing ${label}`);
}

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).trim();

async function verifyNativeShutdown(git: Awaited<ReturnType<typeof startIssueGitLab>>) {
  assert(workerImage && /^dev-agent-retained-server:[a-f0-9]{40}$/.test(workerImage));
  const { task } = await store.reserveMergeRequestReviewTask({
    trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
    project: { id: 1, pathWithNamespace: "synthetic/project", defaultBranch: "main" },
    mergeRequest: { iid: 27, sourceBranch: "feature", targetBranch: "main", title: "Synthetic shutdown" },
    triggerActor: { gitlabUserId: 1, username: "fixture" }, payload: {}, headSha: git.head,
  });
  const now = new Date().toISOString();
  assert(await store.claimProcessTask({ taskId: task.id, now, runOwner: "expired", workerPhase: "PREPARING",
    substrateReview: true, claimUntil: now }));
  const adapter = resolve("fixtures/docker-retained-worker/detach-runtime.mjs");
  const id = docker("run", "--detach", "--network", "host", "-e", "DATABASE_URL",
    "-e", "CREDENTIALS_ROOT=/tmp/fixture-creds", "-e", "CREDENTIALS_ROOT_HOST=/tmp/fixture-creds",
    "-e", "WORKSPACE_ROOT=/tmp/workspaces", "-e", "GITLAB_URL=" + git.origin, "-e", "GITLAB_FE_PR_TOKEN=synthetic-retained-token",
    "-e", "SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE=/fixture", "-e", "PORT=19997",
    "-v", adapter + ":/app/apps/server/src/runtime/substrate/review-runtime.ts:ro", workerImage);
  try {
    await observe("live native dispatch", async () => {
      assert.equal(docker("inspect", "-f", "{{.State.Running}}", id), "true");
      const current = await store.getTask(task.id);
      const logs = await store.getLogs(task.id);
      assert.equal(current?.status, "RUNNING", logs.map(log => log.message).join(" | "));
      if (!logs.some(log => log.message === "Fixture waiting for native dispatch")) return;
      assert(current?.runOwner && current.runOwner !== "expired" && current.runClaimUntil);
      return true;
    });
    docker("exec", id, "curl", "-fsS", "http://127.0.0.1:19997/healthz");
    assert.equal(docker("exec", id, "readlink", "/proc/1/cwd"), "/app/apps/server");
    assert.equal(docker("exec", id, "cat", "/proc/1/cmdline").split("\0").slice(1, 4).join(" "), "--import tsx src/index.ts");
    docker("kill", "--signal=TERM", id);
    // The GitLab fixture must keep serving status notes while the application drains.
    // Allow the same 75s as Compose for the server's 65s shutdown deadline.
    const waiter = spawn("docker", ["wait", id], { timeout: 75_000, stdio: "ignore" });
    assert.equal((await once(waiter, "exit"))[0], 0);
    assert.equal(docker("inspect", "-f", "{{.State.ExitCode}}", id), "0");
    const released = await store.getTask(task.id);
    assert.equal(released?.status, "RUNNING");
    assert.equal(released?.runOwner, undefined);
    assert.equal(released?.runClaimUntil, undefined);
    assert.equal(released?.workerPhase, undefined);
    assert((await store.getLogs(task.id)).some(log => log.message === "Substrate Worker detached for shutdown"));
    assert((await store.listRecoverableProcessTasks(new Date().toISOString())).some(row => row.id === task.id));
    console.log("Server TERM released the native lease in PostgreSQL before exit 0");
    await store.updateTask(task.id, { status: "CANCELLED" });
  } catch (error) {
    const current = await store.getTask(task.id);
    console.error("Shutdown diagnostics", { status: current?.status, claimed: Boolean(current?.runOwner), notes: git.notes.length,
      logs: (await store.getLogs(task.id)).map(log => log.message) });
    execFileSync("docker", ["logs", "--tail=30", id], { stdio: "inherit", timeout: 5_000 });
    throw error;
  } finally {
    docker("rm", "-f", id);
  }
}

async function approvedTask(root: string, git: Awaited<ReturnType<typeof startIssueGitLab>>, iid: number) {
  const project = { id: 1, pathWithNamespace: "synthetic/project", defaultBranch: "main" };
  const mergeRequest = { iid, sourceBranch: "feature", targetBranch: "main",
    sourceProject: { id: git.sourceProjectId, pathWithNamespace: git.sourceProjectPath, defaultBranch: "main" }, targetProject: project };
  const actor = { gitlabUserId: 1, username: "fixture" };
  const scope = { projectId: project.id, mergeRequestIid: iid, generation: 1, headSha: git.head };
  await store.upsertMergeRequestLifecycle({ ...scope, status: "OPEN", workspacePath: "", containerId: "" });
  const common = { project, mergeRequest, headSha: git.head, generation: 1, agent: "codex" as const, triggerActor: actor };
  const plan = await store.createTask({ ...common, trigger: "MR_FIX_PLAN", payload: {} });
  await store.updateTask(plan.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
  const sourcePath = join(root, "approved.md"), text = "# Fix the retained draft";
  await writeFile(sourcePath, text);
  const artifact = await store.createMergeRequestPlanArtifact({ ...scope, taskId: plan.id, sourcePath,
    sourceBranch: "feature", targetBranch: "main", planHash: planHash(text), sourceTokenHash: planHash("synthetic"),
    publicSourceUrl: "https://dev-agent.example/source", plannotatorUrl: "https://dev-agent.example/plan" });
  const pin = { artifactId: artifact.id, approvalNoteId: "42", planHash: artifact.planHash };
  const task = await store.createTask({ ...common, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", approvalActor: actor,
    payload: { approvedPlan: { ...pin, ...scope, publicSourceUrl: artifact.publicSourceUrl, plannotatorUrl: artifact.plannotatorUrl } } });
  assert.equal((await store.approveMergeRequestPlanArtifact({ ...pin, approvalActor: actor, implementationTaskId: task.id })).status, "approved");
  return { task };
}

async function scenario(
  mode: "approved" | "complete" | "caller-loss" | "stream-loss" | "start-reply-loss" | "receipt-recover" | "receipt-closed" | "capture-recover",
  loseCancellationReply = false,
) {
  const approved = mode === "approved";
  const complete = mode === "complete";
  const interruptedConnection = mode === "stream-loss" || mode === "start-reply-loss";
  const delegated = mode === "capture-recover";
  const receipt = mode === "receipt-closed" ? "closed" : mode === "receipt-recover" || delegated ? "recover" : undefined;
  const iid = approved ? 9 : loseCancellationReply ? 8 : delegated ? 7 : receipt === "closed" ? 4 : receipt === "recover" ? 3 : mode === "start-reply-loss" ? 6 : mode === "stream-loss" ? 5 : complete ? 2 : 1;
  const root = await realpath(await mkdtemp(join(tmpdir(), "retained-worker-")));
  const gitRoot = join(root, "git");
  await mkdir(gitRoot);
  await mkdir(join(root, "credentials", enforceCredentialId("codex")), { recursive: true });
  const git = await startIssueGitLab(gitRoot, true, iid, undefined, approved ? "commits" : false);
  const image = "dev-agent-retained-worker:fixture";
  const children = new Set<ReturnType<typeof spawn>>();
  const containers = new Set<string>();
  const home = join(root, "home");
  const startService = async (name: string, command: string[], env: NodeJS.ProcessEnv) => {
    assert(workerImage && /^dev-agent-retained-server:[a-f0-9]{40}$/.test(workerImage));
    const container = `${basename(root)}-${name}`;
    const socket = await lstat("/var/run/docker.sock");
    containers.add(container);
    const child = spawn("docker", ["run", "--rm", "--name", container, "--network", "host",
      "--user", `${process.getuid?.()}:${process.getgid?.()}`, "--group-add", String(socket.gid),
      "--mount", `type=bind,source=${root},target=${root}`,
      "--mount", "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock",
      "--mount", `type=bind,source=${resolve("fixtures")},target=/app/fixtures,readonly`,
      "--mount", `type=bind,source=${resolve("tests/helpers")},target=/app/tests/helpers,readonly`,
      "--env", "DATABASE_URL", "--env", "WORKSPACE_ROOT", "--env", "FIXTURE_RUNNER_IMAGE",
      "--env", "GITHUB_ACTIONS", "--env", "HOME", "--workdir", "/app/apps/server",
      workerImage, "node", "--import", "tsx", ...command],
    { env: { ...process.env, ...env, HOME: home }, stdio: ["ignore", "inherit", "inherit"] });
    const exit = once(child, "exit").finally(() => containers.delete(container));
    return { child, container, exit };
  };
  try {
    execFileSync("docker", ["build", "--network", "none", "-t", image, "-f", "-", "fixtures/docker-retained-worker"], {
      input: `FROM ${baseImage}\nCOPY codex.mjs /opt/retained-fixture/codex.mjs\n`, timeout: 90_000, stdio: ["pipe", "inherit", "inherit"],
    });
    const { task } = approved ? await approvedTask(root, git, iid) : await store.reserveMergeRequestReviewTask({
      trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
      project: { id: 1, pathWithNamespace: "synthetic/project", defaultBranch: "main" },
      mergeRequest: { iid, sourceBranch: "feature", targetBranch: "main", title: "Synthetic retained review" },
      triggerActor: { gitlabUserId: 1, username: "fixture" }, payload: { object_kind: "merge_request" }, headSha: git.head,
    });
    const start = async (mode: string) => {
      if (delegated) return startService(mode, ["/app/fixtures/docker-retained-worker/reclaim.mts", root, git.origin, image, task.id, mode], {});
      const child = spawn(process.execPath, ["--import", "tsx", process.argv[1]!, root, git.origin, image, task.id, mode],
        { ...(approved && { env: { ...process.env, NODE_EXTRA_CA_CERTS: process.env.GIT_SSL_CAINFO } }),
          stdio: mode === "receipt-owner" ? ["ignore", "inherit", "inherit", "ipc"] : ["ignore", "inherit", "inherit"] });
      children.add(child);
      const exit = once(child, "exit").finally(() => children.delete(child));
      return { child, exit, container: undefined };
    };
    let captureContainer: string | undefined;
    if (delegated) {
      await mkdir(home);
      const workspaceRoot = join(root, "workspaces");
      const capture = await startService("capture", ["src/runtime/docker/retained-exec-capture-service.ts"], { WORKSPACE_ROOT: workspaceRoot });
      captureContainer = capture.container;
      await observe("production capture socket", async () => {
        assert(capture.child.exitCode === null && capture.child.signalCode === null, "Capture service exited before listening");
        return (await lstat(join(workspaceRoot, ".docker-retained-exec-v2", "capture.sock")).catch(() => undefined))?.isSocket() || undefined;
      });
    }
    const first = await start(receipt ? "receipt-owner" : interruptedConnection ? mode : "enqueue");
    const original = await observe("first retained launch", async () => {
      assert((first.child.exitCode === null || interruptedConnection && first.child.exitCode === 0) && first.child.signalCode === null,
        `First Worker exited before binding the retained execution (${first.child.exitCode ?? first.child.signalCode})`);
      const current = await store.getTask(task.id);
      const authFailure = /^(codex (?:auth check|preflight) failed with exit code [0-9]+)$/.exec(current?.errorMessage ?? "")?.[1];
      if (current && !["PENDING", "RUNNING"].includes(current.status)) {
        const diagnostics = (await store.getLogs(task.id)).map(({ message }) => message).join("\n");
        console.error(JSON.stringify({
          enteredFixture: diagnostics.includes("retained fixture reached synthetic command"),
          unsafeGitDirectory: diagnostics.includes("detected dubious ownership"),
          gitReadFailed: diagnostics.includes("rev-parse HEAD"),
          missingExecutable: diagnostics.includes("not found"),
        }));
      }
      assert(current && ["PENDING", "RUNNING"].includes(current.status),
        `First Worker ended before the synthetic start: ${current?.status}${authFailure ? ` (${authFailure})` : ""}`);
      if (!current.containerId || !current.runOwner || !current.workspacePath) return;
      const lines = docker("exec", current.containerId, "sh", "-c", "cat /tmp/retained-worker-starts 2>/dev/null || true");
      if (!lines.endsWith(git.head)) return;
      return { owner: current.runOwner, workspace: current.workspacePath, id: docker("inspect", "--format", "{{.Id}}", current.containerId), lines };
    });
    assert.match(original.lines, /^[1-9][0-9]* [a-f0-9]{40}$/);
    if (receipt) {
      const [binding] = await db.$queryRaw<Array<{ execId: string; commandHash: string; delegated: boolean }>>`SELECT
        "dockerRetainedExecutionJson"->>'execId' AS "execId",
        "dockerRetainedExecutionJson"->>'commandHash' AS "commandHash",
        "dockerRetainedExecutionJson" ? 'captureDispatched' AS delegated
        FROM "Task" WHERE id = ${task.id} AND "runOwner" = ${original.owner}`;
      assert(binding && /^[a-f0-9]{64}$/.test(binding.execId));
      assert.equal(binding.delegated, delegated);
      const engine = createLocalDockerControlledDriver("/var/run/docker.sock");
      const started = await engine.inspectExec(binding.execId);
      assert.equal(started.ID, binding.execId);
      assert.equal(started.ContainerID, original.id);
      assert.equal(started.Running, true);
      assert.equal(retainedExecCommandHash([started.ProcessConfig.entrypoint, ...started.ProcessConfig.arguments]), binding.commandHash);
      const spoolFile = join(root, "workspaces", ".docker-retained-exec-v2", `${binding.execId}.json`);
      const liveLogs = async () => (await store.getLogs(task.id)).filter(log => log.stream === "stdout" || log.stream === "stderr");
      let originalLogs: AgentLog[] | undefined;
      if (delegated) {
        originalLogs = await observe("live output from capture service", async () => {
          const logs = await liveLogs();
          if (logs.some(log => log.stream === "stderr" && log.message.includes("retained fixture reached synthetic command"))) return logs;
        });
        assert(first.container && captureContainer);
        const captureId = docker("inspect", "--format", "{{.Id}}", captureContainer);
        docker("kill", "--signal", "KILL", first.container);
        assert.deepEqual(await first.exit, [137, null]);
        assert.equal(docker("ps", "-q", "--no-trunc", "--filter", `id=${captureId}`), captureId);
        assert.deepEqual(await engine.inspectExec(binding.execId), started);
        docker("exec", original.id, "touch", "/tmp/retained-worker-release");
        await observe("receipt published after original Worker exited", () => readFile(spoolFile).catch(() => undefined));
      } else {
        const sealed = once(first.child, "message", { signal: AbortSignal.timeout(35_000) });
        docker("exec", original.id, "touch", "/tmp/retained-worker-release");
        const [message] = await sealed;
        assert.equal(message, "receipt-sealed");
      }
      const stopped = await engine.inspectExec(binding.execId);
      assert.equal(stopped.ID, started.ID);
      assert.equal(stopped.ContainerID, started.ContainerID);
      assert.equal(stopped.Running, false);
      const sealedBytes = await readFile(spoolFile);
      const proof = JSON.parse(sealedBytes.toString("utf8"));
      assert.equal(proof.version, 2);
      assert.equal(proof.binding.execId, binding.execId);
      assert.equal(proof.binding.commandHash, binding.commandHash);
      assert.equal(proof.binding.originalOwner, original.owner);
      assert.equal(proof.binding.headSha, git.head);
      assert.match(Buffer.from(proof.stdout.encoded, "base64").toString("utf8"), /Runtime token: \[REDACTED\]/u);
      assert.equal((await store.getTask(task.id))?.status, "RUNNING");
      const assembly = await prepareDockerRetainedExecAssembly({ workspaceRoot: join(root, "workspaces"), db: storeClient });
      assert(assembly);
      await assembly.reapTerminalReceipts();
      assert.deepEqual(await readFile(spoolFile), sealedBytes);

      originalLogs ??= await observe("original live stdout and stderr persisted", async () => {
        const logs = await liveLogs();
        const stdout = logs.filter(log => log.stream === "stdout").map(log => log.message).join("");
        const stderr = logs.filter(log => log.stream === "stderr").map(log => log.message).join("");
        if (stdout.includes("Synthetic retained review complete.") && stdout.trimEnd().endsWith("}}") &&
            stderr.includes("retained fixture reached synthetic command")) return logs;
      });
      if (!delegated) {
        first.child.kill("SIGKILL");
        assert.deepEqual(await first.exit, [null, "SIGKILL"]);
      }
      assert.equal((await db.task.updateMany({ where: { id: task.id, runOwner: original.owner, status: "RUNNING" },
        data: { runClaimUntil: new Date(0) } })).count, 1);
      if (receipt === "closed") {
        const current = await store.getTask(task.id);
        assert(current?.project.id === 1 && current.mergeRequest?.iid === iid && current.status === "RUNNING");
        assert.equal((await store.closeMergeRequestLifecycle(current.project.id, iid))?.status, "CLOSED");
      }
      const replacement = await start(receipt === "closed" ? "receipt-closed" : "receipt-recover");
      await observe("recovered receipt report", async () => replacement.child.exitCode ?? undefined);
      assert.deepEqual(await replacement.exit, [0, null]);
      const finalized = await store.getTask(task.id);
      if (receipt === "closed") {
        assert.equal(stopped.ExitCode, 0);
        assert.equal(finalized?.status, "CANCELLED");
        assert.equal(await db.dockerRetainedReviewTranscript.count({ where: { taskId: task.id } }), 0);
        await assert.rejects(readFile(spoolFile), { code: "ENOENT" });
        await assert.rejects(readFile(join(root, "recovered-report.jsonl")), { code: "ENOENT" });
        assert.equal(docker("exec", original.id, "cat", "/tmp/retained-worker-starts"), original.lines);
        console.log("Retired the sealed receipt of a reclaimed Docker review whose merge request closed");
        return;
      }
      const reports = (await readFile(join(root, "recovered-report.jsonl"), "utf8")).trim().split("\n");
      assertRecoveredReviewOutcome({
        task: finalized, taskId: task.id, headSha: git.head, originalExitCode: stopped.ExitCode, reportCount: reports.length,
      });
      const reportLogs = JSON.parse(reports[0]!) as AgentLog[];
      assert.deepEqual(reportLogs.map(log => [log.stream, log.message]), [
        ["system", CODEX_USAGE_V2_LOG],
        ["stdout", Buffer.from(proof.stdout.encoded, "base64").toString("utf8")],
        ["stderr", Buffer.from(proof.stderr.encoded, "base64").toString("utf8")],
      ]);
      assert.deepEqual(await liveLogs(), originalLogs);
      const [consumed] = await db.$queryRaw<Array<{ applied: boolean }>>`SELECT
        "dockerRetainedExecutionJson"->>'execId' = ${binding.execId}
        AND "dockerRetainedExecutionJson"->>'runOwner' = ${original.owner}
        AND "dockerRetainedExecutionJson" ? 'consumed' AS applied
        FROM "Task" WHERE id = ${task.id}`;
      assert(consumed?.applied);
      assert.equal(await db.dockerRetainedReviewTranscript.count({ where: { taskId: task.id } }), 0);
      await assert.rejects(readFile(spoolFile), { code: "ENOENT" });
      assert.equal(docker("exec", original.id, "cat", "/tmp/retained-worker-starts"), original.lines);
      // Recreate the file that would have survived a crash just after the
      // durable terminal update. It is no longer needed to report or recover.
      await writeFile(spoolFile, sealedBytes, { flag: "wx", mode: 0o600 });
      await assembly.reapTerminalReceipts();
      await assert.rejects(readFile(spoolFile), { code: "ENOENT" });
      console.log("Reaped a sealed receipt left behind after durable task completion");
      console.log(delegated
        ? "Independent capture sealed the original ordinary Docker Exec after the first Worker container stopped and its replacement reported once"
        : "Opt-in Worker reclaimed one sealed Engine Exec, reconciled one redacted report, and released both receipts");
      return;
    }
    if (complete) {
      docker("exec", original.id, "touch", "/tmp/retained-worker-release");
      await observe("ordinary review completion", async () => first.child.exitCode ?? undefined);
      assert.deepEqual(await first.exit, [0, null]);
      const taskAfter = await store.getTask(task.id);
      assert.equal(taskAfter?.status, "COMPLETED");
      const logs = await store.getLogs(task.id);
      assert(logs.some(log => log.stream === "stdout" && log.message.includes("Synthetic retained review complete.")));
      assert(logs.some(log => log.stream === "stderr" && log.message.includes("retained fixture reached synthetic command")));
      assert.equal(docker("exec", original.id, "cat", "/tmp/retained-worker-starts"), original.lines);
      console.log("Normal owned retained Engine Exec completed with both output streams and one launch");
      return;
    }
    const [pid] = original.lines.split(" ");
    const sentinel = join(original.workspace, "retained-worker-untracked.txt");
    await writeFile(sentinel, "original working tree", { flag: "wx" });
    if (interruptedConnection) {
      await observe("Worker return after the attached connection was lost", async () => first.child.exitCode ?? undefined);
      assert.deepEqual(await first.exit, [0, null]);
      const unconfirmed = await store.getTask(task.id);
      assert.equal(unconfirmed?.status, "RUNNING");
      assert.match(unconfirmed?.errorMessage ?? "", /previous retained Docker execution is unconfirmed/u);
      const logs = await store.getLogs(task.id);
      assert(!logs.some(log => log.message.includes("retained fixture reached synthetic command")));
    } else {
      const contender = await start("enqueue");
      assert.deepEqual(await contender.exit, [0, null]);
      assert.equal((await store.getTask(task.id))?.runOwner, original.owner);
      first.child.kill("SIGKILL");
      assert.deepEqual(await first.exit, [null, "SIGKILL"]);
    }
    const originalAlive = docker("exec", original.id, "sh", "-c", 'kill -0 "$1" 2>/dev/null && echo yes || echo no', "sh", pid!) === "yes";
    assert(originalAlive, "The original in-container process must survive the disconnected Worker");
    // Advance only the dead disposable claim, then use the ordinary recoverable-task sweep.
    assert.equal((await db.task.updateMany({ where: { id: task.id, runOwner: original.owner, status: "RUNNING" },
      data: { runClaimUntil: new Date(0) } })).count, 1);
    const second = await start("recover");
    await observe("second PostgreSQL owner", async () => {
      const current = await store.getTask(task.id);
      return current?.runOwner && current.runOwner !== original.owner ? current : undefined;
    });
    assert.equal(await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", original.owner, { status: "COMPLETED" }), undefined);
    // A duplicate would block in the synthetic agent. The Worker must instead
    // return after recording refusal, without altering the original checkout.
    await observe("completed recovery observation", async () => second.child.exitCode ?? undefined);
    assert.deepEqual(await second.exit, [0, null]);
    const retained = await store.getTask(task.id);
    assert(retained);
    if (approved) {
      assert.match(retained.errorMessage ?? "", /仍在运行/);
      assert.equal(git.authorizedPushes, 0);
      docker("rm", "-f", original.id);
      await writeFile(join(original.workspace, "resume-approved-mr"), "resume");
      await writeFile(join(original.workspace, "draft-0"), "staged");
      execFileSync("git", ["-C", original.workspace, "add", "draft-0"]);
      for (let i = 0; i < 17; i++) await writeFile(join(original.workspace, "draft-" + i), "original-" + i);
      await db.task.update({ where: { id: task.id }, data: { runClaimUntil: new Date(0) } });
      const replacement = await start("recover");
      await observe("approved implementation recovery", async () => replacement.child.exitCode ?? undefined);
      assert.deepEqual(await replacement.exit, [0, null]);
      const completed = (await store.getTask(task.id))!;
      if (completed.status !== "COMPLETED") {
        const logs = await store.getLogs(task.id);
        console.log("Approved MR recovery", JSON.stringify({
          status: completed.status, pushes: git.authorizedPushes,
          diagnostics: logs.filter(log => log.stream === "system" || log.stream === "stderr").slice(-8)
            .map(log => log.message.replaceAll("synthetic-oauth", "[fixture]").replaceAll("synthetic-retained-token", "[fixture]").slice(0, 180)),
        }));
      }
      assert.equal(completed.status, "COMPLETED", completed.errorMessage);
      assert.notEqual(completed.workspacePath, original.workspace);
      assert.equal((completed.payload as { mrRecovery: { automatic: boolean } }).mrRecovery.automatic, true);
      assert.equal(await readFile(sentinel, "utf8"), "original working tree");
      assert.equal(git.authorizedPushes, 1);
      assert.equal(git.sourceParent(), git.head);
      assert.equal(git.targetRevision("feature"), git.head);
      assert.equal(git.targetRevision("main"), git.targetHead);
      assert.equal(completed.reportableHeadSha, git.revision("feature"));
      console.log("Approved MR recovered 17 files once and published only to the authorized fork");
      return;
    }
    assert.equal(retained.errorMessage,
      "A previous retained Docker execution is unconfirmed. Retained Docker recovery is unavailable on this worker. Its workspace was preserved without restarting it.");
    assert.equal(retained.status, "RUNNING");
    assert.equal(retained.workerPhase, "EXECUTING");
    assert.equal(retained.headSha, git.head);
    assert.equal(await readFile(sentinel, "utf8"), "original working tree");
    assert.equal(docker("exec", original.id, "cat", "/tmp/retained-worker-starts"), original.lines);
    assert.equal(docker("exec", original.id, "sh", "-c", 'kill -0 "$1" && echo yes', "sh", pid!), "yes");
    const [stored] = await db.$queryRaw<Array<{ saved: boolean; execId: string; commandHash: string }>>`SELECT
      "dockerRetainedExecutionJson" ->> 'execId' AS "execId",
      "dockerRetainedExecutionJson" ->> 'commandHash' AS "commandHash",
      "dockerRetainedExecutionJson" ->> 'containerId' = ${original.id} AND
      "dockerRetainedExecutionJson" ->> 'runOwner' = ${original.owner} AS saved
      FROM "Task" WHERE id = ${task.id}`;
    assert(stored && stored.saved);
    assert.match(stored.execId, /^[0-9a-f]{64}$/);
    assert.match(stored.commandHash, /^[0-9a-f]{64}$/);
    const engine = createLocalDockerControlledDriver("/var/run/docker.sock");
    const originalExec = await engine.inspectExec(stored.execId);
    assert.equal(originalExec.ID, stored.execId);
    assert.equal(originalExec.ContainerID, original.id);
    assert.equal(originalExec.Running, true);
    assert.equal(retainedExecCommandHash([originalExec.ProcessConfig.entrypoint, ...originalExec.ProcessConfig.arguments]), stored.commandHash);
    if (interruptedConnection) {
      const receipt = mode === "start-reply-loss" ? "dropped-exec-start" : "dropped-exec-stream";
      assert.equal(await readFile(join(root, receipt), "utf8"), stored.execId);
      console.log(`Ordinary Docker Worker retained one live Engine Exec after ${mode}`);
      if (mode === "start-reply-loss") {
        // The API handles cancellation in a process without the former Worker's handles.
        const assembly = await prepareDockerRetainedExecAssembly({ workspaceRoot: join(root, "workspaces"), db: storeClient });
        assert(assembly);
        const apiRunner = assembly.runner;
        const bound = { taskId: task.id, containerId: original.id, containerName: retained.containerId!,
          imageId: docker("inspect", "--format", "{{.Image}}", original.id), engineId: docker("info", "--format", "{{.ID}}"),
          execId: stored.execId, commandHash: stored.commandHash };
        assert.equal(await apiRunner.inspectMrExecution(bound), "running");
        assert.equal(await apiRunner.inspectMrExecution({ ...bound, engineId: "different-engine" }), "unknown");
        const writer = { ...bound, runOwner: original.owner, workspacePath: original.workspace, headSha: git.head };
        assert.equal(await assembly.workspaceWriterStopped(writer), false);
        const cancelQueue = createTaskQueue(undefined);
        try {
          const config = loadConfig({ GITLAB_URL: git.origin, GITLAB_FE_PR_TOKEN: "synthetic-retained-token",
            WORKSPACE_ROOT: join(root, "workspaces") });
          const lostReply = new Error("Synthetic loss of the retained cancellation acknowledgement");
          const statusNotes: Array<{ taskId: string; status: string }> = [];
          let stopRequests = 0;
          if (loseCancellationReply) {
            await store.updateTask(task.id, { statusNoteId: "4081" });
            const cancel = apiRunner.cancelTask.bind(apiRunner);
            apiRunner.cancelTask = async (...args) => {
              stopRequests++;
              await cancel(...args);
              throw lostReply;
            };
          }
          const reporter = loseCancellationReply ? {
            async reportQueued() { throw new Error("Unexpected follow-up note"); },
            async reportSuppressedStatus(noteTask, { status }) { statusNotes.push({ taskId: noteTask.id, status }); },
          } satisfies NonNullable<Parameters<typeof cancelMergeRequestReviewTask>[3]> : undefined;
          const outcome = await cancelMergeRequestReviewTask(retained, store, cancelQueue, reporter, apiRunner, config)
            .catch((error: unknown) => error);
          if (!loseCancellationReply) assert.equal(outcome, true);
          const cancelled = await store.getTask(task.id);
          assert.equal(cancelled?.status, "CANCELLED");
          assert.equal(cancelled?.runOwner, undefined);
          assert.equal(await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", original.owner, { status: "COMPLETED" }), undefined);
          const stopped = await observe("cancelled review's original Engine Exec to stop", async () => {
            const current = await engine.inspectExec(stored.execId);
            return current.Running ? undefined : current;
          }, 8_000);
          assert.equal(stopped.ID, stored.execId);
          assert.equal(stopped.ContainerID, original.id);
          assert.equal((await engine.inspectContainer(original.id)).State.Running, true);
          assert.equal(docker("exec", original.id, "cat", "/tmp/retained-worker-starts"), original.lines);
          assert.equal(await apiRunner.inspectMrExecution(bound), "stopped");
          assert.equal(await assembly.workspaceWriterStopped(writer), true);
          assert.equal((await engine.inspectContainer(original.id)).State.Running, true);
          assert.equal(await apiRunner.inspectMrExecution(bound, true), "stopped");
          assert.equal(await apiRunner.inspectMrExecution(bound), "stopped");
          assert.equal(await assembly.workspaceWriterStopped({ ...writer, engineId: "different-engine" }), false);
          const legacy = { ...writer, execId: undefined, commandHash: undefined, engineId: undefined };
          assert.equal(await assembly.workspaceWriterStopped(legacy), false);
          const replacement = docker("run", "-d", "--network", "none", "--name", bound.containerName,
            "--mount", `type=bind,source=${original.workspace},target=/workspace`, "--entrypoint", "sleep", image, "infinity");
          assert.equal(await assembly.workspaceWriterStopped(legacy), true);
          assert.equal((await engine.inspectContainer(replacement)).State.Running, true);
          assert.equal(await readFile(sentinel, "utf8"), "original working tree");
          console.log("Ordinary Docker review cancellation stopped the original Exec after loss of the Start reply");
          if (loseCancellationReply) {
            assert.equal(stopRequests, 1);
            assert.deepEqual(statusNotes, [{ taskId: task.id, status: "CANCELLED" }],
              "A lost cancellation acknowledgement must not drop the terminal status note");
            assert.equal((await store.getTask(task.id))?.reportStatus, "SUPPRESSED");
            assert(outcome instanceof Error);
            assert.equal(outcome.message, "Task runner stop is unconfirmed");
            assert.equal(outcome.cause, lostReply);
            console.log("The cancelled review wrote one terminal status note after losing the stop acknowledgement");
          }
        } finally {
          await cancelQueue.close();
        }
      }
      return;
    }
    console.log(JSON.stringify({ ordinaryRetainedWorker: true, liveOwnerRefused: true, firstWorkerKilled: true,
      originalAlive, staleOwnerSettleRefused: true, starts: 1, checkoutPreserved: true, originalIntentPreserved: true, exactEngineExec: true,
      outcome: "retained-unconfirmed" }));
  } finally {
    for (const container of containers) {
      if (docker("ps", "-aq", "--filter", `name=^${container}$`)) docker("rm", "-f", container);
    }
    await Promise.all([...children].map(async child => {
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
    }));
    for (const id of docker("ps", "-aq", "--filter", `ancestor=${image}`).split("\n").filter(Boolean)) docker("rm", "-f", id);
    await git.close();
    // Git object directories were created by the disposable Runner UID.
    if (approved) execFileSync("sudo", ["chown", "--no-dereference", "-R", String(process.getuid!()), root]);
    await rm(root, { recursive: true, force: true });
  }
}

try {
  const [root, origin, image, taskId, mode] = process.argv.slice(2);
  if (root && origin && image && taskId && mode) await runWorker(root, origin, image, taskId, mode);
  else {
    const root = await mkdtemp(join(tmpdir(), "native-shutdown-"));
    // The rebase variant serves both the MR context and its mutable status note.
    const git = await startIssueGitLab(root, true, 27, "127.0.0.1", true);
    try {
      await verifyNativeShutdown(git);
    } finally {
      await git.close();
      await rm(root, { recursive: true, force: true });
    }
    await scenario("complete");
    await scenario("caller-loss");
    await scenario("approved");
    await scenario("stream-loss");
    await scenario("start-reply-loss");
    await store.createCredential(copilotCredential);
    await scenario("receipt-recover");
    await scenario("receipt-closed");
    await scenario("capture-recover");
    await scenario("start-reply-loss", true);
  }
} finally {
  await db.$disconnect();
}
