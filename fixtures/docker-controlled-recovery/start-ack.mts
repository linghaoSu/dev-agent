import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { databaseClock, PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { PrismaTaskControlStore, taskControlHash } from "../../apps/server/src/task-control.ts";
import { ControlledTaskRuntimeFactory, createDockerControlledPersistence, createDockerControlledTransport,
  createLocalDockerControlledDriver, prepareControlledRuntime } from "../../apps/server/src/task-control-runtime.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const image = process.env.FIXTURE_RUNNER_IMAGE;
const databaseUrl = process.env.DATABASE_URL;
assert(image && /^ghcr[.]io\/linghaosu\/dev-agent-runner@sha256:[a-f0-9]{64}$/.test(image));
assert(databaseUrl && new URL(databaseUrl).hostname === "127.0.0.1");
const firstDb = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const secondDb = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const firstStore = new PrismaTaskStore(firstDb as unknown as PrismaTaskStoreClient);
const secondStore = new PrismaTaskStore(secondDb as unknown as PrismaTaskStoreClient);
const firstControl = new PrismaTaskControlStore(firstDb, undefined);
const secondControl = new PrismaTaskControlStore(secondDb, undefined);
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
const driver = createLocalDockerControlledDriver("/var/run/docker.sock");
const realTransport = createDockerControlledTransport(driver);
const nonce = randomUUID();
const labels = { "dev-agent.fixture": nonce };
const names = { first: "docker-start-first", second: "docker-start-second" };
const model = "gpt-5.4";
const credentialId = "fixture-no-provider-credential";
let containerId: string | undefined;

async function waitFor<T>(description: string, read: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await sleep(250);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

try {
  containerId = docker("run", "--detach", "--network", "none", "--label", `dev-agent.fixture=${nonce}`,
    "--entrypoint", "/usr/bin/sleep", image, "infinity");
  assert.match(containerId, /^[a-f0-9]{64}$/);
  const fixtureContainer = containerId;
  const inside = (...args: string[]) => docker("exec", fixtureContainer, ...args);
  // The bridge refuses a group/world-accessible cwd. Match the controlled
  // runtime's private directory contract in this disposable container.
  inside("install", "-d", "-m", "0700", "/repository", "/workspace");
  assert.equal(inside("stat", "-c", "%a", "/repository"), "700");
  const target = await driver.inspectContainer(fixtureContainer);
  assert.equal(target.Config.Labels["dev-agent.fixture"], nonce);
  const pin = JSON.parse(inside("cat", "/opt/ci-agent/codex-controlled-image-pins.json"));
  assert.equal(pin.backend, "docker");
  assert.equal(pin.arch, "amd64");
  const anchorHash = inside("sha256sum", "/usr/bin/sleep").split(" ")[0];
  const isolationReceiptHash = taskControlHash({ containerId: fixtureContainer, imageId: target.Image, labels: target.Config.Labels });
  const { task } = await firstStore.reserveMergeRequestReviewTask({
    trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
    project: { id: 123, pathWithNamespace: "synthetic/project", defaultBranch: "main" },
    mergeRequest: { iid: 1, title: "Synthetic Docker recovery", sourceBranch: "feature", targetBranch: "main" },
    triggerActor: { gitlabUserId: 1, username: "fixture" },
    payload: { providerResolved: { actual: "default", credentialId, model } }, workspacePath: "/repository",
    headSha: "a".repeat(40),
  });
  const now = await databaseClock(firstDb);
  const lease = new Date(now.getTime() + 35_000).toISOString();
  assert(await firstStore.claimProcessTask({ taskId: task.id, runOwner: names.first, workerPhase: "EXECUTING",
    now: now.toISOString(), claimUntil: lease }));
  const candidate = { taskId: task.id, runOwner: names.second, workerPhase: "EXECUTING" as const,
    claimUntil: new Date(Date.parse(lease) + 90_000).toISOString() };

  const sealed = prepareControlledRuntime({
    backend: "docker",
    route: { containerId: fixtureContainer, imageId: target.Image, labels: target.Config.Labels, isolationReceiptHash },
    binding: { taskId: task.id, userId: 1, credentialId, provider: "default", model, modelProvider: "openai", cwd: "/repository" },
    executionRoot: "/workspace", executionId: "fixture-start-ack", executable: pin.executables.codex.path,
    executableHash: pin.executables.codex.sha256, pins: pin.helpers, sandbox: "read-only",
    isolationPolicy: { kind: "exclusive-linux-pid-namespace", receiptHash: isolationReceiptHash,
      nodeExecutableHash: pin.executables.node.sha256, pid1: { role: "anchor", command: ["/usr/bin/sleep", "infinity"],
        executableHash: anchorHash } },
  });
  const claims = (store: PrismaTaskStore, owner: string) => {
    const assertHeld = async () => {
      const current = await store.getTask(task.id);
      assert(current?.runOwner === owner && current.status === "RUNNING");
    };
    // No credentials or writer are needed for this pre-initialize scenario.
    // TaskControl itself enforces the database lease in every transaction.
    return { assertHeld, bindExecution: assertHeld };
  };
  const firstPersistence = createDockerControlledPersistence({ store: firstControl, claim: { taskId: task.id, runOwner: names.first } });
  const secondPersistence = createDockerControlledPersistence({ store: secondControl, claim: candidate });
  let ownerCreates = 0, ownerStarts = 0, requestWrites = 0;
  const wire = createDockerControlledTransport({
    ...driver,
    async startDetached(execId) {
      const starting = await firstControl.getRuntime(task.id);
      assert.equal(starting?.record.phase, "starting");
      assert.equal(starting?.record.processId, execId);
      await driver.startDetached(execId);
      ownerStarts++;
      throw new Error("Fixture discarded the Docker Start acknowledgement");
    },
  });
  const faultTransport = { ...wire,
    async upload(prepared: typeof sealed) { requestWrites++; await wire.upload(prepared); },
    async createOwner(plan: typeof sealed.plan) { ownerCreates++; return wire.createOwner!(plan); },
  };
  const first = new ControlledTaskRuntimeFactory(sealed.plan, firstPersistence, faultTransport, claims(firstStore, names.first));
  await assert.rejects(first.launch(sealed), { code: "owner_start_unknown" });
  const saved = await firstControl.getRuntime(task.id);
  const execId = saved?.record.processId;
  assert(saved && execId && /^[a-f0-9]{64}$/.test(execId));
  assert.equal(saved.record.phase, "unconfirmed");
  assert.deepEqual(saved.record.plan, sealed.plan);
  const engineBefore = await driver.inspectExec(execId);
  assert.equal(engineBefore.ContainerID, fixtureContainer);
  assert(engineBefore.Running && engineBefore.Pid > 0);
  const ready = await waitFor("the original bridge readiness receipt", async () => {
    let receipts = [];
    try {
      const output = inside("cat", `${sealed.plan.execution.directory}/stdout.log`);
      receipts = output.split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(record => record.kind === "ready");
    } catch { /* The original process may still be opening its log. */ }
    if (receipts.length) return receipts;
    const state = await driver.inspectExec(execId);
    if (state.Running) return undefined;
    let bridgeCode = "unavailable";
    try {
      const error = JSON.parse(inside("tail", "-n", "1", `${sealed.plan.execution.directory}/stderr.log`));
      if (error.kind === "error" && typeof error.code === "string" && /^[a-z_]{1,40}$/.test(error.code)) bridgeCode = error.code;
    } catch { /* Only report the structured fixture code. */ }
    throw new Error(`Original Docker Exec exited before bridge readiness (exit=${state.ExitCode}, bridge=${bridgeCode})`);
  });
  assert.equal(ready.length, 1);
  assert(Number.isSafeInteger(ready[0].pid) && ready[0].pid > 1);
  const beforeExpiry = await databaseClock(secondDb);
  assert(beforeExpiry.getTime() < Date.parse(lease));
  assert.equal(await secondStore.claimProcessTask({ ...candidate, now: beforeExpiry.toISOString() }), undefined);
  const afterExpiry = await waitFor("the first PostgreSQL claim to expire", async () => {
    const current = await databaseClock(secondDb);
    return current.getTime() >= Date.parse(lease) ? current.toISOString() : undefined;
  }, 40_000);
  assert.equal((await secondStore.claimProcessTask({ ...candidate, now: afterExpiry }))?.runOwner, names.second);
  await assert.rejects(firstPersistence.compareAndSet(saved.revision, saved.record), { code: "live_task_claim_required" });
  const second = new ControlledTaskRuntimeFactory(sealed.plan, secondPersistence, faultTransport, claims(secondStore, names.second));
  await assert.rejects(second.recover(), { code: "bootstrap_identity_unconfirmed" });
  assert.deepEqual(await secondControl.getRuntime(task.id), saved);
  assert.deepEqual(await realTransport.inspectOwner(sealed.plan, execId), { running: true, pid: engineBefore.Pid });
  assert.deepEqual({ ownerCreates, ownerStarts, requestWrites }, { ownerCreates: 1, ownerStarts: 1, requestWrites: 1 });
  const taskAfter = await secondStore.getTask(task.id);
  assert.equal(taskAfter?.headSha, task.headSha);
  assert.equal(taskAfter?.workspacePath, sealed.plan.launch.cwd);
  assert.equal(taskAfter?.runnerExecution, undefined);

  // Authorized teardown for the test-owned container. Check the ready PID's
  // exact command before signaling it inside the private PID namespace.
  inside("node", "-e", `
    const [pid, root] = process.argv.slice(1);
    const argv = require("node:fs").readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\\0").filter(Boolean);
    if (JSON.stringify(argv) !== JSON.stringify(["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "daemon", "--root", root])) process.exit(1);
    process.kill(Number(pid), "SIGTERM");
  `, String(ready[0].pid), sealed.plan.root);
  const engineExit = await waitFor("the original Exec to exit", async () => {
    const state = await driver.inspectExec(execId);
    assert.equal(state.ID, execId);
    assert.equal(state.ContainerID, fixtureContainer);
    return state.Running ? undefined : state;
  });
  assert.equal(engineExit.ExitCode, 0);
  const sealedExit = await realTransport.readOwnerExit!(sealed.plan, execId);
  assert.equal(sealedExit?.processId, execId);
  assert.equal(sealedExit?.executionId, sealed.plan.execution.executionId);
  assert.equal(sealedExit?.requestHash, sealed.plan.execution.requestHash);
  assert.equal(sealedExit?.exitCode, engineExit.ExitCode);
  assert.match(sealedExit!.resultHash, /^[a-f0-9]{64}$/);
  console.log("Docker Engine and PostgreSQL: one owner Start, second claim observed the same Exec, pre-bootstrap recovery refused, sealed exact exit read");
} finally {
  if (containerId) {
    try { docker("rm", "--force", containerId); }
    finally { await Promise.all([firstDb.$disconnect(), secondDb.$disconnect()]); }
  } else await Promise.all([firstDb.$disconnect(), secondDb.$disconnect()]);
}
