import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { Prisma, PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import {
  acquireAxCredentialReservation, axNativeCredentialKey, bindAxCredentialExecution,
  releaseAxCredentialReservation, writeAxReservedCredential,
} from "../../apps/server/src/ax-credential-reservation.ts";
import { runAxExecution } from "../../apps/server/src/runtime/ax/execution/checkpoint.ts";
import { databaseClock, PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { planAxExecution, uploadAxExecution } from "../../packages/runner/src/ax/execution.ts";
import { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import { inertSecretRedactor } from "../../packages/shared/src/index.ts";

const [address, atespace, name] = process.argv.slice(2);
assert(process.env.GITHUB_ACTIONS === "true" && address && /^127\.0\.0\.1:[0-9]+$/.test(address));
assert(atespace && name);
const database = new URL(process.env.DATABASE_URL ?? "");
assert(database.protocol === "postgresql:" && database.hostname === "127.0.0.1");
const prisma = new PrismaClient({ datasources: { db: { url: database.href } } });
const store = new PrismaTaskStore(prisma as unknown as PrismaTaskStoreClient);
const guest = new AxGuestClient({ address, insecure: true });
const taskRef = { atespace, name };
const root = "/workspace/fixed-guest-router";
const runId = randomUUID();
const shared = axNativeCredentialKey("codex", `synthetic-shared-${runId}`);
const other = axNativeCredentialKey("codex", `synthetic-other-${runId}`);
const cleanup = new Set<() => Promise<void>>();
const attemptLabel = "io.dev-agent.fixture.credential-attempt";

type Claim = { key: string; taskId: string; runOwner: string; attemptId: string };

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 15_000 }).trim();
}

async function waitFor(read: () => Promise<boolean>, message: string) {
  const deadline = Date.now() + 15_000;
  while (!await read()) {
    assert(Date.now() < deadline, message);
    await sleep(100);
  }
}

async function claimTask(claim: Claim) {
  const now = await databaseClock(prisma);
  const updated = await store.claimProcessTask({ taskId: claim.taskId, runOwner: claim.runOwner,
    now: now.toISOString(), claimUntil: new Date(now.getTime() + 120_000).toISOString(), workerPhase: "EXECUTING" });
  assert.equal(updated?.runOwner, claim.runOwner);
}

async function newClaim(route: "ax" | "docker", key: string): Promise<Claim> {
  const attemptId = `fixture-${route}-${randomUUID()}`;
  const task = await store.createTask({
    trigger: "SLASH_REVIEW", agent: "codex", project: { id: 401, pathWithNamespace: "synthetic/credential-ownership" },
    payload: { runnerRoute: route }, dedupeSuffix: attemptId,
  });
  const claim = { key, taskId: task.id, runOwner: `owner-${attemptId}`, attemptId };
  await claimTask(claim);
  return claim;
}

async function expire(claim: Claim) {
  const count = await prisma.$executeRaw`
    UPDATE "Task" SET "runClaimUntil" = clock_timestamp() - interval '1 second'
    WHERE id = ${claim.taskId} AND "runOwner" = ${claim.runOwner}
  `;
  assert.equal(count, 1);
}

function readDockerBinding(value: unknown): { kind: "fixture-docker"; attemptId: string; containerId: string } {
  const binding = value as { kind?: string; attemptId?: string; containerId?: string };
  assert(binding?.kind === "fixture-docker" && binding.attemptId && /^[a-f0-9]{64}$/.test(binding.containerId ?? ""));
  return { kind: "fixture-docker", attemptId: binding.attemptId, containerId: binding.containerId! };
}

function inspect(binding: ReturnType<typeof readDockerBinding>) {
  const result = JSON.parse(docker("container", "inspect", binding.containerId))[0];
  assert.equal(result.Id, binding.containerId);
  assert.equal(result.Config.Labels[attemptLabel], binding.attemptId);
  return result.State as { Running: boolean; Status: string; ExitCode: number };
}

