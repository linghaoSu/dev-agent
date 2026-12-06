import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import {
  acquireAxManualCredentialReservation, axNativeCredentialKey, AxCredentialBusyError, releaseAxManualCredentialReservation,
} from "../../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { databaseClock, PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import {
  createDockerDisposableCredentialOwner, createDockerSessionCredentialOwner, reconcileDockerCredentialReservations,
} from "../../apps/server/src/runtime/docker/credential-reservation.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";

const url = process.env.DATABASE_URL;
const image = process.env.ISSUE_PLAN_FIXTURE_IMAGE;
assert(process.env.GITHUB_ACTIONS === "true" && url && new URL(url).hostname === "127.0.0.1");
assert(image && /^sha256:[a-f0-9]{64}$/.test(image));
const db = new PrismaClient({ datasources: { db: { url } } });
const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
const runner = new DockerAgentRunner();
const ownCredential = createDockerDisposableCredentialOwner(db);
const ownSessionCredential = createDockerSessionCredentialOwner(db);
const work = await mkdtemp(join(tmpdir(), "docker-credential-recovery-"));
const credentialHome = await mkdtemp(join(tmpdir(), "docker-credential-recovery-oauth-"));
const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex",
  project: { id: 1002, pathWithNamespace: "synthetic/credential-recovery" }, payload: { runnerRoute: "docker" } });
const credentialId = `disposable-fixture-${task.id}`;
const key = axNativeCredentialKey("codex", credentialId);
const runOwner = `credential-fixture-${task.id}`;
const now = await databaseClock(db);
const claimed = await store.claimProcessTask({ taskId: task.id, runOwner, now: now.toISOString(),
  claimUntil: new Date(now.getTime() + 120_000).toISOString(), workerPhase: "EXECUTING" });
assert.equal(claimed?.runOwner, runOwner);

const writer = runner.executePrompt({
  taskId: task.id, agent: "codex", projectPath: task.project.pathWithNamespace, runnerImage: image, prompt: "hold fixture ownership",
  workspaceHostPath: work, workspaceContainerPath: "/work-credential-fixture", dockerNetwork: "none",
  executables: { codex: "/opt/fixture/hold-credential" },
  volumeMounts: [{ source: credentialHome, destination: "/run/fixture-codex-home", readOnly: false }],
  env: { CODEGRAPH_INIT_ENABLED: "0", CI_AGENT_FIXTURE_CREDENTIAL_MARKER: "/run/fixture-codex-home/running" },
  reserveDisposableCredential: (attemptId, engineId) => ownCredential({ credentialId, taskId: task.id, runOwner, attemptId, engineId }),
}, { onStdout: () => {}, onStderr: () => {} }).then(exitCode => exitCode, () => -1);

