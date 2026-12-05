import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { ensureTaskAxSandbox } from "../../apps/server/src/runtime/ax/task/sandbox.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { axControlClientOptions, axGuestClientOptions } from "../../apps/server/src/runtime/ax/client-options.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { startAxBrowserCommandRelay } from "../../apps/server/src/runtime/ax/browser-command-relay.ts";
import { recoverWorkerAxBrowser, resumeWorkerAxBrowser } from "../../apps/server/src/runtime/ax/worker-browser.ts";
import { axBrowserPublisherFramePath as framePath, createBoundAxBrowserPreviewFrames, ensureAxBrowserPublisher,
  recordAxBrowserRelay, retireAxBrowserPublisher, startAxBrowserPublisher } from "../../apps/server/src/runtime/ax/browser-publisher.ts";
import type { TaskQueueAdapter } from "../../apps/server/src/task-queue.ts";
import type { AgentRunner } from "../../packages/runner/src/agent-runner.ts";
import { AxClient, type AxTaskRef } from "../../packages/runner/src/ax/client.ts";
import { isAxReadFileNotFoundError } from "../../packages/runner/src/ax/execution.ts";
import { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const artifactRoot = await mkdtemp(join(tmpdir(), "ax-publisher-artifacts-"));
const config = loadConfig({ ...process.env, TASK_CONTROL_ENABLED: "false", RUNNER_BACKEND: "ax", RUNNER_AX_PROJECTS: "",
  GITLAB_OAUTH_CLIENT_ID: "preview-fixture", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-preview-fixture",
  PUBLIC_BASE_URL: "https://preview-fixture.example", BROWSER_ARTIFACT_ROOT: artifactRoot,
});
assert(config.ax);
const { atespace, image } = config.ax;
const client = new AxClient(axControlClientOptions(config.ax));
const guest = new AxGuestClient(axGuestClientOptions(config.ax));
const suffix = randomUUID();
let cleanupAgent: AxTaskRef | undefined;
const inventedAgentBytes = Buffer.from("synthetic agent workspace marker");

async function frameFrom(ref: AxTaskRef, signal: AbortSignal): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of guest.readFile(ref, framePath, signal)) chunks.push(chunk);
  } catch (error) {
    if (isAxReadFileNotFoundError(error)) return;
    throw error;
  }
  return Buffer.concat(chunks);
}

async function retire(ref: AxTaskRef) {
  await client.deleteTask(ref);
  const signal = AbortSignal.timeout(30_000);
  while (await client.getTask(ref, signal)) await delay(250, undefined, { signal });
}

assert(config.databaseUrl);
const { PrismaClient } = await import("../../apps/server/node_modules/@prisma/client/index.js");
const db = new PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
const reopened = () => new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
const store = reopened();
const task = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", project: { id: 123, pathWithNamespace: "synthetic/project" },
  mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, agent: "codex", payload: { runnerRoute: "ax" } });
const lease = { taskId: task.id, generation: 3, runOwner: suffix };
await store.updateTask(task.id, { status: "RUNNING", generation: 3, runOwner: suffix, runClaimUntil: new Date(Date.now() + 300_000).toISOString() });
const userAuth = new GitLabUserAuth(config, store);
const cookie = "ci_agent_session=publisher-fixture";
const memberCookie = "ci_agent_session=publisher-member";
userAuth.authenticate = async request => {
  const id = request.headers.cookie === cookie ? 42 : request.headers.cookie === memberCookie ? 43 : undefined;
  if (id === undefined) return;
  return { id, username: "fixture-user-" + id, scopes: ["read_api"], accessToken: "synthetic-only",
    accessTokenExpiresAt: new Date(Date.now() + 300_000).toISOString() };
};
userAuth.hasProjectAccess = async user => user.id === 43;