async function startDocker(claim: Claim) {
  const row = await acquireAxCredentialReservation(prisma, claim);
  assert(row);
  const dir = await mkdtemp(path.join(tmpdir(), "fixture-credential-"));
  const containerId = docker("create", "--network", "none", "--label", `${attemptLabel}=${claim.attemptId}`,
    "--mount", `type=bind,source=${dir},target=/fixture-credential`, "fixed-revision-docker:fixture",
    "sh", "-ec", "trap 'exit 0' TERM; while :; do printf 'synthetic\n' > /fixture-credential/active; sleep 1; done");
  assert.match(containerId, /^[a-f0-9]{64}$/);
  const remove = async () => {
    const ids = docker("container", "ls", "--all", "--no-trunc", "--quiet", "--filter", `id=${containerId}`).split("\n");
    if (ids.includes(containerId)) docker("container", "rm", "--force", containerId);
    await rm(dir, { recursive: true, force: true });
  };
  cleanup.add(remove);
  const binding = { kind: "fixture-docker", attemptId: claim.attemptId, containerId } as const;
  const identity = { key: row.key, taskId: row.taskId, attemptId: row.attemptId, token: row.token };
  assert.equal((await prisma.axCredentialReservation.updateMany({
    where: { ...identity, executionJson: { equals: Prisma.DbNull } }, data: { executionJson: binding },
  })).count, 1);
  docker("start", containerId);
  await waitFor(async () => (await readFile(path.join(dir, "active"), "utf8").catch(() => "")) === "synthetic\n",
    "Docker writer never reached its synthetic credential mount");
  return {
    async assertLive() { assert.equal(inspect(binding).Running, true); },
    async stop(owner: string) {
      // Reconciliation uses the saved identity, not a Docker CLI child handle or a reusable container name.
      const saved = await prisma.axCredentialReservation.findUnique({ where: { key: claim.key } });
      const persisted = readDockerBinding(saved?.executionJson);
      assert.deepEqual(persisted, binding);
      assert.equal(inspect(persisted).Running, true);
      docker("stop", "--time", "3", persisted.containerId);
      const state = inspect(persisted);
      assert.equal(state.Status, "exited");
      assert.equal(state.Running, false);
      assert.equal(state.ExitCode, 0);
      docker("container", "rm", persisted.containerId);
      assert.equal(docker("container", "ls", "--all", "--no-trunc", "--quiet", "--filter", `id=${persisted.containerId}`), "");
      // Fixture-only binding/release. Never pass a Docker receipt through AX cleanup or completion.
      await prisma.$transaction(async tx => {
        const rows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM "Task" WHERE id = ${claim.taskId} AND "runOwner" = ${owner}
            AND status::text = 'RUNNING' AND "runClaimUntil" > clock_timestamp() FOR UPDATE
        `;
        assert.equal(rows.length, 1);
        assert.equal((await tx.axCredentialReservation.deleteMany({ where: {
          ...identity, executionJson: { equals: persisted },
        } })).count, 1);
      });
      await remove();
      cleanup.delete(remove);
      return `docker=${persisted.containerId} exit=${state.ExitCode}`;
    },
  };
}

async function startAx(claim: Claim) {
  const row = await acquireAxCredentialReservation(prisma, claim);
  assert(row);
  const release = `${root}/release-${claim.attemptId}`;
  const marker = `${root}/credential-writer-${claim.attemptId}`;
  const upload = planAxExecution(taskRef, {
    executionId: claim.attemptId, workspace: root, cwd: root,
    command: ["node", "-e", [
      'const fs = require("node:fs");',
      'fs.writeFileSync(process.argv[2], "synthetic\\n", { flag: "wx" });',
      'const timer = setInterval(() => { if (fs.existsSync(process.argv[1])) clearInterval(timer); }, 50);',
    ].join(" "), release, marker],
  });
  const owned = { ...claim, token: row.token };
  const execution = upload.execution;
  await uploadAxExecution(guest, upload);
  await bindAxCredentialExecution(prisma, owned, execution);
  const releaseProcess = async () => guest.writeFile(taskRef, release, "release\n");
  cleanup.add(releaseProcess);
  const controller = new AbortController();
  const context = { store, guest, taskId: claim.taskId, execution, timeoutMs: 45_000, redactor: inertSecretRedactor };
  const observer = runAxExecution({ ...context, runOwner: claim.runOwner, signal: controller.signal });
  void observer.catch(() => undefined);
  await waitFor(async () => {
    if ((await store.getTask(claim.taskId))?.runnerExecution?.phase !== "running") return false;
    try {
      const bytes = [];
      for await (const chunk of guest.readFile(taskRef, marker)) bytes.push(chunk);
      return Buffer.concat(bytes).toString("utf8") === "synthetic\n";
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === 5) return false;
      throw error;
    }
  }, "AX did not record its synthetic writer");
  return {
    async assertLive() {
      const state = (await store.getTask(claim.taskId))?.runnerExecution;
      assert(state?.processId && state.execution.requestHash === execution.requestHash);
      assert.equal((await guest.getProcess(taskRef, state.processId)).state, "PROCESS_STATE_RUNNING");
    },
    async stop(owner: string) {
      // Lose the old observer. Its aborted read cannot release the reservation.
      controller.abort();
      await assert.rejects(observer);
      await releaseProcess();
      assert.equal(await runAxExecution({ ...context, runOwner: owner, resumeOnly: true }), 0);
      const saved = (await store.getTask(claim.taskId))?.runnerExecution;
      assert.equal(saved?.phase, "exited");
      assert.deepEqual(saved.execution, execution);
      const recovered = { ...owned, runOwner: owner };
      // No real credential data exists. Exercise the production write-complete gate.
      await writeAxReservedCredential(prisma, recovered, async () => {});
      await releaseAxCredentialReservation(prisma, recovered);
      cleanup.delete(releaseProcess);
      return `ax-request=${execution.requestHash} exit=${saved.exitCode}`;
    },
  };
}

async function proveOrder(first: "docker" | "ax") {
  const second = first === "docker" ? "ax" : "docker";
  const firstClaim = await newClaim(first, shared);
  const nextClaim = await newClaim(second, shared);
  const separateClaim = await newClaim("docker", other);
  const start = { docker: startDocker, ax: startAx };
  const active = await start[first](firstClaim);
  assert.equal(await acquireAxCredentialReservation(prisma, nextClaim), undefined);
  const separate = await startDocker(separateClaim);
  await expire(firstClaim);
  await active.assertLive();
  await separate.assertLive();
  assert.equal(await acquireAxCredentialReservation(prisma, nextClaim), undefined);
  await separate.stop(separateClaim.runOwner);

  const recoveryOwner = `recovered-${firstClaim.runOwner}`;
  await claimTask({ ...firstClaim, runOwner: recoveryOwner });
  const previousReceipt = await active.stop(recoveryOwner);
  const successor = await start[second](nextClaim);
  await successor.assertLive();
  const successorReceipt = await successor.stop(nextClaim.runOwner);
  assert.equal(await prisma.axCredentialReservation.count({ where: { key: { in: [shared, other] } } }), 0);
  console.log(`Credential exclusion ${first}-first same-key-blocked=true expired-claim-still-blocked=true independent-key-live=true ${previousReceipt} ${successorReceipt}`);
}

try {
  await proveOrder("docker");
  await proveOrder("ax");
} finally {
  await Promise.allSettled([...cleanup].map(release => release()));
  guest.close();
  await prisma.$disconnect();
}
