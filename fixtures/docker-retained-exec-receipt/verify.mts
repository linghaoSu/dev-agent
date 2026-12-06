import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, stat, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { databaseClock, PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import type { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { createAgentRunner } from "../../apps/server/src/runner-backend.ts";
import { Worker } from "../../apps/server/src/worker.ts";
import { finalAssistantMessage, parseAgentTranscript } from "../../packages/shared/src/agent-transcript.ts";
import { createSecretRedactor } from "../../packages/shared/src/secret-redaction.ts";
import type { AgentLog } from "../../packages/shared/src/types.ts";
import { consumeRetainedExecReceipt } from "../../apps/server/src/runtime/docker/retained-exec-consumption.ts";
import { captureRetainedExecThroughSocket, retainedExecCaptureHandler } from "../../apps/server/src/runtime/docker/retained-exec-capture.ts";
import { createLocalDockerControlledDriver } from "../../apps/server/src/task-control-runtime.ts";
import { captureRetainedExecOutput, createRetainedExecReceipts, retainedExecCommandHash, type RetainedExecBinding } from "../../apps/server/src/runtime/docker/retained-exec-receipt.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const url = process.env.DATABASE_URL;
const image = process.env.FIXTURE_RUNNER_IMAGE;
assert(url && new URL(url).hostname === "127.0.0.1");
assert(image && /^ghcr\.io\/linghaosu\/dev-agent-runner@sha256:[a-f0-9]{64}$/.test(image));
const db = new PrismaClient({ datasources: { db: { url } } });
const storeClient = db as unknown as PrismaTaskStoreClient;
const store = new PrismaTaskStore(storeClient);
const engine = createLocalDockerControlledDriver("/var/run/docker.sock");
const docker = (...args: string[]) => execFileSync("docker", args,
  { encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
const cwd = "/repository";
const limit = 4_096;
const secret = "synthetic-retained-result-credential";
const input = "Synthetic pinned review prompt\n";
const redactedOut = "opened\n查 closed [REDACTED]\n";
const script = `
  const fs = require("node:fs");
  const crypto = require("node:crypto");
  const inputHash = crypto.createHash("sha256").update(fs.readFileSync(0)).digest("hex");
  if (inputHash !== ${JSON.stringify(createHash("sha256").update(input).digest("hex"))}) process.exit(24);
  fs.writeFileSync("/tmp/started", String(process.pid), { flag: "wx" });
  process.stdout.write("opened\\n");
  process.stderr.write("diagnostic\\n");
  const out = Buffer.from("查");
  const err = Buffer.from("🔒");
  process.stdout.write(out.subarray(0, 1));
  process.stderr.write(err.subarray(0, 2));
  const timer = setInterval(() => {
    if (!fs.existsSync("/tmp/release")) return;
    clearInterval(timer);
    process.stdout.write(out.subarray(1));
    process.stdout.write(" closed " + "synthetic-retained-");
    process.stdout.write("result-credential\\n");
    process.stderr.write(err.subarray(2));
    process.stderr.write(" exit\\n");
    process.exitCode = 23;
  }, 20);
`;
const command = ["/usr/local/bin/node", "-e", script];

async function bindingFor(taskId: string): Promise<RetainedExecBinding> {
  const rows = await db.$queryRaw<RetainedExecBinding[]>`SELECT "taskId", "execId", "containerId", "imageId", claim AS "originalOwner", "workspacePath", "headSha", "commandHash"
    FROM "FixtureRetainedExec" WHERE "taskId" = ${taskId}`;
  assert.equal(rows.length, 1);
  return rows[0]!;
}
async function inspect(binding: RetainedExecBinding) {
  const container = await engine.inspectContainer(binding.containerId);
  const execution = await engine.inspectExec(binding.execId);
  assert.equal(container.Id, binding.containerId);
  assert.equal(container.Image, binding.imageId);
  assert.equal(execution.ID, binding.execId);
  assert.equal(execution.ContainerID, binding.containerId);
  assert.deepEqual([execution.ProcessConfig.entrypoint, ...execution.ProcessConfig.arguments], command);
  return execution;
}
async function observe(spool: string) {
  const handle = retainedExecCaptureHandler({
    engine,
    receipts: createRetainedExecReceipts(spool, engine, limit, 2),
    outputLimit: limit,
    signal: AbortSignal.timeout(75_000),
    async claim(binding) {
      if (!isDeepStrictEqual(await bindingFor(binding.taskId), binding)) return false;
      return await db.$executeRaw`UPDATE "FixtureRetainedExec" b SET dispatched = true FROM "Task" t
        WHERE b."taskId" = t.id AND t.id = ${binding.taskId} AND t.status = 'RUNNING'
          AND t."runOwner" = b.claim AND t."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC') AND NOT b.dispatched` === 1;
    },
  });
  const server = createServer((request, response) => { void handle(request, response); });
  server.listen(join(spool, "capture.sock"));
  await once(server, "listening");
  await writeFile(join(spool, "observer-pid"), String(process.pid), { flag: "wx", mode: 0o600 });
  await once(server, "close");
}

async function wait<T>(name: string, read: () => Promise<T | undefined>): Promise<T> {
  const until = Date.now() + 8_000;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await sleep(100);
  } while (Date.now() < until);
  throw Error(`Fixture timed out observing ${name}`);
}
async function claim(taskId: string, runOwner: string) {
  const now = await databaseClock(db);
  return store.claimProcessTask({ taskId, runOwner, now: now.toISOString(), workerPhase: "EXECUTING",
    claimUntil: new Date(now.getTime() + 60_000).toISOString() });
}
async function worker(spool: string, taskId: string, containerId: string) {
  const owner = "original-worker";
  assert(await claim(taskId, owner));
  const imageId = (await engine.inspectContainer(containerId)).Image;
  const task = await store.getTask(taskId);
  assert(task?.workspacePath && task.headSha);
  const execId = await engine.createExec(containerId, command, cwd, true, true);
  assert.equal(await store.recordDockerRetainedExecution({
    taskId, runOwner: owner, containerName: containerId, containerId, imageId,
    workspacePath: task.workspacePath, headSha: task.headSha, execId, commandHash: retainedExecCommandHash(command),
  }), true);
  assert.equal(await db.$executeRaw`INSERT INTO "FixtureRetainedExec" ("taskId", "execId", "containerId", "imageId", claim, "workspacePath", "headSha", "commandHash")
    VALUES (${taskId}, ${execId}, ${containerId}, ${imageId}, ${owner}, ${task.workspacePath}, ${task.headSha}, ${retainedExecCommandHash(command)})`, 1);
  let head = Buffer.alloc(0);
  const livePrefix = Buffer.from("opened\n");
  const code = await captureRetainedExecThroughSocket(join(spool, "capture.sock"), {
    binding: await bindingFor(taskId), prompt: input, redaction: { secrets: [secret], patterns: true },
  }, AbortSignal.timeout(55_000), async (source, chunk) => {
    if (source !== "stdout" || head.length >= livePrefix.length) return;
    head = Buffer.concat([head, chunk.subarray(0, livePrefix.length - head.length)]);
    if (head.length === livePrefix.length) {
      assert.deepEqual(head, livePrefix);
      await writeFile(join(spool, "live-output"), "seen", { flag: "wx", mode: 0o600 });
    }
  });
  assert.equal(code, 23);
}
function start(...args: string[]) {
  return spawn(process.execPath, ["--import", "tsx", process.argv[1]!, ...args], { stdio: ["ignore", "ignore", "inherit"] });
}
async function startObserver(spool: string, observers: Set<ReturnType<typeof spawn>>) {
  const child = start("observe", spool);
  observers.add(child);
  child.once("exit", () => observers.delete(child));
  const pid = await wait("independent observer process", () => readFile(join(spool, "observer-pid"), "utf8").catch(() => undefined));
  assert.equal(Number(pid), child.pid);
  return Number(pid);
}

async function readResult(spool: string, binding: RetainedExecBinding, owner: string) {
  async function assertHeld() {
    const [current] = await db.$queryRaw<{ owned: boolean }[]>`SELECT EXISTS (
      SELECT id FROM "Task" WHERE id = ${binding.taskId} AND status = 'RUNNING' AND "runOwner" = ${owner}
        AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')) AS owned`;
    assert(current?.owned, "fixture claim was replaced");
  }
  await assertHeld();
  assert.deepEqual(await bindingFor(binding.taskId), binding);
  return createRetainedExecReceipts(spool, engine, limit, 2).read(binding, assertHeld);
}

async function verifyRecoveredReport(spool: string, containerId: string, workspacePath: string,
  mergeRequestIid: number, outcome: "REPORTED" | "SUPPRESSED" | "FAILED_FINAL") {
  const headSha = "c".repeat(40);
  const projectId = 171;
  const { task: reservation } = await store.reserveMergeRequestReviewTask({
    trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
    project: { id: projectId, pathWithNamespace: "synthetic/project" },
    mergeRequest: { iid: mergeRequestIid, title: "Report fixture", sourceBranch: "fixture", targetBranch: "main" },
    payload: { runnerRoute: "docker" }, containerId, headSha, workspacePath,
  });
  const originalOwner = "report-fixture-owner";
  const running = await claim(reservation.id, originalOwner);
  assert(running?.generation);
  const usage = `${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 15, output_tokens: 3, total_tokens: 18 } })}\n`;
  const answer = `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: `审查结果 ${secret}` } })}\n`;
  const stderr = "diagnostic\0\n";
  const args = ["/usr/local/bin/node", "-e", [
    `process.stdout.write(${JSON.stringify(usage + answer.slice(0, -8))});`,
    `process.stderr.write(${JSON.stringify(stderr)});`,
    `process.stdout.write(${JSON.stringify(answer.slice(-8))});`,
  ].join("\n")];
  const imageId = (await engine.inspectContainer(containerId)).Image;
  const execId = await engine.createExec(containerId, args, cwd, false, true);
  const binding = { taskId: running.id, originalOwner, containerId, imageId, execId,
    commandHash: retainedExecCommandHash(args), workspacePath, headSha };
  const { originalOwner: runOwner, ...execution } = binding;
  const intent = { ...execution, runOwner, containerName: containerId };
  assert(await store.recordDockerRetainedExecution(intent));
  const output = captureRetainedExecOutput(() => {}, limit);
  await engine.runAttachedOutput(execId, { signal: AbortSignal.timeout(8_000) }, output.observe);
  const result = output.result();
  assert(result);
  await wait("report fixture Engine exit", async () => (await engine.inspectExec(execId)).Running ? undefined : true);
  const receipts = createRetainedExecReceipts(spool, engine, limit);
  await receipts.publish(binding, result);
  // The original Worker persisted one billable usage frame and partial output.
  await store.addLog(running.id, "stdout", usage);
  await store.addLog(running.id, "stdout", "partial live transcript\n");
  const liveLogs = await store.getLogs(running.id);
  const usageCount = () => db.tokenUsageEvent.count({ where: { taskId: running.id } });
  assert.equal(await usageCount(), 1);
  assert.equal(await db.$executeRaw`UPDATE "Task" SET "runClaimUntil" = TIMESTAMP '1970-01-01' WHERE id = ${running.id}`, 1);
  const replacementOwner = "report-fixture-replacement";
  assert(await claim(running.id, replacementOwner));
  const completedAt = (await databaseClock(db)).toISOString();
  const recovery = {
    db: storeClient, receipts, intent, runOwner: replacementOwner, assertHeld: async () => {},
    redactor: createSecretRedactor([secret]),
    finalizeReview: { status: "COMPLETED" as const, generation: running.generation, completedAt },
  };
  await assert.rejects(consumeRetainedExecReceipt({ ...recovery, async apply() {
    throw new Error("synthetic report preparation failure");
  } }), /synthetic report preparation failure/u);
  const transcriptCount = () => db.dockerRetainedReviewTranscript.count({ where: { taskId: running.id } });
  assert.equal(await transcriptCount(), 0);
  assert.equal(await store.getRetainedDockerReviewReportLogs(running), undefined);
  assert.equal((await store.getTask(running.id))?.status, "RUNNING");
  const consumed = await consumeRetainedExecReceipt({ ...recovery, async apply() {} });
  assert(typeof consumed === "object" && consumed.finalized.shouldReport);
  assert.equal(await store.updateTaskIfReportState({ id: running.id, reportStatus: "PENDING", reportAttempts: 1,
    patch: { reportStatus: "FAILED_FINAL" }, cleanupRetainedDockerReviewTranscript: true }), undefined);
  assert.equal(await transcriptCount(), 1);
  await assert.rejects(store.getRetainedDockerReviewReportLogs({ ...running, generation: running.generation + 1 }), /transcript.*changed/u);
  await rm(join(spool, `${execId}.json`));
  if (outcome === "SUPPRESSED") {
    assert.equal((await store.closeMergeRequestLifecycle(projectId, mergeRequestIid))?.status, "CLOSED");
    assert.equal(await transcriptCount(), 1);
  }

  const delivered: AgentLog[][] = [];
  const reporter = { async reportSuccess(_task: unknown, logs: AgentLog[]) {
    delivered.push(logs);
    if (outcome === "FAILED_FINAL") throw new Error("synthetic permanent GitLab error");
    if (outcome === "REPORTED" && delivered.length === 1) throw new TypeError("synthetic GitLab retry");
  } } as unknown as GitLabReporter;
  const startReportWorker = () => new Worker(new PrismaTaskStore(storeClient), loadConfig({}), createAgentRunner(), reporter,
    { enqueueReportRetry: async () => {} });
  await startReportWorker().processReportRetry(running.id, new Date(completedAt));
  if (outcome === "REPORTED") {
    const retry = await store.getTask(running.id);
    assert(retry?.reportStatus === "RETRY_SCHEDULED" && retry.nextReportAt);
    assert.equal(await transcriptCount(), 1);
    await startReportWorker().processReportRetry(running.id, new Date(retry.nextReportAt));
    assert.equal(delivered.length, 2);
    assert.deepEqual(delivered[0], delivered[1]);
  } else {
    assert.equal(delivered.length, outcome === "SUPPRESSED" ? 0 : 1);
  }
  assert.equal((await store.getTask(running.id))?.reportStatus, outcome);
  assert.equal(await transcriptCount(), 0);
  const logs = delivered[0];
  if (logs) {
    assert.deepEqual(logs.map(log => [log.stream, log.message]), [
      ["stdout", usage + recovery.redactor.redact(answer)], ["stderr", stderr],
    ]);
    assert.equal(finalAssistantMessage(parseAgentTranscript(logs)), "审查结果 [REDACTED]");
  }
  assert.deepEqual((await store.getLogs(running.id)).filter(log => log.stream !== "system"), liveLogs);
  assert.equal(await usageCount(), 1);
}

async function run() {
  const root = await mkdtemp(join(tmpdir(), "engine-exec-receipt-"));
  const workspace = join(root, "checkout"), spool = join(root, "private");
  await mkdir(workspace);
  await mkdir(spool, { mode: 0o700 });
  const directory = await stat(spool);
  assert(directory.uid === process.getuid?.() && (directory.mode & 0o777) === 0o700);
  let containerId: string | undefined, finalizingContainer: string | undefined;
  let first: ReturnType<typeof spawn> | undefined;
  const observers = new Set<ReturnType<typeof spawn>>();
  try {
    await db.$executeRaw`CREATE TABLE "FixtureRetainedExec" ("taskId" text PRIMARY KEY, "execId" text UNIQUE NOT NULL,
      "containerId" text NOT NULL, "imageId" text NOT NULL, claim text NOT NULL, dispatched boolean NOT NULL DEFAULT false,
      "workspacePath" text NOT NULL, "headSha" text NOT NULL, "commandHash" text NOT NULL)`;
    containerId = docker("run", "--detach", "--network", "none", "--mount", `type=bind,source=${workspace},target=${cwd}`,
      "--entrypoint", "/usr/bin/sleep", image!, "infinity");
    const { task } = await store.reserveMergeRequestReviewTask({ trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
      project: { id: 171, pathWithNamespace: "synthetic/project" }, mergeRequest: { iid: 1, title: "Fixture", sourceBranch: "fixture", targetBranch: "main" },
      payload: {}, containerId, headSha: "a".repeat(40), workspacePath: workspace });
    const observer = await startObserver(spool, observers);
    first = start("worker", spool, task.id, containerId);
    const firstExit = once(first, "exit");
    await wait("live output before caller exits", () => readFile(join(spool, "live-output"), "utf8").catch(() => undefined));
    const binding = await bindingFor(task.id);
    const running = await wait("original exec running", async () => {
      const process = await inspect(binding);
      return process.Running && process.Pid > 0 ? process : undefined;
    });
    assert.equal(await claim(task.id, "replacement"), undefined);
    first.kill("SIGKILL");
    assert.deepEqual(await firstExit, [null, "SIGKILL"]);
    process.kill(Number(observer), 0);
    assert.deepEqual(await inspect(binding), running);
    assert.equal(await db.$executeRaw`UPDATE "Task" SET "runClaimUntil" = TIMESTAMP '1970-01-01'
      WHERE id = ${task.id} AND "runOwner" = ${binding.originalOwner}`, 1);
    assert(await claim(task.id, "replacement"));
    await assert.rejects(readResult(spool, binding, binding.originalOwner), /claim was replaced/u);
    assert.equal(await readResult(spool, binding, "replacement"), undefined);
    // The old short RPC helper timed out after 15 seconds of silence. The
    // attached observer must preserve the original Exec through this gap.
    await sleep(16_000);
    assert.deepEqual(await inspect(binding), running);
    docker("exec", containerId, "/usr/bin/touch", "/tmp/release");
    const result = await wait("published receipt", () => readResult(spool, binding, "replacement"));
    assert.equal(result.stdout.toString(), redactedOut);
    assert.equal(result.stderr.toString(), "diagnostic\n🔒 exit\n");
    assert.equal(result.exitCode, 23);
    await assert.rejects(readResult(spool, binding, binding.originalOwner), /claim was replaced/u);
    await assert.rejects(readResult(spool, { ...binding, execId: "0".repeat(64) }, "replacement"));
    const receipts = createRetainedExecReceipts(spool, engine, limit, 2);
    await assert.rejects(receipts.read({ ...binding, headSha: "f".repeat(40) }, async () => {}), /receipt binding changed/u);
    const { originalOwner, ...boundExec } = binding;
    const sealedIntent = { ...boundExec, runOwner: originalOwner, containerName: binding.containerId };
    const consumption = {
      db: storeClient, receipts, intent: sealedIntent, runOwner: "replacement",
      // Force the atomic database fence to be tested independently of the
      // existing read-time claim checks exercised immediately above.
      assertHeld: async () => {},
      redactor: createSecretRedactor([secret]),
    };
    const refuse = async () => { throw new Error("Fenced consumer must never apply"); };
    assert.equal(await consumeRetainedExecReceipt({ ...consumption, runOwner: binding.originalOwner, apply: refuse }), "fenced");
    assert.equal(await consumeRetainedExecReceipt({
      ...consumption, intent: { ...sealedIntent, containerName: "wrong-container" }, apply: refuse,
    }), "fenced");
    await assert.rejects(consumeRetainedExecReceipt({ ...consumption, async apply(tx, output) {
      await tx.agentLog.create({ data: { taskId: task.id, stream: "system", message: output.receiptDigest } });
      throw new Error("synthetic apply failure");
    } }), /synthetic apply failure/u);
    assert.equal((await store.getLogs(task.id)).length, 0);
    const apply: Parameters<typeof consumeRetainedExecReceipt>[0]["apply"] = async (tx, output) => {
      assert.equal(output.exitCode, 23);
      assert.match(output.receiptDigest, /^[0-9a-f]{64}$/);
      assert.equal(output.stdout, consumption.redactor.redact(`opened\n查 closed ${secret}\n`));
      assert(!output.stdout.includes(secret));
      assert.equal(output.stderr, "diagnostic\n🔒 exit\n");
      await tx.agentLog.create({ data: { taskId: task.id, stream: "stdout", message: output.stdout } });
    };
    assert.deepEqual((await Promise.all([
      consumeRetainedExecReceipt({ ...consumption, apply }),
      consumeRetainedExecReceipt({ ...consumption, apply }),
    ])).sort(), ["applied", "fenced"]);
    const applied = await store.getLogs(task.id);
    assert.equal(applied.length, 1);
    assert.equal(applied[0]?.message, consumption.redactor.redact(`opened\n查 closed ${secret}\n`));
    const [consumed] = await db.$queryRaw<Array<{ intent: typeof sealedIntent & { consumed: { receiptDigest: string; exitCode: number } } }>>`
      SELECT "dockerRetainedExecutionJson" AS intent FROM "Task" WHERE id = ${task.id}`;
    assert(consumed?.intent.consumed);
    assert.match(consumed.intent.consumed.receiptDigest, /^[0-9a-f]{64}$/);
    assert.equal(consumed.intent.consumed.exitCode, 23);
    assert.equal(await db.$executeRaw`UPDATE "Task" SET "runClaimUntil" = TIMESTAMP '1970-01-01'
      WHERE id = ${task.id} AND "runOwner" = 'replacement'`, 1);
    assert(await claim(task.id, "next-replacement"));
    assert.equal(await consumeRetainedExecReceipt({
      ...consumption, intent: consumed.intent, runOwner: "next-replacement", apply: refuse,
    }), "fenced");
    assert.equal((await store.getLogs(task.id)).length, 1);
    await assert.rejects(receipts.publish(binding, result, result.exitCode, consumption.redactor), { code: "EEXIST" });
    const receipt = join(spool, `${binding.execId}.json`);
    assert.equal((await stat(receipt)).mode & 0o777, 0o600);
    await writeFile(receipt, Buffer.alloc(32 * 1024));
    await assert.rejects(readResult(spool, binding, "next-replacement"), /exceeded its read budget/u);
    const finalizedSpool = join(root, "finalize-private");
    await mkdir(finalizedSpool, { mode: 0o700 });
    finalizingContainer = docker("run", "--detach", "--network", "none", "--mount", `type=bind,source=${workspace},target=${cwd}`,
      "--entrypoint", "/usr/bin/sleep", image!, "infinity");
    docker("exec", finalizingContainer, "/usr/bin/touch", "/tmp/release");
    const { task: reservation } = await store.reserveMergeRequestReviewTask({
      trigger: "SLASH_REVIEW", agent: "codex", command: { kind: "review", scope: "diff" },
      project: { id: 171, pathWithNamespace: "synthetic/project" },
      mergeRequest: { iid: 2, title: "Finalize fixture", sourceBranch: "fixture", targetBranch: "main" },
      payload: {}, containerId: finalizingContainer, headSha: "b".repeat(40), workspacePath: workspace,
    });
    const finishing = await store.getTask(reservation.id);
    assert(finishing?.generation === 1);
    await startObserver(finalizedSpool, observers);
    await worker(finalizedSpool, finishing.id, finalizingContainer);
    const { originalOwner: finishingOriginalOwner, ...finishingExec } = await bindingFor(finishing.id);
    assert.equal(await db.$executeRaw`UPDATE "Task" SET "runClaimUntil" = TIMESTAMP '1970-01-01'
      WHERE id = ${finishing.id} AND "runOwner" = ${finishingOriginalOwner}`, 1);
    assert(await claim(finishing.id, "finalizing-replacement"));
    const finish = {
      ...consumption,
      intent: { ...finishingExec, containerName: finalizingContainer, runOwner: finishingOriginalOwner },
      receipts: createRetainedExecReceipts(finalizedSpool, engine, limit, 2),
      runOwner: "finalizing-replacement",
      finalizeReview: { status: "FAILED" as const, generation: finishing.generation, completedAt: (await databaseClock(db)).toISOString() },
    };
    assert.equal(await consumeRetainedExecReceipt({ ...finish, runOwner: finishingOriginalOwner, apply: refuse }), "fenced");
    const lifecycleWhere = { projectId_mergeRequestIid: { projectId: 171, mergeRequestIid: 2 } };
    const lifecycle = await db.mergeRequestLifecycle.findUnique({ where: lifecycleWhere });
    assert(lifecycle && lifecycle.generation === finishing.generation);
    await db.mergeRequestLifecycle.update({ where: lifecycleWhere, data: { generation: lifecycle.generation + 1 } });
    assert.equal(await consumeRetainedExecReceipt({ ...finish, apply: refuse }), "fenced");
    await db.mergeRequestLifecycle.update({ where: lifecycleWhere, data: { generation: lifecycle.generation, status: "CLOSED" } });
    assert.equal(await consumeRetainedExecReceipt({ ...finish, apply: refuse }), "fenced");
    await db.mergeRequestLifecycle.delete({ where: lifecycleWhere });
    assert.equal(await consumeRetainedExecReceipt({ ...finish, apply: refuse }), "fenced");
    assert.equal(await db.mergeRequestLifecycle.findUnique({ where: lifecycleWhere }), null);
    await db.mergeRequestLifecycle.create({ data: lifecycle });
    assert.equal(await consumeRetainedExecReceipt({
      ...finish, finalizeReview: { ...finish.finalizeReview, generation: finishing.generation + 1 }, apply: refuse,
    }), "fenced");
    for (const payload of [{ runnerRoute: "ax" }, { runnerRoute: "unknown" }, { runnerSandbox: { backend: "ax" } }]) {
      await db.task.update({ where: { id: finishing.id }, data: { payloadJson: payload } });
      assert.equal(await consumeRetainedExecReceipt({ ...finish, apply: refuse }), "fenced");
    }
    await db.task.update({ where: { id: finishing.id }, data: { payloadJson: { runnerRoute: "docker" }, privateReviewQuestion: true } });
    assert.equal(await consumeRetainedExecReceipt({ ...finish, apply: refuse }), "fenced");
    await db.task.update({ where: { id: finishing.id }, data: { privateReviewQuestion: false } });
    assert.equal(await consumeRetainedExecReceipt({
      ...finish, finalizeReview: { ...finish.finalizeReview, status: "COMPLETED" }, apply: refuse,
    }), "fenced");
    await assert.rejects(consumeRetainedExecReceipt({ ...finish, async apply(tx, output) {
      await tx.agentLog.create({ data: { taskId: finishing.id, stream: "system", message: output.receiptDigest } });
      throw new Error("synthetic outbox preparation failure");
    } }), /synthetic outbox preparation failure/u);
    assert.equal((await store.getTask(finishing.id))?.status, "RUNNING");
    assert.equal((await store.getLogs(finishing.id)).length, 0);
    // A legacy task row without a generation belongs to generation one.
    await db.task.update({ where: { id: finishing.id }, data: { generation: null } });
    await db.mergeRequestLifecycle.update({ where: lifecycleWhere, data: { generation: 2 } });
    assert.equal(await consumeRetainedExecReceipt({ ...finish, apply: refuse }), "fenced");
    assert.equal(await consumeRetainedExecReceipt({
      ...finish, finalizeReview: { ...finish.finalizeReview, generation: 2 }, apply: refuse,
    }), "fenced");
    await db.mergeRequestLifecycle.update({ where: lifecycleWhere, data: { generation: 1 } });
    const finalized = await consumeRetainedExecReceipt({ ...finish,
      finalizeReview: { ...finish.finalizeReview, status: "FROM_EXIT" },
      async apply(tx, output, outcome) {
      assert.equal(output.exitCode, 23);
      assert.equal(outcome?.shouldReport, true);
      await tx.agentLog.create({ data: { taskId: finishing.id, stream: "system", message: output.receiptDigest } });
    } });
    assert.deepEqual(finalized, { status: "applied", finalized: {
      task: { id: finishing.id, status: "FAILED", headSha: "b".repeat(40) }, shouldReport: true,
    } });
    const [finalizedState] = await db.$queryRaw<Array<{ status: string; reportStatus: string; consumed: boolean }>>`
      SELECT status, "reportStatus", "dockerRetainedExecutionJson" ? 'consumed' AS consumed FROM "Task" WHERE id = ${finishing.id}`;
    assert.deepEqual(finalizedState, { status: "FAILED", reportStatus: "PENDING", consumed: true });
    assert.equal((await store.getTask(finishing.id))?.reportableGeneration, 1);
    assert.equal((await store.getTask(finishing.id))?.errorMessage, "Agent exited with code 23");
    assert.equal((await store.getLogs(finishing.id)).length, 1);
    assert.equal(await consumeRetainedExecReceipt({ ...finish, apply: refuse }), "fenced");
    await verifyRecoveredReport(finalizedSpool, finalizingContainer, workspace, 3, "REPORTED");
    await verifyRecoveredReport(finalizedSpool, finalizingContainer, workspace, 4, "SUPPRESSED");
    await verifyRecoveredReport(finalizedSpool, finalizingContainer, workspace, 5, "FAILED_FINAL");
    const verbose = await engine.createExec(containerId,
      ["/usr/local/bin/node", "-e", "process.stdout.write(Buffer.alloc(8192)); process.stderr.write('done');"], cwd, false, true);
    const live = { stdout: 0, stderr: 0 };
    const bounded = captureRetainedExecOutput((source, chunk) => { live[source] += chunk.length; }, limit);
    await engine.runAttachedOutput(verbose, { signal: AbortSignal.timeout(8_000) }, bounded.observe);
    assert.deepEqual(live, { stdout: 8192, stderr: 4 });
    assert.equal(bounded.result(), undefined);
    console.log("Independent Engine observer preserved stdin, both output streams and exact exit after Worker loss, then published a redacted v2 receipt consumed once");
  } finally {
    if (first?.exitCode === null && first.signalCode === null) {
      const closed = once(first, "exit");
      first.kill("SIGKILL");
      await closed;
    }
    await Promise.all([...observers].map(async child => {
      const closed = once(child, "exit");
      child.kill("SIGTERM");
      await closed;
    }));
    if (finalizingContainer) docker("rm", "--force", finalizingContainer);
    if (containerId) docker("rm", "--force", containerId);
    await rm(root, { recursive: true, force: true });
  }
}

try {
  const [mode, spool, taskId, containerId] = process.argv.slice(2);
  if (mode === "observe" && spool) await observe(spool);
  else if (mode === "worker" && spool && taskId && containerId) await worker(spool, taskId, containerId);
  else await run();
} finally { await db.$disconnect(); }
