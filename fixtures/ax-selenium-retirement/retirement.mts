import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { createAxBrowserRetirement, type AxBrowserRetirementTarget } from "../../apps/server/src/ax-browser-retirement.ts";
import { postgresAxBrowserSessions, type PendingBrowserSession } from "../../apps/server/src/ax-browser-session-binding.ts";
import { createAxSeleniumBroker } from "../../apps/server/src/ax-selenium-broker.ts";
import { createAxSeleniumSlotProvider } from "../../apps/server/src/ax-selenium-slot-provider.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const grid = process.env.RETIREMENT_GRID!;
const videoRoot = process.env.RETIREMENT_VIDEO_DIR!;
const evidence = process.env.RETIREMENT_RECEIPT_DIR!;
assert.match(grid, /^http:\/\/172(?:\.[0-9]+){3}:4444\/wd\/hub$/u);
assert.match(process.env.DATABASE_URL ?? "", /^postgresql:\/\/[^@]+@127\.0\.0\.1:[0-9]+\//u);
assert(videoRoot.startsWith(process.env.RUNNER_TEMP + "/") && evidence.startsWith(process.env.RUNNER_TEMP + "/"));
const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL! } } });
const tasks = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
const bindings = postgresAxBrowserSessions(db);
const driverRequests: AxBrowserRetirementTarget[] = [];
const videos: Array<{ terminal: string; closed: boolean; decoded: boolean }> = [];
const leaseByTask = new Map<string, Pick<AxBrowserRetirementTarget, "gridSessionId" | "displayId" | "requestId">>();

const attempts = new Map<string, PendingBrowserSession>();
const restartedDb = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL! } } });
const physicallyReleased = new Set<string>();
let firstReleaseAcknowledgementLost = false;
const provision = {
  slotId: "isolated-browser",
  slotEpoch: "disposable-grid",
  open(request: PendingBrowserSession, displayId: string) {
    return {
      nodeId: "standalone-grid", gridEndpoint: grid,
      async stopPreview() {}, async observeScreenshot() {},
      async release() {
        if (physicallyReleased.has(displayId)) return;
        physicallyReleased.add(displayId);
        if (request.requestId === "request-completed") {
          firstReleaseAcknowledgementLost = true;
          throw new Error("Synthetic provisioner release acknowledgement lost");
        }
      },
      async finalizeRecording(session: string) { await finalizedRecording(session, AbortSignal.timeout(40_000)); },
      async observeCreated(receipt: { gridSessionId: string; displayId: string }) {
        leaseByTask.set(request.taskId, { ...receipt, requestId: request.requestId });
      },
    };
  },
};
const broker = createAxSeleniumBroker(bindings, createAxSeleniumSlotProvider(bindings, provision));
const restarted = createAxSeleniumSlotProvider(postgresAxBrowserSessions(restartedDb), provision);
const replacement = createAxSeleniumSlotProvider(postgresAxBrowserSessions(restartedDb),
  { ...provision, slotEpoch: "unrelated-replacement" });

function driver(method: string, endpoint: string, body?: unknown, signal?: AbortSignal) {
  return fetch(grid + endpoint, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  });
}

