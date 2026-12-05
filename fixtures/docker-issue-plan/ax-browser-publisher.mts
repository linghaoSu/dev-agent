import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import { loadConfig } from "../../apps/server/src/config.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { axControlClientOptions, axGuestClientOptions } from "../../apps/server/src/runtime/ax/client-options.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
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
const publisher = { atespace, name: "preview-browser-" + suffix };
const framePath = "/workspace/frame.jpg";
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

const store = new InMemoryStore();
const task = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", project: { id: 123, pathWithNamespace: "synthetic/project" },
  mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, agent: "codex", payload: {} });
await store.updateTask(task.id, { status: "RUNNING", generation: 3, runOwner: suffix, runClaimUntil: new Date(Date.now() + 300_000).toISOString() });
const userAuth = new GitLabUserAuth(config, store);
const cookie = "ci_agent_session=publisher-fixture";
userAuth.authenticate = async request => request.headers.cookie === cookie
  ? { id: 42, username: "preview-viewer", scopes: ["read_api"], accessToken: "synthetic-only",
    accessTokenExpiresAt: new Date(Date.now() + 300_000).toISOString() } : undefined;
userAuth.hasProjectAccess = async () => false;

const app = await createEnforceServerApp({ config, store, userAuth, runner: {} as AgentRunner, queue: {} as TaskQueueAdapter,
  playwrightPreviewFrames: {
    async latestFrame(lease, signal) {
      if (lease.taskId !== task.id || lease.generation !== 3 || lease.runOwner !== suffix) return;
      const jpeg = await frameFrom(publisher, signal);
      if (jpeg) return { ...lease, jpeg };
    },
  },
});
try {
  const agentActor = await start(agent);
  const browserActor = await start(publisher);
  assert.notEqual(agentActor, browserActor);
  await guest.writeFile(agent, framePath, inventedAgentBytes);
  const script = "/workspace/ax-browser-publisher.mjs";
  await guest.writeFile(publisher, script, await readFile(new URL("./ax-browser-publisher.mjs", import.meta.url)));
  const process = await guest.startProcess(publisher, { command: ["/usr/local/bin/node", script], cwd: "/workspace", stdin: true, timeoutMs: 120_000 });
  let stdout = "";
  const ready = new AbortController();
  const readyMarker = Symbol("publisher ready");
  const observed = await guest.followProcess(publisher, process.processId, {
    timeoutMs: 45_000, signal: ready.signal, onOutput(source, bytes) {
      if (source !== "stdout") return;
      stdout += bytes.toString("utf8");
      if (stdout.includes("\n")) ready.abort(readyMarker);
    },
  }).then(() => false, error => {
    if (error !== readyMarker) throw error;
    return true;
  });
  assert(observed, "The browser publisher exited before handing out the command endpoint");
  const { url, env } = JSON.parse(stdout.split("\n", 1)[0]!);
  const command = await guest.startProcess(publisher, { command: ["/usr/local/bin/ci-agent-playwright", "open", url],
    cwd: "/workspace", env, timeoutMs: 40_000 });
  assert.equal((await guest.followProcess(publisher, command.processId, { timeoutMs: 40_000 })).process.exitCode, 0);
  assert.deepEqual(await frameFrom(agent, AbortSignal.timeout(5_000)), inventedAgentBytes);

  const frameUrl = `/api/tasks/${task.id}/playwright-preview.jpg`;
  assert.equal((await app.inject({ url: frameUrl })).statusCode, 401);
  const deadline = AbortSignal.timeout(25_000);
  let frame = await app.inject({ url: frameUrl, headers: { cookie } });
  while (frame.statusCode === 204) {
    await delay(100, undefined, { signal: deadline });
    frame = await app.inject({ url: frameUrl, headers: { cookie } });
  }
  assert.equal(frame.statusCode, 200);
  assert.equal(frame.headers["content-type"], "image/jpeg");
  assert.notDeepEqual(frame.rawPayload, inventedAgentBytes);
  assert.equal((await app.inject({ url: `/api/tasks/${task.id}`, headers: { cookie } })).statusCode, 404);
  await guest.writeProcessInput(publisher, process.processId, "", { close: true });
  assert.equal((await guest.followProcess(publisher, process.processId, { timeoutMs: 30_000 })).process.exitCode, 0);
  await retire(publisher);
  assert.equal((await client.getTask(agent))?.status?.actor, agentActor);
  await store.updateTask(task.id, { status: "COMPLETED" });
  assert.equal((await app.inject({ url: frameUrl, headers: { cookie } })).statusCode, 404);
  console.log("AX publisher fixture verified separate Actors, signed-in frame reads, and isolated teardown");
} finally {
  try {
    await Promise.all([retire(publisher), retire(agent), app.close()]);
  } finally {
    client.close();
    guest.close();
  }
}
