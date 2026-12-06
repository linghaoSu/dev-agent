import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentName, RunnerExecutionCheckpoint } from "../packages/shared/src/types.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { prepareAxCredentialFiles } from "../apps/server/src/runtime/ax/credentials/ax-credential-files.ts";
import * as axCredentialFiles from "../apps/server/src/runtime/ax/credentials/ax-credential-files.ts";
import { persistAxCredentialRefresh, readAxCredentialRefresh, readAxExecutionCredentialTokens } from "../apps/server/src/runtime/ax/credentials/ax-credential-refresh.ts";
import * as axCredentialReservation from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import * as credentialVerification from "../apps/server/src/credential-verify.ts";
import * as fileWriteQueue from "../apps/server/src/file-write-queue.ts";
import { credentialFingerprintForDir } from "../apps/server/src/credential-storage.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { taskControlHash as hash } from "../apps/server/src/task-control.ts";
import { prepareControlledRuntime, assertControlledRuntimeTransition, type ControlledRuntimePlan, type ControlledRuntimeRecord } from "../apps/server/src/task-control-runtime.ts";
import { codexBridgeBindingHash } from "../packages/runner/src/codex-controlled-bridge.ts";
import { withAxNodeGypCache } from "../packages/runner/src/ax/node-gyp-cache.ts";
import { syntheticBirth, syntheticIsolationPolicy, syntheticIsolationRecord } from "./helpers/controlled-runtime-fixture.ts";
import { syntheticBootstrapFailureRecord } from "./helpers/controlled-bootstrap-failure.ts";

