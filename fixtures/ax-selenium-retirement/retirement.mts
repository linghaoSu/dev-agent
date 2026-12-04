import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { copyFile, mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { createAxBrowserRetirement, type AxBrowserRetirementTarget } from "../../apps/server/src/ax-browser-retirement.ts";
import { createAxSeleniumBroker } from "../../apps/server/src/ax-selenium-broker.ts";
import { postgresAxBrowserSessions } from "../../apps/server/src/ax-browser-session-binding.ts";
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
  const creation = await driver("POST", "/session", { capabilities: { alwaysMatch: {
    browserName: "chrome", "se:recordVideo": true,
    "goog:chromeOptions": { args: ["--no-sandbox", "--disable-dev-shm-usage"] },
  } } });
  assert(creation.ok);
  const response = await creation.json() as { value: { sessionId: string } };
  const session = response.value.sessionId;
  assert.match(session, /^[a-f0-9]{32}$/u);
  const displayId = `display-${tag}`;
  assert(await bindings.confirm(input, { gridSessionId: session, displayId }));
  leaseByTask.set(task.id, { gridSessionId: session, displayId, requestId: input.requestId });
  assert((await driver("POST", `/session/${session}/url`, { url: `data:text/html,<h1>AX Selenium retirement ${tag}</h1>` })).ok);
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

async function verifyOrdinaryEnd(): Promise<void> {
  const task = await tasks.createTask({ trigger: "SLASH_FIX", agent: "codex", dedupeSuffix: "ordinary-reopen",
    project: { id: 123, pathWithNamespace: "synthetic/browser-retirement" }, payload: { runnerRoute: "ax" } });
  const execution = { task: { atespace: "synthetic", name: "ordinary-actor" }, executionId: "ordinary-agent",
    requestHash: "c".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" };
  const attempt = { taskId: task.id, generation: task.generation ?? 0, runOwner: "ordinary-owner", execution };
  await db.$executeRaw`UPDATE "Task" SET status = 'RUNNING', "runOwner" = ${attempt.runOwner},
    "runClaimUntil" = NOW() + INTERVAL '4 minutes', "runnerExecutionJson" = ${JSON.stringify({
      backend: "ax", phase: "running", execution, revision: 2, processId: "ordinary-process", offsets: { stdout: 0, stderr: 0 },
    })}::jsonb WHERE id = ${task.id}`;

  let mode: "real" | "ambiguous" = "real";
  let uncertainRequests = 0;
  const unknown = createServer((_request, response) => {
    uncertainRequests++;
    response.writeHead(503, { "Content-Type": "application/json" }).end('{"value":{"error":"unknown error"}}');
  });
  unknown.listen(0, "127.0.0.1");
  await once(unknown, "listening");
  let issued = 0;
  let occupied = false;
  let current = { ...attempt, requestId: "browser-0" };
  const released: string[] = [];
  const broker = createAxSeleniumBroker(bindings, {
    async acquire() {
      if (occupied) return undefined;
      occupied = true;
      const displayId = `ordinary-display-${issued}`;
      let recorded: string | undefined;
      return {
        nodeId: "standalone-grid", displayId,
        gridEndpoint: mode === "real" ? grid : `http://127.0.0.1:${(unknown.address() as AddressInfo).port}/wd/hub`,
        async stopPreview() {}, async observeCreated() {}, async observeScreenshot() {},
        async finalizeRecording(sessionId) {
          const source = await finalizedRecording(sessionId, AbortSignal.timeout(42_000));
          const file = path.join(evidence, `ordinary-${displayId}.mp4`);
          await copyFile(source, file);
          await promisify(execFile)("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-map", "0:v:0", "-f", "null", "-"], { timeout: 20_000 });
          recorded = sessionId;
        },
        async release() {
          assert(recorded);
          released.push(recorded);
          occupied = false;
        },
      };
    },
  });
  const server = createServer(async (request, response) => {
    try {
      const method = request.method!;
      const endpoint = request.url!.replace(/^\/wd\/hub/u, "");
      if (method === "POST" && endpoint === "/session") current = { ...attempt, requestId: `browser-${++issued}` };
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? Uint8Array.from(Buffer.concat(chunks)) : undefined;
      const result = await broker.forward(current, method, endpoint, body);
      response.writeHead(result.status, { "Content-Type": "application/json" }).end(await result.text());
    } catch {
      response.writeHead(502).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const remote = `http://127.0.0.1:${(server.address() as AddressInfo).port}/wd/hub`;
  const artifacts = path.join(process.env.RUNNER_TEMP!, "ordinary-ax-cli");
  await mkdir(artifacts, { recursive: true });
  const env = {
    ...process.env, SELENIUM_REMOTE_URL: remote, BROWSER_TASK_ARTIFACT_DIR: artifacts,
    BROWSER_SESSION_ID: "ordinary-reopen", BROWSER_RECORDING_ENABLED: "1", SELENIUM_VIDEO_DIR: "",
  };
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, ["docker/ci-agent-selenium.mjs", ...args],
    { env, timeout: 40_000 });

  try {
    for (let index = 0; index < 2; index++) {
      const { stdout } = await cli("start", "data:text/html,<h1>Ordinary Selenium reopen</h1>");
      const { seleniumSessionId } = JSON.parse(stdout) as { seleniumSessionId: string };
      assert.match(seleniumSessionId, /^[a-f0-9]{32}$/u);
      assert(!released.includes(seleniumSessionId));
      const recorder = path.join(videoRoot, `${seleniumSessionId}.mp4`);
      const startDeadline = Date.now() + 40_000;
      while (!await stat(recorder).then(info => info.isFile() && info.size > 0, () => false)) {
        assert(Date.now() < startDeadline, "Recorder did not start for the exact CLI session");
        await delay(250);
      }
      await cli("end");
      const releaseDeadline = Date.now() + 65_000;
      while (!released.includes(seleniumSessionId)) {
        assert(Date.now() < releaseDeadline, "Explicit CLI end did not finalize its recording and lease");
        await delay(250);
      }
      assert.equal((await driver("GET", `/session/${seleniumSessionId}/url`)).status, 404);
      const running = await tasks.getTask(task.id);
      assert(running?.status === "RUNNING" && running.generation === task.generation &&
        running.runnerExecution?.execution.executionId === execution.executionId);
    }
    assert.equal(released.length, 2);
    mode = "ambiguous";
    const create = () => fetch(remote + "/session", { method: "POST", body: "{}" });
    assert.equal((await create()).status, 503);
    const request = current.requestId;
    assert.equal((await create()).status, 503);
    assert.equal(uncertainRequests, 1);
    const pending = await db.axBrowserSessionBinding.findFirst({ where: { taskId: task.id, requestId: request } });
    assert(pending && pending.gridSessionId === null && pending.closedAt === null && occupied);
  } finally {
    await Promise.all([server, unknown].map(socket => new Promise<void>(resolve => socket.close(() => resolve()))));
  }
}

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
  await verifyOrdinaryEnd();
  await writeFile(path.join(evidence, "receipts.json"), JSON.stringify({
    syntheticTerminalTasks: true, exclusiveGrid: true, exactRetirements: videos, laterSessionPreserved: true, ordinaryEndReopened: true, ambiguousCreateRetained: true,
  }) + "\n");
} finally {
  await db.$disconnect();
}
