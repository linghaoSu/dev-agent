import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createLocalDockerControlledDriver } from "../../apps/server/src/task-control-runtime.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { reconcileProcessTasks } from "../../apps/server/src/reconciliation.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { startIssueGitLab } from "../docker-issue-plan/gitlab.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const databaseUrl = process.env.DATABASE_URL;
const baseImage = process.env.FIXTURE_RUNNER_IMAGE;
assert(databaseUrl && new URL(databaseUrl).hostname === "127.0.0.1");
assert(baseImage && /^ghcr\.io\/linghaosu\/dev-agent-runner@sha256:[a-f0-9]{64}$/.test(baseImage));
const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);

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
      return engine.runAttachedOutput(execId, options, output);
    },
  });
  const run = router.executePromptInContainer.bind(router);
  router.executePromptInContainer = (...args) => {
    assert.equal(args[0].taskId, taskId);
    console.log("ordinary retained execution requested");
    return run(...args);
  };
  router.executePrompt = async () => { throw Error("Unexpected one-shot execution"); };
  const worker = await createEnforceWorker(store, config, router, undefined, { workspaceProvider, gitlabClient });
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

async function observe<T>(label: string, read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 35_000;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await sleep(250);
  } while (Date.now() < deadline);
  throw Error(`Timed out observing ${label}`);
}

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).trim();

async function scenario(complete: boolean) {
  const iid = complete ? 2 : 1;
  const root = await mkdtemp(join(tmpdir(), "retained-worker-"));
  const gitRoot = join(root, "git");
  await mkdir(gitRoot);
  await mkdir(join(root, "credentials", enforceCredentialId("codex")), { recursive: true });
  const git = await startIssueGitLab(gitRoot, true, iid);
  const image = "dev-agent-retained-worker:fixture";
  const children = new Set<ReturnType<typeof spawn>>();
  try {
    execFileSync("docker", ["build", "--network", "none", "-t", image, "-f", "-", "fixtures/docker-retained-worker"], {
      input: `FROM ${baseImage}\nCOPY codex.mjs /opt/retained-fixture/codex.mjs\n`, timeout: 90_000, stdio: ["pipe", "inherit", "inherit"],
    });
    const { task } = await store.reserveMergeRequestReviewTask({
      trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
      project: { id: 1, pathWithNamespace: "synthetic/project", defaultBranch: "main" },
      mergeRequest: { iid, sourceBranch: "feature", targetBranch: "main", title: "Synthetic retained review" },
      triggerActor: { gitlabUserId: 1, username: "fixture" }, payload: { object_kind: "merge_request" }, headSha: git.head,
    });
    const start = (mode: string) => {
      const child = spawn(process.execPath, ["--import", "tsx", process.argv[1]!, root, git.origin, image, task.id, mode],
        { stdio: ["ignore", "inherit", "inherit"] });
      children.add(child);
      const exit = once(child, "exit").finally(() => children.delete(child));
      return { child, exit };
    };
    const first = start("enqueue");
    const original = await observe("first retained launch", async () => {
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
    const contender = start("enqueue");
    assert.deepEqual(await contender.exit, [0, null]);
    assert.equal((await store.getTask(task.id))?.runOwner, original.owner);
    first.child.kill("SIGKILL");
    assert.deepEqual(await first.exit, [null, "SIGKILL"]);
    const originalAlive = docker("exec", original.id, "sh", "-c", 'kill -0 "$1" 2>/dev/null && echo yes || echo no', "sh", pid!) === "yes";
    assert(originalAlive, "The original in-container process must survive the killed Worker");
    // Advance only the dead disposable claim, then use the ordinary recoverable-task sweep.
    assert.equal((await db.task.updateMany({ where: { id: task.id, runOwner: original.owner, status: "RUNNING" },
      data: { runClaimUntil: new Date(0) } })).count, 1);
    const second = start("recover");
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
    assert(retained?.errorMessage?.startsWith("A previous retained Docker execution is unconfirmed"));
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
    assert.equal(await import("../../apps/server/src/runtime/docker/retained-exec-receipt.ts").then(
      ({ retainedExecCommandHash }) => retainedExecCommandHash([originalExec.ProcessConfig.entrypoint, ...originalExec.ProcessConfig.arguments]),
    ), stored.commandHash);
    console.log(JSON.stringify({ ordinaryRetainedWorker: true, liveOwnerRefused: true, firstWorkerKilled: true,
      originalAlive, staleOwnerSettleRefused: true, starts: 1, checkoutPreserved: true, originalIntentPreserved: true, exactEngineExec: true,
      outcome: "retained-unconfirmed" }));
  } finally {
    await Promise.all([...children].map(async child => {
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
    }));
    for (const id of docker("ps", "-aq", "--filter", `ancestor=${image}`).split("\n").filter(Boolean)) docker("rm", "-f", id);
    await git.close();
    await rm(root, { recursive: true, force: true });
  }
}

try {
  const [root, origin, image, taskId, mode] = process.argv.slice(2);
  if (root && origin && image && taskId && mode) await runWorker(root, origin, image, taskId, mode);
  else {
    await scenario(true);
    await scenario(false);
  }
} finally {
  await db.$disconnect();
}