describe("AX confirmed native credential refresh proposal", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "ax-refresh-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  async function fixture(agent: AgentName = "codex") {
    const filename = { codex: "auth.json", claude: ".credentials.json", opencode: "data/auth.json", cursor: "cursor/auth.json" }[agent];
    const original = Buffer.from(JSON.stringify({ accessToken: "old-secret-token", refreshToken: "old-refresh-token" }));
    const refreshed = Buffer.from(JSON.stringify({ accessToken: "new-secret-token", refreshToken: "new-refresh-token" }));
    await mkdir(path.dirname(`${root}/${filename}`), { recursive: true });
    await writeFile(`${root}/${filename}`, original);
    // Enforce: the sealed credential is the task's resolved one, read from its
    // own server directory (`root`), never from a global home.
    const config = { ...loadConfig({ CODEX_HOME: root, CLAUDE_CONFIG_DIR: root, OPENCODE_CONFIG_DIR: root, CURSOR_CONFIG_DIR: root }),
      credentialsRoot: root, credentialsRootHost: "/host/credentials" };
    const injection = { credentialId: "selected", agent, method: "oauth" as const, hostDir: "/host/selected", serverDir: root };
    const directory = "/workspace/.ci-agent-runtime/.ci-agent/executions/credential-1";
    const credentials = await prepareAxCredentialFiles({ config, agent, injection, executionRoot: "/workspace/.ci-agent-runtime", executionId: "credential-1", actualProvider: "default" });
    const requestPath = `${directory}/inputs/one/request.json`;
    const raw = Buffer.from(JSON.stringify({ version: 1, executionId: "credential-1", env: { CI_AGENT_RUNNER_AGENT: agent, ...credentials.env },
      files: credentials.privateFiles.map((file) => ({ path: file.path, content: Buffer.from(file.content).toString("base64") })),
    }));
    const remoteFile = `${directory}/private/${credentials.privateFiles[0]!.path}`;
    const remote = new Map([[requestPath, raw], [remoteFile, refreshed]]);
    const read = vi.fn(async function* (_task: unknown, file: string) {
      const content = remote.get(file);
      if (content === undefined) throw Object.assign(new Error("not found"), { code: 5 });
      yield content;
    });
    const store = new InMemoryStore();
    const task = await store.createTask({ agent, trigger: "SLASH_REVIEW", project: { id: 1, pathWithNamespace: "test/project" },
      payload: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: "selected" } } });
    await store.claimProcessTask({ taskId: task.id, runOwner: "worker", now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    let checkpoint: RunnerExecutionCheckpoint = { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
      execution: { task: { name: "credential", atespace: "ci-agent" }, executionId: "credential-1", directory, requestPath,
        requestHash: createHash("sha256").update(raw).digest("hex") } };
    for (const phase of ["prepared", "starting", "running", "exited"] as const) {
      checkpoint = { ...checkpoint, phase, ...(phase === "running" || phase === "exited" ? { processId: "process-1" } : {}),
        ...(phase === "exited" ? { exitCode: 0 } : {}) };
      expect(await store.checkpointRunnerExecution({ taskId: task.id, runOwner: "worker", expectedRevision: checkpoint.revision - 1, checkpoint })).toBeDefined();
      checkpoint = { ...checkpoint, revision: checkpoint.revision + 1 };
    }
    const input = { config, injection, store, guest: { readFile: read } as unknown as AxGuestClient, taskId: task.id, runOwner: "worker", actualProvider: "default" };
    return { input, filename, original, refreshed, remote, remoteFile, requestPath, read };
  }

  // Synthetic sealed runtime records validate attribution and file selection.
  // They never stand in for an actual native stop, process census or model run.
  async function controlledFixture(capsule = false, finalized: boolean | "bootstrap-failure" = true,
    taskEnv: Record<string, string> = {}, socksProxyUrl?: string) {
    const f = await fixture(), prepared = prepareControlledRuntime({ backend: "ax", route: { name: "credential", atespace: "ci-agent" },
      binding: { taskId: f.input.taskId, userId: 1, credentialId: "selected", provider: "default", model: "synthetic", modelProvider: "synthetic", cwd: "/repository" },
      executionRoot: "/workspace/.ci-agent-runtime", executionId: "controlled-credential-1", executable: "/native/codex", executableHash: hash("synthetic-native"),
      sandbox: "read-only", pins: { bridgeModuleHash: hash("bridge"), censusModuleHash: hash("census"), executeModuleHash: hash("execute"), environmentModuleHash: hash("environment") },
      isolationPolicy: syntheticIsolationPolicy("ax", hash("synthetic-isolation")), privateFiles: [{ path: "home/.codex/auth.json", content: f.original }],
      ...(capsule ? { environment: { GITLAB_TOKEN: "sealed-synthetic-actor-token",
        GITLAB_FE_PR_TOKEN: "sealed-synthetic-bot-token", ...taskEnv } } : {}),
      ...(socksProxyUrl ? { socksProxyUrl } : {}),
    });
    let plan = structuredClone(prepared.plan);
    const request = JSON.parse(prepared.upload.request);
    let record: ControlledRuntimeRecord;
    const makeRecord = (plan: ControlledRuntimePlan) => {
      if (finalized === "bootstrap-failure") return syntheticBootstrapFailureRecord({ version: 1, plan, phase: "running",
        processId: "managed-owner", ownerPid: 2, initialize: { state: "PLANNED" }, threadStart: { state: "PLANNED" } });
      const threadStart = { ...plan.bootstrap.threadStart, kind: "thread-start" as const, state: "ACKNOWLEDGED" as const };
      let result = syntheticIsolationRecord({ version: 1, plan, phase: "running", processId: "managed-owner", ownerPid: 2,
        initialize: { state: "ACKNOWLEDGED", receipt: { ...plan.bootstrap.initialize, kind: "initialize", state: "ACKNOWLEDGED" } },
        threadStart: { state: "ACKNOWLEDGED", receipt: threadStart }, frozen: { daemonBirth: syntheticBirth(4), nativeBirth: syntheticBirth(3),
          native: { processId: "managed-owner", pid: 3, birthTime: hash(syntheticBirth(3)), threadId: "owned-thread", model: plan.launch.model,
            modelProvider: plan.launch.modelProvider, cwd: plan.launch.cwd, executableHash: plan.launch.executableHash },
          freshThread: true, threadStartReceiptHash: hash(threadStart) } });
      if (finalized) {
        const completionHash = hash("synthetic-completion"), quietFence = { journalCursor: "100", turnEndReceiptHash: hash("synthetic-turn-end"),
          turnId: "synthetic-auto", epoch: 0, threadId: "owned-thread", nativeBirthHash: hash(syntheticBirth(3)) };
        const opId = hash({ kind: "shutdown", taskId: plan.launch.taskId, executionId: plan.execution.executionId, requestHash: plan.execution.requestHash, completionHash, quietFence });
        result = { ...result, phase: "exited", shutdown: { opId, bodyHash: hash({ version: 1, bindingHash: codexBridgeBindingHash(plan.bridgeLaunch.binding), kind: "shutdown", opId, quietFence }),
          completionHash, quietFence, state: "CONFIRMED", receipt: { nativeExitHash: hash("synthetic-native-exit"), acknowledgementHash: hash("synthetic-shutdown-ACK"),
            journalCursor: "200", postCensusHash: hash("synthetic-post-census"), owner: { processId: "managed-owner", executionId: plan.execution.executionId,
              requestHash: plan.execution.requestHash, exitCode: 0, resultHash: hash("synthetic-owner-result"), offsets: { stdout: 47, stderr: 0 } } } } };
      }
      assertControlledRuntimeTransition(result, result); return result;
    };
    function reseal() {
      const raw = Buffer.from(JSON.stringify(request)), requestHash = createHash("sha256").update(raw).digest("hex");
      plan = { ...plan, execution: { ...plan.execution, requestHash }, launch: { ...plan.launch, initialRequestHash: requestHash } };
      record = makeRecord(plan); f.remote.set(plan.execution.requestPath, raw);
    }
    record = makeRecord(plan);
    f.remote.set(plan.execution.requestPath, Buffer.from(prepared.upload.request));
    const remoteFile = `${plan.launch.home}/.codex/auth.json`;
    f.remote.set(remoteFile, f.refreshed);
    if (finalized === "bootstrap-failure") await f.input.store.updateTask(f.input.taskId, {
      triggerActor: { gitlabUserId: 1, username: "synthetic-owner" },
    });
    const originalGetTask = f.input.store.getTask.bind(f.input.store);
    let checkpointOverride: Partial<RunnerExecutionCheckpoint> = {}, resolvedOverride: Record<string, unknown> = {};
    vi.spyOn(f.input.store, "getTask").mockImplementation(async id => {
      const task = await originalGetTask(id);
      if (!task) return task;
      return { ...task, workspacePath: "/repository", payload: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: "selected", ...resolvedOverride } },
        runnerExecution: { backend: "ax" as const, revision: 10, phase: record.phase, execution: record.plan.execution, processId: record.processId,
          offsets: record.bootstrapFailure?.owner.offsets ?? record.shutdown?.receipt?.owner.offsets ?? { stdout: 0, stderr: 0 },
          ...(record.phase === "exited" ? { exitCode: record.bootstrapFailure?.owner.exitCode ?? 0 } : {}),
          controlledRuntime: structuredClone(record), ...checkpointOverride } };
    });
    const input = { ...f.input, config: { ...f.input.config }, injection: {
      credentialId: "selected", agent: "codex" as const, method: "oauth" as const, hostDir: "/host/selected", serverDir: root } };
    return { ...f, input, request, reseal, remoteFile, get requestPath() { return plan.execution.requestPath; },
      get record() { return record; }, get execution() { return plan.execution; },
      setRecord(value: ControlledRuntimeRecord) { record = value; }, setCheckpoint(value: Partial<RunnerExecutionCheckpoint>) { checkpointOverride = value; },
      setResolved(value: Record<string, unknown>) { resolvedOverride = value; } };
  }

  it.each(["codex", "claude", "opencode", "cursor"] as const)("extracts both sealed and refreshed %s tokens through private temporary files", async (agent) => {
    const f = await fixture(agent);
    const oldToken = "old-private-auth-token-12345678901234567890";
    const newToken = "new-private-auth-token-12345678901234567890";
    const material = (token: string) => JSON.stringify(agent === "codex" ? { tokens: { access_token: token } }
      : agent === "claude" ? { claudeAiOauth: { accessToken: token } }
      : agent === "opencode" ? { provider: { type: "oauth", access: token } } : { accessToken: token });
    const request = JSON.parse(f.remote.get(f.requestPath)!.toString());
    request.files[0].content = Buffer.from(material(oldToken)).toString("base64");
    request.env.GITLAB_TOKEN = "original-actor-oauth-token";
    request.env.GITLAB_FE_PR_TOKEN = "original-bot-token";
    const raw = Buffer.from(JSON.stringify(request));
    f.remote.set(f.requestPath, raw); f.remote.set(f.remoteFile, Buffer.from(material(newToken)));
    const execution = { ...(await f.input.store.getTask(f.input.taskId))!.runnerExecution!.execution,
      requestHash: createHash("sha256").update(raw).digest("hex") };
    expect(await readAxExecutionCredentialTokens(f.input.guest, execution, agent)).toEqual(["original-actor-oauth-token", "original-bot-token", oldToken, newToken]);
    f.remote.set(f.requestPath, Buffer.from("tampered-request-private-secret"));
    await expect(readAxExecutionCredentialTokens(f.input.guest, execution, agent)).rejects.toThrow("request hash changed");
    f.remote.set(f.requestPath, raw); f.remote.set(f.remoteFile, Buffer.alloc(1024 * 1024 + 1));
    await expect(readAxExecutionCredentialTokens(f.input.guest, execution, agent)).rejects.toThrow("size limit");
  });

  it.each(["codex", "claude", "opencode", "cursor"] as const)("recovers %s refreshed material against the authenticated launch snapshot without writing the source", async (agent) => {
    const f = await fixture(agent);
    const fingerprint = await credentialFingerprintForDir(root, agent);
    expect(await readAxCredentialRefresh(f.input)).toEqual({ status: "refreshed", sourceDir: root, filename: f.filename,
      content: f.refreshed, expectedFingerprint: fingerprint });
    expect(await readFile(`${root}/${f.filename}`)).toEqual(f.original);
    expect(JSON.stringify(await f.input.store.getTask(f.input.taskId))).not.toContain("secret-token");
    expect(await f.input.store.getLogs(f.input.taskId)).toEqual([]);
    f.remote.set(f.remoteFile, f.original);
    expect(await readAxCredentialRefresh(f.input)).toEqual({ status: "unchanged" });
    f.remote.set(f.remoteFile, f.refreshed);
    await writeFile(`${root}/${f.filename}`, f.refreshed);
    expect(await readAxCredentialRefresh(f.input)).toEqual({ status: "already-persisted" });
  });

  it("refuses manual source changes, tampered requests, invalid refreshed JSON, and foreign or expired claims", async () => {
    const f = await fixture();
    await writeFile(`${root}/${f.filename}`, JSON.stringify({ manual: "different-credential" }));
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow("must not overwrite");
    // D-72 MR-6: refused before any write, as another writer's change (the terminal cleanup discards instead of retrying).
    await expect(readAxCredentialRefresh(f.input)).rejects.toMatchObject({ name: "AxCredentialWritebackRefusedError", reason: "changed" });
    await writeFile(`${root}/${f.filename}`, f.original);
    f.remote.set(f.requestPath, Buffer.from("changed request"));
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow("persisted hash");
    const good = await fixture();
    good.remote.set(good.remoteFile, Buffer.from("secret-value-must-not-appear-in-parser-error"));
    await expect(readAxCredentialRefresh(good.input)).rejects.toThrow(/^Invalid AX credential refresh JSON object$/);
    await expect(readAxCredentialRefresh({ ...good.input, runOwner: "foreign" })).rejects.toThrow("live claim");
    await good.input.store.updateTask(good.input.taskId, { runClaimUntil: new Date(Date.now() - 1_000).toISOString() });
    await expect(readAxCredentialRefresh(good.input)).rejects.toThrow("live claim");
  });

  it("binds enforce refresh to the sealed credential and skips API-key routes without reading Guest secrets", async () => {
    const f = await fixture();
    await f.input.store.updateTask(f.input.taskId, { payload: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: "selected" } } });
    const scoped = { ...f.input, config: { ...f.input.config },
      injection: { credentialId: "selected", agent: "codex" as const, method: "oauth" as const, hostDir: "/host/selected", serverDir: root } };
    expect(await readAxCredentialRefresh(scoped)).toMatchObject({ status: "refreshed", sourceDir: root });
    f.read.mockClear();
    await expect(readAxCredentialRefresh({ ...scoped, injection: { ...scoped.injection, credentialId: "foreign" } })).rejects.toThrow("task credential");
    expect(f.read).not.toHaveBeenCalled();
    await f.input.store.updateTask(f.input.taskId, { payload: { providerResolved: { actual: "default", nativeMethod: "apiKey" } } });
    expect(await readAxCredentialRefresh(f.input)).toEqual({ status: "not-oauth" });
    expect(f.read).not.toHaveBeenCalled();
  });

  it.each([false, true])("refreshes confirmed controlled OAuth at its fixed private HOME (capsule=%s)", async capsule => {
    const f = await controlledFixture(capsule), fingerprint = await credentialFingerprintForDir(root, "codex");
    expect(await readAxCredentialRefresh(f.input)).toEqual({ status: "refreshed", sourceDir: root, filename: "auth.json", content: f.refreshed, expectedFingerprint: fingerprint });
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath, f.remoteFile]);
    expect(await readFile(`${root}/auth.json`)).toEqual(f.original);
    f.remote.set(f.remoteFile, f.original);
    expect(await readAxCredentialRefresh(f.input)).toEqual({ status: "unchanged" });
    f.remote.set(f.remoteFile, f.refreshed); await writeFile(`${root}/auth.json`, f.refreshed);
    expect(await readAxCredentialRefresh(f.input)).toEqual({ status: "already-persisted" });
  });

  it.each([false, true])("only verifies unchanged auth for a proven prebootstrap failure (capsule=%s)", async capsule => {
    const f = await controlledFixture(capsule, "bootstrap-failure"); f.remote.set(f.remoteFile, f.original);
    expect(await readAxCredentialRefresh(f.input)).toEqual({ status: "unchanged" });
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath, f.remoteFile]);
    expect(await readFile(`${root}/auth.json`)).toEqual(f.original);
    expect(await f.input.store.getLogs(f.input.taskId)).toEqual([]);
  });

  it.each(["guest", "source", "both"] as const)("retains prebootstrap credentials when %s auth changed", async kind => {
    const f = await controlledFixture(true, "bootstrap-failure");
    f.remote.set(f.remoteFile, kind === "source" ? f.original : f.refreshed);
    if (kind !== "guest") await writeFile(`${root}/auth.json`, f.refreshed);
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow("must remain unchanged from launch");
    expect(await readFile(`${root}/auth.json`)).toEqual(kind === "guest" ? f.original : f.refreshed);
  });

  it.each(["provider", "method", "credential"] as const)("rejects changed prebootstrap %s attribution", async kind => {
    const f = await controlledFixture(true, "bootstrap-failure");
    f.setResolved(kind === "provider" ? { actual: "custom" } : kind === "method" ? { nativeMethod: "apiKey" } : { credentialId: "foreign" });
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow();
    expect(f.read).not.toHaveBeenCalled();
  });

  it.each([false, true])("verifies the real prebootstrap API-key method without permitting changed auth (changed=%s)", async changed => {
    const f = await controlledFixture(true, "bootstrap-failure"), original = Buffer.from(JSON.stringify({ OPENAI_API_KEY: "synthetic-original-api-key" }));
    f.request.files.find((file: { path: string }) => file.path === "home/.codex/auth.json").content = original.toString("base64");
    f.reseal(); f.setResolved({ nativeMethod: "apiKey" }); await writeFile(`${root}/auth.json`, original);
    f.remote.set(f.remoteFile, changed ? Buffer.from(JSON.stringify({ OPENAI_API_KEY: "synthetic-replaced-api-key" })) : original);
    const input = { ...f.input, injection: { ...f.input.injection, method: "apikey" as const } };
    if (changed) await expect(readAxCredentialRefresh(input)).rejects.toThrow("must remain unchanged from launch");
    else expect(await readAxCredentialRefresh(input)).toEqual({ status: "unchanged" });
    expect(await readFile(`${root}/auth.json`)).toEqual(original);
  });

  it("rechecks the prebootstrap source after a pending Guest read", async () => {
    const f = await controlledFixture(true, "bootstrap-failure"); f.remote.set(f.remoteFile, f.original);
    f.read.mockImplementation(async function* (_task, file) {
      if (file === f.remoteFile) await writeFile(`${root}/auth.json`, f.refreshed);
      yield f.remote.get(file)!;
    });
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow("source credential changed during verification");
    expect(await readFile(`${root}/auth.json`)).toEqual(f.refreshed);
  });

  it.each(["processId", "exitCode", "offsets"] as const)("rejects mismatched prebootstrap outer %s before Guest reads", async field => {
    const f = await controlledFixture(true, "bootstrap-failure");
    f.setCheckpoint(field === "processId" ? { processId: "foreign-owner" } : field === "exitCode" ? { exitCode: 0 } : { offsets: { stdout: 1, stderr: 0 } });
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow("confirmed shutdown");
    expect(f.read).not.toHaveBeenCalled();
  });

  it.each(["absent", "exit", "bootstrap", "pin"] as const)("rejects invalid prebootstrap %s proof before Guest reads", async kind => {
    const f = await controlledFixture(true, "bootstrap-failure"), record = structuredClone(f.record);
    if (kind === "absent") delete record.bootstrapFailure;
    if (kind === "exit") Object.assign(record.bootstrapFailure!.owner, { exitCode: 0 });
    if (kind === "bootstrap") record.initialize = { state: "UNKNOWN" };
    if (kind === "pin") record.plan.pins.bridgeModuleHash = hash("unsupported-bridge");
    f.setRecord(record);
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow();
    expect(f.read).not.toHaveBeenCalled();
  });

  it.each([false, true])("rejects a changed prebootstrap actor (during Guest read=%s)", async duringRead => {
    const f = await controlledFixture(true, "bootstrap-failure"); f.remote.set(f.remoteFile, f.original);
    const changeActor = () => f.input.store.updateTask(f.input.taskId, { triggerActor: { gitlabUserId: 2, username: "foreign-owner" } });
    if (duringRead) f.read.mockImplementation(async function* (_task, file) {
      if (file === f.remoteFile) await changeActor();
      yield f.remote.get(file)!;
    });
    else await changeActor();
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow("actor differs from the task");
    if (!duringRead) expect(f.read).not.toHaveBeenCalled();
  });

  it.each(["request", "command", "launch", "capsule", "transport"] as const)("keeps sealed prebootstrap %s validation before auth reads", async kind => {
    const f = await controlledFixture(true, "bootstrap-failure"); f.remote.set(f.remoteFile, f.original);
    if (kind === "request") f.remote.set(f.requestPath, Buffer.from("tampered-synthetic-request"));
    else {
      if (kind === "command") f.request.command.push("--extra");
      if (kind === "launch") {
        const file = f.request.files.find((item: { path: string }) => item.path === "bridge/launch.json"), launch = JSON.parse(Buffer.from(file.content, "base64").toString());
        launch.binding.userId = 2; file.content = Buffer.from(JSON.stringify(launch)).toString("base64");
      }
      if (kind === "capsule") {
        const file = f.request.files.find((item: { path: string }) => item.path === "bridge/task-env.json");
        file.content = Buffer.from(JSON.stringify({ version: 1, bindingHash: "foreign", env: {} })).toString("base64");
      }
      if (kind === "transport") f.request.env = { GITLAB_TOKEN: "unbound-synthetic-token" };
      f.reseal();
    }
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow();
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath]);
  });

  it("uses reservation synchronization for unchanged prebootstrap auth without secret writes or verification changes", async () => {
    const f = await controlledFixture(true, "bootstrap-failure"); f.remote.set(f.remoteFile, f.original);
    const sync = vi.spyOn(axCredentialReservation, "writeAxReservedCredential").mockImplementation(async (_db, _reservation, write) => { await write(); return "written"; });
    const secretWrite = vi.spyOn(fileWriteQueue, "writeSecretFile"), verification = vi.spyOn(credentialVerification, "clearCredentialVerification");
    const db = { agentCredential: { findUnique: vi.fn(async () => ({ agent: "codex", method: "oauth", disabledReason: null, storageDir: path.basename(root) })) } } as unknown as Parameters<typeof persistAxCredentialRefresh>[0];
    try {
      expect(await persistAxCredentialRefresh(db, { key: axCredentialReservation.axNativeCredentialKey("codex", "selected"),
        taskId: f.input.taskId, runOwner: "worker", attemptId: f.execution.executionId, token: "synthetic-reservation-token" },
      { ...f.input, config: { ...f.input.config, credentialsRoot: path.dirname(root) } })).toBe("written");
      expect(sync).toHaveBeenCalledTimes(1);
      expect(secretWrite).not.toHaveBeenCalled(); expect(verification).not.toHaveBeenCalled();
      expect(await readFile(`${root}/auth.json`)).toEqual(f.original);
    } finally { sync.mockRestore(); secretWrite.mockRestore(); verification.mockRestore(); }
  });

  it("retains the reservation if the prebootstrap credential is disabled during Guest verification", async () => {
    const f = await controlledFixture(true, "bootstrap-failure"); f.remote.set(f.remoteFile, f.original);
    const active = { agent: "codex", method: "oauth", disabledReason: null, storageDir: path.basename(root) };
    const db = { agentCredential: { findUnique: vi.fn().mockResolvedValueOnce(active).mockResolvedValueOnce({ ...active, disabledReason: "disabled" }) } } as unknown as Parameters<typeof persistAxCredentialRefresh>[0];
    const sync = vi.spyOn(axCredentialReservation, "writeAxReservedCredential").mockImplementation(async (_db, _reservation, write) => { await write(); return "written"; });
    const secretWrite = vi.spyOn(fileWriteQueue, "writeSecretFile"), verification = vi.spyOn(credentialVerification, "clearCredentialVerification");
    try {
      await expect(persistAxCredentialRefresh(db, { key: axCredentialReservation.axNativeCredentialKey("codex", "selected"),
        taskId: f.input.taskId, runOwner: "worker", attemptId: f.execution.executionId, token: "synthetic-reservation-token" },
      { ...f.input, config: { ...f.input.config, credentialsRoot: path.dirname(root) } })).rejects.toMatchObject({
        name: "AxCredentialWritebackRefusedError", reason: "disabled", message: "AX credential writeback source is no longer an active native credential" });
      expect(secretWrite).not.toHaveBeenCalled(); expect(verification).not.toHaveBeenCalled();
      expect(await readFile(`${root}/auth.json`)).toEqual(f.original);
    } finally { sync.mockRestore(); secretWrite.mockRestore(); verification.mockRestore(); }
  });

  it.each(["legacy", "cached"] as const)("accepts the exact sealed %s daemon for refresh and redaction", async kind => {
    const f = await controlledFixture(true), home = `${f.execution.directory}/private/home`;
    const daemon = ["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "daemon", "--root", `${f.execution.directory}/private/bridge`];
    const oldToken = "synthetic-old-cache-token-1234567890", newToken = "synthetic-new-cache-token-1234567890";
    const auth = (token: string) => Buffer.from(JSON.stringify({ tokens: { access_token: token } }));
    f.request.files.find((file: { path: string }) => file.path === "home/.codex/auth.json").content = auth(oldToken).toString("base64");
    f.remote.set(f.remoteFile, auth(newToken)); await writeFile(`${root}/auth.json`, auth(oldToken));
    if (kind === "legacy") f.request.command = daemon;
    else expect(f.request.command).toEqual(withAxNodeGypCache(daemon, home, `${home}/.cache`));
    f.reseal();
    expect(await readAxCredentialRefresh(f.input)).toMatchObject({ status: "refreshed", content: auth(newToken) });
    f.read.mockClear();
    expect(await readAxExecutionCredentialTokens(f.input.guest, f.execution, "codex", f.record)).toEqual([
      "sealed-synthetic-actor-token", "sealed-synthetic-bot-token", oldToken, newToken,
    ]);
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath, f.remoteFile]);
    f.read.mockClear();
    await expect(readAxExecutionCredentialTokens(f.input.guest, f.execution, "codex")).rejects.toThrow("trusted checkpoint");
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath]);
  });

  it.each(["home", "cache", "implicit-cache", "command", "shell"] as const)("rejects a sealed noncanonical cache wrapper %s before auth reads", async kind => {
    const f = await controlledFixture(true), home = `${f.execution.directory}/private/home`;
    const daemon = ["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "daemon", "--root", `${f.execution.directory}/private/bridge`];
    f.request.command = withAxNodeGypCache(kind === "command" ? [...daemon, "--extra"] : daemon,
      kind === "home" ? "/foreign/private/home" : home, kind === "cache" ? "/foreign/cache" : kind === "implicit-cache" ? undefined : `${home}/.cache`);
    if (kind === "shell") f.request.command[2] += "; true";
    f.reseal();
    const sourceRead = vi.spyOn(axCredentialFiles, "readAxPrivateSourceFile");
    try {
      await expect(readAxCredentialRefresh(f.input)).rejects.toThrow("differs from its runtime");
      expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath]);
      expect(sourceRead).not.toHaveBeenCalled();
      f.read.mockClear();
      await expect(readAxExecutionCredentialTokens(f.input.guest, f.execution, "codex", f.record)).rejects.toThrow("differs from its runtime");
      expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath]);
    } finally { sourceRead.mockRestore(); }
  });

  const socksPointer = "/workspace/.ci-agent-runtime/.ci-agent/executions/controlled-credential-1/private/network/socks-proxy-url";
  const socksEnvironment = { CI_AGENT_AX_SOCKS_PROXY_FILE: socksPointer, NO_PROXY: "localhost,gitlab.test", GITLAB_HOST: "gitlab.test" };
  const socksProxyUrl = "socks5://synthetic-proxy.test:1080";
  it("reads tokens from the unmodified production SOCKS request before turn registration", async () => {
    const f = await controlledFixture(true, false, socksEnvironment, socksProxyUrl);
    expect(f.request.env).toEqual({ NO_PROXY: "localhost,gitlab.test", GITLAB_HOST: "gitlab.test" });
    expect(f.request.socksProxySha256).toBe(createHash("sha256").update(socksProxyUrl).digest("hex"));
    expect(f.remote.get(f.requestPath)?.toString("utf8")).not.toContain(socksProxyUrl);
    expect(f.request.files.some((file: { path: string }) => file.path === "network/socks-proxy-url")).toBe(false);
    expect(await readAxExecutionCredentialTokens(f.input.guest, f.execution, "codex", f.record)).toEqual(expect.arrayContaining([
      "sealed-synthetic-actor-token", "sealed-synthetic-bot-token",
    ]));
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath, f.remoteFile]);
  });

  it("accepts the original SOCKS projection for credential refresh after shutdown", async () => {
    const f = await controlledFixture(true, true, socksEnvironment, socksProxyUrl);
    expect(await readAxCredentialRefresh(f.input)).toMatchObject({ status: "refreshed" });
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath, f.remoteFile]);
  });

  it.each(["absent", "pointer", "bypass", "host", "secret", "ordinary-proxy", "duplicate-auth"] as const)(
    "rejects controlled proxy transport %s mismatch before current auth reads", async kind => {
      const f = await controlledFixture(true, true, socksEnvironment, socksProxyUrl);
      if (kind === "absent") delete f.request.env;
      if (kind === "pointer") f.request.env.CI_AGENT_AX_SOCKS_PROXY_FILE = socksPointer;
      if (kind === "bypass") f.request.env.NO_PROXY = "foreign.test";
      if (kind === "host") f.request.env.GITLAB_HOST = "foreign.test";
      if (kind === "secret") f.request.env.GITLAB_TOKEN = "unbound-synthetic-token";
      if (kind === "ordinary-proxy") f.request.env.HTTP_PROXY = "http://127.0.0.1:1000";
      if (kind === "duplicate-auth") f.request.files.push(structuredClone(
        f.request.files.find((file: { path: string }) => file.path === "home/.codex/auth.json"),
      ));
      f.reseal();
      await expect(readAxCredentialRefresh(f.input)).rejects.toThrow(kind === "duplicate-auth"
        ? "Invalid AX controlled credential private files" : "invalid_controlled_task_environment");
      expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath]);
    },
  );

  it.each([false, true])("rejects unbound ordinary env even without a sealed proxy (capsule=%s)", async capsule => {
    const f = await controlledFixture(capsule); f.request.env = { GITLAB_TOKEN: "unbound-synthetic-token" }; f.reseal();
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow("invalid_controlled_task_environment");
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath]);
  });

  it("reads controlled running tokens for redaction without granting refresh authority", async () => {
    const f = await controlledFixture(true, false), oldToken = "synthetic-old-controlled-token-1234567890", newToken = "synthetic-new-controlled-token-1234567890";
    const auth = (token: string) => Buffer.from(JSON.stringify({ tokens: { access_token: token } }));
    f.request.files.find((file: { path: string }) => file.path === "home/.codex/auth.json").content = auth(oldToken).toString("base64");
    f.reseal(); f.remote.set(f.remoteFile, auth(newToken));
    expect(await readAxExecutionCredentialTokens(f.input.guest, f.execution, "codex", f.record)).toEqual([
      "sealed-synthetic-actor-token", "sealed-synthetic-bot-token", oldToken, newToken,
    ]);
    f.read.mockClear();
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow("confirmed execution exit");
    expect(f.read).not.toHaveBeenCalled();
  });

  it("requires trusted runtime ownership before selecting controlled credential paths", async () => {
    const f = await controlledFixture();
    await expect(readAxExecutionCredentialTokens(f.input.guest, f.execution, "codex")).rejects.toThrow("trusted checkpoint");
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath]);
    f.read.mockClear();
    await expect(readAxExecutionCredentialTokens(f.input.guest, f.execution, "claude", f.record)).rejects.toThrow("differs from its runtime");
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath]);
  });

  it("rejects a prepared controlled intent instead of treating it as a running redaction source", async () => {
    const f = await controlledFixture(), record: ControlledRuntimeRecord = { version: 1, plan: f.record.plan, phase: "prepared",
      initialize: { state: "PLANNED" }, threadStart: { state: "PLANNED" } };
    assertControlledRuntimeTransition(undefined, record);
    await expect(readAxExecutionCredentialTokens(f.input.guest, f.execution, "codex", record)).rejects.toThrow("differs from its runtime");
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath]);
  });

  it.each(["processId", "exitCode", "offsets"] as const)("refuses controlled refresh when its outer %s receipt differs", async field => {
    const f = await controlledFixture();
    f.setCheckpoint(field === "processId" ? { processId: "foreign-owner" } : field === "exitCode" ? { exitCode: 75 } : { offsets: { stdout: 48, stderr: 0 } });
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow("confirmed shutdown");
    expect(f.read).not.toHaveBeenCalled();
  });

  it("refuses absent or UNKNOWN shutdown without reading any Guest credential", async () => {
    const f = await controlledFixture(), confirmed = structuredClone(f.record), noReceipt = structuredClone(confirmed); delete noReceipt.shutdown; f.setRecord(noReceipt);
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow("shutdown_receipt_required");
    const unknown = structuredClone(confirmed); unknown.phase = "running";
    unknown.shutdown = { ...unknown.shutdown!, state: "UNKNOWN" }; delete unknown.shutdown.receipt;
    assertControlledRuntimeTransition(unknown, unknown);
    f.setRecord(unknown); f.setCheckpoint({ phase: "exited" });
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow();
    expect(f.read).not.toHaveBeenCalled();
  });

  it.each(["command", "duplicate", "traversal", "legacy-auth"] as const)("rejects controlled sealed %s mismatch before current auth reads", async kind => {
    const f = await controlledFixture();
    if (kind === "command") f.request.command.push("--extra");
    if (kind === "duplicate") f.request.files.push({ ...f.request.files[0] });
    if (kind === "traversal") f.request.files[0].path = "home/../.codex/auth.json";
    if (kind === "legacy-auth") f.request.files.find((file: { path: string }) => file.path === "home/.codex/auth.json").path = ".codex/auth.json";
    f.reseal();
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow();
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath]);
  });

  it.each(["hash", "binding", "home", "unbound", "PATH", "SHELL", "TMPDIR", "XDG_CONFIG_HOME"] as const)("rejects controlled environment %s mismatch from the original sealed request", async kind => {
    const f = await controlledFixture(true), file = f.request.files.find((file: { path: string }) => file.path === "bridge/task-env.json");
    const capsule = JSON.parse(Buffer.from(file.content, "base64").toString());
    if (kind === "hash") capsule.env.GITLAB_TOKEN = "different-synthetic-token";
    if (kind === "binding") capsule.bindingHash = hash("foreign-binding");
    if (kind === "home") capsule.env.HOME = "/foreign/home";
    if (["PATH", "SHELL", "TMPDIR", "XDG_CONFIG_HOME"].includes(kind)) capsule.env[kind] = "/foreign/override";
    file.content = Buffer.from(JSON.stringify(capsule)).toString("base64");
    const launchFile = f.request.files.find((file: { path: string }) => file.path === "bridge/launch.json"), launch = JSON.parse(Buffer.from(launchFile.content, "base64").toString());
    if (kind !== "hash") {
      if (kind === "unbound") delete launch.environment;
      else launch.environment.sha256 = createHash("sha256").update(Buffer.from(file.content, "base64")).digest("hex");
      launchFile.content = Buffer.from(JSON.stringify(launch)).toString("base64");
      Object.assign(f.record.plan.bridgeLaunch, launch); if (kind === "unbound") delete (f.record.plan.bridgeLaunch as unknown as { environment?: unknown }).environment;
    }
    f.reseal();
    await expect(readAxCredentialRefresh(f.input)).rejects.toThrow();
    expect(f.read.mock.calls.map(call => call[1])).toEqual([f.requestPath]);
  });
});