async function seedTask(tag: string) {
  const task = await tasks.createTask({ trigger: "SLASH_FIX", agent: "codex", dedupeSuffix: tag,
    project: { id: 123, pathWithNamespace: "synthetic/browser-retirement" }, payload: { runnerRoute: "ax" } });
  const execution = { task: { atespace: "synthetic", name: `actor-${tag}` }, executionId: `agent-${tag}`,
    requestHash: "b".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" };
  const checkpoint = { backend: "ax", phase: "running", execution, revision: 2, processId: `process-${tag}`, offsets: { stdout: 0, stderr: 0 } };
  const input = { taskId: task.id, generation: task.generation ?? 0, runOwner: "fixture-owner", requestId: `request-${tag}`, execution };
  await db.$executeRaw`UPDATE "Task" SET status = 'RUNNING', "runOwner" = ${input.runOwner}, "runClaimUntil" = NOW() + INTERVAL '3 minutes',
    "runnerExecutionJson" = ${JSON.stringify(checkpoint)}::jsonb WHERE id = ${task.id}`;
  attempts.set(task.id, input);
  return { task, input };
}

function createSession(input: PendingBrowserSession) {
  return broker.forward(input, "POST", "/session", Buffer.from(JSON.stringify({
    capabilities: { alwaysMatch: {
      browserName: "chrome", "se:recordVideo": true,
      "goog:chromeOptions": { args: ["--no-sandbox", "--disable-dev-shm-usage"] },
    } },
  })));
}

async function openBrowser(tag: string) {
  const { task, input } = await seedTask(tag);
  const creation = await createSession(input);
  assert(creation.ok);
  const response = await creation.json() as { value: { sessionId: string } };
  const session = response.value.sessionId;
  assert.match(session, /^[a-f0-9]{32}$/u);
  const record = leaseByTask.get(task.id)!;
  const recovered = await restarted.restore(input, record.displayId);
  assert(recovered?.dispatchStartedAt && recovered.gridSessionId === session);
  assert.equal(recovered.lease.gridEndpoint, grid);
  assert.equal(await replacement.restore(input, record.displayId), undefined);
  assert.equal(await restarted.restore({ ...input, runOwner: "another-owner" }, record.displayId), undefined);
  assert((await broker.forward(input, "POST", `/session/${session}/url`,
    Buffer.from(JSON.stringify({ url: `data:text/html,<h1>AX Selenium retirement ${tag}</h1>` })))).ok);
  const recording = path.join(videoRoot, `${session}.mp4`);
  const deadline = Date.now() + 40_000;
  while (!await stat(recording).then(info => info.isFile() && info.size > 0, () => false)) {
    assert(Date.now() < deadline, "Recorder did not open the exact Grid recording");
    await delay(250);
  }
  return { task, session };
}

async function finalizedRecording(session: string, signal: AbortSignal): Promise<string> {
  const file = path.join(videoRoot, `${session}.mp4`);
  const wait = AbortSignal.any([signal, AbortSignal.timeout(40_000)]);
  while (!wait.aborted) {
    try {
      const probe = await promisify(execFile)("ffprobe", ["-v", "error", "-select_streams", "v:0",
        "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", file],
        { timeout: 4_000, signal: wait });
      if (Number(probe.stdout.trim()) > 0) return file;
    } catch {
      // Until the recorder writes the MP4 trailer, the exact file is not playable.
    }
    await delay(250, undefined, { signal: wait }).catch(() => undefined);
  }
  throw new Error("The exact Grid recording did not finish with video packets");
}

const retire = createAxBrowserRetirement(db, {
  async retire(target, signal) {
    const lease = leaseByTask.get(target.taskId);
    assert(lease && target.gridSessionId === lease.gridSessionId &&
      target.displayId === lease.displayId && target.requestId === lease.requestId);
    const request = attempts.get(target.taskId)!;
    const recovered = await restarted.restore(request, target.displayId);
    assert(recovered?.gridSessionId === target.gridSessionId);
    driverRequests.push(target);
    const response = await driver("DELETE", `/session/${target.gridSessionId}`, undefined, signal);
    if (!response.ok) {
      assert.equal(response.status, 404);
      assert.equal((await response.json() as { value: { error: string } }).value.error, "invalid session id");
    }
    const gone = await driver("GET", `/session/${target.gridSessionId}/url`, undefined, signal);
    assert.equal(gone.status, 404);
    const invalid = await gone.json() as { value: { error: string } };
    assert.equal(invalid.value.error, "invalid session id");
    const file = await finalizedRecording(target.gridSessionId, signal);
    const artifact = path.join(evidence, `session-${driverRequests.length}.mp4`);
    await copyFile(file, artifact);
    await promisify(execFile)("ffmpeg", ["-v", "error", "-xerror", "-i", artifact, "-map", "0:v:0", "-f", "null", "-"], { timeout: 20_000, signal });
    await recovered.lease.release();
    return target;
  },
});

try {
  const first = await openBrowser("completed");
  assert.deepEqual(await retire(), { closed: 0, retained: 0 });
  await tasks.updateTask(first.task.id, { status: "COMPLETED" });
  await assert.rejects(broker.retireTerminal(first.task.id, async () => true), /Synthetic provisioner release acknowledgement lost/u);
  const pendingDisplay = leaseByTask.get(first.task.id)!.displayId;
  assert(firstReleaseAcknowledgementLost && physicallyReleased.has(pendingDisplay));
  assert((await restarted.restore(attempts.get(first.task.id)!, pendingDisplay))?.gridSessionId === first.session);
  const contender = await seedTask("blocked-after-lost-ack");
  assert.equal((await createSession(contender.input)).status, 409);
  assert.deepEqual(await retire(), { closed: 1, retained: 0 });
  assert.equal(driverRequests[0]?.gridSessionId, first.session);
  videos.push({ terminal: "COMPLETED", closed: true, decoded: true });

  const firstRecord = leaseByTask.get(first.task.id)!;
  assert.equal(await restarted.restore(attempts.get(first.task.id)!, firstRecord.displayId), undefined);
  const second = await openBrowser("cancelled");
  assert.notEqual(leaseByTask.get(second.task.id)!.displayId, firstRecord.displayId);
  assert.notEqual(second.session, first.session);
  assert.deepEqual(await retire(), { closed: 0, retained: 0 });
  assert.equal((await driver("GET", `/session/${second.session}/url`)).status, 200);
  await tasks.updateTask(second.task.id, { status: "CANCELLED" });
  assert.deepEqual(await retire(), { closed: 1, retained: 0 });
  assert.deepEqual(driverRequests.map(request => request.gridSessionId), [first.session, second.session]);
  videos.push({ terminal: "CANCELLED", closed: true, decoded: true });
  await writeFile(path.join(evidence, "receipts.json"), JSON.stringify({
    syntheticTerminalTasks: true, exclusiveGrid: true, exactRetirements: videos, laterSessionPreserved: true, exactSlotRestoredOnFreshProvider: true, lostReleaseAcknowledgementRecovered: true,
  }) + "\n");
} finally {
  await Promise.all([db.$disconnect(), restartedDb.$disconnect()]);
}
