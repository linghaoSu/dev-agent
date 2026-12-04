import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { createAxBrowserRetirement, type AxBrowserRetirementTarget } from "../../apps/server/src/ax-browser-retirement.ts";
import { postgresAxBrowserSessions } from "../../apps/server/src/ax-browser-session-binding.ts";
import { cleanupTerminalBrowserResources } from "../../apps/server/src/browser-cleanup.ts";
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

function driver(method: string, endpoint: string, body?: unknown, signal?: AbortSignal) {
  return fetch(grid + endpoint, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  });
}

async function createGridSession(): Promise<string> {
  const creation = await driver("POST", "/session", { capabilities: { alwaysMatch: {
    browserName: "chrome", "se:recordVideo": true,
    "goog:chromeOptions": { args: ["--no-sandbox", "--disable-dev-shm-usage"] },
  } } });
  assert(creation.ok);
  const response = await creation.json() as { value: { sessionId: string } };
  const session = response.value.sessionId;
  assert.match(session, /^[a-f0-9]{32}$/u);
  return session;
}

async function waitForRecorderStart(session: string): Promise<void> {
  const file = path.join(videoRoot, `${session}.mp4`);
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    if (await stat(file).then(info => info.isFile() && info.size > 0, () => false)) return;
    await delay(250);
  }
  throw new Error("Recorder did not open the exact Grid recording");
}

async function openBrowser(tag: string) {
  const task = await tasks.createTask({ trigger: "SLASH_FIX", agent: "codex", dedupeSuffix: tag,
    project: { id: 123, pathWithNamespace: "synthetic/browser-retirement" }, payload: { runnerRoute: "ax" } });
  const execution = { task: { atespace: "synthetic", name: `actor-${tag}` }, executionId: `agent-${tag}`,
    requestHash: "b".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" };
  const checkpoint = { backend: "ax", phase: "running", execution, revision: 2, processId: `process-${tag}`, offsets: { stdout: 0, stderr: 0 } };
  const input = { taskId: task.id, generation: task.generation ?? 0, runOwner: "fixture-owner", requestId: `request-${tag}`, execution };
  await db.$executeRaw`UPDATE "Task" SET status = 'RUNNING', "runOwner" = ${input.runOwner}, "runClaimUntil" = NOW() + INTERVAL '3 minutes',
    "runnerExecutionJson" = ${JSON.stringify(checkpoint)}::jsonb WHERE id = ${task.id}`;
  assert(await bindings.reserve(input));
  const session = await createGridSession();
  const displayId = `display-${tag}`;
  assert(await bindings.confirm(input, { gridSessionId: session, displayId }));
  leaseByTask.set(task.id, { gridSessionId: session, displayId, requestId: input.requestId });
  assert((await driver("POST", `/session/${session}/url`, { url: `data:text/html,<h1>AX Selenium retirement ${tag}</h1>` })).ok);
  await waitForRecorderStart(session);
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
    driverRequests.push(target);
    const response = await driver("DELETE", `/session/${target.gridSessionId}`, undefined, signal);
    assert(response.ok, "Grid did not acknowledge this exact session DELETE");
    const gone = await driver("GET", `/session/${target.gridSessionId}/url`, undefined, signal);
    assert.equal(gone.status, 404);
    const invalid = await gone.json() as { value: { error: string } };
    assert.equal(invalid.value.error, "invalid session id");
    const file = await finalizedRecording(target.gridSessionId, signal);
    const artifact = path.join(evidence, `session-${driverRequests.length}.mp4`);
    await copyFile(file, artifact);
    await promisify(execFile)("ffmpeg", ["-v", "error", "-xerror", "-i", artifact, "-map", "0:v:0", "-f", "null", "-"], { timeout: 20_000, signal });
    return target;
  },
});

try {
  const first = await openBrowser("completed");
  assert.deepEqual(await retire(), { closed: 0, retained: 0 });
  await tasks.updateTask(first.task.id, { status: "COMPLETED" });
  assert.deepEqual(await retire(), { closed: 1, retained: 0 });
  assert.equal(driverRequests[0]?.gridSessionId, first.session);
  videos.push({ terminal: "COMPLETED", closed: true, decoded: true });

  const second = await openBrowser("cancelled");
  assert.notEqual(second.session, first.session);
  assert.deepEqual(await retire(), { closed: 0, retained: 0 });
  assert.equal((await driver("GET", `/session/${second.session}/url`)).status, 200);
  await tasks.updateTask(second.task.id, { status: "CANCELLED" });
  assert.deepEqual(await retire(), { closed: 1, retained: 0 });
  assert.deepEqual(driverRequests.map(request => request.gridSessionId), [first.session, second.session]);
  videos.push({ terminal: "CANCELLED", closed: true, decoded: true });
  // The ordinary terminal cleanup uses its normal task-owned session marker
  // and must recognize finalization itself. No fixture ffprobe runs first.
  const ordinary = await createGridSession();
  const ordinaryTaskId = "ordinary-docker-task";
  const ordinaryBrowserRoot = path.join(process.env.RUNNER_TEMP!, "ordinary-browser-cleanup");
  const directory = path.join(ordinaryBrowserRoot, ordinaryTaskId, "sessions", "selenium");
  await mkdir(directory, { recursive: true });
  const marker = path.join(directory, "session.json");
  await writeFile(marker, JSON.stringify({ sessionName: "selenium", seleniumSessionId: ordinary, recording: true }));
  assert((await driver("POST", `/session/${ordinary}/url`, { url: "data:text/html,<h1>Production recorder cleanup</h1>" })).ok);
  await waitForRecorderStart(ordinary);
  await cleanupTerminalBrowserResources({ id: ordinaryTaskId }, {
    browserArtifactRoot: ordinaryBrowserRoot,
    seleniumRemoteUrl: grid,
    seleniumVideoDir: videoRoot,
  });
  assert.equal((await driver("GET", `/session/${ordinary}/url`)).status, 404);
  assert.equal(await readFile(marker, "utf8"), "");
  await assert.rejects(stat(path.join(videoRoot, `${ordinary}.mp4`)), { code: "ENOENT" });
  const ordinaryPlayback = path.join(directory, "videos", "session.mp4");
  await promisify(execFile)("ffmpeg", ["-v", "error", "-xerror", "-i", ordinaryPlayback, "-map", "0:v:0", "-f", "null", "-"], { timeout: 20_000 });
  await copyFile(ordinaryPlayback, path.join(evidence, "ordinary-session.mp4"));
  await writeFile(path.join(evidence, "receipts.json"), JSON.stringify({
    syntheticTerminalTasks: true, exclusiveGrid: true, exactRetirements: videos, laterSessionPreserved: true, ordinaryTerminalCleanupDecoded: true,
  }) + "\n");
} finally {
  await db.$disconnect();
}
