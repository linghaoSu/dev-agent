import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import type { AppConfig } from "../../apps/server/src/config.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import type { AgentRunner, InteractiveProcessHandle } from "../../packages/runner/src/agent-runner.ts";
import { buildInteractiveRunnerCommand, InteractiveProcess } from "../../packages/runner/src/docker-runner.ts";
import { createEnforceSessionManager } from "../../tests/helpers/enforce-session.ts";
import { enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";

const backend = "docker";
const command = buildInteractiveRunnerCommand(["/usr/local/bin/node", "/fixture/interactive-child.mjs"]);
const postPeak = process.argv[2] === "--post-peak";
const image = postPeak ? process.argv[3] ?? "" : "fixed-revision-docker:fixture";
const windowMs = 15_000; // Same shortened, real-time deadline as the hosted native PTY expiry fixture.
const pressureContainer = process.argv[4] ?? "";
const mounts: string[] = [];
if (postPeak) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  assert(process.env.RUNNER_TEMP);
  assert.match(image, /^ghcr\.io\/linghaosu\/dev-agent-runner@sha256:[a-f0-9]{64}$/);
  assert.match(pressureContainer, /^capacity-\d+-\d+$/);
  const child = fileURLToPath(new URL("./interactive-child.mjs", import.meta.url));
  mounts.push("--mount", "type=bind,source=" + child + ",target=/fixture/interactive-child.mjs,readonly");
}
const container = `interactive-conformance-${randomUUID()}`;
let launches = 0;
async function start(): Promise<InteractiveProcessHandle> {
  launches++;
  return new InteractiveProcess(spawn("docker", ["run", "--rm", "--pull=never", "--name", container,
    "--network", "none", ...mounts, "-i", "--entrypoint", command[0]!, image, ...command.slice(1)]),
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

class WindowStore extends InMemoryStore {
  override createSession(...args: Parameters<InMemoryStore["createSession"]>) {
    if (postPeak) args[3] = new Date(Date.now() + windowMs).toISOString();
    return super.createSession(...args);
  }
}
const store = new WindowStore();
const tokens = postPeak ? createProxyTaskTokenService(store) : undefined;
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
  workspacePath: "/tmp/interactive-conformance", containerId: "fixture",
});
const sessions = createEnforceSessionManager(store, config, {
  startInteractive: start,
} as AgentRunner, undefined, undefined, undefined, tokens);
const owner = { id: 1, username: "owner", name: "Owner", email: "owner@example.com", accessToken: "synthetic-owner",
  scopes: ["api", "write_repository"], accessTokenExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
const options = { terminalProtocol: "ci-agent-terminal.v1" as const, terminalResize: true };
const first = new Attachment(), next = new Attachment(), rejected = new Attachment();
try {
  const started = Date.now();
  await sessions.open(task);
  await sessions.attach(task.id, owner, first, options);
  assert.deepEqual(first.frames[0], { type: "ready" });
  assert.equal(launches, 1);
  first.input("first\n");
  const firstReply = await until(() => /FIXTURE_REPLY (\d+) 1 first 120x40(?:\r)?\n/.exec(first.text()) ?? undefined);
  const original = await store.getSession(task.id);
  assert(original && original.gitlabUserId === owner.id);
  const issued = await tokens?.issue({ taskId: task.id, credentialId: enforceCredentialId("codex"),
    session: { id: original.id, gitlabUserId: owner.id, accessTokenExpiresAt: owner.accessTokenExpiresAt } });
  if (issued) assert.equal((await tokens!.resolve(issued.token))?.sessionId, original.id);
  first.close(1000);
  assert(sessions.hasActiveProcess(task.id));
  await sessions.attach(task.id, { ...owner, id: 2, username: "other" }, rejected, options);
  assert.equal(rejected.closedWith, 4403);
  assert.deepEqual(rejected.frames, []);
  if (postPeak) await sleep(Math.max(0, Date.parse(original.expiresAt) - Date.now() - 5_000));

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
  if (issued) {
    assert.equal((await tokens!.resolve(issued.token))?.sessionId, original.id);
    await sleep(Math.max(0, Date.parse(original.expiresAt) - Date.now()));
    await until(() => sessions.hasActiveProcess(task.id) ? undefined : true);
    assert.equal(next.closedWith, 4401);
    assert(Date.now() - started >= windowMs);
    assert.equal(await tokens!.resolve(issued.token), undefined);
    const grant = await store.getProxyTaskToken(issued.tokenHash);
    assert(grant && grant.sessionId === original.id && Date.parse(grant.expiresAt) <= Date.now());
  } else await sessions.close(task.id, original);
  assert.equal((await store.getSession(task.id))?.status, "CLOSED");
  assert.equal(sessions.hasActiveProcess(task.id), false);
  const closed = new Attachment();
  await sessions.attach(task.id, owner, closed, options);
  assert.equal(closed.closedWith, 4404);
  assert.equal(spawnSync("docker", ["inspect", container], { stdio: "ignore" }).status, 1);
  if (issued) {
    assert(!sessions.hasPendingProcess(task.id));
    for (const name of [container, pressureContainer]) {
      const listed = spawnSync("docker", ["container", "ls", "-aq", "--filter", "name=^/" + name + "$"], { encoding: "utf8" });
      assert.equal(listed.status, 0);
      assert.equal(listed.stdout.trim(), "");
    }
    const directory = join(process.env.RUNNER_TEMP!, "capacity");
    const load = JSON.parse(await readFile(join(directory, "docker-pressure.json"), "utf8"));
    assert(load.profile.passed && load.released && load.profile.remainingIndexes === 0);
    await writeFile(join(directory, "post-peak.json"), JSON.stringify({
      backend, store: "in-memory", syntheticWindowMs: windowMs, elapsedMs: Date.now() - started,
      ownerReconnectedToSameProcess: true, session: "CLOSED", processReleased: true,
      containersRemaining: 0, scratchIndexesRemaining: load.profile.remainingIndexes,
      sessionGrantExpired: true, sessionGrantRejected: true,
      revocationRecorded: Boolean((await store.getProxyTaskToken(issued.tokenHash))?.revokedAt), liveModelRequests: 0,
    }, null, 2));
  }
  console.log(`Interactive ${backend} owner reconnect preserved process and input order; fixed PTY=120x40; native resize unavailable; opening-scoped close confirmed`);
} finally {
  first.close(1000);
  next.close(1000);
  await sessions.close(task.id);
}