try {
  const deadline = AbortSignal.timeout(30_000);
  while ((await readFile(join(credentialHome, "running"), "utf8").catch(() => "")) !== "running\n") {
    await delay(100, undefined, { signal: deadline });
  }
  const saved = await db.axCredentialReservation.findUnique({ where: { key } });
  const bound = saved?.executionJson;
  assert(bound && typeof bound === "object" && !Array.isArray(bound) && typeof bound.containerId === "string");
  const { containerId } = bound;
  assert.equal(execFileSync("docker", ["inspect", "--format", "{{.State.Running}}", containerId], { encoding: "utf8" }).trim(), "true");
  assert.equal(await db.$executeRaw`
    UPDATE "Task" SET "runClaimUntil" = clock_timestamp() - interval '1 second'
    WHERE id = ${task.id} AND "runOwner" = ${runOwner}
  `, 1);
  await assert.rejects(acquireAxManualCredentialReservation(db, key), AxCredentialBusyError);
  await reconcileDockerCredentialReservations(db);
  assert.equal(execFileSync("docker", ["ps", "-aq", "--no-trunc", "--filter", `id=${containerId}`], { encoding: "utf8" }).trim(), "");
  assert.notEqual(await writer, 0);
  const successor = await acquireAxManualCredentialReservation(db, key);
  await releaseAxManualCredentialReservation(db, successor);
  console.log("Docker credential stayed occupied after claim expiry until the running container was removed");

  const sessionExpiry = new Date((await databaseClock(db)).getTime() + 120_000).toISOString();
  const opening = await store.createSession(task.id, "codex", undefined, sessionExpiry);
  const terminal = await runner.startInteractive({
    taskId: task.id, agent: "codex", projectPath: task.project.pathWithNamespace, runnerImage: image,
    workspaceHostPath: work, workspaceContainerPath: "/work-credential-fixture", dockerNetwork: "none",
    executables: { codex: "/opt/fixture/hold-credential" },
    volumeMounts: [{ source: credentialHome, destination: "/run/fixture-codex-home", readOnly: false }],
    env: {
      CODEGRAPH_INSTALL_ENABLED: "0", CODEGRAPH_INIT_ENABLED: "0", RTK_INIT_ENABLED: "0",
      CI_AGENT_FIXTURE_CREDENTIAL_MARKER: "/run/fixture-codex-home/terminal",
    },
    reserveDisposableCredential: (attemptId, engineId) => ownSessionCredential({
      credentialId, taskId: task.id, attemptId, engineId, sessionId: opening.id, sessionCreatedAt: opening.createdAt,
    }),
  });
  try {
    const startup = AbortSignal.timeout(30_000);
    await terminal.waitForExecutable(startup);
    while ((await readFile(join(credentialHome, "terminal"), "utf8").catch(() => "")) !== "running\n") {
      await delay(100, undefined, { signal: startup });
    }
    const row = await db.axCredentialReservation.findUnique({ where: { key } });
    const identity = row?.executionJson;
    assert(identity && typeof identity === "object" && !Array.isArray(identity) && typeof identity.containerId === "string");
    await reconcileDockerCredentialReservations(db);
    await assert.rejects(acquireAxManualCredentialReservation(db, key), AxCredentialBusyError);

    await store.closeSession(task.id, opening.id, undefined, opening.createdAt);
    const replacement = await store.createSession(task.id, "codex", undefined, sessionExpiry);
    assert.equal(replacement.id, opening.id);
    assert.notEqual(replacement.createdAt, opening.createdAt);
    await assert.rejects(acquireAxManualCredentialReservation(db, key), AxCredentialBusyError);
    await reconcileDockerCredentialReservations(db);
    assert.equal(execFileSync("docker", ["ps", "-aq", "--no-trunc", "--filter", `id=${identity.containerId}`], { encoding: "utf8" }).trim(), "");
    assert.equal((await store.getSession(task.id))?.createdAt, replacement.createdAt);
    const next = await acquireAxManualCredentialReservation(db, key);
    await releaseAxManualCredentialReservation(db, next);
    console.log("Docker WebTTY blocked AX until cleanup of the exact previous session opening");
  } finally {
    await terminal.terminate();
    await store.closeSession(task.id);
    await reconcileDockerCredentialReservations(db);
  }

  const retainedTask = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex",
    project: task.project, payload: { runnerRoute: "docker" } });
  const retainedNow = await databaseClock(db);
  const retainedOwner = `retained-fixture-${retainedTask.id}`;
  const retainedClaim = await store.claimProcessTask({
    taskId: retainedTask.id, runOwner: retainedOwner, now: retainedNow.toISOString(),
    claimUntil: new Date(retainedNow.getTime() + 120_000).toISOString(), workerPhase: "EXECUTING",
  });
  assert.equal(retainedClaim?.runOwner, retainedOwner);
  const containerName = `retained-credential-fixture-${retainedTask.id}`;
  const options = {
    containerName, agent: "codex" as const, runnerImage: image, workspaceHostPath: work,
    workspaceContainerPath: "/work-credential-fixture", dockerNetwork: "none",
    volumeMounts: [{ source: credentialHome, destination: "/run/fixture-codex-home", readOnly: false }],
  };
  const reserve = (attemptId: string, engineId: string) => ownCredential({
    credentialId, taskId: retainedTask.id, runOwner: retainedOwner, attemptId, engineId,
  });
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
  try {
    const close = await runner.startRetainedCredentialContainer(options, reserve);
    const containerId = docker("inspect", "--format", "{{.Id}}", containerName);
    try {
      await assert.rejects(acquireAxManualCredentialReservation(db, key), AxCredentialBusyError);
      docker("exec", containerId, "touch", "/tmp/retained-credential-fixture");
    } finally {
      await close();
    }
    assert.equal(docker("inspect", "--format", "{{.State.Running}}", containerId), "false");
    const axOwner = await acquireAxManualCredentialReservation(db, key);
    await assert.rejects(runner.startRetainedCredentialContainer(options, reserve), /already in use/);
    await releaseAxManualCredentialReservation(db, axOwner);
    const closeAgain = await runner.startRetainedCredentialContainer(options, reserve);
    try {
      assert.equal(docker("inspect", "--format", "{{.Id}}", containerName), containerId);
      docker("exec", containerId, "test", "-f", "/tmp/retained-credential-fixture");
    } finally {
      await closeAgain();
    }
    const retainedOpening = await store.createSession(retainedTask.id, "codex", undefined, sessionExpiry);
    const retainedTerminal = await runner.startInteractive({
      taskId: retainedTask.id, containerName, retainedCredentialContainerId: containerId,
      agent: "codex", projectPath: task.project.pathWithNamespace, runnerImage: image,
      workspaceContainerPath: options.workspaceContainerPath, executables: { codex: "/opt/fixture/hold-credential" },
      env: { CI_AGENT_FIXTURE_CREDENTIAL_MARKER: "/run/fixture-codex-home/retained-terminal" },
      reserveDisposableCredential: (attemptId, engineId) => ownSessionCredential({
        credentialId, taskId: retainedTask.id, attemptId, engineId,
        sessionId: retainedOpening.id, sessionCreatedAt: retainedOpening.createdAt,
      }),
    });
    try {
      await retainedTerminal.waitForExecutable(AbortSignal.timeout(30_000));
      await assert.rejects(acquireAxManualCredentialReservation(db, key), AxCredentialBusyError);
      docker("exec", containerId, "test", "-f", "/tmp/retained-credential-fixture");
    } finally {
      await retainedTerminal.terminate();
      await store.closeSession(retainedTask.id, retainedOpening.id, undefined, retainedOpening.createdAt);
    }
    assert.equal(docker("inspect", "--format", "{{.State.Running}}", containerId), "false");
    assert.equal(await db.axCredentialReservation.count({ where: { key } }), 0);
    console.log("Retained Docker credential handoff preserved the exact container filesystem");
  } finally {
    await runner.stopPersistentContainer(containerName);
  }
} finally {
  await runner.cancelTask(task.id).catch(() => undefined);
  await writer;
  await Promise.all([rm(work, { recursive: true, force: true }), rm(credentialHome, { recursive: true, force: true })]);
  await db.$disconnect();
}
