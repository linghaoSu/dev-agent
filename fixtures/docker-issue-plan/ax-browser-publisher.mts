import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import { loadConfig } from "../../apps/server/src/config.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { axControlClientOptions, axGuestClientOptions } from "../../apps/server/src/runtime/ax/client-options.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { axBrowserPublisherFramePath as framePath, createBoundAxBrowserPreviewFrames, ensureAxBrowserPublisher,
  retireAxBrowserPublisher, startAxBrowserPublisher } from "../../apps/server/src/runtime/ax/browser-publisher.ts";
import type { TaskQueueAdapter } from "../../apps/server/src/task-queue.ts";
import type { AgentRunner } from "../../packages/runner/src/agent-runner.ts";
import { AxClient, type AxTaskRef } from "../../packages/runner/src/ax/client.ts";
import { isAxReadFileNotFoundError } from "../../packages/runner/src/ax/execution.ts";
import { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const config = loadConfig({ ...process.env, TASK_CONTROL_ENABLED: "false", RUNNER_BACKEND: "ax",
  GITLAB_OAUTH_CLIENT_ID: "preview-fixture", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-preview-fixture",
  PUBLIC_BASE_URL: "https://preview-fixture.example",
});
assert(config.ax);
const { atespace, image } = config.ax;
const client = new AxClient(axControlClientOptions(config.ax));
const guest = new AxGuestClient(axGuestClientOptions(config.ax));
const suffix = randomUUID();
const agent = { atespace, name: "preview-agent-" + suffix };
const inventedAgentBytes = Buffer.from("synthetic agent workspace marker");

async function start(ref: AxTaskRef) {
  await client.ensureTask({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
    spec: { image, command: ["sleep", "infinity"], debug: true } });
  await client.resumeTask(ref);
  const task = await client.waitForReady(ref, { timeoutMs: 75_000 });
  assert(task.status?.actor);
  return task.status.actor;
}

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
userAuth.authenticate = async request => request.headers.cookie === cookie
  ? { id: 42, username: "preview-viewer", scopes: ["read_api"], accessToken: "synthetic-only",
    accessTokenExpiresAt: new Date(Date.now() + 300_000).toISOString() } : undefined;
userAuth.hasProjectAccess = async () => false;

const app = await createEnforceServerApp({ config, store, userAuth, runner: {} as AgentRunner, queue: {} as TaskQueueAdapter,
  axPlaywrightPreview: createBoundAxBrowserPreviewFrames(store, client, guest),
  playwrightPreviewFrames: {
    async latestFrame() { throw new Error("The Docker reader received a preview request for an AX task"); },
  },
});
try {
  const frameUrl = `/api/tasks/${task.id}/playwright-preview.jpg`;
  assert.equal((await app.inject({ url: frameUrl, headers: { cookie } })).statusCode, 404);
  const agentActor = await start(agent);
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
    origins: [new URL(url).origin], proxyUrl: "http://127.0.0.1:" + port, chromiumSandbox: false, recordVideo: false,
  } });
  const { env } = started;
  const bridgePath = "/workspace/ax-browser-command-bridge.mjs";
  const bridgeSource = await readFile(new URL("./ax-browser-command-bridge.mjs", import.meta.url));
  await guest.writeFile(agent, bridgePath, bridgeSource);
  await guest.writeFile(publisher, bridgePath, bridgeSource);
  const agentEnv = { CI_AGENT_PLAYWRIGHT_TASK: "synthetic-ax-preview-agent",
    CI_AGENT_PLAYWRIGHT_TOKEN: randomBytes(32).toString("hex") };
  assert.notEqual(agentEnv.CI_AGENT_PLAYWRIGHT_TOKEN, env.CI_AGENT_PLAYWRIGHT_TOKEN);
  const relay = await guest.startProcess(agent, {
    command: ["/usr/local/bin/node", bridgePath, "agent"], cwd: "/workspace", env: agentEnv, stdin: true, timeoutMs: 120_000,
  });
  const relayReady = Promise.withResolvers<string>();
  let pending = Buffer.alloc(0);
  let readyLine = true;
  const relayExit = guest.followProcess(agent, relay.processId, {
    timeoutMs: 120_000,
    async onOutput(source, bytes) {
      if (source !== "stdout") return;
      pending = Buffer.concat([pending, bytes]);
      let newline: number;
      while ((newline = pending.indexOf(10)) !== -1) {
        const line = pending.subarray(0, newline).toString("utf8");
        pending = pending.subarray(newline + 1);
        if (Buffer.byteLength(line) > 40_960) throw new Error("Browser command relay exceeded the fixture frame limit");
        if (readyLine) {
          readyLine = false;
          relayReady.resolve(JSON.parse(line).socketPath);
          continue;
        }
        const owner = await store.getTask(task.id);
        if (owner?.status !== "RUNNING" || owner.runOwner !== suffix || owner.generation !== 3) {
          throw new Error("Browser command lost its owning run");
        }
        const command = await guest.startProcess(publisher, {
          command: ["/usr/local/bin/node", bridgePath, "publisher"],
          cwd: "/workspace", env, stdin: true, timeoutMs: 80_000,
        });
        await guest.writeProcessInput(publisher, command.processId, line, { close: true });
        const output: Buffer[] = [];
        const result = await guest.followProcess(publisher, command.processId, {
          timeoutMs: 80_000, onOutput(stream, data) {
            if (stream === "stdout") output.push(data);
          },
        });
        assert.equal(result.process.exitCode, 0);
        const response = JSON.parse(Buffer.concat(output).toString("utf8"));
        await guest.writeProcessInput(agent, relay.processId, JSON.stringify(response) + "\n");
      }
      if (pending.length > 40_960) throw new Error("Browser command relay exceeded the fixture frame limit");
    },
  });
  void relayExit.catch(relayReady.reject);
  const socketPath = await Promise.race([
    relayReady.promise,
    delay(30_000, undefined, { ref: false }).then(() => { throw new Error("The agent browser command relay did not start"); }),
  ]);
  const command = await guest.startProcess(agent, { command: ["/usr/local/bin/ci-agent-playwright", "open", url],
    cwd: "/workspace", env: { ...agentEnv, CI_AGENT_PLAYWRIGHT_SOCKET: socketPath }, timeoutMs: 90_000 });
  assert.equal((await guest.followProcess(agent, command.processId, { timeoutMs: 90_000 })).process.exitCode, 0);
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
  await guest.writeProcessInput(agent, relay.processId, "", { close: true });
  assert.equal((await relayExit).process.exitCode, 0);
  await started.close();
  assert.equal((await app.inject({ url: frameUrl, headers: { cookie } })).statusCode, 204);
  await store.updateTask(task.id, { runOwner: randomUUID() });
  assert.equal((await app.inject({ url: frameUrl, headers: { cookie } })).statusCode, 404);
  await store.updateTask(task.id, { status: "COMPLETED" });
  await retireAxBrowserPublisher(reopened(), client, task.id);
  assert.equal(await client.getTask(publisher), undefined);
  assert.equal((await client.getTask(agent))?.status?.actor, agentActor);
  assert.equal((await app.inject({ url: frameUrl, headers: { cookie } })).statusCode, 404);
  console.log("AX publisher fixture verified persisted ownership, agent commands, independent frames, and isolated teardown");
} finally {
  try {
    if ((await store.getTask(task.id))?.status === "RUNNING") await store.updateTask(task.id, { status: "FAILED" });
    await Promise.all([retireAxBrowserPublisher(store, client, task.id), retire(agent), app.close()]);
  } finally {
    client.close();
    guest.close();
    await db.$disconnect();
  }
}