const app = await createEnforceServerApp({ config, store, userAuth, runner: {} as AgentRunner, queue: {} as TaskQueueAdapter,
  axPlaywrightPreview: createBoundAxBrowserPreviewFrames(store, client, guest),
  playwrightPreviewFrames: {
    async latestFrame() { throw new Error("The Docker reader received a preview request for an AX task"); },
  },
});
try {
  const frameUrl = `/api/tasks/${task.id}/playwright-preview.jpg`;
  assert.equal((await app.inject({ url: frameUrl, headers: { cookie } })).statusCode, 404);
  const agent = cleanupAgent = await ensureTaskAxSandbox({
    store, client, taskId: task.id, runOwner: lease.runOwner, atespace, image, timeoutMs: 75_000,
  });
  const agentActor = (await client.getTask(agent))?.status?.actor;
  assert(agentActor);
  const publisherInput = { client, lease, atespace, image, timeoutMs: 75_000 };
  const publisher = await ensureAxBrowserPublisher({ ...publisherInput, store });
  assert.notEqual(agentActor, publisher.name);
  assert.deepEqual(await ensureAxBrowserPublisher({ ...publisherInput, store: reopened() }), publisher);
  await guest.writeFile(agent, framePath, inventedAgentBytes);
  assert.equal((await app.inject({ url: frameUrl, headers: { cookie } })).statusCode, 404);
  const proxyScript = "/workspace/ax-browser-fixture-proxy.mjs";
  await guest.writeFile(publisher, proxyScript, await readFile(new URL("./ax-browser-fixture-proxy.mjs", import.meta.url)));
  const proxy = await guest.startProcess(publisher, {
    command: ["/usr/local/bin/node", proxyScript], cwd: "/workspace", timeoutMs: 120_000,
  });
  const proxyReady = new AbortController();
  const proxyReadyMarker = Symbol("proxy ready");
  let proxyOutput = "";
  await guest.followProcess(publisher, proxy.processId, {
    timeoutMs: 30_000, signal: proxyReady.signal,
    onOutput(stream, bytes) {
      if (stream !== "stdout") return;
      proxyOutput += bytes.toString("utf8");
      if (proxyOutput.includes("\n")) proxyReady.abort(proxyReadyMarker);
    },
  }).then(() => { throw new Error("The proxy exited before readiness"); }, error => {
    if (error !== proxyReadyMarker) throw error;
  });
  const port = Number(proxyOutput.trim());
  assert(Number.isInteger(port) && port > 0 && port <= 65_535);
  const url = "http://browser-publisher-fixture.invalid/";
  const started = await startAxBrowserPublisher({ store, guest, ref: publisher, lease, timeoutMs: 120_000, policy: {
    origins: [new URL(url).origin], proxyUrl: "http://127.0.0.1:" + port, chromiumSandbox: false, recordVideo: true,
  } });
  let dropBrowserReply = false;
  const replyDropped = Promise.withResolvers<void>();
  const relayGuest = {
    startProcess: guest.startProcess.bind(guest), followProcess: guest.followProcess.bind(guest),
    stopProcess: guest.stopProcess.bind(guest),
    async writeProcessInput(ref: AxTaskRef, id: string, value: Buffer | string, options?: Parameters<AxGuestClient["writeProcessInput"]>[3]) {
      if (dropBrowserReply && ref.name === agent.name && typeof value === "string" && value) {
        assert.equal(JSON.parse(value).reply.ok, true);
        replyDropped.resolve();
        throw new Error("Synthetic Worker interruption after the publisher's reply");
      }
      return guest.writeProcessInput(ref, id, value, options);
    },
  };
  const relayInput = { store, guest: relayGuest, lease, agent, publisher, publisherEnv: started.env, timeoutMs: 120_000 };
  await assert.rejects(startAxBrowserCommandRelay({ ...relayInput, agent: publisher }), /does not match its agent sandbox/);
  const relay = await startAxBrowserCommandRelay(relayInput);
  await recordAxBrowserRelay(store, lease, relay.processId);
  assert.notEqual(relay.env.CI_AGENT_PLAYWRIGHT_TOKEN, started.env.CI_AGENT_PLAYWRIGHT_TOKEN);
  const command = await guest.startProcess(agent, { command: ["/usr/local/bin/ci-agent-playwright", "open", url],
    cwd: "/workspace", env: relay.env, timeoutMs: 90_000 });
  let openError = "";
  const { process: openProcess } = await guest.followProcess(agent, command.processId, {
    timeoutMs: 90_000,
    onOutput(stream, bytes) {
      if (stream === "stderr") openError = (openError + bytes.toString("utf8")).slice(-2_048);
    },
  });
  assert.equal(openProcess.exitCode, 0, `Synthetic AX browser open failed: ${openError.trim()}`);
  assert.deepEqual(await frameFrom(agent, AbortSignal.timeout(5_000)), inventedAgentBytes);

  assert.equal((await app.inject({ url: frameUrl })).statusCode, 401);
  const deadline = AbortSignal.timeout(25_000);
  let frame = await app.inject({ url: frameUrl, headers: { cookie } });
  while (frame.statusCode === 204) {
    await delay(100, undefined, { signal: deadline });
    frame = await app.inject({ url: frameUrl, headers: { cookie } });
  }
  assert.equal(frame.statusCode, 200);
  assert.equal(frame.headers["content-type"], "image/jpeg");
  assert.equal(frame.rawPayload.subarray(0, 2).toString("hex"), "ffd8");
  assert.notDeepEqual(frame.rawPayload, inventedAgentBytes);
  assert.equal((await app.inject({ url: `/api/tasks/${task.id}`, headers: { cookie } })).statusCode, 404);
  dropBrowserReply = true;
  const click = await guest.startProcess(agent, { command: ["/usr/local/bin/ci-agent-playwright", "click", "button"],
    cwd: "/workspace", env: relay.env, timeoutMs: 90_000 });
  await Promise.race([replyDropped.promise, delay(30_000, undefined, { ref: false }).then(() => {
    throw new Error("The publisher did not return the interrupted browser command");
  })]);
  relay.detach();
  const completionOwner = randomUUID();
  await store.updateTask(task.id, { runOwner: completionOwner });
  assert.equal((await app.inject({ url: frameUrl, headers: { cookie } })).statusCode, 404);
  const recovery = { store: reopened(), ax: { guest, db, timeoutMs: 120_000 }, config, taskId: task.id, runOwner: completionOwner, agent };
  await recoverWorkerAxBrowser({ ...recovery, runOwner: lease.runOwner });
  assert.equal((await app.inject({ url: `/api/tasks/${task.id}`, headers: { cookie: memberCookie } }))
    .json().browserArtifacts.available, false);
  const resumed = await resumeWorkerAxBrowser(recovery);
  assert(resumed);
  assert.equal((await guest.followProcess(agent, click.processId, { timeoutMs: 35_000 })).process.exitCode, 0);
  const count = await guest.startProcess(agent, { command: ["/usr/local/bin/ci-agent-playwright", "text", "#count"],
    cwd: "/workspace", env: relay.env, timeoutMs: 35_000 });
  const countOutput: Buffer[] = [];
  assert.equal((await guest.followProcess(agent, count.processId, { timeoutMs: 35_000, onOutput(stream, data) {
    if (stream === "stdout") countOutput.push(data);
  } })).process.exitCode, 0);
  assert.equal(Buffer.concat(countOutput).toString("utf8").trim(), "1");
  assert.equal((await app.inject({ url: frameUrl, headers: { cookie } })).statusCode, 200);
  await started.close();
  assert.notEqual((await guest.getProcess(agent, relay.processId)).state, "PROCESS_STATE_EXITED");
  await recoverWorkerAxBrowser(recovery);
  assert.equal((await guest.getProcess(agent, relay.processId)).state, "PROCESS_STATE_EXITED");
  await recoverWorkerAxBrowser(recovery);
  const memberHeaders = { cookie: memberCookie };
  const taskUrl = `/api/tasks/${task.id}`;
  const artifactDetail = await app.inject({ url: taskUrl, headers: memberHeaders });
  assert.equal(artifactDetail.statusCode, 200);
  const open = artifactDetail.json().browserArtifacts.operations.find((operation: { action?: string }) => operation.action === "open");
  assert(open?.screenshotUrl && open?.videoUrl);
  assert.equal((await app.inject({ url: open.videoUrl, headers: { cookie } })).statusCode, 404);
  const screenshot = await app.inject({ url: open.screenshotUrl, headers: memberHeaders });
  assert.equal(screenshot.statusCode, 200);
  assert.equal(screenshot.rawPayload.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const range = await app.inject({ url: open.videoUrl, headers: { ...memberHeaders, range: "bytes=0-3" } });
  assert.equal(range.statusCode, 206);
  assert.equal(range.rawPayload.toString("hex"), "1a45dfa3");
  assert.equal((await app.inject({ url: frameUrl, headers: { cookie } })).statusCode, 204);
  await store.updateTask(task.id, { status: "COMPLETED" });
  await retireAxBrowserPublisher(reopened(), client, task.id);
  assert.equal(await client.getTask(publisher), undefined);
  assert.equal((await client.getTask(agent))?.status?.actor, agentActor);
  assert.equal((await app.inject({ url: open.videoUrl, headers: memberHeaders })).statusCode, 200);
  assert.equal((await app.inject({ url: frameUrl, headers: { cookie } })).statusCode, 404);
  console.log("AX publisher fixture verified persisted ownership, agent commands, independent frames, and isolated teardown");
} finally {
  try {
    if ((await store.getTask(task.id))?.status === "RUNNING") await store.updateTask(task.id, { status: "FAILED" });
    await Promise.all([retireAxBrowserPublisher(store, client, task.id), cleanupAgent && retire(cleanupAgent), app.close()]);
  } finally {
    client.close();
    guest.close();
    await db.$disconnect();
    await rm(artifactRoot, { recursive: true, force: true });
  }
}
