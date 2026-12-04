import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

import type { AppConfig } from "../../apps/server/src/config.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import type { AgentRunner, InteractiveProcessHandle } from "../../packages/runner/src/agent-runner.ts";
import { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import { AxInteractiveProcess } from "../../packages/runner/src/ax/interactive.ts";
import { buildInteractiveRunnerCommand, InteractiveProcess } from "../../packages/runner/src/docker-runner.ts";
import { createSecretRedactor } from "../../packages/shared/src/index.ts";
import { createEnforceSessionManager } from "../../tests/helpers/enforce-session.ts";

const [backend, address, atespace, name] = process.argv.slice(2);
assert(backend === "docker" || backend === "ax");
const ax = backend === "ax";
const guest = ax ? new AxGuestClient({ address: isolatedAddress(), insecure: true }) : undefined;
const actor = { atespace: atespace ?? "", name: name ?? "" };
const command = buildInteractiveRunnerCommand(["/usr/local/bin/node", "/fixture/interactive-child.mjs"]);
const runtimeBudgetMs = 120_000;
const image = "fixed-revision-docker:fixture";
const container = `interactive-conformance-${randomUUID()}`;
let launches = 0;
let processId: string | undefined;

function isolatedAddress() {
  assert(address && /^127\.0\.0\.1:[0-9]+$/.test(address) && atespace && name);
  return address;
}

async function start(): Promise<InteractiveProcessHandle> {
  launches++;
  if (guest) {
    const started = await guest.startProcess(actor, {
      command, cwd: "/workspace/fixed-guest-router", timeoutMs: runtimeBudgetMs, stdin: true,
    });
    processId = started.processId;
    return new AxInteractiveProcess(guest, actor, processId, { followTimeoutMs: runtimeBudgetMs });
  }
  return new InteractiveProcess(spawn("docker", ["run", "--rm", "--pull=never", "--name", container,
    "--network", "none", "-i", "--entrypoint", command[0]!, image, ...command.slice(1)]),
  async () => { spawnSync("docker", ["rm", "-f", container], { stdio: "ignore", timeout: 5000 }); });
}

class Attachment extends EventEmitter {
  readyState = 1;
  closedWith?: number;
  readonly frames: Array<{ type: string; data?: string; resize?: boolean }> = [];
  send(data: string) { this.frames.push(JSON.parse(data)); }
  close(code?: number) { this.closedWith = code; this.readyState = 3; this.emit("close"); }
  text() { return this.frames.map(frame => frame.data ?? "").join(""); }
  input(data: string) { this.emit("message", data, false); }
}

async function until<T>(read: () => T | undefined): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = read();
    if (value !== undefined) return value;
    await sleep(100);
  }
  throw new Error(`${backend} did not return the expected interactive fixture receipt`);
}

const store = new InMemoryStore();
const config: AppConfig = {
  port: 8787, publicBaseUrl: "https://test.example", gitlabUrl: "https://gitlab.example",
  gitlabToken: "synthetic-token", botUsername: "fixture", agentGitUserName: "fixture",
  agentGitUserEmail: "fixture@example.com", ignoredUsers: [], mrAutoFixEnabled: false,
  defaultAgent: "codex", defaultBranch: "main", runnerImage: image, runnerBackend: backend,
  workspaceRoot: "/tmp/interactive-conformance", gitlabOAuthClientId: "fixture", gitlabOAuthClientSecret: "synthetic",
  gitlabUserTokenEncryptionKey: Buffer.alloc(32, 1).toString("base64"),
};
const task = await store.createTask({
  trigger: "MR_ASSIGNED_REVIEW", agent: "codex", project: { id: 123, pathWithNamespace: "synthetic/project" },
  mergeRequest: { iid: 1, title: "Interactive conformance", sourceBranch: "change", targetBranch: "main" },
  payload: { object_kind: "merge_request" }, headSha: "a".repeat(40),
  ...(ax ? {} : { workspacePath: "/tmp/interactive-conformance", containerId: "fixture" }),
});
const sessions = createEnforceSessionManager(store, config, {
  startInteractive: () => { assert(!ax); return start(); },
} as AgentRunner, undefined, undefined, undefined, undefined, {
  start: async () => { assert(ax); return { process: await start(), redactor: createSecretRedactor([]) }; },
});
const owner = { id: 1, username: "owner", name: "Owner", email: "owner@example.com", accessToken: "synthetic-owner",
  scopes: ["api", "write_repository"], accessTokenExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
const options = { terminalProtocol: "ci-agent-terminal.v1" as const, terminalResize: true };
const first = new Attachment(), next = new Attachment(), rejected = new Attachment();
try {
  await sessions.open(task);
  await sessions.attach(task.id, owner, first, options);
  assert.deepEqual(first.frames[0], { type: "ready" });
  assert.equal(launches, 1);
  first.input("first\n");
  const firstReply = await until(() => /FIXTURE_REPLY (\d+) 1 first 120x40(?:\r)?\n/.exec(first.text()) ?? undefined);
  const original = await store.getSession(task.id);
  assert(original && original.gitlabUserId === owner.id);
  first.close(1000);
  assert(sessions.hasActiveProcess(task.id));
  await sessions.attach(task.id, { ...owner, id: 2, username: "other" }, rejected, options);
  assert.equal(rejected.closedWith, 4403);
  assert.deepEqual(rejected.frames, []);

  await sessions.attach(task.id, owner, next, options);
  assert.deepEqual(next.frames[0], { type: "ready" });
  assert.equal((await store.getSession(task.id))?.id, original.id);
  next.input("second\n");
  const secondReply = await until(() => /FIXTURE_REPLY (\d+) 2 second 120x40(?:\r)?\n/.exec(next.text()) ?? undefined);
  assert.equal(firstReply[1], secondReply[1]);
  assert(!first.text().includes("second"));
  assert.equal(launches, 1);
  next.input("end\n");
  await until(() => next.text().includes("FIXTURE_END_READY") ? true : undefined);
  assert(sessions.hasActiveProcess(task.id));
  await sessions.closeForUser(task.id, original.id, owner);
  assert.equal((await store.getSession(task.id))?.status, "CLOSED");
  assert.equal(sessions.hasActiveProcess(task.id), false);
  const closed = new Attachment();
  await sessions.attach(task.id, owner, closed, options);
  assert.equal(closed.closedWith, 4404);
  if (guest) {
    assert(processId);
    assert.equal((await guest.getProcess(actor, processId)).state, "PROCESS_STATE_EXITED");
  } else {
    assert.equal(spawnSync("docker", ["inspect", container], { stdio: "ignore" }).status, 1);
  }
  console.log(`Interactive ${backend} owner reconnect preserved process and input order; fixed PTY=120x40; native resize unavailable; owner close confirmed`);
} finally {
  first.close(1000);
  next.close(1000);
  try { await sessions.close(task.id); }
  finally { guest?.close(); }
}
