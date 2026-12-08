import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { MAX_AX_HISTORY_ROLLOUT_BYTES, saveAxHistoryArchive, loadAxHistoryArchive, confirmedAxHistoryArchive, axHistoryArchiveKey, type AxHistoryArchiveBinding } from "../apps/server/src/runtime/ax/session/history-archive.ts";
import { readFile, mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RunnerExecutionCheckpoint } from "../packages/shared/src/types.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../apps/server/src/prisma-store.ts";
import { axSessionCredentialGuestName, axSessionExecutionId, axSessionSandboxName, claimAxSessionRuntime, checkpointAxSessionRuntime, completeAxSessionCleanup, completeAxUnstartedSessionCleanup, ownedAxSessionRuntime, readAxSessionCheckpoint, renewAxSessionRuntime, setAxSessionWorkspace,
  axSessionGitFingerprints, recordAxSessionGitFingerprint, type AxSessionCheckpoint, type AxSessionCleanupFailedAttempt } from "../apps/server/src/runtime/ax/session/runtime.ts";
import { prepareAxSessionWorkspace } from "../apps/server/src/runtime/ax/session/workspace.ts";
import { retireTaskAxSandbox } from "../apps/server/src/runtime/ax/task/retention.ts";
import { createTaskRedactor } from "../packages/shared/src/index.ts";
import { acquireAxCredentialReservation, axNativeCredentialKey, axMergeRequestWriterKey, bindAxCredentialExecution, claimAxSandboxRetirement,
  releaseAxCredentialReservation, releaseAxUnstartedCredentialReservation, releaseAxWorkspaceWriter, writeAxReservedCredential } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { reconcileExitedAxSession, startOrRecoverAxSession } from "../apps/server/src/runtime/ax/session/execution.ts";
import { createAxSessionOutput } from "../apps/server/src/runtime/ax/session/output.ts";
import { fingerprintAxGitCredential, matchAxGitFingerprints, redactAxGitFingerprints } from "../apps/server/src/runtime/ax/session/git-redaction.ts";
import { InteractiveExecutableUnavailableError } from "../packages/runner/src/docker-runner.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { recoverAxExecution } from "../packages/runner/src/ax/execution.ts";
import type { AxInteractiveProcess } from "../packages/runner/src/ax/interactive.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { createCopilotCredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { startAxCodexGuestRelay, startAxCodexWorkspaceExecutorRelay } from "../apps/server/src/runtime/ax/session/codex-guest-relay.ts";
import { prepareAxCredentialGuest, startOrRecoverAxCredentialAppServer } from "../apps/server/src/runtime/ax/session/credential-guest.ts";
import { AxOAuthSessions } from "../apps/server/src/runtime/ax/session/oauth.ts";
import { createEnforceSessionManager } from "./helpers/enforce-session.ts";
import { ownCredentialSetup } from "./helpers/enforce-fixture.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { AxClient, AxTask } from "../packages/runner/src/ax/client.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";
import { syntheticAxSessionTerminal } from "./helpers/ax-session-terminal.ts";
import { AX_CODEX_WORKSPACE_RELAY_PORT, planAxExecution, planAxRemoteCodexTerminal } from "../packages/runner/src/ax/execution.ts";

/** The production Copilot delivery over the store's token table: the AX OAuth Sessions revoke through it (1.6 C3). */
const copilotDelivery = (store: Parameters<typeof createProxyTaskTokenService>[0]) =>
  createCopilotCredentialDelivery({ tokens: createProxyTaskTokenService(store), config: {} as AppConfig });

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const MIGRATION_HOOK_TIMEOUT_MS = 60_000;
type PrismaClient = Parameters<typeof claimAxSessionRuntime>[0];
integration("AX Session durable ownership", () => {
  let first: PrismaClient;
  let second: PrismaClient;
  let databaseUrl: string;
  let schemaChanged = false;
  let cleanupPromise: Promise<void> | undefined;
  let processes: AxInteractiveProcess[] = [];
  let directories: string[] = [];

  beforeAll(async () => {
    databaseUrl = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "ax_session_runtime");
    await resetPrismaDatabase(databaseUrl);
  }, MIGRATION_HOOK_TIMEOUT_MS);

  beforeEach(async () => {
    cleanupPromise = undefined;
    if (schemaChanged) {
      throw new Error("The previous AX Session test did not restore the database schema");
    }
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    first = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    second = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await truncateAllTables(first);
  });

  afterEach(cleanup);

  afterEach(async () => {
    if (!schemaChanged) return;
    await cleanup();
    await resetPrismaDatabase(databaseUrl);
    schemaChanged = false;
  }, MIGRATION_HOOK_TIMEOUT_MS);

  function cleanup() {
    // Both hooks may start concurrently. Disconnect the clients once before any reset.
    cleanupPromise ??= cleanUpCase();
    return cleanupPromise;
  }

  async function cleanUpCase() {
    for (const process of processes) await process.terminate().catch(() => {});
    processes = [];
    for (const directory of directories) await rm(directory, { recursive: true, force: true });
    directories = [];
    await Promise.all([first?.$disconnect(), second?.$disconnect()]);
  }

  function changeSchema(statement: string) {
    // Rebuild during teardown even if this case fails partway through its DDL.
    schemaChanged = true;
    return first.$executeRawUnsafe(statement);
  }

  async function fixture(workspace = false, mr = false, agent: "codex" | "claude" | "opencode" = "codex") {
    const store = new PrismaTaskStore(first);
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent, project: { id: 1, pathWithNamespace: "test/session" }, payload: {},
      ...(workspace ? { issue: { iid: 1 }, headSha: "b".repeat(40) } : {}),
      ...(mr ? { mergeRequest: { iid: 1, title: "Session", sourceBranch: "feature", targetBranch: "main" } } : {}) });
    const session = await store.createSession(task.id, agent, undefined, new Date(Date.now() + 60_000).toISOString());
    await store.bindSessionUser(task.id, 7, "alice");
    const identity = { taskId: task.id, sessionId: session.id, gitlabUserId: 7 };
    const prepared: RunnerExecutionCheckpoint = { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
      execution: { task: { name: axSessionSandboxName(session.id, 7), atespace: "ci-agent-validation" }, executionId: "session-exec-1", requestHash: "a".repeat(64),
        requestPath: "/workspace/private/input/request.json", directory: "/workspace/private/execution" } };
    const claim = async () => (await claimAxSessionRuntime(first, { ...identity, prepared }))!;
    return { store, task, session, identity, prepared, claim };
  }

  it.each(["prepared", "running"] as const)("retires the credential Guest before cleaning up a %s workspace", async (workspacePhase) => {
    const f = await fixture(true);
    const workspace = "/workspace/.ci-agent-runtime/repositories/paired-session";
    await first.agentSession.update({ where: { id: f.session.id }, data: { workspacePath: workspace } });
    const terminal = planAxRemoteCodexTerminal(f.prepared.execution.task, { workspace, executionRoot: "/workspace",
      projectPath: f.task.project.pathWithNamespace, executionId: axSessionExecutionId(f.session.id, 7, "agent"), terminalHandoff: "1".repeat(32) });
    const prepared: AxSessionCheckpoint = { ...f.prepared, execution: terminal.execution };
    const row = (await claimAxSessionRuntime(first, { ...f.identity, prepared }))!;
    const owner = { ...f.identity, runOwner: row.runOwner };
    const credentialGuest = {
      task: { name: axSessionCredentialGuestName(f.session.id, 7), atespace: prepared.execution.task.atespace },
      image: `fixture/runner@sha256:${"a".repeat(64)}`,
      phase: "planned" as const,
    };
    expect(credentialGuest.task.name).not.toBe(prepared.execution.task.name);
    expect(`${credentialGuest.task.name}-tmpl-01234567`.length).toBeLessThanOrEqual(63);
    const planned: AxSessionCheckpoint = { ...prepared, revision: 1, credentialGuest };
    await expect(checkpointAxSessionRuntime(first, { ...owner, checkpoint: {
      ...planned, credentialGuest: { ...credentialGuest, task: prepared.execution.task },
    } })).rejects.toThrow("credential Guest route");
    const actorUid = "eb80b80a-b452-4c84-9ac4-5c228e480bd7";
    const ensureTask = vi.fn(async (spec: AxTask) => {
      expect(spec.metadata).toEqual(credentialGuest.task);
      expect(spec.spec.env).toBeUndefined();
      expect(spec.spec.workspaces).toBeUndefined();
      const runtime = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } });
      expect(readAxSessionCheckpoint(runtime.checkpointJson)).toEqual(planned);
      return { ...spec, status: { phase: "Suspended" } };
    });
    const getExisting = vi.fn(async () => ensureTask.mock.calls[0]?.[0]);
    const resumeTask = vi.fn(async () => ({ ...ensureTask.mock.calls[0]![0], status: { phase: "Running" } }));
    const waitReady = vi.fn(async () => {
      expect(resumeTask).toHaveBeenCalledOnce();
      return { ...ensureTask.mock.calls[0]![0], status: { phase: "Running" } };
    });
    const provisionActor = vi.fn().mockResolvedValue({ metadata: { ...credentialGuest.task, uid: actorUid } });
    const provision = { db: first, claim: owner, image: credentialGuest.image, client: {
      ensureTask, getTask: getExisting, resumeTask, waitForReady: waitReady, resumePinnedTask: vi.fn(), verifyRunningPinnedActor: vi.fn(),
    }, substrate: { getActor: provisionActor }, timeoutMs: 10_000, signal: new AbortController().signal };
    const ready = await prepareAxCredentialGuest(provision);
    const bound = ready.credentialGuest!;
    expect(bound).toEqual({ ...credentialGuest, phase: "ready", actorUid });
    expect(await prepareAxCredentialGuest(provision)).toEqual(ready);
    expect(ensureTask).toHaveBeenCalledTimes(1);
    expect(resumeTask).toHaveBeenCalledOnce();
    expect(resumeTask).toHaveBeenCalledWith(credentialGuest.task, { timeoutMs: 10_000, signal: provision.signal });
    provisionActor.mockResolvedValueOnce({ metadata: { ...credentialGuest.task, uid: "4a78f1fc-2302-43e2-ad7b-9806ab7477c1" } });
    await expect(prepareAxCredentialGuest(provision)).rejects.toThrow("Actor is unconfirmed");
    const task = (await f.store.getTask(f.task.id))!;
    const archiveKey = randomBytes(32);
    const credential = await f.store.createCredential({ agent: "codex", method: "oauth", label: "paired session credential",
      ownerGitlabUserId: 7, ownerUsername: "alice" });
    const credentialsRoot = await mkdtemp(path.join(tmpdir(), "paired-ax-oauth-"));
    directories.push(credentialsRoot);
    const credentialHome = path.join(credentialsRoot, credential.storageDir ?? credential.id);
    await mkdir(credentialHome);
    const authFile = path.join(credentialHome, "auth.json");
    const originalAuth = Buffer.from(JSON.stringify({ tokens: {
      access_token: "fixture-original-access", refresh_token: "fixture-original-refresh",
    } }));
    const refreshedAuth = Buffer.from(JSON.stringify({ tokens: {
      access_token: "fixture-refreshed-access", refresh_token: "fixture-refreshed-refresh",
    } }));
    await writeFile(authFile, originalAuth, { mode: 0o600 });
    const archiveBinding: Omit<AxHistoryArchiveBinding, "execution"> = { version: 1, taskId: task.id, gitlabUserId: 7,
      credentialId: credential.id, provider: "default", projectId: task.project.id,
      issueIid: task.issue?.iid, headSha: task.headSha, workspaceHeadSha: task.headSha, generation: task.generation,
      workspace, sourceSessionId: f.session.id };
    const executionId = axSessionExecutionId(f.session.id, 7, "app-server");
    const sealedRequest = Buffer.from(JSON.stringify({ version: 1, executionId, cwd: workspace,
      files: [{ path: ".codex/auth.json", content: originalAuth.toString("base64") }],
      command: ["node", "/opt/ci-agent/ax-codex-session-server.mjs"],
      env: { CI_AGENT_RUNNER_AGENT: "codex", CODEX_HOME: `${prepared.execution.directory}/private/.codex`,
        CI_AGENT_AX_SESSION_METADATA: JSON.stringify({
        sessionId: f.session.id, gitlabUserId: 7, agent: "codex", nativeMethod: "oauth", actualProvider: "default",
          injection: { credentialId: credential.id, agent: "codex", method: "oauth", hostDir: credentialHome,
            serverDir: credentialHome }, archive: archiveBinding,
        }) },
    }));
    const appPrepared: RunnerExecutionCheckpoint = { ...prepared, execution: {
      ...prepared.execution, task: bound.task, executionId, requestHash: createHash("sha256").update(sealedRequest).digest("hex"),
    } };
    const credentialClaim = { ...owner, attemptId: executionId, session: f.identity,
      key: axNativeCredentialKey("codex", archiveBinding.credentialId) };
    const rowReservation = (await acquireAxCredentialReservation(first, credentialClaim))!;
    expect(rowReservation.executionJson).toBeNull();
    const reservation = { ...credentialClaim, token: rowReservation.token };
    await expect(bindAxCredentialExecution(first, reservation, appPrepared.execution)).rejects.toThrow("app-server stage");
    const process = { processId: "proc-session-1", state: "PROCESS_STATE_RUNNING" as const, exitCode: 0 };
    const writeLaunch = vi.fn<AxGuestClient["writeFile"]>(async (ref, filename, contents) => {
      expect(ref).toEqual(bound.task);
      expect(filename).toBe(appPrepared.execution.requestPath);
      expect(contents).toBe(sealedRequest.toString());
      const saved = await first.axCredentialReservation.findUniqueOrThrow({ where: { key: reservation.key } });
      expect(saved.executionJson).toEqual(appPrepared.execution);
    });
    const startAppServer = vi.fn<AxGuestClient["startProcess"]>(async (ref) => {
      expect(ref).toEqual(bound.task);
      const runtime = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } });
      expect(readAxSessionCheckpoint(runtime.checkpointJson).credentialGuest?.appServer?.phase).toBe("starting");
      return process;
    });
    const getAppServer = vi.fn<AxGuestClient["getProcess"]>(async () => process);
    const launchAppServer = { ...provision, guest: { writeFile: writeLaunch, startProcess: startAppServer, getProcess: getAppServer } };
    await expect(startOrRecoverAxCredentialAppServer({ ...launchAppServer, launch: {
      reservation, upload: { execution: { ...appPrepared.execution, task: prepared.execution.task }, request: sealedRequest.toString() },
    } })).rejects.toThrow("execution changed");
    const appRunning = await startOrRecoverAxCredentialAppServer({ ...launchAppServer, launch: {
      reservation, upload: { execution: appPrepared.execution, request: sealedRequest.toString() },
    } });
    expect(appRunning).toMatchObject({ phase: "running", processId: process.processId });
    expect(await startOrRecoverAxCredentialAppServer(launchAppServer)).toEqual(appRunning);
    expect(startAppServer).toHaveBeenCalledTimes(1);
    expect(writeLaunch).toHaveBeenCalledTimes(1);
    expect(getAppServer.mock.calls).toEqual([[bound.task, process.processId, provision.signal]]);
    const startRelay = vi.fn<AxGuestClient["startProcess"]>().mockResolvedValue({ ...process, processId: "workspace-relay" });
    const stopRelay = vi.fn<AxGuestClient["stopProcess"]>().mockResolvedValue({ ...process,
      processId: "workspace-relay", state: "PROCESS_STATE_EXITED" });
    const relayWrite = vi.fn<AxGuestClient["writeProcessInput"]>().mockResolvedValue(undefined);
    const followRelay = vi.fn<AxGuestClient["followProcess"]>(async (_ref, _id, options) => {
      await options.onOutput?.("stdout", Buffer.from(`ready ${AX_CODEX_WORKSPACE_RELAY_PORT}\ndata cmVwbHk=\nend\n`), { stdout: 0, stderr: 0 });
      return { process: { ...process, processId: "workspace-relay", state: "PROCESS_STATE_EXITED" },
        offsets: { stdout: 0, stderr: 0 } };
    });
    const relayInput = { ...provision, role: "workspace" as const,
      guest: { startProcess: startRelay, stopProcess: stopRelay, followProcess: followRelay, writeProcessInput: relayWrite },
    };
    const relay = await startAxCodexGuestRelay(relayInput);
    const received: Buffer[] = [];
    relay.stream.on("data", (chunk: Buffer) => received.push(chunk));
    const complete = Promise.all([once(relay.stream, "finish"), once(relay.stream, "end")]);
    relay.stream.end("input");
    await complete;
    expect(relay.port).toBe(AX_CODEX_WORKSPACE_RELAY_PORT);
    expect(terminal.request).toContain(`ws://127.0.0.1:${relay.port}`);
    expect(Buffer.concat(received).toString()).toBe("reply");
    expect(startRelay).toHaveBeenCalledWith(prepared.execution.task, expect.objectContaining({
      command: ["node", "/opt/ci-agent/ax-codex-session-relay.mjs", "workspace", String(AX_CODEX_WORKSPACE_RELAY_PORT)],
    }), expect.any(AbortSignal));
    expect(relayWrite.mock.calls.map(([, , frame]) => frame)).toEqual(["data aW5wdXQ=\n", "end\n"]);
    await relay.close();
    expect(stopRelay.mock.calls).toEqual([[prepared.execution.task, "workspace-relay"]]);
    followRelay.mockImplementationOnce(async (_ref, _id, options) => {
      await options.onOutput?.("stdout", Buffer.from(`ready ${AX_CODEX_WORKSPACE_RELAY_PORT + 1}\n`), { stdout: 0, stderr: 0 });
      return { process, offsets: { stdout: 0, stderr: 0 } };
    });
    await expect(startAxCodexGuestRelay(relayInput)).rejects.toThrow("relay could not be observed");
    startRelay.mockClear().mockImplementation(async (_ref, launch) => ({ ...process, processId: launch.command[2]! }));
    stopRelay.mockClear();
    relayWrite.mockClear();
    followRelay.mockImplementation(async (_ref, processId, options) => {
      const listener = processId === "executor-listener";
      const ready = listener ? "ready 42020" : "ready connected";
      const payload = Buffer.from(listener ? "request" : "result").toString("base64");
      await options.onOutput?.("stdout", Buffer.from(`${ready}\ndata ${payload}\n`), { stdout: 0, stderr: 0 });
      await new Promise<void>(resolve => {
        if (options.signal?.aborted) resolve();
        else options.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { process: { ...process, processId, state: "PROCESS_STATE_EXITED" }, offsets: { stdout: 0, stderr: 0 } };
    });
    const executorInput = { ...relayInput, workspace };
    await expect(startAxCodexGuestRelay({ ...executorInput, role: "workspace-executor",
      workspace: `${workspace}-other` })).rejects.toThrow("workspace does not belong to the Session");
    expect(startRelay).not.toHaveBeenCalled();
    const executor = await startAxCodexWorkspaceExecutorRelay(executorInput);
    try {
      expect(startRelay.mock.calls.map(([ref, spec]) => [ref, spec.command.slice(2)])).toEqual([
        [bound.task, ["executor-listener", "42020"]],
        [prepared.execution.task, ["workspace-executor", workspace]],
      ]);
      await vi.waitFor(() => expect(relayWrite.mock.calls.map(([ref, processId, payload]) => [ref, processId, payload]))
        .toEqual(expect.arrayContaining([
          [prepared.execution.task, "workspace-executor", "data cmVxdWVzdA==\n"],
          [bound.task, "executor-listener", "data cmVzdWx0\n"],
        ])));
    } finally { await executor.close(); }
    expect(stopRelay.mock.calls).toEqual(expect.arrayContaining([
      [bound.task, "executor-listener"], [prepared.execution.task, "workspace-executor"],
    ]));
    const unchanged = await ownedAxSessionRuntime(first, owner, true);
    expect(readAxSessionCheckpoint(unchanged.checkpointJson).execution).toEqual(terminal.execution);
    const syncCredential = vi.fn(async () => {});
    await expect(writeAxReservedCredential(first, reservation, syncCredential)).rejects.toThrow("confirmed execution exit");
    expect(syncCredential).not.toHaveBeenCalled();
    let active: AxSessionCheckpoint = { ...ready, revision: 5, credentialGuest: { ...bound, appServer: appRunning } };
    const workspaceProcessId = "proc-workspace-original";
    if (workspacePhase === "running") {
      await checkpointAxSessionRuntime(first, { ...owner, checkpoint: { ...active, phase: "starting", revision: 6 } });
      active = { ...active, phase: "running", revision: 7, processId: workspaceProcessId };
      await checkpointAxSessionRuntime(first, { ...owner, checkpoint: active });
    }
    const binding = { ...archiveBinding, execution: appRunning.execution };
    const rollout = Buffer.from(JSON.stringify({ type: "session_meta", timestamp: "2026-10-02T00:00:00Z",
      payload: { id: "paired-thread", cwd: workspace, source: "vscode" },
    }) + "\n");
    const history = { status: "resumed" as const, sessionId: "paired-thread", files: [{
      path: ".codex/sessions/rollout.jsonl",
      content: Buffer.from(rollout.toString().replace('"vscode"', '"cli"')),
    }] };
    const save = (execution: typeof binding.execution, runOwner: string) =>
      saveAxHistoryArchive(first, { binding: { ...binding, execution }, history, key: archiveKey, runOwner });
    await f.store.closeSession(f.task.id);
    await expect(save(appRunning.execution, owner.runOwner)).rejects.toThrow("archive identity");
    await expect(completeAxUnstartedSessionCleanup(first, { ...owner, checkpoint: active }))
      .rejects.toThrow("confirmed credential Guest retirement");
    await expect(checkpointAxSessionRuntime(first, { ...owner, checkpoint: {
      ...active, revision: active.revision + 1, credentialGuest: { ...active.credentialGuest!, phase: "retired" },
    } })).rejects.toThrow("app-server execution");
    const g = guestFixture(appRunning);
    let workspaceStopped = false;
    const stopProcess = vi.spyOn(g.guest, "stopProcess").mockImplementation(async (ref, processId) => {
      if (ref.name === bound.task.name) {
        expect(processId).toBe(appRunning.processId);
        g.files.completed = true;
        return g.exit;
      }
      expect(ref).toEqual(prepared.execution.task);
      expect(processId).toBe(workspaceProcessId);
      workspaceStopped = true;
      return { ...g.exit, processId, exitCode: 7 };
    });
    const originalReadFile = g.guest.readFile.bind(g.guest);
    const guestReadFile = vi.spyOn(g.guest, "readFile").mockImplementation(async function* (ref, file, signal) {
      if (ref.name === prepared.execution.task.name) {
        expect(ref).toEqual(prepared.execution.task);
        if (!workspaceStopped) throw Object.assign(new Error("Missing workspace exit receipt"), { code: 5 });
        if (file === `${prepared.execution.directory}/result.json`) {
          yield Buffer.from(JSON.stringify({ version: 1, executionId: prepared.execution.executionId,
            requestHash: prepared.execution.requestHash, exitCode: 7 }));
        } else if (file.endsWith(".log")) yield Buffer.alloc(0);
        else throw new Error("Unexpected workspace state read");
        return;
      }
      if (ref.name !== bound.task.name || ref.atespace !== bound.task.atespace) throw new Error("Wrong history Guest");
      if (file === appRunning.execution.requestPath) yield sealedRequest;
      else if (file === `${appRunning.execution.directory}/session-history.json`) {
        yield Buffer.from(JSON.stringify({ version: 1, executionId, requestHash: appRunning.execution.requestHash,
          cwd: workspace, agent: "codex", status: "available", files: [{
            path: ".codex/sessions/rollout.jsonl", sessionId: "paired-thread",
            sha256: createHash("sha256").update(rollout).digest("hex"), content: rollout.toString("base64"),
          }],
        }));
      } else if (file === `${appRunning.execution.directory}/private/.codex/auth.json`) yield refreshedAuth;
      else if (file.startsWith(`${appRunning.execution.directory}/private/`)) {
        throw Object.assign(new Error("No cached credential file"), { code: 5 });
      } else yield* originalReadFile(ref, file, signal);
    });
    let taskPresent = true;
    let actorPresent = true;
    let workspacePresent = true;
    const workspaceImage = "fixture/runner:workspace";
    let remoteImage = `${bound.image}-replacement`;
    const getTask = vi.fn(async (ref: typeof bound.task) => {
      if (ref.name === bound.task.name && taskPresent) {
        return { metadata: bound.task, spec: { image: remoteImage, debug: true, command: ["sleep", "infinity"] } };
      }
      if (ref.name === prepared.execution.task.name && workspacePresent) {
        return { metadata: prepared.execution.task, spec: { image: workspaceImage, debug: true, command: ["sleep", "infinity"] } };
      }
      return undefined;
    });
    const getActor = vi.fn().mockImplementation(async (ref: typeof bound.task) => {
      if (ref.name === bound.task.name && actorPresent) return { metadata: { ...bound.task, uid: bound.actorUid } };
      return undefined;
    });
    const deleteTask = vi.fn(async (ref: typeof bound.task) => {
      if (ref.name === bound.task.name) taskPresent = false;
      else {
        expect(ref).toEqual(prepared.execution.task);
        const runtime = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } });
        const checkpoint = readAxSessionCheckpoint(runtime.checkpointJson);
        expect(checkpoint.credentialGuest?.phase).toBe("retired");
        if (workspacePhase === "running") expect(checkpoint).toMatchObject({ phase: "exited", exitCode: 7 });
        workspacePresent = false;
      }
    });
    const service = new AxOAuthSessions({
      db: first, store: f.store, guest: g.guest, client: { getTask, deleteTask } as unknown as AxClient,
      substrate: { getActor },
      config: { credentialsRoot, ax: { image: workspaceImage }, gitlabUserTokenEncryptionKey: archiveKey.toString("base64") } as AppConfig, delivery: copilotDelivery(f.store),
    });
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    expect(await service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(stopProcess.mock.calls).toEqual([[bound.task, appRunning.processId, 15_000]]);
    expect(deleteTask).not.toHaveBeenCalled();
    const saved = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } });
    const stopped = readAxSessionCheckpoint(saved.checkpointJson);
    expect(stopped.credentialGuest?.appServer).toMatchObject({ phase: "exited", exitCode: 9 });
    const cleanupOwner = { ...f.identity, runOwner: saved.runOwner };
    await expect(save(prepared.execution, cleanupOwner.runOwner)).rejects.toThrow("archive identity");
    const archiveProof = { ...cleanupOwner, execution: appRunning.execution, key: archiveKey };
    expect(await confirmedAxHistoryArchive(first, archiveProof)).toBe(true);
    const archive = await first.axSessionHistoryArchive.findUnique({ where: { bindingKey: axHistoryArchiveKey(binding) } });
    expect(archive).toMatchObject({ executionId, status: "resumed" });
    expect(guestReadFile.mock.calls.every(([ref]) => ref.name === bound.task.name && ref.atespace === bound.task.atespace)).toBe(true);
    const retired: AxSessionCheckpoint = { ...stopped, revision: stopped.revision + 1, credentialGuest: { ...stopped.credentialGuest!, phase: "retired" } };
    await expect(checkpointAxSessionRuntime(first, { ...cleanupOwner, checkpoint: {
      ...retired, credentialGuest: { ...retired.credentialGuest!, actorUid: "4a78f1fc-2302-43e2-ad7b-9806ab7477c1" },
    } })).rejects.toThrow("credential Guest transition");
    if (workspacePhase === "prepared") {
      await expect(checkpointAxSessionRuntime(first, {
        ...cleanupOwner, checkpoint: { ...retired, phase: "starting" },
      })).rejects.toThrow("startup is closed or expired");
    }
    expect(await readFile(authFile)).toEqual(refreshedAuth);
    expect(await first.axCredentialReservation.count({ where: { attemptId: executionId } })).toBe(0);
    expect(syncCredential).not.toHaveBeenCalled();

    const expireClaim = () => first.axSessionRuntime.update({ where: { sessionId: f.session.id },
      data: { runClaimUntil: new Date(0) } });
    remoteImage = bound.image;
    await expireClaim();
    expect(await service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(deleteTask.mock.calls).toEqual([[bound.task]]);
    const afterDelete = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } });
    expect(readAxSessionCheckpoint(afterDelete.checkpointJson).credentialGuest?.phase).toBe("ready");
    actorPresent = false;
    await expireClaim();
    expect(await service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
    expect(deleteTask.mock.calls).toEqual([[bound.task], [prepared.execution.task]]);
    expect(workspacePresent).toBe(false);
    expect(workspaceStopped).toBe(workspacePhase === "running");
    if (workspacePhase === "running") expect(stopProcess.mock.calls).toEqual([
      [bound.task, appRunning.processId, 15_000], [prepared.execution.task, workspaceProcessId],
    ]);
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it.each(["unbound", "bound"] as const)("releases both prepared Guests and a %s reservation before StartProcess", async (binding) => {
    const f = await fixture();
    const prepared: AxSessionCheckpoint = { ...f.prepared, execution: {
      ...f.prepared.execution, executionId: axSessionExecutionId(f.session.id, 7, "agent"),
    } };
    const row = (await claimAxSessionRuntime(first, { ...f.identity, prepared }))!;
    const claim = { ...f.identity, runOwner: row.runOwner };
    const image = `fixture/runner@sha256:${"a".repeat(64)}`;
    const credentialRoute = { ...prepared.execution.task, name: axSessionCredentialGuestName(f.session.id, 7) };
    const actorUid = "eb80b80a-b452-4c84-9ac4-5c228e480bd7";
    const taskFor = (metadata: typeof credentialRoute): AxTask => ({
      apiVersion: "ax.io/v1alpha1", kind: "Task", metadata,
      spec: { image, command: ["sleep", "infinity"], debug: true },
    });
    const live = new Map([[prepared.execution.task.name, taskFor(prepared.execution.task)]]);
    const client = {
      ensureTask: vi.fn(async (task: AxTask) => { live.set(task.metadata.name, task); return task; }),
      waitForReady: vi.fn(async (ref: typeof credentialRoute) => live.get(ref.name)!),
      resumeTask: vi.fn(async (ref: typeof credentialRoute) => live.get(ref.name)!),
      resumePinnedTask: vi.fn(), verifyRunningPinnedActor: vi.fn(),
      getTask: vi.fn(async (ref: typeof credentialRoute) => live.get(ref.name)),
      deleteTask: vi.fn(async (ref: typeof credentialRoute) => { live.delete(ref.name); }),
    };
    const substrate = { getActor: vi.fn().mockImplementation(async (ref: typeof credentialRoute) =>
      ref.name === credentialRoute.name && live.has(ref.name) ? { metadata: { ...ref, uid: actorUid } } : undefined) };
    const ready = await prepareAxCredentialGuest({ db: first, claim, client, substrate, image, timeoutMs: 10_000,
      signal: new AbortController().signal });
    const appServer: RunnerExecutionCheckpoint = { ...prepared, execution: { ...prepared.execution, task: credentialRoute,
      executionId: axSessionExecutionId(f.session.id, 7, "app-server"),
    } };
    const reserve = { ...claim, session: f.identity, attemptId: appServer.execution.executionId,
      key: axNativeCredentialKey("codex", "fixture-prepared-credential") };
    const reservation = (await acquireAxCredentialReservation(first, reserve))!;
    if (binding === "bound") {
      await checkpointAxSessionRuntime(first, { ...claim, checkpoint: {
        ...ready, revision: ready.revision + 1, credentialGuest: { ...ready.credentialGuest!, appServer },
      } });
      await bindAxCredentialExecution(first, { ...reserve, token: reservation.token }, appServer.execution);
    }
    const g = guestFixture(appServer);
    const readGuest = vi.spyOn(g.guest, "readFile");
    const service = new AxOAuthSessions({ db: first, store: f.store, guest: g.guest,
      client: client as unknown as AxClient, substrate, config: { ax: { image } } as AppConfig,
      delivery: copilotDelivery(f.store),
    });
    await f.store.closeSession(f.task.id);
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });

    expect(await service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
    expect(client.deleteTask.mock.calls).toEqual([[credentialRoute], [prepared.execution.task]]);
    expect(g.start).not.toHaveBeenCalled();
    expect(g.stop).not.toHaveBeenCalled();
    expect(readGuest).not.toHaveBeenCalled();
    expect(await first.axCredentialReservation.count({ where: { attemptId: reserve.attemptId } })).toBe(0);
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it.each(["current", "legacy"] as const)("reclaims a planned %s credential Guest only after both controllers confirm absence", async nameFormat => {
    const f = await fixture();
    const prepared: AxSessionCheckpoint = { ...f.prepared, execution: {
      ...f.prepared.execution, executionId: axSessionExecutionId(f.session.id, 7, "agent"),
    } };
    const row = (await claimAxSessionRuntime(first, { ...f.identity, prepared }))!;
    const name = nameFormat === "legacy" ? `${prepared.execution.task.name}-auth` : axSessionCredentialGuestName(f.session.id, 7);
    const route = { name, atespace: prepared.execution.task.atespace };
    await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: row.runOwner, checkpoint: {
      ...prepared, revision: 1, credentialGuest: {
        task: route, image: `fixture/runner@sha256:${"a".repeat(64)}`, phase: "planned",
      },
    } });
    await f.store.closeSession(f.task.id);
    const getTask = vi.fn().mockResolvedValue(undefined);
    const deleteTask = vi.fn().mockResolvedValue(undefined);
    const getActor = vi.fn().mockResolvedValueOnce({ metadata: route }).mockResolvedValue(undefined);
    const service = new AxOAuthSessions({
      db: first, store: f.store, guest: guestFixture(prepared).guest,
      client: { getTask, deleteTask } as unknown as AxClient, substrate: { getActor },
      config: {} as AppConfig, delivery: copilotDelivery(f.store),
    });
    const expireClaim = () => first.axSessionRuntime.update({
      where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) },
    });
    await expireClaim();
    expect(await service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(deleteTask).not.toHaveBeenCalled();
    await expireClaim();
    expect(await service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
    expect(getActor.mock.calls).toEqual([[route], [route]]);
    expect(deleteTask.mock.calls).toEqual([[prepared.execution.task]]);
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it("redacts both rotated AX Git credentials after another replica advances the terminal checkpoint", async () => {
    const f = await fixture();
    const prepared = { ...f.prepared, execution: { ...f.prepared.execution, executionId: axSessionExecutionId(f.session.id, 7, "agent") } };
    const owner = { ...f.identity, runOwner: (await claimAxSessionRuntime(first, { ...f.identity, prepared }))!.runOwner };
    const starting = { ...prepared, revision: 1, phase: "starting" as const };
    const running = { ...starting, revision: 2, phase: "running" as const, processId: "original" };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: starting });
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: running });
    const key = randomBytes(32);
    const oldOAuth = "synthetic-oauth-before-rotation";
    const newOAuth = "synthetic-oauth-rotated-by-another-replica";
    await expect(recordAxSessionGitFingerprint(first, f.identity, fingerprintAxGitCredential(key, f.session.id, oldOAuth)!)).resolves.toBe(true);
    await expect(recordAxSessionGitFingerprint(second, f.identity, fingerprintAxGitCredential(key, f.session.id, newOAuth)!)).resolves.toBe(true);
    await checkpointAxSessionRuntime(second, { ...owner, checkpoint: { ...running, revision: 3 } });
    const current = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } });
    expect(JSON.stringify(current.checkpointJson)).not.toContain(oldOAuth);
    expect(JSON.stringify(current.checkpointJson)).not.toContain(newOAuth);
    const fingerprints = axSessionGitFingerprints(current.checkpointJson);
    expect(fingerprints).toHaveLength(2);
    const match = matchAxGitFingerprints(key, f.session.id, fingerprints);
    const output = createAxSessionOutput({ guest: guestFixture(prepared).guest, execution: prepared.execution, agent: "codex",
      secrets: [], readNativeFiles: false, readGitMatch: async () => match });
    const firstBytes = await output.preview("stdout", Buffer.from(`config=${oldOAuth.slice(0, 12)}`));
    expect(firstBytes.data.toString()).toBe("config=");
    expect(firstBytes.heldBytes).toBe(12);
    firstBytes.commit();
    const rest = `${oldOAuth.slice(12)} later=${newOAuth} done!\n`;
    const secondBytes = await output.preview("stdout", Buffer.from(rest), true);
    expect(secondBytes.data.toString()).toBe("[REDACTED] later=[REDACTED] done!\n");
    expect(redactAxGitFingerprints(`history ${oldOAuth} ${newOAuth}`, match)).toBe("history [REDACTED] [REDACTED]");
    await f.store.closeSession(f.task.id);
    await expect(recordAxSessionGitFingerprint(second, f.identity, fingerprints[0]!)).resolves.toBe(false);
  });

  it("fences an AX startup failure against another replica's Session claim", async () => {
    const claimed = await fixture();
    await claimed.claim();
    const otherReplica = new PrismaTaskStore(second);
    const { taskId, sessionId, gitlabUserId } = claimed.identity;

    await expect(otherReplica.closeUnclaimedAxSession(taskId, sessionId, gitlabUserId)).resolves.toBeUndefined();
    expect((await claimed.store.getSession(taskId))?.status).toBe("OPEN");
  });

  it("closes an unclaimed failed AX startup before a subsequent runtime claim", async () => {
    const unclaimed = await fixture();
    const otherReplica = new PrismaTaskStore(second);
    await expect(otherReplica.closeUnclaimedAxSession(unclaimed.task.id, unclaimed.session.id, 7))
      .resolves.toMatchObject({ status: "CLOSED" });
    await expect(unclaimed.claim()).rejects.toThrow("requires an open session");
  });

  it("keeps a pending PTY resize across owner reclaim and refuses birth replacement or helper replay", async () => {
    const f = await fixture();
    const prepared: AxSessionCheckpoint = { ...f.prepared, sandboxImage: `fixture/runner@sha256:${"a".repeat(64)}` };
    const row = (await claimAxSessionRuntime(first, { ...f.identity, prepared }))!, owner = { ...f.identity, runOwner: row.runOwner };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: { ...prepared, phase: "starting", revision: 1 } });
    let cp: AxSessionCheckpoint = { ...prepared, phase: "running", processId: "pty-session-process", revision: 2 };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: cp });
    const terminal = syntheticAxSessionTerminal(cp);
    cp = { ...cp, revision: 3, terminalPty: terminal }; await checkpointAxSessionRuntime(first, { ...owner, checkpoint: cp });
    const upload = planAxExecution(cp.execution.task, { executionId: "pty-12345678-1234-1234-1234-123456789abc", workspace: `${cp.execution.directory}/pty`,
      command: ["node", "synthetic-helper"], cwd: "/workspace" });
    cp = { ...cp, revision: 4, terminalPty: { ...terminal, resize: { phase: "pending", execution: upload.execution, sequence: 1, cols: 189, rows: 64 } } };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: cp });
    await expect(checkpointAxSessionRuntime(first, { ...owner, checkpoint: { ...cp, revision: 5, terminalPty: terminal } })).rejects.toThrow("discard");
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    const reclaimed = (await claimAxSessionRuntime(second, f.identity))!;
    expect(readAxSessionCheckpoint(reclaimed.checkpointJson)).toEqual(cp);
    const changed = structuredClone(cp); changed.revision++; changed.terminalPty!.binding.native.startTicks = "999";
    await expect(checkpointAxSessionRuntime(second, { ...f.identity, runOwner: reclaimed.runOwner, checkpoint: changed })).rejects.toThrow("replace");
    const g = guestFixture(cp), cleanup = vi.fn(async () => {});
    g.stop.mockImplementation(async () => ({ ...g.exit, processId: cp.processId! }));
    const p = await startOrRecoverAxSession({ ...f.identity, runOwner: reclaimed.runOwner, db: second, guest: g.guest,
      timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup });
    expect(() => p.write("no replay")).toThrow("unconfirmed"); expect(() => p.resize(189, 64)).toThrow("unconfirmed");
    expect(g.start).not.toHaveBeenCalled(); expect(g.write).not.toHaveBeenCalled();
    await expect(p.terminate()).rejects.toThrow("cleanup remains fenced"); expect(cleanup).not.toHaveBeenCalled(); await p.detach();
    expect(readAxSessionCheckpoint((await second.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } })).checkpointJson)).toEqual(cp);
    const exited = { ...cp, revision: 5, phase: "exited" as const, exitCode: 9 };
    const current = { ...f.identity, runOwner: reclaimed.runOwner };
    await checkpointAxSessionRuntime(second, { ...current, checkpoint: exited });
    await expect(completeAxSessionCleanup(second, { ...current, checkpoint: exited })).rejects.toThrow("cleanup remains fenced");
    await f.store.closeSession(f.task.id);
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    await expect(reconcileExitedAxSession({ ...f.identity, db: first, cleanup })).rejects.toThrow("cleanup remains fenced");
    expect(cleanup).not.toHaveBeenCalled();
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    const service = new AxOAuthSessions({ db: first, store: f.store, guest: g.guest, client: {} as AxClient, config: {} as AppConfig, delivery: copilotDelivery(f.store) });
    expect(await service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(g.stop).toHaveBeenCalledOnce(); expect(g.start).not.toHaveBeenCalled(); expect(await first.axSessionRuntime.count()).toBe(1);
  });

  it.each(["closed", "expired"] as const)("rejects input and new geometry for a %s Session even when renewal still owns cleanup", async lifecycle => {
    const f = await fixture(), g = guestFixture(f.prepared);
    const p = await startOrRecoverAxSession({ ...f.identity, db: first, guest: g.guest, prepared: f.prepared,
      timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup: async () => {} });
    const transport = vi.fn(); p.on("transportError", transport);
    if (lifecycle === "closed") await f.store.closeSession(f.task.id);
    else await first.agentSession.update({ where: { id: f.session.id }, data: { expiresAt: new Date(0) } });
    const rejected = new Promise(resolve => p.once("transportError", resolve));
    p.write("denied input"); await rejected;
    expect(g.write).not.toHaveBeenCalled(); expect(transport).toHaveBeenCalled(); await p.detach();
    expect(await first.axSessionRuntime.count()).toBe(1); expect(g.stop).not.toHaveBeenCalled();
  });

  it.each(["closed", "expired"] as const)("observes a saved resize receipt for a %s Session without treating it as native stop proof", async lifecycle => {
    const f = await fixture(), image = `fixture/runner@sha256:${"a".repeat(64)}`;
    const prepared: AxSessionCheckpoint = { ...f.prepared, sandboxImage: image,
      execution: { ...f.prepared.execution, executionId: axSessionExecutionId(f.session.id, 7, "agent") } };
    const row = (await claimAxSessionRuntime(first, { ...f.identity, prepared }))!, owner = { ...f.identity, runOwner: row.runOwner };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: { ...prepared, phase: "starting", revision: 1 } });
    let cp: AxSessionCheckpoint = { ...prepared, phase: "running", processId: "pty-session-process", revision: 2 };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: cp });
    cp = { ...cp, revision: 3, terminalPty: syntheticAxSessionTerminal(cp) };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: cp });
    const upload = planAxExecution(cp.execution.task, { executionId: "pty-12345678-1234-1234-1234-123456789abc", workspace: `${cp.execution.directory}/pty`,
      command: ["node", "synthetic-helper"], cwd: "/workspace" });
    cp = { ...cp, revision: 4, terminalPty: { ...cp.terminalPty!, resize: { phase: "pending", execution: upload.execution, sequence: 1, cols: 189, rows: 64 } } };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: cp });
    if (lifecycle === "closed") await f.store.closeSession(f.task.id);
    else await first.agentSession.update({ where: { id: f.session.id }, data: { expiresAt: new Date(0) } });
    const nextIntent = { ...cp, revision: 5, terminalPty: { ...cp.terminalPty!, resize: { ...cp.terminalPty!.resize!, sequence: 2 } } };
    await expect(checkpointAxSessionRuntime(first, { ...owner, checkpoint: nextIntent })).rejects.toThrow();
    const g = guestFixture(cp), read = vi.fn();
    g.guest.readFile = async function* (_ref, filename) {
      read(filename);
      if (filename === `${upload.execution.directory}/result.json`) yield Buffer.from(JSON.stringify({ version: 1, executionId: upload.execution.executionId, requestHash: upload.execution.requestHash, exitCode: 0 }));
      else if (filename === `${upload.execution.directory}/stdout.log`) yield Buffer.from(JSON.stringify({ version: 1, operation: "resize", result: { cols: 189, rows: 64 } }));
      else if (filename === `${upload.execution.directory}/stderr.log`) yield Buffer.alloc(0);
      else throw Object.assign(new Error("native stop/request proof unavailable"), { code: 5 });
    };
    const client = { getTask: vi.fn(async () => ({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: cp.execution.task,
      spec: { image, command: ["sleep", "infinity"], debug: true } })), deleteTask: vi.fn() } as unknown as AxClient;
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    const service = new AxOAuthSessions({ db: first, store: f.store, guest: g.guest, client, config: { ax: { image } } as AppConfig, delivery: copilotDelivery(f.store) });
    expect(await service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    const saved = readAxSessionCheckpoint((await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } })).checkpointJson);
    expect(saved.terminalPty?.resize?.phase).toBe("confirmed");
    expect({ ...saved, revision: cp.revision, terminalPty: cp.terminalPty }).toEqual(cp);
    expect(g.start).not.toHaveBeenCalled(); expect(g.stop).not.toHaveBeenCalled(); expect(client.deleteTask).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith(`${upload.execution.directory}/result.json`);
    expect(await first.axSessionRuntime.count()).toBe(1);
  });

  async function unconfirmedResizeFixture(exactAgent = false) {
    const f = await fixture(), image = `fixture/runner@sha256:${"a".repeat(64)}`;
    const prepared: AxSessionCheckpoint = { ...f.prepared, sandboxImage: image, ...(exactAgent ? {
      execution: { ...f.prepared.execution, executionId: axSessionExecutionId(f.session.id, f.identity.gitlabUserId, "agent") },
    } : {}) };
    const row = (await claimAxSessionRuntime(first, { ...f.identity, prepared }))!, owner = { ...f.identity, runOwner: row.runOwner };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: { ...prepared, phase: "starting", revision: 1 } });
    let cp: AxSessionCheckpoint = { ...prepared, phase: "running", processId: "pty-session-process", revision: 2 };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: cp });
    cp = { ...cp, revision: 3, terminalPty: syntheticAxSessionTerminal(cp) };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: cp });
    const upload = planAxExecution(cp.execution.task, { executionId: "pty-12345678-1234-1234-1234-123456789abc", workspace: `${cp.execution.directory}/pty`,
      command: ["node", "synthetic-helper"], cwd: "/workspace" });
    // Dispatched helper whose StartProcess reply was lost: no result.json ever appears.
    cp = { ...cp, revision: 4, terminalPty: { ...cp.terminalPty!, resize: { phase: "pending", execution: upload.execution, sequence: 1, cols: 189, rows: 64 } } };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: cp });
    return { f, image, owner, cp, upload };
  }

  it.each(["lost delete reply", "missing sandbox", "different sandbox", "unconfirmed workspace start", "active owner"] as const)(
    "reconciles a CLOSED prepared workspace safely: %s", async scenario => {
      const f = await fixture(true, false, "opencode");
      const image = `fixture/runner@sha256:${"a".repeat(64)}`;
      const checkpoint: AxSessionCheckpoint = { ...f.prepared, sandboxImage: image, execution: {
        ...f.prepared.execution, executionId: axSessionExecutionId(f.session.id, 7, "workspace"),
      } };
      const claimed = (await claimAxSessionRuntime(first, { ...f.identity, prepared: checkpoint }))!;
      if (scenario === "unconfirmed workspace start") {
        await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: claimed.runOwner,
          checkpoint: { ...checkpoint, revision: 1, phase: "starting" } });
      }
      await f.store.closeSession(f.task.id, f.session.id);
      const expire = () => first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
      if (scenario !== "active owner") await expire();

      let deleted = false;
      const getTask = vi.fn(async () => deleted || scenario === "missing sandbox" ? undefined : {
        apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: checkpoint.execution.task,
        spec: { image: scenario === "different sandbox" ? `fixture/runner@sha256:${"b".repeat(64)}` : image,
          command: ["sleep", "infinity"], debug: true },
        status: { phase: "Resuming" },
      });
      const deleteTask = vi.fn(async () => {
        const before = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } });
        expect(readAxSessionCheckpoint(before.checkpointJson)).toEqual({ ...checkpoint, revision: 1, workspaceDeleteIntent: true });
        deleted = true;
        throw new Error("synthetic lost DeleteTask acknowledgement");
      });
      const client = { getTask, deleteTask } as unknown as AxClient;
      const g = guestFixture(checkpoint);
      const adapter = (db: PrismaClient) => new AxOAuthSessions({
        db, store: f.store, guest: g.guest, client, config: { ax: { image } } as AppConfig, delivery: copilotDelivery(f.store),
      });
      const cleanup = await adapter(second).reconcile();
      expect(cleanup).toEqual({ cleaned: 0, retained: scenario === "active owner" ? 0 : 1 });
      expect(g.start).not.toHaveBeenCalled();
      expect(g.stop).not.toHaveBeenCalled();
      const retained = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } });
      if (scenario !== "lost delete reply") {
        expect(deleteTask).not.toHaveBeenCalled();
        expect(readAxSessionCheckpoint(retained.checkpointJson).workspaceDeleteIntent).toBeUndefined();
        return;
      }
      expect(deleteTask).toHaveBeenCalledTimes(1);
      expect(deleteTask).toHaveBeenCalledWith(checkpoint.execution.task);
      expect(retained.runOwner).not.toBe(claimed.runOwner);
      await expire();
      expect(await adapter(first).reconcile()).toEqual({ cleaned: 1, retained: 0 });
      expect(deleteTask).toHaveBeenCalledTimes(1);
      expect(await first.axSessionRuntime.count()).toBe(0);
      expect((await f.store.getSession(f.task.id))?.status).toBe("CLOSED");
      const reopened = await f.store.createSession(f.task.id, "opencode", undefined, f.session.expiresAt, { freshAxIdentity: true });
      expect(reopened.id).not.toBe(f.session.id);
    },
  );

  it("reads only the current owner's confirmed AX terminal size for an open Session", async () => {
    const { f, owner, cp } = await unconfirmedResizeFixture();
    const { guest } = guestFixture(cp);
    const service = new AxOAuthSessions({ db: first, store: f.store, guest, client: {} as AxClient,
      config: {} as AppConfig, delivery: copilotDelivery(f.store) });
    expect(await service.readTerminalSize(f.task.id, 7)).toBeUndefined();
    const terminal = cp.terminalPty!;
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: {
      ...cp, revision: cp.revision + 1, terminalPty: { ...terminal, resize: { ...terminal.resize!, phase: "confirmed" } },
    } });
    expect(await service.readTerminalSize(f.task.id, 7)).toEqual({ cols: 189, rows: 64 });
    expect(await service.readTerminalSize(f.task.id, 8)).toBeUndefined();
    await f.store.closeSession(f.task.id);
    expect(await service.readTerminalSize(f.task.id, 7)).toBeUndefined();
  });

  it("completes a closed Session past an unconfirmed resize only after its agent is stopped", async () => {
    const { f, owner, cp } = await unconfirmedResizeFixture();
    await f.store.closeSession(f.task.id);
    await expect(completeAxSessionCleanup(first, { ...owner, checkpoint: cp })).rejects.toThrow("cleanup remains fenced");
    const exited = { ...cp, revision: 5, phase: "exited" as const, exitCode: 9 };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: exited });
    await completeAxSessionCleanup(first, { ...owner, checkpoint: exited });
    expect(await first.axSessionRuntime.count()).toBe(0);
    expect((await f.store.getSession(f.task.id))!.status).toBe("CLOSED");
  });

  it("keeps an OPEN Session with a stopped agent fenced behind an unconfirmed resize", async () => {
    const { owner, cp } = await unconfirmedResizeFixture();
    const exited = { ...cp, revision: 5, phase: "exited" as const, exitCode: 9 };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: exited });
    await expect(completeAxSessionCleanup(first, { ...owner, checkpoint: exited })).rejects.toThrow("cleanup remains fenced");
    expect(await first.axSessionRuntime.count()).toBe(1);
  });

  it("preserves a closed AX Session's pending resize without Guest reads during an incomplete strict stop", async () => {
    const { f, image, owner, cp } = await unconfirmedResizeFixture(true);
    const exited = { ...cp, revision: cp.revision + 1, phase: "exited" as const, exitCode: 9 };
    await checkpointAxSessionRuntime(first, { ...owner, checkpoint: exited });
    await f.store.closeSession(f.task.id);
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    const g = guestFixture(exited);
    const read = vi.spyOn(g.guest, "readFile");
    const getTask = vi.fn(async () => ({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: cp.execution.task,
      spec: { image, command: ["sleep", "infinity"], debug: true },
      status: { phase: "Terminating", strictStop: { completed: false, identity: {
        operationId: "00000000-0000-4000-8000-000000000001", actorUid: "11111111-1111-4111-8111-111111111111",
        workerUid: "22222222-2222-4222-8222-222222222222", workerPodUid: "33333333-3333-4333-8333-333333333333",
        actorTemplateUid: "44444444-4444-4444-8444-444444444444",
      } } },
    }));
    const deleteTask = vi.fn();
    const service = new AxOAuthSessions({ db: first, store: f.store, guest: g.guest,
      client: { getTask, deleteTask } as unknown as AxClient, config: { ax: { image } } as AppConfig, delivery: copilotDelivery(f.store) });

    expect(await service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(getTask).toHaveBeenCalledOnce();
    expect(getTask).toHaveBeenCalledWith(cp.execution.task);
    expect(read).not.toHaveBeenCalled();
    expect(g.start).not.toHaveBeenCalled();
    expect(g.stop).not.toHaveBeenCalled();
    expect(deleteTask).not.toHaveBeenCalled();
    const saved = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } });
    expect(readAxSessionCheckpoint(saved.checkpointJson)).toEqual(exited);
  });

  it.each(["missing receipt", "failed helper"] as const)(
    "stops and retires the exact closed Session after resize: %s", async outcome => {
      const { f, image, cp, upload } = await unconfirmedResizeFixture();
      await f.store.closeSession(f.task.id);
      const g = guestFixture(cp), read = vi.fn();
      const readFile = g.guest.readFile.bind(g.guest);
      g.guest.readFile = async function* (ref, filename, signal) {
        read(filename);
        if (filename.startsWith(upload.execution.directory)) {
          if (outcome === "missing receipt") throw Object.assign(new Error("resize helper left no receipt"), { code: 5 });
          if (filename.endsWith("/result.json")) {
            yield Buffer.from(JSON.stringify({
              version: 1, executionId: upload.execution.executionId, requestHash: upload.execution.requestHash, exitCode: 1,
            }));
          } else if (filename.endsWith("/stderr.log")) {
            yield Buffer.from("resize stopped after the Session closed");
          } else {
            yield Buffer.alloc(0);
          }
          return;
        }
        yield* readFile(ref, filename, signal);
      };
      let deleted = false;
      const client = { getTask: vi.fn(async () => deleted ? undefined : ({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: cp.execution.task,
        spec: { image, command: ["sleep", "infinity"], debug: true } })), deleteTask: vi.fn(async () => { deleted = true; }) } as unknown as AxClient;
      await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
      const service = new AxOAuthSessions({ db: first, store: f.store, guest: g.guest, client, config: { ax: { image } } as AppConfig, delivery: copilotDelivery(f.store) });
      expect(await service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
      expect(read).toHaveBeenCalledWith(`${upload.execution.directory}/result.json`);
      expect(g.stop).toHaveBeenCalledOnce(); expect(g.start).not.toHaveBeenCalled(); expect(g.write).not.toHaveBeenCalled();
      expect(client.deleteTask).toHaveBeenCalledOnce();
      expect(await first.axSessionRuntime.count()).toBe(0);
    });

  it("isolates persisted Session proxy tokens from business rotation and migrates existing tokens unchanged", async () => {
    const f = await fixture();
    const service = createProxyTaskTokenService(f.store);
    const business = await service.issue({ taskId: f.task.id, credentialId: "business-credential" });
    const before = await f.store.getProxyTaskToken(business.tokenHash);
    await changeSchema('ALTER TABLE "ProxyTaskToken" DROP COLUMN "sessionId"');
    await changeSchema('ALTER TABLE "ProxyTaskToken" DROP COLUMN "gitlabUserId"');
    const migration = await readFile(new URL("../apps/server/prisma/migrations/20261002100000_session_proxy_token_scope/migration.sql", import.meta.url), "utf8");
    for (const sql of migration.split(";").filter(value => value.trim())) await changeSchema(sql);
    expect(await f.store.getProxyTaskToken(business.tokenHash)).toEqual(before);
    const scope = { id: f.session.id, gitlabUserId: 7, accessTokenExpiresAt: new Date(Date.now() + 30_000).toISOString() };
    const user = await service.issue({ taskId: f.task.id, credentialId: "user-credential", session: scope });
    const rotated = await service.issue({ taskId: f.task.id, credentialId: "user-credential", session: scope });
    expect(await service.resolve(user.token)).toBeUndefined();
    expect(await service.resolve(business.token)).toBeDefined();
    expect(await service.resolve(rotated.token)).toEqual({ taskId: f.task.id, credentialId: "user-credential", sessionId: f.session.id });
    expect(rotated.expiresAt).toBe(scope.accessTokenExpiresAt);
    expect(await service.revoke({ taskId: f.task.id })).toBe(1);
    expect(await service.resolve(rotated.token)).toBeDefined();
    await f.store.closeSession(f.task.id);
    expect(await service.resolve(rotated.token)).toBeUndefined();
    expect(await service.revoke({ tokenHash: rotated.tokenHash })).toBe(1);
    expect(await service.revoke({ tokenHash: rotated.tokenHash })).toBe(0);
  });

  it("allows only one concurrent client and fences stale owner/revision after reclaim", async () => {
    const f = await fixture();
    const claims = await Promise.all([claimAxSessionRuntime(first, { ...f.identity, prepared: f.prepared }), claimAxSessionRuntime(second, { ...f.identity, prepared: f.prepared })]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const owner = claims.find(Boolean)!;
    const input = { ...f.identity, runOwner: owner.runOwner };
    const starting = { ...f.prepared, revision: 1, phase: "starting" as const };
    await checkpointAxSessionRuntime(first, { ...input, checkpoint: starting });
    await expect(checkpointAxSessionRuntime(second, { ...input, checkpoint: starting })).rejects.toThrow("checkpoint");
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    const replacement = (await claimAxSessionRuntime(second, f.identity))!;
    expect(readAxSessionCheckpoint(replacement.checkpointJson)).toEqual(starting);
    expect(replacement.runOwner).not.toBe(owner.runOwner);
    await expect(renewAxSessionRuntime(first, input)).rejects.toThrow("live runtime claim");
    await expect(checkpointAxSessionRuntime(first, { ...input, checkpoint: { ...starting, revision: 2, phase: "unconfirmed" } })).rejects.toThrow("live runtime claim");
    await expect(checkpointAxSessionRuntime(second, { ...f.identity, runOwner: replacement.runOwner, checkpoint: { ...f.prepared, revision: 2 } })).rejects.toThrow("replay");
  });

  it.each(["closed", "expired"] as const)("reports a %s Session to its current owner while preserving the cleanup lease", async lifecycle => {
    const f = await fixture(), row = await f.claim(), input = { ...f.identity, runOwner: row.runOwner };
    expect(await renewAxSessionRuntime(first, input)).toBe(true);
    if (lifecycle === "closed") await f.store.closeSession(f.task.id, f.session.id, 7);
    else await first.agentSession.update({ where: { id: f.session.id }, data: { expiresAt: new Date(0) } });
    expect(await renewAxSessionRuntime(first, input)).toBe(false);
    const saved = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } });
    const [{ now }] = await first.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
    expect(saved.runOwner).toBe(row.runOwner);
    expect(saved.runClaimUntil.getTime()).toBeGreaterThan(now!.getTime());
    expect(saved.checkpointJson).toEqual(row.checkpointJson);
    expect(await claimAxSessionRuntime(second, { ...f.identity, allowClosed: true })).toBeUndefined();
  });

  it("preserves durable AX Sessions at startup across every phase while retaining legacy close and expiry", async () => {
    const f = await fixture(), owner = await f.claim();
    const legacy = await f.store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 2, pathWithNamespace: "test/legacy" }, payload: {} });
    await f.store.createSession(legacy.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString());
    expect(await f.store.closeOpenSessions()).toEqual([legacy.id]);
    expect((await f.store.getSession(legacy.id))?.status).toBe("CLOSED");
    let checkpoint = f.prepared;
    for (const phase of ["prepared", "starting", "running", "unconfirmed", "exited"] as const) {
      if (phase !== "prepared") {
        checkpoint = { ...checkpoint, phase, revision: checkpoint.revision + 1,
          ...(phase === "running" ? { processId: "saved-startup-process" } : {}), ...(phase === "exited" ? { exitCode: 0 } : {}) };
        await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: owner.runOwner, checkpoint });
      }
      const before = await first.agentSession.findUnique({ where: { id: f.session.id }, include: { axRuntime: true } });
      expect(await new PrismaTaskStore(second).closeOpenSessions()).toEqual([]);
      expect(await first.agentSession.findUnique({ where: { id: f.session.id }, include: { axRuntime: true } })).toEqual(before);
    }
    await first.agentSession.update({ where: { id: f.session.id }, data: { expiresAt: new Date(0) } });
    expect(await f.store.closeOpenSessions()).toEqual([]);
    expect((await f.store.getSession(f.task.id))?.status).toBe("OPEN");
    const expiry = new Date(0).toISOString();
    const [left, right] = await Promise.all([
      f.store.closeExpiredOpenSessions(new Date().toISOString()),
      new PrismaTaskStore(second).closeExpiredOpenSessions(new Date().toISOString()),
    ]);
    expect([...left, ...right]).toEqual([{ id: f.session.id, taskId: f.task.id, expiresAt: expiry, createdAt: f.session.createdAt }]);
    expect((await f.store.getSession(f.task.id))?.status).toBe("CLOSED");
    const audits = await f.store.listAuditEvents({ taskId: f.task.id, actions: ["session_close"] });
    expect(audits).toEqual([expect.objectContaining({ source: "system", result: "expired",
      detail: JSON.stringify({ sessionId: f.session.id, openedAt: f.session.createdAt, expiresAt: expiry, via: "sweep" }) })]);
    expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.checkpointJson)).toEqual(checkpoint);
  });

  it("writes one deadline audit when the owned AX heartbeat wins before the expiry sweep", async () => {
    const f = await fixture(), owner = await f.claim();
    const expiresAt = new Date(0);
    await first.agentSession.update({ where: { id: f.session.id }, data: { expiresAt } });
    const identity = { ...f.identity, runOwner: owner.runOwner };
    await expect(renewAxSessionRuntime(first, identity)).resolves.toBe(false);
    await expect(renewAxSessionRuntime(second, identity)).resolves.toBe(false);
    await expect(f.store.closeExpiredOpenSessions(new Date().toISOString())).resolves.toEqual([]);
    expect(await f.store.listAuditEvents({ taskId: f.task.id, actions: ["session_close"] })).toEqual([
      expect.objectContaining({ result: "expired", source: "system", detail: JSON.stringify({
        sessionId: f.session.id, openedAt: f.session.createdAt, expiresAt: expiresAt.toISOString(), via: "ax_heartbeat",
      }) }),
    ]);
  });

  it.each(["sweep", "startup"] as const)("never closes or audits a Docker Session reopened after a %s scan selected its predecessor", async source => {
    const store = new PrismaTaskStore(first);
    const other = new PrismaTaskStore(second);
    const task = await store.createTask({
      trigger: "SLASH_REVIEW", agent: "codex", project: { id: 2, pathWithNamespace: "test/docker" }, payload: {},
    });
    const old = await store.createSession(task.id, "codex", "legacy", new Date(0).toISOString());
    await store.bindSessionUser(task.id, 7, "alice");
    let selected!: () => void, proceed!: () => void;
    const snapshot = new Promise<void>(resolve => { selected = resolve; });
    const released = new Promise<void>(resolve => { proceed = resolve; });
    const expiryClient: PrismaTaskStoreClient = first;
    const original = expiryClient.agentSession.findMany.bind(expiryClient.agentSession);
    const spy = vi.spyOn(expiryClient.agentSession, "findMany").mockImplementationOnce(async args => {
      const rows = await original(args);
      selected();
      await released;
      return rows;
    });
    const now = new Date().toISOString();
    const expiring = source === "startup" ? store.closeOpenSessions(now) : store.closeExpiredOpenSessions(now);
    try {
      await snapshot;
      await other.closeSession(task.id, old.id);
      await other.createSession(task.id, "codex", "replacement", old.expiresAt);
      const replacement = (await other.bindSessionUser(task.id, 7, "alice"))!;
      expect(replacement.id).toBe(old.id);
      expect(replacement.expiresAt).toBe(old.expiresAt);
      expect(Date.parse(replacement.createdAt)).toBeGreaterThan(Date.parse(old.createdAt));
      await expect(other.closeSession(task.id, old.id, 7, old.createdAt)).resolves.toBeUndefined();
      proceed();
      expect(await expiring).toEqual([]);
      expect(await other.getSession(task.id)).toEqual(replacement);
      expect(await other.listAuditEvents({ taskId: task.id, actions: ["session_close"] })).toEqual([]);
    } finally {
      proceed();
      await expiring;
      spy.mockRestore();
    }
  });

  it.each(["sweep", "startup"] as const)("rolls back only the failed %s audit while delivering committed expiries", async source => {
    const store = new PrismaTaskStore(first);
    const sessions = await Promise.all([1, 2, 3].map(async id => {
      const task = await store.createTask({
        trigger: "SLASH_REVIEW", agent: "codex", project: { id: 222000 + id, pathWithNamespace: `test/audit-${id}` }, payload: {},
      });
      const opening = await store.createSession(task.id, "codex", undefined, "2026-06-17T02:00:00.000Z");
      await first.agentSession.update({ where: { id: opening.id }, data: { createdAt: new Date(Date.UTC(2026, 5, 17, 0, 0, id)) } });
      return opening;
    }));
    await first.$executeRaw`ALTER TABLE "AuditEvent" ADD CONSTRAINT "expiry_audit_fixture_denied_project" CHECK ("projectId" <> 222002)`;
    const onRowFailure = vi.fn();
    try {
      const now = "2026-06-17T03:00:00.000Z";
      const closed = source === "startup"
        ? await store.closeOpenSessions(now, onRowFailure)
        : (await store.closeExpiredOpenSessions(now, undefined, onRowFailure)).map(({ taskId }) => taskId);
      expect(closed).toEqual([sessions[0]!.taskId, sessions[2]!.taskId]);
      expect(onRowFailure).toHaveBeenCalledOnce();
      expect(onRowFailure).toHaveBeenCalledWith(sessions[1]!.taskId);
      for (const [index, opening] of sessions.entries()) {
        expect((await store.getSession(opening.taskId))?.status).toBe(index === 1 ? "OPEN" : "CLOSED");
        expect(await store.listAuditEvents({ taskId: opening.taskId, actions: ["session_close"] })).toHaveLength(index === 1 ? 0 : 1);
      }
    } finally {
      await first.$executeRaw`ALTER TABLE "AuditEvent" DROP CONSTRAINT "expiry_audit_fixture_denied_project"`;
    }
  });

  it("propagates startup close failures for a Session before its cutoff", async () => {
    const store = new PrismaTaskStore(first);
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex",
      project: { id: 2, pathWithNamespace: "test/still-live" }, payload: {} });
    await store.createSession(task.id, "codex", "startup-auth-still-valid", "2026-06-17T02:00:00.000Z");
    await first.$executeRaw`ALTER TABLE "AgentSession" ADD CONSTRAINT "startup_fixture_denied_live_close"
      CHECK (status <> 'CLOSED' OR "attachTokenHash" IS DISTINCT FROM 'startup-auth-still-valid')`;
    const onRowFailure = vi.fn();
    try {
      await expect(store.closeOpenSessions("2026-06-17T01:00:00.000Z", onRowFailure)).rejects.toThrow();
      expect(onRowFailure).not.toHaveBeenCalled();
      expect((await store.getSession(task.id))?.status).toBe("OPEN");
      expect(await store.listAuditEvents({ taskId: task.id, actions: ["session_close"] })).toEqual([]);
    } finally {
      await first.$executeRaw`ALTER TABLE "AgentSession" DROP CONSTRAINT "startup_fixture_denied_live_close"`;
    }
  });

  it("preserves an AX runtime committed by another client after the startup snapshot", async () => {
    const f = await fixture();
    let selected!: () => void, proceed!: () => void;
    const snapshot = new Promise<void>(resolve => { selected = resolve; });
    const released = new Promise<void>(resolve => { proceed = resolve; });
    const startupClient: PrismaTaskStoreClient = first;
    const original = startupClient.agentSession.findMany.bind(startupClient.agentSession);
    const spy = vi.spyOn(startupClient.agentSession, "findMany").mockImplementationOnce(async args => {
      const rows = await original(args); selected(); await released; return rows;
    });
    const closing = f.store.closeOpenSessions();
    try {
      await snapshot;
      await claimAxSessionRuntime(second, { ...f.identity, prepared: f.prepared });
      const before = await second.agentSession.findUnique({ where: { id: f.session.id }, include: { axRuntime: true } });
      proceed(); expect(await closing).toEqual([]);
      expect(await second.agentSession.findUnique({ where: { id: f.session.id }, include: { axRuntime: true } })).toEqual(before);
    } finally { proceed(); await closing; spy.mockRestore(); }
  });

  it("rotates a closed AX Session identity, rejects old close/claim/token scopes and preserves business tokens", async () => {
    const f = await fixture();
    const proxy = createProxyTaskTokenService(f.store);
    const business = await proxy.issue({ taskId: f.task.id, credentialId: "business" });
    const old = await proxy.issue({ taskId: f.task.id, credentialId: "alice", session: {
      id: f.session.id, gitlabUserId: 7, accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() } });
    await expect(f.store.createSession(f.task.id, "codex", undefined, f.session.expiresAt, { freshAxIdentity: true })).rejects.toThrow("already open");
    await f.store.closeSession(f.task.id);
    const current = await f.store.createSession(f.task.id, "codex", undefined, f.session.expiresAt, { freshAxIdentity: true });
    expect(current.id).not.toBe(f.session.id);
    expect(axSessionSandboxName(current.id, 7)).not.toBe(axSessionSandboxName(f.session.id, 7));
    expect(axSessionExecutionId(current.id, 7, "agent")).not.toBe(axSessionExecutionId(f.session.id, 7, "agent"));
    expect(axSessionExecutionId(current.id, 7, "workspace")).not.toBe(axSessionExecutionId(f.session.id, 7, "workspace"));
    expect(await proxy.resolve(old.token)).toBeUndefined(); expect(await proxy.resolve(business.token)).toBeDefined();
    await f.store.bindSessionUser(f.task.id, 7, "alice");
    await expect(claimAxSessionRuntime(first, { ...f.identity, prepared: f.prepared })).rejects.toThrow("identity changed");
    expect(await f.store.closeSession(f.task.id, f.session.id)).toBeUndefined();
    expect((await f.store.getSession(f.task.id))!.status).toBe("OPEN");
    const issued = await proxy.issue({ taskId: f.task.id, credentialId: "alice", session: {
      id: current.id, gitlabUserId: 7, accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() } });
    await proxy.revoke({ taskId: f.task.id, sessionId: f.session.id });
    expect(await proxy.resolve(issued.token)).toBeDefined();
    expect((await f.store.closeSession(f.task.id, current.id))!.status).toBe("CLOSED");
  });

  it("serializes competing AX reopen requests so only one can create a new identity", async () => {
    const f = await fixture(); await f.store.closeSession(f.task.id);
    const other = new PrismaTaskStore(second);
    const results = await Promise.allSettled([f.store, other].map(store =>
      store.createSession(f.task.id, "codex", undefined, f.session.expiresAt, { freshAxIdentity: true })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    const current = (await f.store.getSession(f.task.id))!;
    expect(current.id).not.toBe(f.session.id); expect(current.status).toBe("OPEN");
  });

  it("leaves the default Docker reopen identity unchanged and blocks AX rotation until runtime cleanup completes", async () => {
    const f = await fixture(); await f.store.closeSession(f.task.id);
    const priorOpening = new Date(Date.now() + 60_000);
    await first.agentSession.update({ where: { id: f.session.id }, data: { createdAt: priorOpening } });
    const reopened = await f.store.createSession(f.task.id, "codex", undefined, f.session.expiresAt);
    expect(reopened.id).toBe(f.session.id);
    expect(Date.parse(reopened.createdAt)).toBe(priorOpening.getTime() + 1);
    await f.store.bindSessionUser(f.task.id, 7, "alice");
    await f.claim(); await f.store.closeSession(f.task.id);
    await expect(f.store.createSession(f.task.id, "codex", undefined, f.session.expiresAt, { freshAxIdentity: true }))
      .rejects.toThrow("cleanup is incomplete");
    expect((await f.store.getSession(f.task.id))!.id).toBe(f.session.id);
    expect(await first.axSessionRuntime.count()).toBe(1);
  });

  async function archiveFixture(mr = false) {
    const f = await fixture(true, mr);
    const workspace = "/workspace/.ci-agent-runtime/repositories/archive-source";
    await first.agentSession.update({ where: { id: f.session.id }, data: { workspacePath: workspace } });
    const row = await f.claim();
    const task = (await f.store.getTask(f.task.id))!;
    const binding: AxHistoryArchiveBinding = { version: 1, taskId: task.id, gitlabUserId: 7,
      credentialId: "alice-archive", provider: "default", projectId: task.project.id,
      issueIid: task.issue?.iid, mergeRequestIid: task.mergeRequest?.iid, headSha: task.headSha, generation: task.generation,
      workspace, sourceSessionId: f.session.id, execution: f.prepared.execution };
    const key = randomBytes(32);
    const history = { status: "resumed" as const, sessionId: "archive-conversation", files: [{ path: ".codex/sessions/rollout.jsonl",
      content: Buffer.from(JSON.stringify({ type: "session_meta", payload: { id: "archive-conversation", cwd: workspace, source: "cli" } }) + "\n") }] };
    const save = () => saveAxHistoryArchive(first, { binding, key, history, runOwner: row.runOwner });
    const exit = async () => {
      await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: row.runOwner, checkpoint: { ...f.prepared, revision: 1, phase: "starting" } });
      await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: row.runOwner, checkpoint: { ...f.prepared, revision: 2, phase: "exited", exitCode: 0 } });
    };
    const openCurrent = async (user = 7) => {
      const current = await f.store.createSession(f.task.id, "codex", undefined, f.session.expiresAt, { freshAxIdentity: true });
      await f.store.bindSessionUser(f.task.id, user, user === 7 ? "alice" : "bob");
      const identity = { taskId: task.id, gitlabUserId: user, sessionId: current.id };
      const prepared = { ...f.prepared, execution: { ...f.prepared.execution,
        task: { ...f.prepared.execution.task, name: axSessionSandboxName(current.id, user) },
        executionId: axSessionExecutionId(current.id, user, "workspace") } };
      const owner = (await claimAxSessionRuntime(first, { ...identity, prepared }))!;
      await checkpointAxSessionRuntime(first, { ...identity, runOwner: owner.runOwner, checkpoint: { ...prepared, revision: 1, phase: "starting" } });
      const checkpoint = { ...prepared, revision: 2, phase: "exited" as const, exitCode: 0 };
      await checkpointAxSessionRuntime(first, { ...identity, runOwner: owner.runOwner, checkpoint });
      const workspace = "/workspace/.ci-agent-runtime/repositories/archive-target";
      await setAxSessionWorkspace(first, { ...identity, runOwner: owner.runOwner, workspacePath: workspace });
      return { ...identity, credentialId: binding.credentialId, provider: binding.provider,
        task, runOwner: owner.runOwner, checkpoint, workspace, key, secrets: [] };
    };
    const reopen = async (user = 7) => {
      await completeAxSessionCleanup(first, { ...f.identity, runOwner: row.runOwner, checkpoint: { ...f.prepared, revision: 2, phase: "exited", exitCode: 0 } });
      return openCurrent(user);
    };
    return { ...f, task, binding, row, key, history, save, exit, reopen, openCurrent };
  }

  it("archives only the owned confirmed exit and makes identical retries immutable", async () => {
    const f = await archiveFixture();
    await expect(f.save()).rejects.toThrow("invalid");
    expect(await first.axSessionHistoryArchive.count()).toBe(0);
    await f.exit(); const saved = await f.save();
    expect(await f.save()).toEqual(saved);
    expect(saved.encryptedHistory).not.toContain("archive-conversation");
    await expect(saveAxHistoryArchive(second, { binding: f.binding, history: f.history, key: f.key, runOwner: "stale" })).rejects.toThrow("live runtime claim");
    expect(await first.axSessionHistoryArchive.findUnique({ where: { bindingKey: saved.bindingKey } })).toEqual(saved);
  });

  it("retains source identity through Session UUID rotation and cascades archives only with the Task", async () => {
    const f = await archiveFixture(); await f.exit(); const saved = await f.save();
    const current = await f.reopen(); expect(current.sessionId).not.toBe(f.session.id);
    expect((await first.axSessionHistoryArchive.findUniqueOrThrow({ where: { bindingKey: saved.bindingKey } })).sourceSessionId).toBe(f.session.id);
    const restored = await loadAxHistoryArchive(first, current);
    expect(restored).toMatchObject({ status: "resumed", sessionId: "archive-conversation" });
    expect(JSON.parse(restored!.files[0]!.content.toString()).payload.ciAgent.agentSessionId).toBe(current.sessionId);
    await expect(first.task.delete({ where: { id: f.task.id } })).rejects.toThrow();
    await completeAxSessionCleanup(first, current);
    await first.task.delete({ where: { id: f.task.id } });
    expect(await first.axSessionHistoryArchive.count()).toBe(0);
  });

  it("rejects corrupted retry ciphertext before allowing cleanup to proceed", async () => {
    const f = await archiveFixture(); await f.exit(); await f.save();
    await first.axSessionHistoryArchive.update({ where: { bindingKey: axHistoryArchiveKey(f.binding) }, data: { encryptedHistory: "corrupted" } });
    await expect(f.save()).rejects.toThrow("cannot be decrypted");
    expect(await first.axSessionRuntime.count()).toBe(1);
  });

  it("does not expose Alice's archive to another credential, Provider, or reopened user", async () => {
    const f = await archiveFixture(); await f.exit(); await f.save(); let current = await f.reopen(8);
    expect(await loadAxHistoryArchive(first, current)).toBeUndefined();
    await completeAxSessionCleanup(first, current);
    current = await f.openCurrent();
    expect(await loadAxHistoryArchive(first, { ...current, gitlabUserId: 7, credentialId: "other" })).toBeUndefined();
    expect(await loadAxHistoryArchive(first, { ...current, gitlabUserId: 7, provider: "custom" })).toBeUndefined();
    await expect(loadAxHistoryArchive(first, { ...current, gitlabUserId: 7, sessionId: f.session.id })).rejects.toThrow("identity changed");
  });

  it("starts fresh after Task head changes and refuses archive access on retiring or closed Sessions", async () => {
    const f = await archiveFixture(); await f.exit(); await f.save(); const current = await f.reopen();
    await first.task.update({ where: { id: f.task.id }, data: { headSha: "e".repeat(40) } });
    expect(await loadAxHistoryArchive(first, current)).toMatchObject({ status: "fresh", reason: "archive_task_binding_changed" });
    await first.task.update({ where: { id: f.task.id }, data: { runOwner: "ax-retirement-test" } });
    await expect(loadAxHistoryArchive(first, current)).rejects.toThrow("retiring");
    await first.task.update({ where: { id: f.task.id }, data: { runOwner: null } });
    await f.store.closeSession(f.task.id);
    await expect(loadAxHistoryArchive(first, current)).rejects.toThrow("invalid");
  });

  it.each(["closed", "generation", "head"])("starts fresh when the archived MR lifecycle becomes %s without decrypting old history", async kind => {
    const f = await archiveFixture(true); await f.exit(); const saved = await f.save(); const current = await f.reopen();
    await first.mergeRequestLifecycle.create({ data: { key: "1:1", projectId: 1, mergeRequestIid: 1,
      generation: 1, headSha: f.task.headSha, containerId: "business", workspacePath: "/business", status: "OPEN" } });
    expect((await loadAxHistoryArchive(first, current))!.status).toBe("resumed");
    await first.mergeRequestLifecycle.update({ where: { key: "1:1" }, data: kind === "closed" ? { status: "CLOSED" }
      : kind === "generation" ? { generation: 2 } : { headSha: "d".repeat(40) } });
    expect(await loadAxHistoryArchive(first, { ...current, key: undefined })).toEqual({ status: "fresh", reason: "archive_lifecycle_changed", files: [] });
    expect(await first.axSessionHistoryArchive.findUnique({ where: { bindingKey: saved.bindingKey } })).toEqual(saved);
  });

  it("fences expired and replaced runtime owners before archive restoration", async () => {
    const f = await archiveFixture(); await f.exit(); await f.save(); const current = await f.reopen();
    await first.axSessionRuntime.update({ where: { sessionId: current.sessionId }, data: { runClaimUntil: new Date(0) } });
    await expect(loadAxHistoryArchive(first, current)).rejects.toThrow("live runtime claim");
    const replacement = (await claimAxSessionRuntime(second, current))!;
    await expect(loadAxHistoryArchive(first, current)).rejects.toThrow("live runtime claim");
    expect((await loadAxHistoryArchive(second, { ...current, runOwner: replacement.runOwner }))!.status).toBe("resumed");
  });

  it("refuses a different target workspace or expired target Session before reading history", async () => {
    const f = await archiveFixture(); await f.exit(); await f.save(); const current = await f.reopen();
    await expect(loadAxHistoryArchive(first, { ...current, workspace: "/workspace/.ci-agent-runtime/repositories/other" })).rejects.toThrow("invalid");
    await first.agentSession.update({ where: { id: current.sessionId }, data: { expiresAt: new Date(0) } });
    await expect(loadAxHistoryArchive(first, current)).rejects.toThrow("invalid");
  });

  it.each(["project", "issue", "head"])("does not promote history into a caller with different %s binding", async kind => {
    const f = await archiveFixture(); await f.exit(); await f.save(); const current = await f.reopen();
    const task = structuredClone(current.task);
    if (kind === "project") task.project.id = 2;
    else if (kind === "issue") task.issue!.iid = 2;
    else task.headSha = "c".repeat(40);
    expect(await loadAxHistoryArchive(first, { ...current, task, key: undefined })).toEqual({ status: "fresh", reason: "archive_task_binding_changed", files: [] });
  });

  it("rejects a corrupted archived ciphertext on reopen and preserves it for investigation", async () => {
    const f = await archiveFixture(); await f.exit(); const saved = await f.save(); const current = await f.reopen();
    const corrupt = await first.axSessionHistoryArchive.update({ where: { bindingKey: saved.bindingKey }, data: { encryptedHistory: "corrupted" } });
    await expect(loadAxHistoryArchive(first, current)).rejects.toThrow("cannot be decrypted");
    expect(await first.axSessionHistoryArchive.findUnique({ where: { bindingKey: saved.bindingKey } })).toEqual(corrupt);
    expect(await first.axSessionRuntime.count()).toBe(1);
  });

  it("replaces the latest matching archive with an explicit fresh outcome instead of retaining stale history", async () => {
    const f = await archiveFixture(); await f.exit(); const old = await f.save(); const current = await f.reopen();
    const execution = { ...f.prepared.execution, task: { ...f.prepared.execution.task, name: axSessionSandboxName(current.sessionId, 7) },
      executionId: axSessionExecutionId(current.sessionId, 7, "agent"), requestHash: "d".repeat(64) };
    const identity = { taskId: f.task.id, sessionId: current.sessionId, gitlabUserId: 7 };
    const prepared = { ...f.prepared, execution, revision: current.checkpoint.revision + 1 };
    const claim = { runOwner: current.runOwner };
    await checkpointAxSessionRuntime(first, { ...identity, runOwner: claim.runOwner, checkpoint: prepared });
    await first.agentSession.update({ where: { id: current.sessionId }, data: { workspacePath: current.workspace } });
    await checkpointAxSessionRuntime(first, { ...identity, runOwner: claim.runOwner, checkpoint: { ...prepared, revision: prepared.revision + 1, phase: "starting" } });
    const exited = { ...prepared, revision: prepared.revision + 2, phase: "exited" as const, exitCode: 0 };
    await checkpointAxSessionRuntime(first, { ...identity, runOwner: claim.runOwner, checkpoint: exited });
    const saved = await saveAxHistoryArchive(first, { binding: { ...f.binding, sourceSessionId: current.sessionId,
      workspace: current.workspace, execution }, key: undefined, runOwner: claim.runOwner,
      history: { status: "fresh", reason: "history_empty", files: [] } });
    expect(saved.bindingKey).toBe(old.bindingKey); expect(saved.sourceSessionId).toBe(current.sessionId);
    expect(saved.encryptedHistory).toBeNull(); expect(await first.axSessionHistoryArchive.count()).toBe(1);
    await completeAxSessionCleanup(first, { ...identity, runOwner: claim.runOwner, checkpoint: exited });
    const reopened = await f.openCurrent();
    expect(await loadAxHistoryArchive(first, reopened)).toEqual({ status: "fresh", reason: "archive_history_empty", files: [] });
  });

  it("applies the archive migration with real foreign key and payload shape constraints", async () => {
    const f = await archiveFixture();
    await changeSchema('DROP TABLE "AxSessionHistoryArchive"');
    const migration = await readFile(new URL("../apps/server/prisma/migrations/20261002110000_ax_session_history_archive/migration.sql", import.meta.url), "utf8");
    for (const sql of migration.split(";").filter(value => value.trim())) await changeSchema(sql);
    await f.exit(); const saved = await f.save();
    await expect(first.axSessionHistoryArchive.update({ where: { bindingKey: saved.bindingKey }, data: { credentialId: null } })).rejects.toThrow();
    await expect(first.axSessionHistoryArchive.update({ where: { bindingKey: saved.bindingKey }, data: { taskId: "absent-task" } })).rejects.toThrow();
    expect(await first.axSessionHistoryArchive.findUnique({ where: { bindingKey: saved.bindingKey } })).toEqual(saved);
  });

  async function credentialFixture(mr = false) {
    const f = await fixture(false, mr);
    await f.store.updateTask(f.task.id, { status: "COMPLETED" });
    const before = await f.store.getTask(f.task.id);
    const prepared = { ...f.prepared, execution: { ...f.prepared.execution,
      executionId: axSessionExecutionId(f.session.id, 7, "agent") } };
    const row = (await claimAxSessionRuntime(first, { ...f.identity, prepared }))!;
    const claim = { taskId: f.task.id, runOwner: row.runOwner, attemptId: prepared.execution.executionId,
      session: { sessionId: f.session.id, gitlabUserId: 7 } };
    const reservation = { ...claim, key: axNativeCredentialKey("codex", "alice-native") };
    const exit = async () => {
      await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: row.runOwner, checkpoint: { ...prepared, revision: 1, phase: "starting" } });
      await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: row.runOwner, checkpoint: { ...prepared, revision: 2, phase: "exited", exitCode: 0 } });
    };
    return { ...f, before, prepared, claim, reservation, exit };
  }

  it("reserves/synchronizes a Session credential on a completed Task without overwriting its native result", async () => {
    const f = await credentialFixture();
    const row = (await acquireAxCredentialReservation(first, f.reservation))!;
    const owned = { ...f.reservation, token: row.token };
    await expect(bindAxCredentialExecution(first, owned, { ...f.prepared.execution, requestHash: "b".repeat(64) })).rejects.toThrow("differs from its saved execution");
    await bindAxCredentialExecution(first, owned, f.prepared.execution);
    const write = vi.fn(async () => {});
    await expect(writeAxReservedCredential(first, owned, write)).rejects.toThrow("confirmed execution exit");
    expect(write).not.toHaveBeenCalled();
    await f.exit();
    await f.store.closeSession(f.task.id);
    await expect(acquireAxCredentialReservation(second, f.reservation)).rejects.toThrow("closed or expired");
    expect(await writeAxReservedCredential(first, owned, write)).toBe("written");
    expect(await writeAxReservedCredential(first, owned, write)).toBe("already-completed");
    expect(write).toHaveBeenCalledTimes(1);
    await releaseAxCredentialReservation(first, owned);
    expect(await first.axCredentialReservation.count()).toBe(0);
    expect(await f.store.getTask(f.task.id)).toEqual(f.before);
  });

  it("fences stale Session owners and another user's credential claim before file I/O", async () => {
    const f = await credentialFixture();
    const row = (await acquireAxCredentialReservation(first, f.reservation))!;
    const owned = { ...f.reservation, token: row.token };
    await bindAxCredentialExecution(first, owned, f.prepared.execution);
    await f.exit();
    const write = vi.fn(async () => {});
    await expect(writeAxReservedCredential(first, { ...owned, session: { ...owned.session, gitlabUserId: 8 } }, write)).rejects.toThrow("user identity");
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    const next = (await claimAxSessionRuntime(second, f.identity))!;
    await expect(writeAxReservedCredential(first, owned, write)).rejects.toThrow("live runtime claim");
    expect(write).not.toHaveBeenCalled();
    const replacement = { ...owned, runOwner: next.runOwner };
    await writeAxReservedCredential(second, replacement, write);
    await expect(releaseAxCredentialReservation(first, owned)).rejects.toThrow("live runtime claim");
    await releaseAxCredentialReservation(second, replacement);
    expect(await f.store.getTask(f.task.id)).toEqual(f.before);
  });

  it("shares native credential occupancy across independent Sessions and releases it only after confirmed synchronization", async () => {
    const firstSession = await credentialFixture();
    const secondSession = await credentialFixture();
    const row = (await acquireAxCredentialReservation(first, firstSession.reservation))!;
    expect(await acquireAxCredentialReservation(second, secondSession.reservation)).toBeUndefined();
    const owned = { ...firstSession.reservation, token: row.token };
    await bindAxCredentialExecution(first, owned, firstSession.prepared.execution);
    await firstSession.exit();
    await expect(releaseAxCredentialReservation(first, owned)).rejects.toThrow("refresh has not completed");
    expect(await acquireAxCredentialReservation(second, secondSession.reservation)).toBeUndefined();
    await writeAxReservedCredential(first, owned, async () => {});
    await releaseAxCredentialReservation(first, owned);
    expect(await acquireAxCredentialReservation(second, secondSession.reservation)).toBeDefined();
    expect(await firstSession.store.getTask(firstSession.task.id)).toEqual(firstSession.before);
    expect(await secondSession.store.getTask(secondSession.task.id)).toEqual(secondSession.before);
  });

  it("keeps a failed Session credential write occupied across runtime reclaim and never repeats it", async () => {
    const f = await credentialFixture(); const row = (await acquireAxCredentialReservation(first, f.reservation))!;
    const owned = { ...f.reservation, token: row.token };
    await bindAxCredentialExecution(first, owned, f.prepared.execution); await f.exit();
    const write = vi.fn(async () => { throw new Error("write failed"); });
    await expect(writeAxReservedCredential(first, owned, write)).rejects.toThrow("write failed");
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    const next = (await claimAxSessionRuntime(second, f.identity))!;
    const recovered = { ...owned, runOwner: next.runOwner };
    await expect(writeAxReservedCredential(second, recovered, write)).rejects.toThrow("write is unconfirmed");
    await expect(releaseAxCredentialReservation(second, recovered)).rejects.toThrow("refresh has not completed");
    expect(write).toHaveBeenCalledTimes(1);
    expect(await first.axCredentialReservation.count()).toBe(1);
  });

  it("keeps an unbound Session MR writer separate from a business worker with the same Task id", async () => {
    const f = await credentialFixture(true);
    const writer = { ...f.claim, key: axMergeRequestWriterKey(f.task.project.id, 1), mrWriter: true as const };
    const row = (await acquireAxCredentialReservation(first, writer))!;
    await f.store.updateTask(f.task.id, { status: "RUNNING", runOwner: "business-owner", runClaimUntil: new Date(Date.now() + 60_000).toISOString() });
    const business = { key: writer.key, taskId: f.task.id, runOwner: "business-owner", attemptId: "business-agent", mrWriter: true as const };
    expect(await acquireAxCredentialReservation(second, business)).toBeUndefined();
    await expect(acquireAxCredentialReservation(second, { ...business, attemptId: writer.attemptId })).rejects.toThrow("requires its user identity");
    await bindAxCredentialExecution(first, { ...writer, token: row.token }, f.prepared.execution);
    await f.exit();
    await releaseAxWorkspaceWriter(first, { ...writer, token: row.token });
    expect(await acquireAxCredentialReservation(second, business)).toBeDefined();
  });

  it("blocks workspace cleanup while the next agent stage holds a credential reservation", async () => {
    const f = await fixture();
    const workspace = { ...f.prepared, execution: { ...f.prepared.execution, executionId: axSessionExecutionId(f.session.id, 7, "workspace") } };
    const row = (await claimAxSessionRuntime(first, { ...f.identity, prepared: workspace }))!;
    const runtime = { ...f.identity, runOwner: row.runOwner };
    await checkpointAxSessionRuntime(first, { ...runtime, checkpoint: { ...workspace, revision: 1, phase: "starting" } });
    const exited = { ...workspace, revision: 2, phase: "exited" as const, exitCode: 0 };
    await checkpointAxSessionRuntime(first, { ...runtime, checkpoint: exited });
    const execution = { ...workspace.execution, executionId: axSessionExecutionId(f.session.id, 7, "agent") };
    const claim = { key: axNativeCredentialKey("codex", "next-agent"), taskId: f.task.id, runOwner: row.runOwner, attemptId: execution.executionId,
      session: { sessionId: f.session.id, gitlabUserId: 7 } };
    const reservation = (await acquireAxCredentialReservation(first, claim))!;
    const owned = { ...claim, token: reservation.token };
    await bindAxCredentialExecution(first, owned, execution);
    await expect(completeAxSessionCleanup(first, { ...runtime, checkpoint: exited })).rejects.toThrow("credential cleanup is incomplete");
    await expect(releaseAxUnstartedCredentialReservation(first, owned)).rejects.toThrow("closed or expired");
    await f.store.closeSession(f.task.id);
    await releaseAxUnstartedCredentialReservation(first, owned);
    await completeAxSessionCleanup(first, { ...runtime, checkpoint: exited });
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it("permits only confirmed successful workspace -> agent handoff on the same route", async () => {
    const f = await fixture();
    const workspace = { ...f.prepared, execution: { ...f.prepared.execution,
      executionId: axSessionExecutionId(f.session.id, 7, "workspace") } };
    const row = (await claimAxSessionRuntime(first, { ...f.identity, prepared: workspace }))!;
    const claim = { ...f.identity, runOwner: row.runOwner };
    await expect(setAxSessionWorkspace(first, { ...claim, workspacePath: "/workspace/.ci-agent-runtime/repositories/probe" })).rejects.toThrow("confirmed preparation exit");
    await checkpointAxSessionRuntime(first, { ...claim, checkpoint: { ...workspace, revision: 1, phase: "starting" } });
    await checkpointAxSessionRuntime(first, { ...claim, checkpoint: { ...workspace, revision: 2, phase: "exited", exitCode: 0 } });
    await setAxSessionWorkspace(first, { ...claim, workspacePath: "/workspace/.ci-agent-runtime/repositories/probe" });
    const agent = { ...workspace, revision: 3, execution: { ...workspace.execution, executionId: axSessionExecutionId(f.session.id, 7, "agent") } };
    await expect(checkpointAxSessionRuntime(first, { ...claim, checkpoint: { ...agent, execution: { ...agent.execution,
      task: { ...agent.execution.task, atespace: "foreign" } } } })).rejects.toThrow("another atespace");
    await expect(checkpointAxSessionRuntime(first, { ...claim, checkpoint: { ...agent, execution: { ...agent.execution, executionId: "arbitrary" } } })).rejects.toThrow("cannot replace");
    await checkpointAxSessionRuntime(first, { ...claim, checkpoint: agent });
    expect((await f.store.getTask(f.task.id))!.runnerExecution).toBeUndefined();
    expect((await f.store.getSession(f.task.id))!.workspacePath).toBe("/workspace/.ci-agent-runtime/repositories/probe");
  });

  it("retains saved image and Session placement across real checkpoint transactions and workspace -> agent handoff", async () => {
    const f = await fixture(), image = `test@sha256:${"a".repeat(64)}`;
    const workspace: AxSessionCheckpoint = { ...f.prepared, sandboxImage: image, sandboxWorkerOptIn: "session-capacity-1",
      execution: { ...f.prepared.execution, executionId: axSessionExecutionId(f.session.id, 7, "workspace") } };
    const owner = (await claimAxSessionRuntime(first, { ...f.identity, prepared: workspace }))!, claim = { ...f.identity, runOwner: owner.runOwner };
    await checkpointAxSessionRuntime(first, { ...claim, checkpoint: { ...workspace, revision: 1, phase: "starting" } });
    await checkpointAxSessionRuntime(first, { ...claim, checkpoint: { ...workspace, revision: 2, phase: "exited", exitCode: 0 } });
    const agent: AxSessionCheckpoint = { ...workspace, revision: 3,
      execution: { ...workspace.execution, executionId: axSessionExecutionId(f.session.id, 7, "agent") } };
    const dropped = { ...agent }; delete dropped.sandboxImage;
    await expect(checkpointAxSessionRuntime(first, { ...claim, checkpoint: dropped })).rejects.toThrow("saved sandbox image");
    await expect(checkpointAxSessionRuntime(first, { ...claim, checkpoint: { ...agent, sandboxImage: `test@sha256:${"b".repeat(64)}` } })).rejects.toThrow("saved sandbox image");
    const droppedPlacement = { ...agent }; delete droppedPlacement.sandboxWorkerOptIn;
    await expect(checkpointAxSessionRuntime(first, { ...claim, checkpoint: droppedPlacement })).rejects.toThrow("saved sandbox placement");
    await expect(checkpointAxSessionRuntime(first, { ...claim, checkpoint: { ...agent, sandboxWorkerOptIn: "session-capacity-2" } })).rejects.toThrow("saved sandbox placement");
    await checkpointAxSessionRuntime(second, { ...claim, checkpoint: agent });
    expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } })).checkpointJson)).toEqual(agent);
    expect((await f.store.getTask(f.task.id))!.runnerExecution).toBeUndefined();
  });

  it("never adds configured placement to an existing legacy Session checkpoint", async () => {
    const f = await fixture(), owner = await f.claim();
    const claim = { ...f.identity, runOwner: owner.runOwner };
    await expect(checkpointAxSessionRuntime(first, { ...claim,
      checkpoint: { ...f.prepared, revision: 1, sandboxWorkerOptIn: "new-session-capacity" } })).rejects.toThrow("saved sandbox placement");
    const saved = readAxSessionCheckpoint((await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } })).checkpointJson);
    expect(Object.hasOwn(saved, "sandboxWorkerOptIn")).toBe(false);
    expect(saved).toEqual(f.prepared);
    expect((await f.store.getTask(f.task.id))!.runnerExecution).toBeUndefined();
  });

  async function workspaceHarness(mr = false, agent: "codex" | "claude" = "codex") {
    const f = await fixture(true, mr, agent);
    await f.store.updateTask(f.task.id, { status: "COMPLETED", workspacePath: "/business/workspace" });
    const before = await f.store.getTask(f.task.id);
    const writes = new Map<string, Buffer>();
    let completed = false;
    let loseStart = false;
    let native: import("../packages/runner/src/ax/client.ts").AxTask | undefined;
    const saved = async () => readAxSessionCheckpoint((await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.checkpointJson);
    const startProcess = vi.fn(async () => {
      expect((await saved()).phase).toBe("starting");
      completed = true;
      if (loseStart) throw new Error("lost launch response");
      return { processId: "workspace-process", state: "PROCESS_STATE_RUNNING", exitCode: 0 };
    });
    const initializeWorkspace = vi.fn(async () => {
      const state = await saved();
      expect(state.phase).toBe("prepared");
      expect(writes.has(state.execution.requestPath)).toBe(false);
      expect([...writes.keys()].filter(file => file.startsWith(`${state.execution.directory}/`))).toEqual([]);
      return { processId: "workspace-initializer", state: "PROCESS_STATE_RUNNING", exitCode: 0 };
    });
    const guest = { startProcess: vi.fn((...args: Parameters<AxGuestClient["startProcess"]>) =>
        args[1].command[2] === "initialize" ? initializeWorkspace() : startProcess()),
      followProcess: vi.fn(async (_ref, processId) => {
        expect(processId).toBe("workspace-initializer");
        return { process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 } };
      }),
      writeFile: vi.fn(async (_ref, file, content) => { writes.set(file, Buffer.from(content)); }),
      readFile: async function* (_ref: unknown, file: string) {
        const state = await saved();
        if (writes.has(file)) { yield writes.get(file)!; return; }
        if (file === "/opt/ci-agent/codex-controlled-image-pins.json") {
          throw Object.assign(new Error("image manifest not found"), { code: 5 });
        }
        if (!completed) throw Object.assign(new Error("not found"), { code: 5 });
        if (file.endsWith("result.json")) yield Buffer.from(JSON.stringify({ version: 1, executionId: state.execution.executionId, requestHash: state.execution.requestHash, exitCode: 0 }));
        else if (file.endsWith("stdout.log")) yield Buffer.from("private-oauth-token\n");
        else if (file.endsWith("stderr.log")) yield Buffer.alloc(0);
        else if (file.endsWith("session-history.json")) {
          const request = JSON.parse(writes.get(state.execution.requestPath)!.toString());
          yield Buffer.from(JSON.stringify({ version: 1, executionId: state.execution.executionId, requestHash: state.execution.requestHash,
            agent: "codex", cwd: request.cwd, status: "empty", files: [] }));
        }
        else if (file.endsWith("workspace.json")) yield Buffer.from(JSON.stringify({ version: 1, headSha: "b".repeat(40), workspacePath: "/workspace/.ci-agent-runtime/repositories/session-probe" }));
        else throw new Error("unexpected read");
      },
    } as unknown as AxGuestClient;
    const client = { ensureTask: vi.fn(async (value: NonNullable<typeof native>) => {
      expect((await saved()).phase).toBe("prepared"); native = value; return value;
    }), getTask: vi.fn(async () => native), resumeTask: vi.fn(), waitForReady: vi.fn(async () => native!) };
    const input = { db: first, store: f.store, guest, client, ...f.identity, atespace: "ci-agent-validation", image: "test-image",
      config: { gitlabUrl: "https://gitlab.example.com", gitlabToken: "private-oauth-token", defaultBranch: "main" },
      redactor: createTaskRedactor({ secrets: ["private-oauth-token"] }), timeoutMs: 10_000 };
    return { f, before, input, startProcess, initializeWorkspace, client, writes, saved, loseStart: () => { loseStart = true; }, removeNative: () => { native = undefined; } };
  }

  it.each([1, 143])("keeps failed workspace exit %s from enabling the agent stage", async exitCode => {
    const f = await fixture();
    const workspace = { ...f.prepared, execution: { ...f.prepared.execution, executionId: axSessionExecutionId(f.session.id, 7, "workspace") } };
    const owner = (await claimAxSessionRuntime(first, { ...f.identity, prepared: workspace }))!;
    const claim = { ...f.identity, runOwner: owner.runOwner };
    await checkpointAxSessionRuntime(first, { ...claim, checkpoint: { ...workspace, revision: 1, phase: "starting" } });
    await checkpointAxSessionRuntime(first, { ...claim, checkpoint: { ...workspace, revision: 2, phase: "exited", exitCode } });
    await expect(setAxSessionWorkspace(first, { ...claim, workspacePath: "/workspace/.ci-agent-runtime/repositories/probe" })).rejects.toThrow("confirmed preparation exit");
    await expect(checkpointAxSessionRuntime(first, { ...claim, checkpoint: { ...workspace, revision: 3,
      execution: { ...workspace.execution, executionId: axSessionExecutionId(f.session.id, 7, "agent") } } })).rejects.toThrow("cannot replace");
    expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.checkpointJson).exitCode).toBe(exitCode);
  });

  it("journals before native provisioning and prepares a completed Task's workspace without mutating it", async () => {
    const h = await workspaceHarness();
    const result = await prepareAxSessionWorkspace(h.input);
    expect(result.workspacePath).toBe("/workspace/.ci-agent-runtime/repositories/session-probe");
    expect(h.startProcess).toHaveBeenCalledTimes(1);
    expect(h.initializeWorkspace).toHaveBeenCalledTimes(1);
    expect((await h.saved()).phase).toBe("exited");
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
    const logs = await first.agentLog.findMany({ where: { taskId: h.f.task.id } });
    expect(logs).toHaveLength(1);
    expect(logs[0]!.message).not.toContain("private-oauth-token");
    const raw = JSON.stringify((await first.axSessionRuntime.findUnique({ where: { sessionId: h.f.session.id } }))!.checkpointJson);
    expect(raw).not.toContain("private-oauth-token");
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    expect((await prepareAxSessionWorkspace({ ...h.input, db: second })).workspacePath).toBe(result.workspacePath);
    expect(h.startProcess).toHaveBeenCalledTimes(1);
    expect(h.initializeWorkspace).toHaveBeenCalledTimes(1);
    expect(h.client.ensureTask).toHaveBeenCalledTimes(1);
    expect(await first.agentLog.count({ where: { taskId: h.f.task.id } })).toBe(1);
  });

  it("releases the workspace intent claim when the pre-provision read fails so the next attach can retry", async () => {
    const h = await workspaceHarness();
    const beforeEnsure = vi.fn(async () => { throw new Error("source history read failed"); });
    await expect(prepareAxSessionWorkspace({ ...h.input, beforeEnsure })).rejects.toThrow("source history read failed");
    expect(h.client.ensureTask).not.toHaveBeenCalled();
    expect((await h.saved()).sourceReadPending).toBe(true);
    expect((await h.f.store.getSession(h.f.task.id))?.status).toBe("OPEN");
    await expect(prepareAxSessionWorkspace({ ...h.input, beforeEnsure: async () => undefined })).resolves.toMatchObject({
      workspacePath: "/workspace/.ci-agent-runtime/repositories/session-probe",
    });
  });

  it.each(["reclaim", "close"] as const)("handles a durable source read after replica loss (%s) without guessing that CreateTask ran", async outcome => {
    const h = await workspaceHarness();
    const pending: AxSessionCheckpoint = { ...h.f.prepared, sourceReadPending: true, sandboxImage: h.input.image,
      execution: { ...h.f.prepared.execution, executionId: axSessionExecutionId(h.f.session.id, 7, "workspace") } };
    await claimAxSessionRuntime(first, { ...h.f.identity, prepared: pending });
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    const replacement = new AxOAuthSessions({ db: second, store: h.f.store, guest: h.input.guest,
      client: h.client as unknown as AxClient, config: {} as AppConfig, delivery: copilotDelivery(h.f.store) });
    if (outcome === "close") {
      await h.f.store.closeSession(h.f.task.id);
      await expect(replacement.reconcile()).resolves.toEqual({ cleaned: 1, retained: 0 });
      expect(h.client.ensureTask).not.toHaveBeenCalled();
      expect(h.client.getTask).not.toHaveBeenCalled();
      expect(await first.axSessionRuntime.count()).toBe(0);
      return;
    }
    const beforeEnsure = vi.fn(async () => {
      const stage = await h.saved();
      expect(stage.sourceReadPending).toBe(true);
      expect(stage.execution.requestHash).not.toBe(pending.execution.requestHash);
      expect(h.client.ensureTask).not.toHaveBeenCalled();
      return undefined;
    });
    await expect(prepareAxSessionWorkspace({ ...h.input, db: second, beforeEnsure,
      config: { ...h.input.config, gitlabToken: "fresh-oauth-token" } })).resolves.toMatchObject({
      workspacePath: "/workspace/.ci-agent-runtime/repositories/session-probe",
    });
    expect(beforeEnsure).toHaveBeenCalledOnce();
    expect(h.client.ensureTask).toHaveBeenCalledOnce();
    expect((await h.saved()).sourceReadPending).toBeUndefined();
  });

  it.each(["retry-suspend", "retire"] as const)("releases a closed Session's source (%s) despite an earlier suspend or diagnostic failure", async outcome => {
    const h = await workspaceHarness();
    const sourceRef = { name: `ci-agent-${createHash("sha256").update(h.f.task.id).digest("hex").slice(0, 40)}`, atespace: h.input.atespace };
    const source = { ...h.f.prepared, phase: "exited", exitCode: 0,
      execution: { ...h.f.prepared.execution, task: sourceRef } };
    await first.task.update({ where: { id: h.f.task.id }, data: { runnerExecutionJson: source, completedAt: new Date(0), reportStatus: "REPORTED",
      payloadJson: { runnerSandbox: { ...sourceRef, version: 1, backend: "ax", image: h.input.image } } } });
    const pending: AxSessionCheckpoint = { ...h.f.prepared, sourceReadPending: true, sourceCleanupHash: source.execution.requestHash,
      execution: { ...h.f.prepared.execution, executionId: axSessionExecutionId(h.f.session.id, 7, "workspace") } };
    await claimAxSessionRuntime(first, { ...h.f.identity, prepared: pending });
    await h.f.store.closeSession(h.f.task.id);
    const expire = () => first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    await expire();
    const native = { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: sourceRef,
      spec: { image: h.input.image, command: ["sleep", "infinity"] }, status: { phase: "Suspended" } } as const;
    const suspend = vi.fn<AxClient["suspendTask"]>()
      .mockRejectedValueOnce(new Error("suspend transport failed"))
      .mockResolvedValueOnce({ ...native, spec: { ...native.spec, command: [...native.spec.command] } });
    let deleted = false;
    const client = { ...h.client, getTask: vi.fn(async () => deleted ? undefined :
      { ...native, status: { phase: outcome === "retire" ? "Suspending" : "Suspended" } }),
      suspendTask: suspend, deleteTask: vi.fn(async () => {
        expect(await first.axSessionRuntime.count()).toBe(1);
        deleted = true;
      }),
    } as unknown as AxClient;
    vi.spyOn(h.f.store, "addLog").mockRejectedValue(new Error("log database unavailable"));
    const replacement = new AxOAuthSessions({ db: second, store: h.f.store, guest: h.input.guest, client,
      config: { ax: { timeoutMs: h.input.timeoutMs } } as AppConfig, delivery: copilotDelivery(h.f.store) });
    await expect(replacement.reconcile()).resolves.toEqual({ cleaned: 0, retained: 1 });
    expect((await h.saved()).sourceCleanupHash).toBe(source.execution.requestHash);
    expect((await h.f.store.getTask(h.f.task.id))?.runOwner).toBeUndefined();
    if (outcome === "retire") {
      await expect(retireTaskAxSandbox(second, client, h.f.task.id, new Date())).resolves.toBe(true);
      expect(client.deleteTask).toHaveBeenCalledWith(sourceRef);
      expect(suspend).not.toHaveBeenCalled();
      expect(await first.axSessionRuntime.count()).toBe(0);
      expect((await h.f.store.getTask(h.f.task.id))?.runnerExecution).toBeUndefined();
      return;
    }
    await expire();
    await expect(replacement.reconcile()).resolves.toEqual({ cleaned: 1, retained: 0 });
    expect(suspend).toHaveBeenCalledTimes(2);
    expect(suspend).toHaveBeenLastCalledWith(sourceRef, { timeoutMs: h.input.timeoutMs });
    expect(h.client.ensureTask).not.toHaveBeenCalled();
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  async function oauthHarness(actualProvider: "default" | "copilot" | "custom" = "default", mr = false, agent: "codex" | "claude" = "codex") {
    const h = await workspaceHarness(mr, agent);
    const home = await mkdtemp(path.join(tmpdir(), "ax-user-session-")); directories.push(home);
    const original = { tokens: { access_token: "original-session-access-token", refresh_token: "original-session-refresh-token" } };
    const updated = { tokens: { access_token: "refreshed-session-access-token", refresh_token: "refreshed-session-refresh-token" } };
    await writeFile(path.join(home, "auth.json"), JSON.stringify(original), { mode: 0o600 });
    const workspaceStart = h.startProcess.getMockImplementation()!;
    h.startProcess.mockImplementation(async () => {
      const state = await h.saved();
      if (state.execution.executionId === axSessionExecutionId(h.f.session.id, 7, "agent")) {
        expect(state.phase).toBe("starting");
        expect(await first.axCredentialReservation.count()).toBe((actualProvider === "default" ? 1 : 0) + (mr ? 1 : 0));
        if (actualProvider === "default") h.writes.set(`${state.execution.directory}/private/.codex/auth.json`, Buffer.from(JSON.stringify(updated)));
        return { processId: "user-agent-process", state: "PROCESS_STATE_RUNNING", exitCode: 0 };
      }
      return workspaceStart();
    });
    let executableProbeExit = 0;
    const startGuest = vi.mocked(h.input.guest.startProcess).getMockImplementation()!;
    vi.mocked(h.input.guest.startProcess).mockImplementation((...args) =>
      args[1].command[3] === "ci-agent-check-executable"
        ? Promise.resolve({ processId: "executable-probe", state: "PROCESS_STATE_RUNNING", exitCode: 0 })
        : startGuest(...args));
    const followWorkspace = vi.mocked(h.input.guest.followProcess).getMockImplementation()!;
    Object.assign(h.input.guest, {
      followProcess: vi.fn<AxGuestClient["followProcess"]>((...args) => {
        if (args[1] === "user-agent-process") return new Promise(() => {});
        if (args[1] === "executable-probe") return Promise.resolve({
          process: { processId: args[1], state: "PROCESS_STATE_EXITED", exitCode: executableProbeExit },
          offsets: { stdout: 0, stderr: 0 },
        });
        return followWorkspace(...args);
      }),
      getProcess: vi.fn(async (_ref, processId) => {
        expect(processId).toBe("user-agent-process");
        const execution = (await h.saved()).execution;
        return { processId, state: "PROCESS_STATE_RUNNING", exitCode: 0, pid: 411,
          command: ["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash] };
      }),
      stopProcess: vi.fn(async () => {
        const execution = (await h.saved()).execution;
        return { processId: "user-agent-process", state: "PROCESS_STATE_EXITED", exitCode: 0, pid: 411,
          command: ["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash] };
      }),
      writeProcessInput: vi.fn(async () => {}),
    });
    const client = { ...h.client, deleteTask: vi.fn(async () => h.removeNative()) } as unknown as AxClient;
    // Enforce: the session's native credential is a stored credential whose own
    // directory under CREDENTIALS_ROOT holds the auth file; the launch names it.
    const credential = await h.f.store.createCredential({ agent: "codex", method: "oauth", label: "session credential",
      ownerGitlabUserId: 7, ownerUsername: "alice" });
    const credentialsRoot = path.join(home, "scoped");
    const credentialHome = path.join(credentialsRoot, credential.storageDir ?? credential.id);
    await mkdir(credentialHome, { recursive: true });
    await writeFile(path.join(credentialHome, "auth.json"), JSON.stringify(original), { mode: 0o600 });
    const config = ownCredentialSetup({ runnerBackend: "ax", codexHome: home, credentialsRoot, credentialsRootHost: credentialsRoot,
      publicBaseUrl: "https://ci-agent.example.com",
      gitlabUrl: "https://gitlab.example.com", gitlabToken: "bot-token-never-project", botUsername: "bot", defaultBranch: "main",
      agentGitUserName: "bot", agentGitUserEmail: "bot@example.com",
      gitlabUserTokenEncryptionKey: randomBytes(32).toString("base64"),
      ax: { atespace: "ci-agent-validation", image: "test-image", timeoutMs: 10_000 } }) as AppConfig;
    const user = { id: 7, username: "alice", name: "Alice", email: "alice@example.com", scopes: ["api"],
      accessToken: "private-oauth-token", accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    const service = new AxOAuthSessions({ db: first, store: h.f.store, guest: h.input.guest, client, config, delivery: copilotDelivery(h.f.store) });
    const injection = actualProvider === "default"
      ? { credentialId: credential.id, agent: "codex" as const, method: "oauth" as const, hostDir: credentialHome, serverDir: credentialHome }
      : { credentialId: "user-provider", agent, method: actualProvider === "copilot" ? "copilot" as const : "openai_chat" as const };
    const resolveLaunch = vi.fn(async () => ({ env: { GITLAB_TOKEN: user.accessToken }, nativeMethod: "oauth" as const, actualProvider, injection, command: {} }));
    const input = { task: h.f.task, sessionId: h.f.session.id, user, signal: new AbortController().signal, resolveLaunch };
    return { ...h, workspaceInput: h.input, guest: h.input.guest, home, credentialHome, updated, service, input, client, resolveLaunch, config,
      markExecutableMissing: () => { executableProbeExit = 1; } };
  }

  async function nativeArchiveHarness(mr = false) {
    const h = await oauthHarness("default", mr);
    const credential = await h.f.store.createCredential({ agent: "codex", method: "oauth", label: "archive credential", ownerGitlabUserId: 7, ownerUsername: "alice" });
    h.config.credentialsRoot = path.join(h.home, "scoped"); h.config.credentialsRootHost = h.config.credentialsRoot;
    const credentialHome = path.join(h.config.credentialsRoot, credential.storageDir ?? credential.id);
    await mkdir(credentialHome, { recursive: true });
    await writeFile(path.join(credentialHome, "auth.json"), await readFile(path.join(h.home, "auth.json")), { mode: 0o600 });
    const launch = { env: { GITLAB_TOKEN: h.input.user.accessToken }, nativeMethod: "oauth" as const, actualProvider: "default" as const,
      injection: { credentialId: credential.id, agent: "codex" as const, method: "oauth" as const, hostDir: credentialHome, serverDir: credentialHome }, command: {} };
    const start = () => h.service.start({ ...h.input, resolveLaunch: async () => launch });
    const exportHistory = async () => {
      const execution = (await h.saved()).execution;
      const request = JSON.parse(h.writes.get(execution.requestPath)!.toString());
      const rollout = Buffer.from([
        { timestamp: "2026-10-02T00:00:00Z", type: "session_meta", payload: { id: "user-archive-conversation", cwd: request.cwd, source: "cli" } },
        { type: "event_msg", payload: { message: ["private user memory", h.input.user.accessToken, h.updated.tokens.access_token, h.updated.tokens.refresh_token].join(" ") } },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      const filename = `${execution.directory}/session-history.json`;
      const manifest = { version: 1, executionId: execution.executionId, requestHash: execution.requestHash, agent: "codex", cwd: request.cwd,
        status: "available", files: [{ path: ".codex/sessions/user-main.jsonl", sessionId: "user-archive-conversation",
          sha256: createHash("sha256").update(rollout).digest("hex"), content: rollout.toString("base64") }] };
      h.writes.set(filename, Buffer.from(JSON.stringify(manifest)));
      return { execution, filename, manifest };
    };
    return { ...h, launch, start, exportHistory };
  }

  it.each(["stable", "native-changed"] as const)("validates the original image before sealed-request recovery after a default upgrade (%s)", async change => {
    const h = await oauthHarness(), image = `test@sha256:${"a".repeat(64)}`;
    h.config.ax!.image = image;
    const started = await h.service.start(h.input); processes.push(started.process as AxInteractiveProcess);
    const saved = await h.saved(); expect(saved.sandboxImage).toBe(image);
    await started.detach!();
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    h.config.ax!.image = `test@sha256:${"b".repeat(64)}`;
    const read = h.guest.readFile.bind(h.guest), reads = vi.spyOn(h.guest, "readFile"), starts = vi.mocked(h.guest.startProcess).mock.calls.length;
    if (change === "native-changed") {
      vi.mocked(h.client.getTask).mockResolvedValueOnce({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: saved.execution.task,
        spec: { image: h.config.ax!.image, command: ["sleep", "infinity"], debug: true } });
      await expect(h.service.start(h.input)).rejects.toThrow("configuration changed");
      expect(reads).not.toHaveBeenCalled();
    } else {
      reads.mockImplementation(async function* (ref, file, signal) {
        if (file.endsWith("result.json")) throw Object.assign(new Error("missing live agent exit"), { code: 5 });
        yield* read(ref, file, signal);
      });
      const recovered = await h.service.start(h.input); processes.push(recovered.process as AxInteractiveProcess);
      expect((await h.saved()).processId).toBe(saved.processId);
      reads.mockRestore();
    }
    expect((await h.saved()).sandboxImage).toBe(image);
    expect(h.resolveLaunch).toHaveBeenCalledOnce(); expect(h.client.ensureTask).toHaveBeenCalledOnce();
    expect(vi.mocked(h.guest.startProcess).mock.calls.length).toBe(starts);
  });

  it("retains an unstarted agent checkpoint when native validation fails instead of deleting the unexpected sandbox", async () => {
    const h = await oauthHarness(), image = `test@sha256:${"a".repeat(64)}`;
    h.workspaceInput.image = image; await prepareAxSessionWorkspace(h.workspaceInput);
    const workspace = await h.saved(), row = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: h.f.session.id } });
    const prepared: AxSessionCheckpoint = { ...h.f.prepared, sandboxImage: image, revision: workspace.revision + 1,
      execution: { ...h.f.prepared.execution, executionId: axSessionExecutionId(h.f.session.id, 7, "agent") } };
    await checkpointAxSessionRuntime(first, { ...h.f.identity, runOwner: row.runOwner, checkpoint: prepared });
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    h.config.ax!.image = `test@sha256:${"b".repeat(64)}`;
    vi.mocked(h.client.getTask).mockResolvedValueOnce({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: prepared.execution.task,
      spec: { image: h.config.ax!.image, command: ["sleep", "infinity"], debug: true } });
    const reads = vi.spyOn(h.guest, "readFile"), starts = vi.mocked(h.guest.startProcess).mock.calls.length;
    await expect(h.service.start(h.input)).rejects.toMatchObject({ axSessionRuntimeRetained: true });
    expect(await h.saved()).toEqual(prepared); expect(h.client.deleteTask).not.toHaveBeenCalled();
    expect(h.resolveLaunch).not.toHaveBeenCalled(); expect(reads).not.toHaveBeenCalled();
    expect(vi.mocked(h.guest.startProcess).mock.calls.length).toBe(starts);
    expect((await h.f.store.getSession(h.f.task.id))!.status).toBe("OPEN");
  });

  /** A killed wrapper has no durable result. This fixture keeps the original
   * launch distinct from the one-shot history export and never fabricates an
   * agent completion receipt. The export script's /proc checks have their own
   * filesystem tests; these cases exercise the real Prisma/coordinator fences. */
  async function cleanupRecoveryHarness(closed = true) {
    const h = await nativeArchiveHarness(true);
    const started = await h.start(); processes.push(started.process);
    const checkpoint = await h.saved();
    const before = await h.f.store.getTask(h.f.task.id);
    const native = { processId: checkpoint.processId!, state: "PROCESS_STATE_EXITED" as "PROCESS_STATE_RUNNING" | "PROCESS_STATE_EXITED",
      exitCode: 137, pid: 411, command: ["node", "/opt/ci-agent/ax-execute.mjs", checkpoint.execution.requestPath,
        checkpoint.execution.directory, checkpoint.execution.requestHash] };
    const state: { nativeError?: Error; result?: Buffer; helperExitCode: number; loseStartReply: boolean;
      omitExport: boolean; corruptProof: boolean; corruptManifest: boolean; helper?: typeof native } = {
      helperExitCode: 0, loseStartReply: false, omitExport: false, corruptProof: false, corruptManifest: false,
    };
    const read = h.guest.readFile.bind(h.guest);
    h.guest.readFile = async function* (ref, file, signal) {
      if (file === `${checkpoint.execution.directory}/result.json`) {
        if (state.result) { yield state.result; return; }
        throw Object.assign(new Error("killed wrapper has no result"), { code: 5 });
      }
      if ([`${checkpoint.execution.directory}/session-history.json`, `${checkpoint.execution.directory}/session-cleanup-export.json`].includes(file) && !h.writes.has(file)) {
        throw Object.assign(new Error("cleanup export is absent"), { code: 5 });
      }
      yield* read(ref, file, signal);
    };
    const getProcess = vi.fn<AxGuestClient["getProcess"]>(async (ref, processId) => {
      expect(ref).toEqual(checkpoint.execution.task);
      if (state.helper && processId === state.helper.processId) return state.helper;
      expect(processId).toBe(checkpoint.processId);
      if (state.nativeError) throw state.nativeError;
      return native;
    });
    Object.assign(h.guest, { getProcess });
    vi.mocked(h.guest.stopProcess).mockImplementation(async () => {
      if (state.nativeError) throw state.nativeError;
      return native;
    });
    const maintenanceStart = vi.fn<AxGuestClient["startProcess"]>(async (ref, options) => {
      expect(ref).toEqual(checkpoint.execution.task);
      expect(options.command.slice(0, 2)).toEqual(["node", "-e"]);
      expect(options.stdin).not.toBe(true);
      const saved = await h.saved() as RunnerExecutionCheckpoint & { cleanupRecovery?: { phase: string } };
      expect(saved.phase).toBe("running");
      expect(saved.cleanupRecovery?.phase).toBe("export-starting");
      expect(saved.processId).toBe(checkpoint.processId);
      const binding = JSON.parse(options.command.at(-1)!);
      expect(binding).toMatchObject({ taskId: h.f.task.id, sessionId: h.f.session.id, gitlabUserId: 7,
        savedNativeProcessId: checkpoint.processId });
      expect(binding.nativeObservation).toEqual(state.nativeError && "code" in state.nativeError && state.nativeError.code === 5
        ? { state: "missing" } : { state: "exited", osPid: native.pid, exitCode: native.exitCode,
          commandHash: createHash("sha256").update(JSON.stringify(native.command)).digest("hex") });
      expect(binding.execution).toEqual(checkpoint.execution);
      state.helper = { processId: "cleanup-export-process", state: "PROCESS_STATE_EXITED", exitCode: state.helperExitCode,
        pid: 412, command: [...options.command] };
      if (state.helperExitCode === 0 && !state.omitExport) {
        const exported = await h.exportHistory();
        if (state.corruptManifest) h.writes.set(exported.filename, Buffer.from("invalid history manifest"));
        const proof = { version: 1, sessionId: h.f.session.id, gitlabUserId: 7, taskId: h.f.task.id,
          executionId: checkpoint.execution.executionId, requestHash: checkpoint.execution.requestHash,
          savedNativeProcessId: checkpoint.processId, nativeObservation: binding.nativeObservation,
          quiescence: { method: "linux-proc-all", maintenancePid: 412, maintenanceStartTicks: "1234",
            systemPids: [{ pid: 1, kind: "ax-task-runner", startTicks: "1" }], observedPids: [1, 412] },
          manifestHash: createHash("sha256").update(h.writes.get(exported.filename)!).digest("hex") };
        h.writes.set(`${checkpoint.execution.directory}/session-cleanup-export.json`, Buffer.from(JSON.stringify(state.corruptProof
          ? { ...proof, requestHash: "f".repeat(64) } : proof)));
      }
      if (state.loseStartReply) throw new Error("cleanup export launch reply lost");
      return { ...state.helper, state: "PROCESS_STATE_RUNNING" };
    });
    vi.mocked(h.guest.startProcess).mockImplementation(maintenanceStart);
    const follow = vi.mocked(h.guest.followProcess).getMockImplementation()!;
    vi.mocked(h.guest.followProcess).mockImplementation(async (...args) => state.helper && args[1] === state.helper.processId
      ? { process: state.helper, offsets: { stdout: 0, stderr: 0 } } : follow(...args));
    const reclaim = () => first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    if (closed) await h.f.store.closeSession(h.f.task.id);
    await reclaim();
    const assertFences = async () => {
      expect(await first.axSessionRuntime.count()).toBe(1);
      expect(await first.axCredentialReservation.count()).toBe(2);
      expect(await first.axSessionHistoryArchive.count()).toBe(0);
      expect(h.client.deleteTask).not.toHaveBeenCalled();
      expect(await h.f.store.getTask(h.f.task.id)).toEqual(before);
      expect(JSON.parse(await readFile(path.join(h.launch.injection.serverDir, "auth.json"), "utf8"))).not.toEqual(h.updated);
    };
    return { ...h, before, checkpoint, native, state, maintenanceStart, getProcess, reclaim, assertFences };
  }

  async function savedCleanupFailureFixture() {
    const f = await fixture();
    f.prepared.execution.executionId = axSessionExecutionId(f.session.id, 7, "agent");
    const owner = await f.claim();
    await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: owner.runOwner,
      checkpoint: { ...f.prepared, revision: 1, phase: "starting" } });
    const original: AxSessionCheckpoint = { ...f.prepared, revision: 2, phase: "running", processId: "original-agent",
      offsets: { stdout: 9, stderr: 3 } };
    await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: owner.runOwner, checkpoint: original });
    await f.store.closeSession(f.task.id);
    const intent: AxSessionCheckpoint = { ...original, revision: 3, cleanupRecovery: { version: 1, ...f.identity,
      savedNativeProcessId: original.processId!, nativeObservation: { state: "missing" }, commandHash: "a".repeat(64), phase: "export-starting" } };
    await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: owner.runOwner, checkpoint: intent });
    const running: AxSessionCheckpoint = { ...intent, revision: 4,
      cleanupRecovery: { ...intent.cleanupRecovery!, phase: "export-running", processId: "old-maintenance" } };
    await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: owner.runOwner, checkpoint: running });
    const stderr = "AX Session recovery export is unconfirmed; stage=quiescence-before:records\n";
    const failed: AxSessionCleanupFailedAttempt = { state: "failed", commandHash: "a".repeat(64), processId: "old-maintenance", osPid: 1228,
      exitCode: 75, stage: "quiescence-before:records", stderrHash: createHash("sha256").update(stderr).digest("hex"),
      stderrBytes: Buffer.byteLength(stderr), exportFilesAbsent: true };
    const next: AxSessionCheckpoint = { ...running, revision: 5, cleanupRecovery: { ...running.cleanupRecovery!,
      phase: "export-starting", commandHash: "b".repeat(64), processId: undefined, maintenanceAttempts: [failed] } };
    return { ...f, owner, original, running, failed, next };
  }

  it.each(["failed", "missing"] as const)("CAS-saves one upgraded maintenance intent with immutable v1 %s history and original agent state", async state => {
    const h = await savedCleanupFailureFixture();
    const attempt = state === "failed" ? h.failed : { state: "missing" as const, commandHash: h.failed.commandHash,
      processId: h.failed.processId, rpcCode: 5 as const, exportFilesAbsent: true as const };
    h.next.cleanupRecovery!.maintenanceAttempts = [attempt];
    const source = await h.store.getTask(h.task.id);
    const results = await Promise.allSettled([first, second].map(db => checkpointAxSessionRuntime(db,
      { ...h.identity, runOwner: h.owner.runOwner, checkpoint: h.next })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    const saved = readAxSessionCheckpoint((await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: h.session.id } })).checkpointJson);
    expect(saved).toEqual(h.next); expect(saved.cleanupRecovery?.maintenanceAttempts).toEqual([attempt]);
    expect(saved.phase).toBe(h.original.phase); expect(saved.processId).toBe(h.original.processId);
    expect(saved.execution).toEqual(h.original.execution); expect(saved.offsets).toEqual(h.original.offsets);
    expect(saved.exitCode).toBeUndefined(); expect(await h.store.getTask(h.task.id)).toEqual(source);
    await expect(checkpointAxSessionRuntime(first, { ...h.identity, runOwner: h.owner.runOwner, checkpoint: {
      ...saved, revision: 6, cleanupRecovery: { ...saved.cleanupRecovery!, phase: "export-running", processId: "new-maintenance",
        maintenanceAttempts: [{ ...h.failed, osPid: 999 }] },
    } })).rejects.toThrow("replay or replace its intent");
    expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: h.session.id } })).checkpointJson)).toEqual(saved);
  });

  it("does not replace a saved failed maintenance intent without exact append-only failure evidence", async () => {
    const h = await savedCleanupFailureFixture();
    for (const recovery of [
      { ...h.next.cleanupRecovery!, maintenanceAttempts: undefined },
      { ...h.next.cleanupRecovery!, maintenanceAttempts: [{ ...h.failed, processId: "foreign-maintenance" }] },
      { ...h.next.cleanupRecovery!, commandHash: h.running.cleanupRecovery!.commandHash },
    ]) {
      await expect(checkpointAxSessionRuntime(first, { ...h.identity, runOwner: h.owner.runOwner,
        checkpoint: { ...h.next, cleanupRecovery: recovery } })).rejects.toThrow();
    }
    expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: h.session.id } })).checkpointJson)).toEqual(h.running);
  });

  it("does not export or stop an OPEN Session with a missing agent receipt", async () => {
    const h = await cleanupRecoveryHarness(false);
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 0 });
    expect(h.maintenanceStart).not.toHaveBeenCalled();
    expect(h.getProcess).not.toHaveBeenCalled();
    expect(h.guest.stopProcess).not.toHaveBeenCalled();
    await h.assertFences();
  });

  it.each(["running", "process-id", "command", "os-pid", "query"])(
    "retains CLOSED Session reservations when native cleanup identity is %s", async failure => {
      const h = await cleanupRecoveryHarness();
      if (failure === "running") h.native.state = "PROCESS_STATE_RUNNING";
      else if (failure === "process-id") h.native.processId = "foreign-process";
      else if (failure === "command") h.native.command[2] = "/workspace/foreign/request.json";
      else if (failure === "os-pid") h.native.pid = 0;
      else h.state.nativeError = Object.assign(new Error("Guest unavailable"), { code: 14 });
      expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
      expect(h.maintenanceStart).not.toHaveBeenCalled();
      expect((await h.saved()).phase).toBe("running");
      expect(h.startProcess).toHaveBeenCalledTimes(2);
      await h.assertFences();
    });

  it("refuses a corrupt durable agent result instead of replacing it with a cleanup export", async () => {
    const h = await cleanupRecoveryHarness();
    h.state.result = Buffer.from(JSON.stringify({ version: 1, executionId: h.checkpoint.execution.executionId,
      requestHash: "f".repeat(64), exitCode: 137 }));
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(h.maintenanceStart).not.toHaveBeenCalled();
    expect(h.getProcess).not.toHaveBeenCalled();
    await h.assertFences();
  });

  it("does not treat a Session cleanup export as a business execution result", async () => {
    const h = await cleanupRecoveryHarness();
    await h.exportHistory();
    h.writes.set(`${h.checkpoint.execution.directory}/session-cleanup-export.json`, Buffer.from(JSON.stringify({
      version: 1, taskId: h.f.task.id, sessionId: h.f.session.id, gitlabUserId: 7,
      executionId: h.checkpoint.execution.executionId, requestHash: h.checkpoint.execution.requestHash,
      savedNativeProcessId: h.checkpoint.processId, nativeObservation: { state: "missing" },
    })));
    expect(await recoverAxExecution(h.guest, h.checkpoint.execution)).toBeUndefined();
    expect((await h.saved()).phase).toBe("running");
    expect(h.maintenanceStart).not.toHaveBeenCalled();
    await h.assertFences();
  });

  it.each(["exited", "missing"])("archives a quiescent CLOSED Session after its native record is %s without completing or replaying the agent", async observation => {
    const h = await cleanupRecoveryHarness();
    if (observation === "missing") h.state.nativeError = Object.assign(new Error("saved process was pruned"), { code: 5 });
    const update = h.f.store.updateCredential.bind(h.f.store);
    const authAtWrites: unknown[] = [];
    const credentialWrites = vi.spyOn(h.f.store, "updateCredential").mockImplementation(async (...args) => {
      expect(await first.axSessionHistoryArchive.count()).toBe(1);
      expect(await first.axCredentialReservation.count()).toBe(2);
      expect((await h.saved()).phase).toBe("running");
      expect((await h.saved()).exitCode).toBeUndefined();
      expect((await h.saved()).cleanupRecovery?.phase).toBe("confirmed");
      authAtWrites.push(JSON.parse(await readFile(path.join(h.launch.injection.serverDir, "auth.json"), "utf8")));
      return update(...args);
    });
    const remove = vi.mocked(h.client.deleteTask).getMockImplementation()!;
    vi.mocked(h.client.deleteTask).mockImplementation(async ref => {
      expect(await first.axSessionHistoryArchive.count()).toBe(1);
      expect(await first.axCredentialReservation.count()).toBe(0);
      expect(JSON.parse(await readFile(path.join(h.launch.injection.serverDir, "auth.json"), "utf8"))).toEqual(h.updated);
      const checkpoint = await h.saved();
      expect(checkpoint.phase).toBe("running");
      expect(checkpoint.exitCode).toBeUndefined();
      expect(checkpoint.cleanupRecovery).toMatchObject({ phase: "confirmed", savedNativeProcessId: h.checkpoint.processId,
        nativeObservation: observation === "missing" ? { state: "missing" } : { state: "exited", osPid: 411, exitCode: 137 } });
      await remove(ref);
    });
    expect(await h.service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
    expect(h.maintenanceStart).toHaveBeenCalledTimes(1);
    expect(h.startProcess).toHaveBeenCalledTimes(2);
    expect(h.client.deleteTask).toHaveBeenCalledTimes(1);
    expect(credentialWrites).toHaveBeenCalledTimes(2);
    expect(authAtWrites[0]).not.toEqual(h.updated); expect(authAtWrites[1]).toEqual(h.updated);
    expect(await first.axSessionHistoryArchive.findFirst()).toMatchObject({ sourceSessionId: h.f.session.id, status: "resumed" });
    expect(await first.axSessionRuntime.count()).toBe(0); expect(await first.axCredentialReservation.count()).toBe(0);
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
    expect(await recoverAxExecution(h.guest, h.checkpoint.execution)).toBeUndefined();
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 0 });
    expect(h.maintenanceStart).toHaveBeenCalledTimes(1);
  });

  it("retains a missing native record when the maintenance process cannot prove all writers stopped", async () => {
    const h = await cleanupRecoveryHarness();
    h.state.nativeError = Object.assign(new Error("saved process was pruned"), { code: 5 });
    h.state.helperExitCode = 75;
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(h.maintenanceStart).toHaveBeenCalledTimes(1);
    expect((await h.saved()).phase).toBe("running");
    await h.assertFences();
    await h.reclaim();
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(h.maintenanceStart).toHaveBeenCalledTimes(1);
    await h.assertFences();
  });

  it.each(["missing", "proof", "manifest"])("keeps CLOSED Session fences after a successful helper exit with %s export failure", async failure => {
    const h = await cleanupRecoveryHarness();
    if (failure === "missing") h.state.omitExport = true;
    else if (failure === "proof") h.state.corruptProof = true;
    else h.state.corruptManifest = true;
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(h.maintenanceStart).toHaveBeenCalledTimes(1);
    expect((await h.saved()).phase).toBe("running");
    expect((await h.saved()).exitCode).toBeUndefined();
    await h.assertFences();
    await h.reclaim();
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(h.maintenanceStart).toHaveBeenCalledTimes(1);
    await h.assertFences();
  });

  it("does not adopt a cleanup proof or replay the helper after its StartProcess acknowledgement is lost", async () => {
    const h = await cleanupRecoveryHarness();
    h.state.loseStartReply = true;
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(h.writes.has(`${h.checkpoint.execution.directory}/session-cleanup-export.json`)).toBe(true);
    expect((await h.saved()).cleanupRecovery).toMatchObject({ phase: "export-starting" });
    expect((await h.saved()).cleanupRecovery?.processId).toBeUndefined();
    await h.assertFences();
    await h.reclaim();
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(h.maintenanceStart).toHaveBeenCalledTimes(1);
    expect(h.startProcess).toHaveBeenCalledTimes(2);
    await h.assertFences();
  });

  it("archives the attached user's new conversation before deletion and restores it after UUID rotation without business actor access", async () => {
    const h = await nativeArchiveHarness();
    await first.task.update({ where: { id: h.f.task.id }, data: { triggerActorJson: { gitlabUserId: 8, username: "bob" } } });
    h.input.task = (await h.f.store.getTask(h.f.task.id))!;
    const before = structuredClone(h.input.task);
    const started = await h.start(); processes.push(started.process);
    await h.exportHistory(); const sourceSessionId = h.f.session.id;
    const remove = vi.mocked(h.client.deleteTask).getMockImplementation()!;
    vi.mocked(h.client.deleteTask).mockImplementation(async ref => {
      expect(await first.axSessionHistoryArchive.count()).toBe(1); await remove(ref);
    });
    await started.process.terminate();
    const saved = await first.axSessionHistoryArchive.findFirstOrThrow();
    expect(saved.gitlabUserId).toBe(7); expect(saved.sourceSessionId).toBe(sourceSessionId);
    expect(saved.status).toBe("resumed"); expect(saved.encryptedHistory).not.toContain("private user memory");
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(before);
    const reopened = await h.f.store.createSession(h.f.task.id, "codex", undefined, h.f.session.expiresAt, { freshAxIdentity: true });
    await h.f.store.bindSessionUser(h.f.task.id, 7, "alice");
    Object.assign(h.f.session, reopened); h.input.sessionId = reopened.id;
    const next = await h.start(); processes.push(next.process);
    const request = JSON.parse(h.writes.get((await h.saved()).execution.requestPath)!.toString());
    expect(request.command.join(" ")).toContain("resume user-archive-conversation");
    const rollout = Buffer.from(request.files.find((file: { path: string }) => file.path === ".codex/sessions/user-main.jsonl").content, "base64").toString();
    expect(rollout).toContain("private user memory");
    expect(rollout).not.toContain(h.input.user.accessToken); expect(rollout).not.toContain(h.updated.tokens.access_token);
    expect(rollout).not.toContain(h.updated.tokens.refresh_token);
    expect(JSON.parse(rollout.split("\n")[0]!).payload.ciAgent.agentSessionId).toBe(reopened.id);
    await next.process.terminate();
  });

  it.each(["manifest", "key", "database", "missing", "unavailable"])("retains native auth reservations and sandbox after an archive %s failure, then retries without command replay", async failure => {
    const h = await nativeArchiveHarness(); const started = await h.start(); processes.push(started.process);
    const exported = await h.exportHistory(); const key = h.config.gitlabUserTokenEncryptionKey;
    const read = h.guest.readFile.bind(h.guest);
    if (failure === "manifest") h.writes.set(exported.filename, Buffer.from("broken manifest"));
    else if (failure === "key") h.config.gitlabUserTokenEncryptionKey = undefined;
    else if (failure === "database") await changeSchema('ALTER TABLE "AxSessionHistoryArchive" ADD CONSTRAINT "test_reject_archive" CHECK (false)');
    else if (failure === "unavailable") h.writes.set(exported.filename, Buffer.from(JSON.stringify({ ...exported.manifest, status: "unavailable", files: [] })));
    else h.guest.readFile = async function* (ref, file, signal) {
      if (file === exported.filename) throw Object.assign(new Error("export missing"), { code: 5 });
      yield* read(ref, file, signal);
    };
    await started.process.terminate();
    expect(h.client.deleteTask).not.toHaveBeenCalled(); expect(await first.axSessionHistoryArchive.count()).toBe(0);
    expect(await first.axCredentialReservation.count()).toBe(1); expect(await first.axSessionRuntime.count()).toBe(1);
    expect(JSON.parse(await readFile(h.launch.injection.serverDir + "/auth.json", "utf8"))).not.toEqual(h.updated);
    h.writes.set(exported.filename, Buffer.from(JSON.stringify(exported.manifest))); h.config.gitlabUserTokenEncryptionKey = key;
    h.guest.readFile = read;
    if (failure === "database") await changeSchema('ALTER TABLE "AxSessionHistoryArchive" DROP CONSTRAINT "test_reject_archive"');
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    expect(await h.service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
    expect(h.startProcess).toHaveBeenCalledTimes(2); expect(await first.axSessionHistoryArchive.count()).toBe(1);
    expect(await first.axSessionRuntime.count()).toBe(0); expect(await first.axCredentialReservation.count()).toBe(0);
  });

  it.each([true, false])("requires archive proof after a lost successful sandbox deletion, proof=%s", async proof => {
    const h = await nativeArchiveHarness(); const started = await h.start(); processes.push(started.process);
    await h.exportHistory();
    vi.mocked(h.client.deleteTask).mockImplementationOnce(async () => { h.removeNative(); throw new Error("lost delete reply"); });
    await started.process.terminate();
    expect(await first.axSessionRuntime.count()).toBe(1); expect(await first.axCredentialReservation.count()).toBe(0);
    const saved = await first.axSessionHistoryArchive.findFirstOrThrow();
    if (!proof) await first.axSessionHistoryArchive.deleteMany();
    const reads = vi.fn(); h.guest.readFile = async function* () { reads(); throw new Error("Guest already deleted"); };
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    expect(await h.service.reconcile()).toEqual(proof ? { cleaned: 1, retained: 0 } : { cleaned: 0, retained: 1 });
    expect(reads).not.toHaveBeenCalled(); expect(h.startProcess).toHaveBeenCalledTimes(2);
    if (!proof) {
      await first.axSessionHistoryArchive.create({ data: { ...saved, bindingJson: JSON.parse(JSON.stringify(saved.bindingJson)) } });
      await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
      expect(await h.service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
    }
  });

  it.each([true, false])("retries a terminating sandbox without its Guest only after archive and credential cleanup, removed=%s", async removed => {
    const h = await nativeArchiveHarness(); const started = await h.start(); processes.push(started.process);
    await h.exportHistory();
    vi.mocked(h.client.deleteTask).mockImplementationOnce(async () => { throw new Error("delete interrupted after termination began"); });
    await started.process.terminate();
    const archive = await first.axSessionHistoryArchive.findFirstOrThrow();
    expect(await first.axCredentialReservation.count()).toBe(0);
    expect((await h.saved()).phase).toBe("exited");
    const reads = vi.fn(); h.guest.readFile = async function* () { reads(); throw new Error("Guest already terminated"); };
    vi.mocked(h.client.deleteTask).mockImplementation(async () => { if (removed) h.removeNative(); });
    const revoke = vi.spyOn(h.f.store, "revokeProxyTaskTokens");
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    expect(await h.service.reconcile()).toEqual(removed ? { cleaned: 1, retained: 0 } : { cleaned: 0, retained: 1 });
    expect(h.client.deleteTask).toHaveBeenCalledTimes(2);
    expect(revoke).toHaveBeenCalledWith({ taskId: h.f.task.id, sessionId: h.f.session.id });
    expect(reads).not.toHaveBeenCalled(); expect(h.startProcess).toHaveBeenCalledTimes(2);
    expect(await first.axSessionHistoryArchive.findFirstOrThrow()).toEqual(archive);
    expect(await first.axSessionRuntime.count()).toBe(removed ? 0 : 1);
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
  });

  it.each(["missing", "corrupt", "reserved"])("retains a terminating sandbox when its cleanup proof is %s", async failure => {
    const h = await nativeArchiveHarness(); const started = await h.start(); processes.push(started.process);
    await h.exportHistory();
    vi.mocked(h.client.deleteTask).mockImplementationOnce(async () => { throw new Error("delete interrupted"); });
    await started.process.terminate();
    const archive = await first.axSessionHistoryArchive.findFirstOrThrow();
    if (failure === "missing") await first.axSessionHistoryArchive.deleteMany();
    else if (failure === "corrupt") await first.axSessionHistoryArchive.update({ where: { bindingKey: archive.bindingKey }, data: { encryptedHistory: "broken ciphertext" } });
    else await first.axCredentialReservation.create({ data: { key: "unreleased-session-reservation", taskId: h.f.task.id,
      attemptId: (await h.saved()).execution.executionId } });
    h.guest.readFile = async function* () { throw new Error("Guest already terminated"); };
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(h.client.deleteTask).toHaveBeenCalledTimes(1); expect(h.startProcess).toHaveBeenCalledTimes(2);
    expect(await first.axSessionRuntime.count()).toBe(1);
    expect(await first.axCredentialReservation.count()).toBe(failure === "reserved" ? 1 : 0);
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
  });

  it.each([
    { phaseAfterRead: "Running", interruption: "none" },
    { phaseAfterRead: "Suspended", interruption: "none" },
    { phaseAfterRead: "Running", interruption: "resume" },
    { phaseAfterRead: "Running", interruption: "switch-credential" },
    { phaseAfterRead: "Running", interruption: "new-head" },
    { phaseAfterRead: "Running", interruption: "oversize" },
  ] as const)("releases the source worker and respects history scope ($phaseAfterRead, $interruption)", async ({ phaseAfterRead, interruption }) => {
    const h = await oauthHarness("default", interruption === "new-head");
    const credential = await h.f.store.createCredential({ agent: "codex", method: "oauth", label: "session history", ownerGitlabUserId: 7, ownerUsername: "alice" });
    h.config.credentialsRoot = path.join(h.home, "scoped"); h.config.credentialsRootHost = h.config.credentialsRoot;
    const credentialHome = path.join(h.config.credentialsRoot, credential.storageDir ?? credential.id);
    await mkdir(credentialHome, { recursive: true });
    await writeFile(path.join(credentialHome, "auth.json"), await readFile(path.join(h.home, "auth.json")), { mode: 0o600 });
    const request = JSON.stringify({ version: 1, executionId: "business-agent", cwd: "/business/workspace",
      env: { CI_AGENT_RUNNER_AGENT: "codex", GITLAB_TOKEN: h.input.user.accessToken }, files: [] });
    const name = `ci-agent-${createHash("sha256").update(h.f.task.id).digest("hex").slice(0, 40)}`;
    const execution = { task: { atespace: "ci-agent-validation", name }, executionId: "business-agent",
      requestHash: createHash("sha256").update(request).digest("hex"), directory: "/workspace/.ci-agent/executions/business-agent",
      requestPath: "/workspace/.ci-agent/executions/business-agent/inputs/source/request.json" };
    const sourceCheckpoint = { backend: "ax", phase: "exited", revision: 3, execution, offsets: { stdout: 0, stderr: 0 }, exitCode: 0 };
    await first.task.update({ where: { id: h.f.task.id }, data: { runnerExecutionJson: sourceCheckpoint,
      triggerActorJson: { gitlabUserId: 7, username: "alice" }, payloadJson: {
        runnerSandbox: { ...execution.task, version: 1, backend: "ax", image: "test-image" },
        providerResolved: { actual: "default", credentialId: credential.id },
      } } });
    const before = await h.f.store.getTask(h.f.task.id);
    const event = { type: "event_msg", payload: { message: `completed task context ${h.input.user.accessToken}` } };
    const records = [
      { type: "session_meta", timestamp: "2026-10-02T00:00:00Z", payload: { id: "exact-main-conversation", cwd: "/business/workspace", source: "exec", originator: "codex_exec" } },
      event,
    ];
    const encode = () => Buffer.from(records.map(record => JSON.stringify(record)).join("\n") + "\n");
    if (interruption === "oversize") event.payload.message += "x".repeat(MAX_AX_HISTORY_ROLLOUT_BYTES - encode().length);
    const rollout = encode();
    h.writes.set(execution.requestPath, Buffer.from(request));
    h.writes.set(`${execution.directory}/result.json`, Buffer.from(JSON.stringify({ version: 1, executionId: execution.executionId, requestHash: execution.requestHash, exitCode: 0 })));
    h.writes.set(`${execution.directory}/stdout.log`, Buffer.alloc(0)); h.writes.set(`${execution.directory}/stderr.log`, Buffer.alloc(0));
    h.writes.set(`${execution.directory}/session-history.json`, Buffer.from(JSON.stringify({ version: 1, executionId: execution.executionId,
      requestHash: execution.requestHash, cwd: "/business/workspace", agent: "codex", status: "available",
      files: [{ path: ".codex/sessions/2026/10/02/main.jsonl", sessionId: "exact-main-conversation", sha256: createHash("sha256").update(rollout).digest("hex"), content: rollout.toString("base64") }] })));
    const launch = { env: { GITLAB_TOKEN: h.input.user.accessToken }, nativeMethod: "oauth" as const, actualProvider: "default" as const,
      injection: { credentialId: credential.id, agent: "codex" as const, method: "oauth" as const, hostDir: credentialHome, serverDir: credentialHome }, command: {} };
    let phase: "Suspended" | "Running" = "Suspended";
    let sourceWorkerAllocated = false;
    const source = (): import("../packages/runner/src/ax/client.ts").AxTask => ({
      apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: execution.task,
      spec: { image: "test-image", command: ["sleep", "infinity"], debug: true }, status: { phase },
    });
    const getTarget = vi.mocked(h.client.getTask).getMockImplementation()!;
    const waitTarget = vi.mocked(h.client.waitForReady).getMockImplementation()!;
    const ensureTarget = vi.mocked(h.client.ensureTask).getMockImplementation()!;
    vi.mocked(h.client.getTask).mockImplementation(ref => ref.name === execution.task.name ? Promise.resolve(source()) : getTarget(ref));
    vi.mocked(h.client.waitForReady).mockImplementation((ref, options) =>
      ref.name === execution.task.name ? Promise.resolve(source()) : waitTarget(ref, options));
    vi.mocked(h.client.resumeTask).mockImplementation(async ref => {
      expect(ref).toEqual(execution.task);
      expect(h.client.ensureTask).not.toHaveBeenCalled();
      phase = "Running";
      sourceWorkerAllocated = true;
      return source();
    });
    h.client.suspendTask = vi.fn(async ref => {
      expect(ref).toEqual(execution.task);
      expect(h.client.ensureTask).not.toHaveBeenCalled();
      expect(phase).toBe(phaseAfterRead);
      expect(sourceWorkerAllocated).toBe(true);
      sourceWorkerAllocated = false;
      phase = "Suspended";
      return source();
    });
    vi.mocked(h.client.ensureTask).mockImplementation(async task => {
      expect(sourceWorkerAllocated).toBe(false);
      expect(h.client.suspendTask).toHaveBeenCalledOnce();
      return ensureTarget(task);
    });
    const readRunning = h.guest.readFile.bind(h.guest);
    h.guest.readFile = async function* (ref, file, signal) {
      if (ref.name === execution.task.name) {
        expect(phase).toBe("Running");
        expect(h.client.ensureTask).not.toHaveBeenCalled();
      }
      yield* readRunning(ref, file, signal);
      if (ref.name === execution.task.name && file.endsWith("/session-history.json")) phase = phaseAfterRead;
    };
    const startInput = { ...h.input, resolveLaunch: async () => launch };
    let service = h.service;
    if (interruption !== "none" && interruption !== "oversize") {
      const read = h.guest.readFile.bind(h.guest);
      h.guest.readFile = async function* (ref, file, signal) {
        if (file.endsWith("/workspace.json")) throw new Error("workspace observer disappeared");
        yield* read(ref, file, signal);
      };
      await expect(service.start(startInput)).rejects.toThrow("workspace observer disappeared");
      const stage = await h.saved();
      expect(stage).toMatchObject({ phase: "exited", stagedSourceHistory: { status: "resumed" } });
      expect(JSON.stringify(stage)).not.toContain("completed task context");
      expect(JSON.stringify(stage)).not.toContain(h.input.user.accessToken);
      await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
      h.guest.readFile = async function* (ref, file, signal) {
        if (ref.name === execution.task.name) throw new Error("source must stay suspended during recovery");
        yield* read(ref, file, signal);
      };
      service = new AxOAuthSessions({ db: second, store: h.f.store, guest: h.guest, client: h.client, config: h.config,
        delivery: copilotDelivery(h.f.store) });
      if (interruption === "new-head") await h.f.store.upsertMergeRequestLifecycle({
        projectId: 1, mergeRequestIid: 1, status: "OPEN", generation: 1, headSha: "c".repeat(40),
        containerId: "", workspacePath: "/business/workspace",
      });
    }
    const started = await service.start(interruption === "switch-credential"
      ? { ...startInput, resolveLaunch: h.resolveLaunch } : startInput);
    processes.push(started.process);
    const saved = await h.saved();
    expect(saved.stagedSourceHistory).toBeUndefined();
    const sealed = JSON.parse(h.writes.get(saved.execution.requestPath)!.toString());
    const freshReason = { "switch-credential": "source_credential_or_provider_differs", "new-head": "source_lifecycle_changed",
      oversize: "source_history_too_large" } as Partial<Record<typeof interruption, string>>;
    if (freshReason[interruption]) {
      expect(JSON.parse(sealed.env.CI_AGENT_AX_SESSION_METADATA).history).toEqual({ status: "fresh", reason: freshReason[interruption] });
      expect(sealed.command.join(" ")).not.toContain("exact-main-conversation");
      expect(sealed.files).not.toContainEqual(expect.objectContaining({ path: ".codex/sessions/2026/10/02/main.jsonl" }));
      return;
    }
    expect(sealed.command.join(" ")).toContain("resume exact-main-conversation");
    expect(sealed.command.join(" ")).not.toContain("--last");
    const history = sealed.files.find((file: { path: string }) => file.path === ".codex/sessions/2026/10/02/main.jsonl");
    expect(history).toBeDefined();
    const content = Buffer.from(history.content, "base64").toString();
    expect(content).toContain("completed task context"); expect(content).not.toContain(h.input.user.accessToken);
    expect(JSON.parse(content.split("\n")[0]!).payload.cwd).toBe("/workspace/.ci-agent-runtime/repositories/session-probe");
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(before);
    expect(JSON.stringify(saved)).not.toContain("completed task context");
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    const read = h.guest.readFile.bind(h.guest);
    h.guest.readFile = async function* (ref, file, signal) {
      if (ref.name === execution.task.name) throw new Error("business history must not be read during recovery");
      if (file.endsWith("result.json")) throw Object.assign(new Error("not exited"), { code: 5 });
      yield* read(ref, file, signal);
    };
    const resolver = vi.fn(async () => { throw new Error("must not re-resolve history or credentials"); });
    const recovered = await h.service.start({ ...h.input, resolveLaunch: resolver }); processes.push(recovered.process);
    expect(resolver).not.toHaveBeenCalled(); expect(h.startProcess).toHaveBeenCalledTimes(2);
    h.guest.readFile = read;
    await recovered.process.terminate();
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(before);
    expect(await first.axSessionRuntime.count()).toBe(0); expect(await first.axCredentialReservation.count()).toBe(0);
    expect(JSON.parse(await readFile(path.join(credentialHome, "auth.json"), "utf8"))).toEqual(h.updated);
  });

  it("starts the actual AX user coordinator and refreshes OAuth before deleting its sandbox without changing the Task", async () => {
    const h = await oauthHarness();
    const started = await h.service.start(h.input); processes.push(started.process);
    expect(h.startProcess).toHaveBeenCalledTimes(2);
    const agent = await h.saved();
    const agentCalls = vi.mocked(h.guest.startProcess).mock.calls.filter(([, options]) => options.command.includes(agent.execution.requestPath));
    expect(agentCalls).toHaveLength(1);
    const agentTimeout = agentCalls[0]![1].timeoutMs;
    expect(agentTimeout).toBeGreaterThan(10_000);
    expect(agentTimeout).toBeLessThanOrEqual(60_000);
    expect((await h.saved()).execution.executionId).toBe(axSessionExecutionId(h.f.session.id, 7, "agent"));
    expect((await h.saved()).phase).toBe("running");
    const sealed = JSON.parse(h.writes.get((await h.saved()).execution.requestPath)!.toString());
    expect(sealed.command.join(" ")).not.toContain("resume --last");
    expect(JSON.parse(sealed.env.CI_AGENT_AX_SESSION_METADATA).history.status).toBe("fresh");
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
    expect(started.redactor.redact("original-session-access-token private-oauth-token")).not.toContain("original-session-access-token");
    await started.process.terminate();
    // Enforce writes the refresh back to the session credential's own directory.
    expect(JSON.parse(await readFile(path.join(h.credentialHome, "auth.json"), "utf8"))).toEqual(h.updated);
    expect(h.client.deleteTask).toHaveBeenCalledTimes(1);
    expect(await first.axCredentialReservation.count()).toBe(0);
    expect(await first.axSessionRuntime.count()).toBe(0);
    expect((await h.f.store.getSession(h.f.task.id))!.status).toBe("CLOSED");
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
  });

  it("recovers SessionManager input loss through the actual AX coordinator under the same UUID and saved process", async () => {
    const h = await nativeArchiveHarness();
    const follow = vi.mocked(h.guest.followProcess).getMockImplementation()!;
    // The observer reaches the Guest only after an async owner check; losing the
    // input before then would make it detach without following at all. Wait for
    // the live follow so the scenario is always input loss on a following observer.
    let originalFollowStarted!: () => void;
    const originalFollowing = new Promise<void>(resolve => { originalFollowStarted = resolve; });
    vi.mocked(h.guest.followProcess).mockImplementation((ref, id, options) => id !== "user-agent-process" ? follow(ref, id, options) :
      new Promise((_, reject) => {
        originalFollowStarted();
        const signal = options.signal!;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
    const resolveLaunch = vi.fn(async () => h.launch);
    const starts = vi.fn(async (input: Parameters<AxOAuthSessions["start"]>[0]) => {
      const started = await h.service.start({ ...input, resolveLaunch });
      processes.push(started.process);
      return started;
    });
    const launched: string[] = [];
    const startExecution = h.startProcess.getMockImplementation()!;
    h.startProcess.mockImplementation(async () => {
      launched.push((await h.saved()).execution.executionId);
      return startExecution();
    });
    const sessions = createEnforceSessionManager(h.f.store, { ...h.config, publicBaseUrl: "https://ci-agent.example.com",
      gitlabOAuthClientId: "test-client", gitlabOAuthClientSecret: "test-secret" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start: starts });
    const socket = () => Object.assign(new EventEmitter(), { send: vi.fn(), close: vi.fn() });
    const oldSocket = socket();
    await sessions.attach(h.f.task.id, h.input.user, oldSocket);
    const original = await starts.mock.results[0]!.value;
    const originalWrite = vi.spyOn(original.process, "write");
    const owner = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: h.f.session.id } });
    const saved = readAxSessionCheckpoint(owner.checkpointJson);
    expect(saved).toMatchObject({ phase: "running", processId: "user-agent-process" });
    await originalFollowing;
    vi.mocked(h.guest.writeProcessInput).mockRejectedValueOnce(new Error("synthetic input reply lost"));
    const failed = new Promise<Error>(resolve => original.process.once("transportError", resolve));
    oldSocket.emit("message", "ambiguous input");
    expect((await failed).message).toBe("synthetic input reply lost");
    expect(oldSocket.close).toHaveBeenCalledWith(1011, "AX Session transport is unconfirmed; reconnect");
    expect(await h.f.store.getSession(h.f.task.id)).toMatchObject({ id: h.f.session.id, status: "OPEN", gitlabUserId: 7 });
    expect(await first.axCredentialReservation.count()).toBe(1);
    expect(h.client.deleteTask).not.toHaveBeenCalled();

    // Simulate lease expiry only after the failed observer's real detach hook
    // has drained local renewals and output saves, as the Guest abort permits.
    await original.detach!();

    // The running agent has no private exit receipt; recovery must adopt its
    // saved PID rather than mistake the workspace fixture's receipt for exit.
    const read = h.guest.readFile.bind(h.guest);
    h.guest.readFile = async function* (ref, file, signal) {
      if (file.endsWith("result.json")) throw Object.assign(new Error("missing agent exit"), { code: 5 });
      yield* read(ref, file, signal);
    };
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    const resumedFollow = new Promise<void>(resolve => {
      const previous = vi.mocked(h.guest.followProcess).getMockImplementation()!;
      vi.mocked(h.guest.followProcess).mockImplementation((ref, id, options) => {
        if (id === saved.processId) resolve();
        return previous(ref, id, options);
      });
    });
    const nextSocket = socket();
    await sessions.attach(h.f.task.id, h.input.user, nextSocket);
    const replacement = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: h.f.session.id } });
    expect(replacement.runOwner).not.toBe(owner.runOwner);
    expect(readAxSessionCheckpoint(replacement.checkpointJson)).toMatchObject({ processId: saved.processId, execution: saved.execution });
    expect(starts).toHaveBeenCalledTimes(2);
    expect(starts.mock.calls.map(([input]) => input.sessionId)).toEqual([h.f.session.id, h.f.session.id]);
    expect(resolveLaunch).toHaveBeenCalledTimes(1);
    expect(launched.filter(id => id === axSessionExecutionId(h.f.session.id, 7, "agent"))).toHaveLength(1);
    expect(h.startProcess).toHaveBeenCalledTimes(2);
    await resumedFollow;
    expect(vi.mocked(h.guest.followProcess).mock.calls.filter(([, id]) => id === saved.processId)).toHaveLength(2);
    expect(() => oldSocket.emit("message", "stale socket input")).not.toThrow();
    expect(originalWrite).toHaveBeenCalledTimes(1);
    nextSocket.emit("message", "fresh input");
    await vi.waitFor(() => expect(vi.mocked(h.guest.writeProcessInput).mock.calls.map(([, id, input]) => [id, input])).toEqual([
      [saved.processId, "ambiguous input"], [saved.processId, "fresh input"],
    ]));
    expect(await h.f.store.getSession(h.f.task.id)).toMatchObject({ id: h.f.session.id, status: "OPEN", gitlabUserId: 7 });

    h.guest.readFile = read;
    await h.exportHistory();
    const remove = vi.mocked(h.client.deleteTask).getMockImplementation()!;
    vi.mocked(h.client.deleteTask).mockImplementation(async ref => {
      expect(await first.axSessionHistoryArchive.count()).toBe(1);
      await remove(ref);
    });
    await sessions.close(h.f.task.id, h.f.session);
    expect(await h.f.store.getSession(h.f.task.id)).toMatchObject({ id: h.f.session.id, status: "CLOSED" });
    expect(await first.axSessionRuntime.count()).toBe(0);
    expect(await first.axCredentialReservation.count()).toBe(0);
    expect(h.client.deleteTask).toHaveBeenCalledTimes(1);
    const archive = await first.axSessionHistoryArchive.findFirstOrThrow();
    expect(archive).toMatchObject({ sourceSessionId: h.f.session.id, gitlabUserId: 7, credentialId: h.launch.injection.credentialId, status: "resumed" });
    expect(archive.encryptedHistory).not.toContain("private user memory");
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 0 });
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
  });

  it("retries SessionManager close after the actual coordinator reconciles a stale cached termination failure", async () => {
    const h = await nativeArchiveHarness();
    const resolveLaunch = vi.fn(async () => h.launch);
    const starts = vi.fn(async (input: Parameters<AxOAuthSessions["start"]>[0]) => {
      const started = await h.service.start({ ...input, resolveLaunch });
      processes.push(started.process);
      return started;
    });
    const sessions = createEnforceSessionManager(h.f.store, { ...h.config, publicBaseUrl: "https://ci-agent.example.com",
      gitlabOAuthClientId: "test-client", gitlabOAuthClientSecret: "test-secret" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start: starts });
    const socket = Object.assign(new EventEmitter(), { send: vi.fn(), close: vi.fn() });
    await sessions.attach(h.f.task.id, h.input.user, socket);
    const original = await starts.mock.results[0]!.value;
    const terminate = vi.spyOn(original.process, "terminate");
    const saved = await h.saved();
    expect(saved).toMatchObject({ phase: "running", processId: "user-agent-process" });
    vi.mocked(h.guest.writeProcessInput).mockRejectedValueOnce(new Error("synthetic input reply lost"));
    const failed = new Promise<Error>(resolve => original.process.once("transportError", resolve));
    socket.emit("message", "ambiguous input");
    expect((await failed).message).toBe("synthetic input reply lost");
    await h.exportHistory();

    // Keep the agent live until reconciliation stops the exact saved process.
    // Expiring its observer claim makes the original terminate cache a real
    // ownership rejection before any Guest stop RPC can be sent.
    let stopped = false;
    const read = h.guest.readFile.bind(h.guest);
    h.guest.readFile = async function* (ref, file, signal) {
      if (!stopped && file.endsWith("result.json")) throw Object.assign(new Error("missing agent exit"), { code: 5 });
      yield* read(ref, file, signal);
    };
    const stopProcess = vi.mocked(h.guest.stopProcess);
    const stop = stopProcess.getMockImplementation()!;
    stopProcess.mockImplementation(async (...args) => {
      const receipt = await stop(...args);
      stopped = true;
      return receipt;
    });
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    await expect(sessions.closeForUser(h.f.task.id, h.f.session.id, h.input.user)).rejects.toThrow("live runtime claim");
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(stopProcess).not.toHaveBeenCalled();
    expect(sessions.hasActiveProcess(h.f.task.id)).toBe(true);
    expect(await h.f.store.getSession(h.f.task.id)).toMatchObject({ id: h.f.session.id, status: "CLOSED", gitlabUserId: 7 });
    expect(await first.axSessionRuntime.count()).toBe(1);
    expect(await first.axCredentialReservation.count()).toBe(1);
    expect(await first.axSessionHistoryArchive.count()).toBe(0);
    expect(h.client.deleteTask).not.toHaveBeenCalled();

    const remove = vi.mocked(h.client.deleteTask).getMockImplementation()!;
    vi.mocked(h.client.deleteTask).mockImplementation(async ref => {
      expect(await first.axSessionHistoryArchive.count()).toBe(1);
      await remove(ref);
    });
    expect(await h.service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
    expect(stopProcess).toHaveBeenCalledTimes(1);
    expect(stopProcess).toHaveBeenCalledWith(saved.execution.task, saved.processId, 30_000);
    expect(h.client.deleteTask).toHaveBeenCalledTimes(1);
    expect(h.client.deleteTask).toHaveBeenCalledWith(saved.execution.task);
    expect(await first.axSessionRuntime.count()).toBe(0);
    expect(await first.axCredentialReservation.count()).toBe(0);
    const archive = await first.axSessionHistoryArchive.findFirstOrThrow();
    expect(archive).toMatchObject({ sourceSessionId: h.f.session.id, gitlabUserId: 7, credentialId: h.launch.injection.credentialId, status: "resumed" });
    expect(archive.encryptedHistory).not.toContain("private user memory");
    expect(sessions.hasActiveProcess(h.f.task.id)).toBe(true);

    await expect(sessions.closeForUser(h.f.task.id, h.f.session.id, h.input.user)).resolves.toBeUndefined();
    expect(sessions.hasActiveProcess(h.f.task.id)).toBe(false);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(stopProcess).toHaveBeenCalledTimes(1);
    expect(h.client.deleteTask).toHaveBeenCalledTimes(1);
    expect(starts).toHaveBeenCalledTimes(1);
    expect(resolveLaunch).toHaveBeenCalledTimes(1);
    expect(h.startProcess).toHaveBeenCalledTimes(2);
    expect(await first.axSessionHistoryArchive.findFirstOrThrow()).toEqual(archive);
    expect(await h.f.store.getSession(h.f.task.id)).toMatchObject({ id: h.f.session.id, status: "CLOSED", gitlabUserId: 7 });
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 0 });
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
  });

  async function replicaCloseHarness() {
    const h = await nativeArchiveHarness(true);
    const follow = vi.mocked(h.guest.followProcess).getMockImplementation()!;
    vi.mocked(h.guest.followProcess).mockImplementation((...args) => args[1] === "user-agent-process"
      ? new Promise((_resolve, reject) => {
        const signal = args[2].signal;
        const aborted = () => reject(signal!.reason);
        if (signal?.aborted) aborted();
        else signal?.addEventListener("abort", aborted, { once: true });
      }) : follow(...args));
    const starts = vi.fn(async (input: Parameters<AxOAuthSessions["start"]>[0]) => {
      const started = await h.service.start({ ...input, resolveLaunch: async () => h.launch });
      processes.push(started.process);
      return started;
    });
    const config = { ...h.config, publicBaseUrl: "https://ci-agent.example.com",
      gitlabOAuthClientId: "test-client", gitlabOAuthClientSecret: "test-secret" };
    const owner = createEnforceSessionManager(h.f.store, config, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start: starts });
    const otherStarts = vi.fn(async (): Promise<Awaited<ReturnType<AxOAuthSessions["start"]>>> => { throw new Error("close must not start an agent"); });
    const other = createEnforceSessionManager(new PrismaTaskStore(second), config, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start: otherStarts });
    const socket = Object.assign(new EventEmitter(), { send: vi.fn(), close: vi.fn() });
    await owner.attach(h.f.task.id, h.input.user, socket);
    const original = await starts.mock.results[0]!.value;
    const saved = await h.saved();
    await expect(other.closeForUser(h.f.task.id, h.f.session.id, h.input.user)).rejects.toMatchObject({ reason: "cleanup_pending" });
    expect(owner.hasActiveProcess(h.f.task.id)).toBe(true);
    expect(other.hasActiveProcess(h.f.task.id)).toBe(false);
    expect(await h.f.store.getSession(h.f.task.id)).toMatchObject({ id: h.f.session.id, status: "CLOSED", gitlabUserId: 7 });
    expect(await h.saved()).toEqual(saved);
    expect(await first.axCredentialReservation.count()).toBe(2);
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 0 });
    expect(h.guest.stopProcess).not.toHaveBeenCalled();
    return { ...h, owner, other, otherStarts, starts, original, saved,
      shutdown: async () => { await Promise.all([owner.shutdownAxSessions(), other.shutdownAxSessions()]); } };
  }

  it("lets the original owner finish a close received by another replica without surrendering its cleanup lease", async () => {
    // Only interval delivery is synthetic. PostgreSQL clock_timestamp(), lease
    // comparisons and all claim/checkpoint transactions use the actual clock.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let finishDelete: (() => void) | undefined;
    let shutdown: (() => Promise<void>) | undefined;
    try {
      const h = await replicaCloseHarness();
      shutdown = h.shutdown;
      await h.exportHistory();
      const stop = vi.mocked(h.guest.stopProcess), remove = vi.mocked(h.client.deleteTask).getMockImplementation()!;
      const deletion = new Promise<void>(resolve => { finishDelete = resolve; });
      const atDeletion = new Promise<void>(resolve => {
        vi.mocked(h.client.deleteTask).mockImplementation(async ref => {
          expect(await first.axSessionHistoryArchive.count()).toBe(1);
          expect(await first.axCredentialReservation.count()).toBe(0);
          expect(JSON.parse(await readFile(path.join(h.launch.injection.serverDir, "auth.json"), "utf8"))).toEqual(h.updated);
          resolve(); await deletion; await remove(ref);
        });
      });
      const closed = new Promise<void>(resolve => h.original.process.once("close", () => resolve()));
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1), { timeout: 1000 });
      await atDeletion;
      const cleaning = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: h.f.session.id } });
      expect(readAxSessionCheckpoint(cleaning.checkpointJson)).toMatchObject({ phase: "exited", exitCode: 0 });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(async () => expect((await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: h.f.session.id } })).runClaimUntil.getTime())
        .toBeGreaterThan(cleaning.runClaimUntil.getTime()), { timeout: 1000 });
      expect((await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: h.f.session.id } })).runOwner).toBe(cleaning.runOwner);
      expect(await claimAxSessionRuntime(second, { ...h.f.identity, allowClosed: true })).toBeUndefined();
      expect(stop).toHaveBeenCalledTimes(1);
      finishDelete!(); await closed;
      await expect(h.other.closeForUser(h.f.task.id, h.f.session.id, h.input.user)).resolves.toBeUndefined();
      expect(h.owner.hasActiveProcess(h.f.task.id)).toBe(false);
      expect(h.otherStarts).not.toHaveBeenCalled(); expect(h.starts).toHaveBeenCalledOnce();
      expect(h.startProcess).toHaveBeenCalledTimes(2); // Workspace once, original agent once.
      expect(h.client.deleteTask).toHaveBeenCalledOnce();
      expect(await first.axSessionRuntime.count()).toBe(0); expect(await first.axCredentialReservation.count()).toBe(0);
      expect(await first.axSessionHistoryArchive.findFirstOrThrow()).toMatchObject({ sourceSessionId: h.f.session.id, status: "resumed" });
      expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
    } finally { finishDelete?.(); await shutdown?.(); vi.useRealTimers(); }
  });

  it.each(["stop", "private-result"] as const)("stops observer renewal after a remote close has an unconfirmed %s", async failure => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let shutdown: (() => Promise<void>) | undefined;
    try {
      const h = await replicaCloseHarness(), stop = vi.mocked(h.guest.stopProcess);
      shutdown = h.shutdown;
      if (failure === "stop") stop.mockRejectedValueOnce(new Error("synthetic Stop reply unavailable"));
      else {
        const read = h.guest.readFile.bind(h.guest);
        h.guest.readFile = async function* (ref, filename, signal) {
          if (filename.endsWith("result.json")) throw Object.assign(new Error("synthetic private result absent"), { code: 5 });
          yield* read(ref, filename, signal);
        };
      }
      const failed = new Promise<Error>(resolve => h.original.process.once("transportError", resolve));
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1), { timeout: 1000 });
      await failed;
      const retained = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: h.f.session.id } });
      await vi.advanceTimersByTimeAsync(80_000);
      expect(await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: h.f.session.id } })).toEqual(retained);
      expect(readAxSessionCheckpoint(retained.checkpointJson)).toEqual(h.saved);
      // Advancing only JS intervals cannot expire a PostgreSQL lease. The
      // uncertain native/process/result fences remain held until real expiry.
      expect(await claimAxSessionRuntime(second, { ...h.f.identity, allowClosed: true })).toBeUndefined();
      expect(await first.axCredentialReservation.count()).toBe(2); expect(await first.axSessionHistoryArchive.count()).toBe(0);
      expect(h.client.deleteTask).not.toHaveBeenCalled(); expect(h.startProcess).toHaveBeenCalledTimes(2);
      expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
      await expect(h.original.process.terminate()).rejects.toThrow(); expect(stop).toHaveBeenCalledTimes(1);
    } finally { await shutdown?.(); vi.useRealTimers(); }
  });

  it.each(["custom", "copilot"] as const)("runs %s with sealed env without reading or reserving native auth", async provider => {
    const h = await oauthHarness(provider);
    const proxy = createProxyTaskTokenService(h.f.store);
    const business = await proxy.issue({ taskId: h.f.task.id, credentialId: "business-provider" });
    const issued = await proxy.issue({ taskId: h.f.task.id, credentialId: "user-provider", session: {
      id: h.f.session.id, gitlabUserId: 7, accessTokenExpiresAt: h.input.user.accessTokenExpiresAt } });
    const launch = { env: { GITLAB_TOKEN: h.input.user.accessToken, OPENAI_API_KEY: issued.token, CODEX_HOME: "/global/codex" },
      nativeMethod: "unknown" as const, actualProvider: provider, proxyTokenHash: issued.tokenHash,
      injection: { agent: "codex" as const, credentialId: "user-provider", method: provider === "copilot" ? "copilot" as const : "openai_chat" as const },
      command: { codexConfigOverrides: ["model_provider=ci_agent_custom"] } };
    const started = await h.service.start({ ...h.input, resolveLaunch: async () => launch }); processes.push(started.process);
    expect(await first.axCredentialReservation.count()).toBe(0);
    const execution = (await h.saved()).execution;
    const request = JSON.parse(h.writes.get(execution.requestPath)!.toString());
    expect(request.command.join(" ")).toContain("model_provider=ci_agent_custom");
    expect(request.files.some((file: { path: string }) => file.path === ".codex/auth.json")).toBe(false);
    expect(request.env.CODEX_HOME).toBeUndefined();
    expect(request.env.XDG_CONFIG_HOME).toBe(`${execution.directory}/private/.config`);
    expect(started.redactor.redact(issued.token)).toBe("[REDACTED]");
    const beforeAuth = await readFile(path.join(h.home, "auth.json"), "utf8");
    await started.process.terminate();
    expect(await readFile(path.join(h.home, "auth.json"), "utf8")).toBe(beforeAuth);
    expect(await proxy.resolve(issued.token)).toBeUndefined();
    expect(await proxy.resolve(business.token)).toBeDefined();
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it("recovers the sealed nonnative Provider and revokes its original token after cleanup retry", async () => {
    const h = await oauthHarness("copilot");
    const proxy = createProxyTaskTokenService(h.f.store);
    const issued = await proxy.issue({ taskId: h.f.task.id, credentialId: "user-provider", session: {
      id: h.f.session.id, gitlabUserId: 7, accessTokenExpiresAt: h.input.user.accessTokenExpiresAt } });
    const launch = { env: { GITLAB_TOKEN: h.input.user.accessToken, OPENAI_API_KEY: issued.token },
      nativeMethod: "unknown" as const, actualProvider: "copilot" as const, proxyTokenHash: issued.tokenHash,
      injection: { agent: "codex" as const, credentialId: "user-provider", method: "copilot" as const }, command: {} };
    const original = await h.service.start({ ...h.input, resolveLaunch: async () => launch }); processes.push(original.process);
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    const read = h.guest.readFile.bind(h.guest);
    h.guest.readFile = async function* (ref, file, signal) {
      if (file.endsWith("result.json")) throw Object.assign(new Error("not exited"), { code: 5 });
      yield* read(ref, file, signal);
    };
    const resolver = vi.fn(async () => { throw new Error("must not re-resolve Provider"); });
    const recovered = await h.service.start({ ...h.input, resolveLaunch: resolver }); processes.push(recovered.process);
    expect(resolver).not.toHaveBeenCalled();
    expect(h.startProcess).toHaveBeenCalledTimes(2);
    h.guest.readFile = read;
    vi.mocked(h.client.deleteTask).mockRejectedValueOnce(new Error("synthetic delete failure"));
    await recovered.process.terminate();
    expect((await h.f.store.getProxyTaskToken(issued.tokenHash))?.revokedAt).toBeDefined();
    await h.f.store.closeSession(h.f.task.id);
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    expect(await h.service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
    expect(h.startProcess).toHaveBeenCalledTimes(2);
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it("reports a missing AX Claude executable before launch and reclaims the prepared sandbox", async () => {
    const h = await oauthHarness("copilot", true, "claude");
    h.markExecutableMissing();
    const selectedPath = "/opt/claude/bin:/usr/bin:/bin";
    const launch = await h.resolveLaunch();
    await expect(h.service.start({ ...h.input, resolveLaunch: async () => ({
      ...launch, env: { ...launch.env, PATH: selectedPath },
    }) })).rejects.toThrow(InteractiveExecutableUnavailableError);
    const probe = vi.mocked(h.guest.startProcess).mock.calls.find(([, request]) => request.command[3] === "ci-agent-check-executable");
    expect(probe?.[1].command.slice(0, 2)).toEqual(["sh", "-lc"]);
    expect(probe?.[1].command[4]).toBe("claude");
    expect(probe?.[1].env).toEqual({
      HOME: `/workspace/.ci-agent/executions/${axSessionExecutionId(h.f.session.id, 7, "agent")}/private`,
      PATH: selectedPath,
    });
    expect(h.startProcess).toHaveBeenCalledTimes(1);
    expect(h.client.deleteTask).toHaveBeenCalledOnce();
    expect((await h.f.store.getSession(h.f.task.id))?.status).toBe("CLOSED");
    expect(await first.axSessionRuntime.count()).toBe(0);
    expect(await first.axCredentialReservation.count()).toBe(0);
  });

  it.each(["incomplete strict stop", "failed Control read"] as const)("retains a closed Claude Copilot Session without routing to Guest: %s", async scenario => {
    const h = await oauthHarness("copilot", true, "claude");
    const proxy = createProxyTaskTokenService(h.f.store);
    const issued = await proxy.issue({ taskId: h.f.task.id, credentialId: "user-provider", session: {
      id: h.f.session.id, gitlabUserId: 7, accessTokenExpiresAt: h.input.user.accessTokenExpiresAt } });
    const started = await h.service.start({ ...h.input, resolveLaunch: async () => ({
      env: { GITLAB_TOKEN: h.input.user.accessToken, ANTHROPIC_AUTH_TOKEN: issued.token },
      nativeMethod: "unknown", actualProvider: "copilot", proxyTokenHash: issued.tokenHash,
      injection: { agent: "claude", credentialId: "user-provider", method: "copilot" }, command: {},
    }) });
    processes.push(started.process);
    await h.f.store.closeSession(h.f.task.id);
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    const checkpoint = await h.saved();
    expect(checkpoint.phase).toBe("running");
    const reservations = await first.axCredentialReservation.findMany({ where: { taskId: h.f.task.id } });
    expect(reservations).toHaveLength(1);
    const token = await h.f.store.getProxyTaskToken(issued.tokenHash);
    const native = await h.client.getTask(checkpoint.execution.task);
    expect(native).toBeDefined();
    const getNative = vi.mocked(h.client.getTask).mockClear();
    if (scenario === "failed Control read") {
      getNative.mockRejectedValueOnce(new Error("AX Control unavailable"));
    } else {
      getNative.mockResolvedValueOnce({ ...native!, status: {
        ...native!.status, phase: "Terminating", strictStop: { completed: false, identity: {
          operationId: "abc-1234-def-12345678-g1234567", actorUid: "11111111-1111-4111-8111-111111111111",
          workerUid: "22222222-2222-4222-8222-222222222222", workerPodUid: "33333333-3333-4333-8333-333333333333",
          actorTemplateUid: "44444444-4444-4444-8444-444444444444",
        } },
      } });
    }
    const read = vi.spyOn(h.guest, "readFile");
    const readProcess = vi.mocked(h.guest.getProcess).mockClear();

    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(h.client.getTask).toHaveBeenCalledOnce();
    expect(h.client.getTask).toHaveBeenCalledWith(checkpoint.execution.task);
    expect(read).not.toHaveBeenCalled();
    expect(readProcess).not.toHaveBeenCalled();
    expect(h.guest.stopProcess).not.toHaveBeenCalled();
    expect(h.client.deleteTask).not.toHaveBeenCalled();
    expect(await h.saved()).toEqual(checkpoint);
    expect((await h.f.store.getSession(h.f.task.id))?.status).toBe("CLOSED");
    expect(await first.axCredentialReservation.findMany({ where: { taskId: h.f.task.id } })).toEqual(reservations);
    expect(await h.f.store.getProxyTaskToken(issued.tokenHash)).toEqual(token);
  });

  it.each(["wrong exit identity", "deletion reply lost"] as const)(
    "reconciles a closed Claude Copilot Session with no private result: %s", async scenario => {
      const h = await oauthHarness("copilot", true, "claude");
      const proxy = createProxyTaskTokenService(h.f.store);
      const issued = await proxy.issue({ taskId: h.f.task.id, credentialId: "user-provider", session: {
        id: h.f.session.id, gitlabUserId: 7, accessTokenExpiresAt: h.input.user.accessTokenExpiresAt } });
      const start = await h.service.start({ ...h.input, resolveLaunch: async () => ({
        env: { GITLAB_TOKEN: h.input.user.accessToken, ANTHROPIC_AUTH_TOKEN: issued.token },
        nativeMethod: "unknown", actualProvider: "copilot", proxyTokenHash: issued.tokenHash,
        injection: { agent: "claude", credentialId: "user-provider", method: "copilot" }, command: {},
      }) });
      processes.push(start.process);
      await h.f.store.closeSession(h.f.task.id);
      const reclaim = () => first.axSessionRuntime.update({
        where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) },
      });
      await reclaim();
      const read = h.guest.readFile.bind(h.guest);
      h.guest.readFile = async function* (ref, file, signal) {
        if (file.endsWith("result.json")) throw Object.assign(new Error("missing durable result"), { code: 5 });
        yield* read(ref, file, signal);
      };
      if (scenario === "wrong exit identity") {
        vi.mocked(h.guest.stopProcess).mockResolvedValueOnce({
          processId: "different-process", state: "PROCESS_STATE_EXITED", exitCode: 0,
        });
      } else {
        vi.mocked(h.client.deleteTask).mockImplementationOnce(async () => {
          expect(await first.axCredentialReservation.count()).toBe(1);
          h.removeNative();
          throw new Error("deletion reply lost");
        });
      }
      expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
      expect(await first.axCredentialReservation.count()).toBe(1);
      if (scenario === "wrong exit identity") {
        expect(h.client.deleteTask).not.toHaveBeenCalled();
        expect((await h.saved()).phase).toBe("running");
      } else {
        expect(await h.saved()).toMatchObject({ phase: "exited", cleanupExitProof: "claude-copilot-guest" });
        h.guest.readFile = async function* () { throw new Error("sandbox no longer exists"); };
      }
      await reclaim();
      expect(await h.service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
      expect(h.client.deleteTask).toHaveBeenCalledTimes(1);
      expect(await first.axSessionRuntime.count()).toBe(0);
      expect(await first.axCredentialReservation.count()).toBe(0);
      expect((await h.f.store.getProxyTaskToken(issued.tokenHash))?.revokedAt).toBeDefined();
      expect(await first.axSessionHistoryArchive.count()).toBe(0);
    });

  it("refuses a business token as Session identity before issuing the agent RPC", async () => {
    const h = await oauthHarness("copilot");
    const proxy = createProxyTaskTokenService(h.f.store);
    const business = await proxy.issue({ taskId: h.f.task.id, credentialId: "business-provider" });
    const launch = { env: { OPENAI_API_KEY: business.token }, nativeMethod: "unknown" as const,
      actualProvider: "copilot" as const, proxyTokenHash: business.tokenHash, command: {} };
    await expect(h.service.start({ ...h.input, resolveLaunch: async () => launch })).rejects.toThrow("not usable");
    expect(h.startProcess).toHaveBeenCalledTimes(1);
    expect(await proxy.resolve(business.token)).toBeDefined();
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it("rejects a Session scoped token whose credential differs from the resolved Provider", async () => {
    const h = await oauthHarness("copilot");
    const proxy = createProxyTaskTokenService(h.f.store);
    const business = await proxy.issue({ taskId: h.f.task.id, credentialId: "business-provider" });
    const other = await proxy.issue({ taskId: h.f.task.id, credentialId: "other-provider", session: {
      id: h.f.session.id, gitlabUserId: 7, accessTokenExpiresAt: h.input.user.accessTokenExpiresAt } });
    await expect(h.service.start({ ...h.input, resolveLaunch: async () => ({ env: { OPENAI_API_KEY: other.token },
      actualProvider: "copilot", nativeMethod: "unknown", proxyTokenHash: other.tokenHash,
      injection: { agent: "codex", credentialId: "expected-provider", method: "copilot" }, command: {} }) })).rejects.toThrow("not usable");
    expect(h.startProcess).toHaveBeenCalledTimes(1);
    expect(await proxy.resolve(business.token)).toBeDefined();
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it("reclaims the sealed user coordinator launch without resolving new credentials or replaying the native command", async () => {
    const h = await oauthHarness();
    const original = await h.service.start(h.input); processes.push(original.process);
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    const resolver = vi.fn(async () => { throw new Error("must not resolve a different launch"); });
    // A live agent has no exit receipt yet, even though workspace preparation did.
    const read = h.guest.readFile.bind(h.guest);
    h.guest.readFile = async function* (ref, file, signal) {
      if (file.endsWith("result.json")) throw Object.assign(new Error("missing agent exit"), { code: 5 });
      yield* read(ref, file, signal);
    };
    const recovered = await h.service.start({ ...h.input, resolveLaunch: resolver }); processes.push(recovered.process);
    expect(resolver).not.toHaveBeenCalled();
    expect(h.startProcess).toHaveBeenCalledTimes(2);
    h.guest.readFile = read;
    await recovered.process.terminate();
    expect(await first.axCredentialReservation.count()).toBe(0);
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it("retries deletion after confirmed exit without reacquiring or rewriting released credentials", async () => {
    const h = await oauthHarness();
    const started = await h.service.start(h.input); processes.push(started.process);
    vi.mocked(h.client.deleteTask).mockRejectedValueOnce(new Error("temporary deletion failure"));
    await started.process.terminate();
    expect((await h.saved()).phase).toBe("exited");
    expect(await first.axCredentialReservation.count()).toBe(0);
    await h.f.store.closeSession(h.f.task.id);
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    expect(await h.service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
    expect(h.startProcess).toHaveBeenCalledTimes(2);
    expect(await first.axCredentialReservation.count()).toBe(0);
    expect(await first.axSessionRuntime.count()).toBe(0);
    // Enforce writes the refresh back to the session credential's own directory.
    expect(JSON.parse(await readFile(path.join(h.credentialHome, "auth.json"), "utf8"))).toEqual(h.updated);
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
  });

  it("stops a closed known process under reclaimed ownership before credential synchronization and deletion", async () => {
    const h = await oauthHarness();
    const started = await h.service.start(h.input); processes.push(started.process);
    await h.f.store.closeSession(h.f.task.id);
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    const read = h.guest.readFile.bind(h.guest);
    let stopped = false;
    vi.mocked(h.guest.stopProcess).mockImplementation(async () => {
      const receipt = await h.guest.getProcess((await h.saved()).execution.task, "user-agent-process");
      stopped = true; return { ...receipt, state: "PROCESS_STATE_EXITED", exitCode: 0 };
    });
    h.guest.readFile = async function* (ref, file, signal) {
      if (!stopped && file.endsWith("result.json")) throw Object.assign(new Error("still running"), { code: 5 });
      yield* read(ref, file, signal);
    };
    expect(await h.service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
    expect(stopped).toBe(true);
    expect(h.startProcess).toHaveBeenCalledTimes(2);
    expect(await first.axSessionRuntime.count()).toBe(0);
    expect(await first.axCredentialReservation.count()).toBe(0);
  });

  it("retains an unknown closed launch and never replays or deletes it", async () => {
    const h = await oauthHarness();
    h.startProcess.mockRejectedValueOnce(new Error("workspace launch lost"));
    await expect(h.service.start(h.input)).rejects.toThrow();
    await h.f.store.closeSession(h.f.task.id);
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    const read = h.guest.readFile.bind(h.guest);
    h.guest.readFile = async function* (ref, file, signal) {
      if (file.endsWith("result.json")) throw Object.assign(new Error("unknown launch"), { code: 5 });
      yield* read(ref, file, signal);
    };
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 1 });
    expect(h.startProcess).toHaveBeenCalledTimes(1);
    expect(h.client.deleteTask).not.toHaveBeenCalled();
    expect(h.guest.stopProcess).not.toHaveBeenCalled();
    expect(await first.axSessionRuntime.count()).toBe(1);
  });

  it("keeps an open prepared workspace available for user recovery instead of retiring its successful preparation", async () => {
    const h = await oauthHarness();
    await prepareAxSessionWorkspace({ ...h.f.identity,
      db: first, store: h.f.store, guest: h.guest, client: h.client, atespace: "ci-agent-validation",
      image: "test-image", config: { gitlabUrl: "https://gitlab.example.com", gitlabToken: "private-oauth-token", defaultBranch: "main" },
      redactor: createTaskRedactor({ secrets: ["private-oauth-token"] }), timeoutMs: 10_000 });
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    expect(await h.service.reconcile()).toEqual({ cleaned: 0, retained: 0 });
    expect(await first.axSessionRuntime.count()).toBe(1);
    expect(h.client.deleteTask).not.toHaveBeenCalled();
  });

  it("redacts refreshed OAuth across Guest frames before publication and checkpoints only consumed bytes", async () => {
    const h = await oauthHarness();
    const started = await h.service.start(h.input); processes.push(started.process);
    const visible: string[] = [];
    started.process.on("data", text => visible.push(text));
    const prefix = "Select provider: ";
    const token = h.updated.tokens.access_token;
    h.writes.set(`${(await h.saved()).execution.directory}/stdout.log`, Buffer.from(prefix + token + "\n"));
    vi.mocked(h.guest.followProcess).mockImplementation(async (_ref, _id, options) => {
      const a = Buffer.from(prefix + token.slice(0, 12));
      await options.onOutput?.("stdout", a, { stdout: a.length, stderr: 0 });
      expect((await h.saved()).offsets.stdout).toBe(Buffer.byteLength(prefix));
      expect(visible.join("")).toBe(prefix);
      const b = Buffer.from(token.slice(12) + "\n");
      await options.onOutput?.("stdout", b, { stdout: a.length + b.length, stderr: 0 });
      expect(visible.join("")).toBe(prefix + "[REDACTED]\n");
      return { process: { processId: "user-agent-process", state: "PROCESS_STATE_EXITED", exitCode: 0 },
        offsets: { stdout: a.length + b.length, stderr: 0 } };
    });
    const closed = new Promise<void>(resolve => started.process.once("close", () => resolve()));
    started.process.resumeOutput?.();
    await closed;
    expect(visible.join("")).not.toContain(token);
    const logs = await first.agentLog.findMany({ where: { taskId: h.f.task.id }, orderBy: { sequence: "asc" } });
    // The startup-timings system log is written without waiting, so it may land
    // between the two output frames; judge the published output stream alone.
    expect(logs.filter(log => log.stream === "stdout").slice(-2).map(log => log.message).join("")).toBe(prefix + "[REDACTED]\n");
    expect(logs.map(log => log.message).join("")).not.toContain(token);
    expect(started.logsPersisted).toBe(true);
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it("keeps output offsets and reservations when refreshed credential inspection fails", async () => {
    const h = await oauthHarness();
    const started = await h.service.start(h.input); processes.push(started.process);
    const read = h.guest.readFile.bind(h.guest);
    h.guest.readFile = async function* (ref, file, signal) {
      if (file.endsWith("private/.codex/auth.json")) throw new Error("synthetic private credential failure");
      yield* read(ref, file, signal);
    };
    vi.mocked(h.guest.followProcess).mockImplementation(async (_ref, _id, options) => {
      await options.onOutput?.("stdout", Buffer.from(h.updated.tokens.access_token), { stdout: h.updated.tokens.access_token.length, stderr: 0 });
      throw new Error("must stop on refresh failure");
    });
    const visible: string[] = [];
    started.process.on("data", text => visible.push(text));
    const failed = new Promise<void>(resolve => started.process.once("transportError", () => resolve()));
    started.process.resumeOutput?.(); await failed;
    expect(visible).toEqual([]);
    expect((await h.saved()).offsets.stdout).toBe(0);
    expect((await h.saved()).phase).toBe("running");
    expect(await first.axCredentialReservation.count()).toBe(1);
    expect(h.client.deleteTask).not.toHaveBeenCalled();
    h.guest.readFile = read;
    await started.process.terminate();
  });

  it("rolls back Session output offsets when its redacted log cannot commit", async () => {
    const h = await oauthHarness();
    const started = await h.service.start(h.input); processes.push(started.process);
    const before = await first.agentLog.count({ where: { taskId: h.f.task.id, stream: { in: ["stdout", "stderr"] } } });
    await changeSchema(`CREATE FUNCTION reject_session_output() RETURNS trigger AS $$ BEGIN
      IF NEW.message = 'synthetic-session-output' THEN RAISE EXCEPTION 'synthetic log write failure'; END IF;
      RETURN NEW; END; $$ LANGUAGE plpgsql`);
    await changeSchema(`CREATE TRIGGER reject_session_output BEFORE INSERT ON "AgentLog"
      FOR EACH ROW EXECUTE FUNCTION reject_session_output()`);
    vi.mocked(h.guest.followProcess).mockImplementation(async (_ref, _id, options) => {
      await options.onOutput?.("stdout", Buffer.from("synthetic-session-output"), { stdout: 24, stderr: 0 });
      throw new Error("log commit should have failed");
    });
    const visible: string[] = [];
    started.process.on("data", text => visible.push(text));
    const failed = new Promise<void>(resolve => started.process.once("transportError", () => resolve()));
    started.process.resumeOutput?.(); await failed;
    expect(visible).toEqual([]);
    expect((await h.saved()).offsets.stdout).toBe(0);
    expect(await first.agentLog.count({ where: { taskId: h.f.task.id, stream: { in: ["stdout", "stderr"] } } })).toBe(before);
    expect(await first.agentLog.count({ where: { taskId: h.f.task.id, message: "synthetic-session-output" } })).toBe(0);
    expect(await first.axCredentialReservation.count()).toBe(1);
    expect(h.client.deleteTask).not.toHaveBeenCalled();
    await changeSchema(`DROP TRIGGER reject_session_output ON "AgentLog"`);
    await changeSchema(`DROP FUNCTION reject_session_output()`);
    // A failed offset transaction quarantines the old observer; a new owner
    // restores the original saved execution, never retries StartProcess.
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    await h.f.store.closeSession(h.f.task.id);
    expect(await h.service.reconcile()).toEqual({ cleaned: 1, retained: 0 });
  });

  it("recovers a lost workspace launch reply from its receipt without replay or reupload", async () => {
    const h = await workspaceHarness(); h.loseStart();
    await expect(prepareAxSessionWorkspace(h.input)).rejects.toThrow("lost launch response");
    expect((await h.saved()).phase).toBe("unconfirmed");
    const writes = h.input.guest.writeFile as ReturnType<typeof vi.fn>;
    const count = writes.mock.calls.length;
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    await prepareAxSessionWorkspace({ ...h.input, db: second });
    expect(h.startProcess).toHaveBeenCalledTimes(1);
    expect(writes.mock.calls.length).toBe(count);
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
  });

  it.each(["closed", "open"] as const)("only releases the aborted workspace claim when the Session is closed (%s)", async status => {
    const h = await workspaceHarness();
    const abort = new AbortController();
    const interruption = new Error("Workspace observation interrupted");
    const read = h.input.guest.readFile.bind(h.input.guest);
    h.input.guest.readFile = async function* (...args) {
      if (args[1].endsWith("/result.json") && (await h.saved()).phase === "running") {
        if (status === "closed") await h.f.store.closeSession(h.f.task.id, h.f.session.id);
        abort.abort(interruption);
        throw interruption;
      }
      yield* read(...args);
    };
    await expect(prepareAxSessionWorkspace({ ...h.input, signal: abort.signal })).rejects.toBe(interruption);
    const runtime = await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: h.f.session.id } });
    expect(runtime.runClaimUntil.getTime() === 0).toBe(status === "closed");
    expect(readAxSessionCheckpoint(runtime.checkpointJson)).toMatchObject({ phase: "unconfirmed", processId: "workspace-process" });
    expect(h.startProcess).toHaveBeenCalledOnce();
  });

  it("retains a saved Session when its old sandbox is absent instead of creating a replacement", async () => {
    const h = await workspaceHarness(); await prepareAxSessionWorkspace(h.input); h.removeNative();
    await first.axSessionRuntime.update({ where: { sessionId: h.f.session.id }, data: { runClaimUntil: new Date(0) } });
    await expect(prepareAxSessionWorkspace({ ...h.input, db: second })).rejects.toThrow("sandbox is missing");
    expect(h.client.ensureTask).toHaveBeenCalledTimes(1);
    expect(h.startProcess).toHaveBeenCalledTimes(1);
    expect(await first.axSessionRuntime.count()).toBe(1);
  });

  it("hands the live workspace claim to agent startup without waiting for expiry or changing the business Task", async () => {
    const h = await workspaceHarness(); const workspace = await prepareAxSessionWorkspace(h.input);
    const state = await h.saved();
    const agent: AxSessionCheckpoint = { ...h.f.prepared, revision: state.revision + 1, sandboxImage: state.sandboxImage,
      execution: { ...h.f.prepared.execution, executionId: axSessionExecutionId(h.f.session.id, 7, "agent") } };
    const g = guestFixture(agent);
    await expect(startOrRecoverAxSession({ db: second, guest: g.guest, ...h.f.identity, runOwner: "foreign", prepared: agent,
      timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup: async () => {} })).rejects.toThrow("live runtime claim");
    expect(g.start).not.toHaveBeenCalled();
    const process = await startOrRecoverAxSession({ db: second, guest: g.guest, ...h.f.identity, runOwner: workspace.runOwner, prepared: agent,
      timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup: async () => {} });
    processes.push(process);
    expect(g.start).toHaveBeenCalledTimes(1);
    expect((await h.saved()).execution.executionId).toBe(agent.execution.executionId);
    expect(await h.f.store.getTask(h.f.task.id)).toEqual(h.before);
    await process.terminate();
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it("refuses another user, saved launch route changes and retired tasks", async () => {
    const f = await fixture();
    await expect(claimAxSessionRuntime(first, { ...f.identity, gitlabUserId: 8, prepared: f.prepared })).rejects.toThrow("user identity");
    await expect(claimAxSessionRuntime(first, { ...f.identity, prepared: { ...f.prepared, execution: { ...f.prepared.execution, task: { name: "business-task", atespace: "ci-agent-validation" } } } })).rejects.toThrow("user-isolated sandbox");
    await f.claim();
    await expect(claimAxSessionRuntime(second, { ...f.identity, prepared: { ...f.prepared, execution: { ...f.prepared.execution, task: { name: "foreign", atespace: "ci-agent-validation" } } } })).rejects.toThrow("saved launch identity");
    await f.store.updateTask(f.task.id, { runOwner: "ax-retirement-test" });
    await expect(claimAxSessionRuntime(second, { ...f.identity, allowClosed: true })).rejects.toThrow("retiring");
  });

  it("preserves running process and offsets across clients and rejects offset rollback", async () => {
    const f = await fixture(); const owner = await f.claim(); const input = { ...f.identity, runOwner: owner.runOwner };
    await checkpointAxSessionRuntime(first, { ...input, checkpoint: { ...f.prepared, revision: 1, phase: "starting" } });
    const running = { ...f.prepared, revision: 2, phase: "running" as const, processId: "proc-1", offsets: { stdout: 24, stderr: 3 } };
    await checkpointAxSessionRuntime(first, { ...input, checkpoint: running });
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    const reclaimed = (await claimAxSessionRuntime(second, f.identity))!;
    expect(readAxSessionCheckpoint(reclaimed.checkpointJson)).toEqual(running);
    await expect(checkpointAxSessionRuntime(second, { ...f.identity, runOwner: reclaimed.runOwner, checkpoint: { ...running, revision: 3, offsets: { stdout: 23, stderr: 3 } } })).rejects.toThrow("replay");
  });

  it("allows confirmed exit bookkeeping after close but never new startup or TTL deletion", async () => {
    const f = await fixture(); const owner = await f.claim(); const input = { ...f.identity, runOwner: owner.runOwner };
    await checkpointAxSessionRuntime(first, { ...input, checkpoint: { ...f.prepared, revision: 1, phase: "starting" } });
    await f.store.closeSession(f.task.id);
    await expect(checkpointAxSessionRuntime(first, { ...input, checkpoint: { ...f.prepared, revision: 2, phase: "starting" } })).rejects.toThrow();
    await checkpointAxSessionRuntime(first, { ...input, checkpoint: { ...f.prepared, revision: 2, phase: "exited", exitCode: 143 } });
    await expect(first.agentSession.delete({ where: { id: f.session.id } })).rejects.toMatchObject({ code: "P2003" });
    await expect(first.task.delete({ where: { id: f.task.id } })).rejects.toMatchObject({ code: "P2003" });
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    await expect(claimAxSessionRuntime(second, f.identity)).rejects.toThrow("closed or expired");
    expect(await claimAxSessionRuntime(second, { ...f.identity, allowClosed: true })).toBeDefined();
  });

  it("rejects an expired session before persisting any launch", async () => {
    const f = await fixture(); await first.agentSession.update({ where: { id: f.session.id }, data: { expiresAt: new Date(0) } });
    await expect(f.claim()).rejects.toThrow("open session");
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it("blocks first startup after close and retains ownership when the same Session record is reopened", async () => {
    const f = await fixture(); const row = await f.claim(); const input = { ...f.identity, runOwner: row.runOwner };
    await f.store.closeSession(f.task.id);
    await expect(checkpointAxSessionRuntime(first, { ...input, checkpoint: { ...f.prepared, revision: 1, phase: "starting" } })).rejects.toThrow("closed or expired");
    await expect(f.store.createSession(f.task.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString())).rejects.toThrow("cleanup is incomplete");
    expect(await f.store.bindSessionUser(f.task.id, 8, "bob")).toBeUndefined();
    // A corrupt or externally changed user binding still fences the old owner.
    await first.agentSession.update({ where: { id: f.session.id }, data: { gitlabUserId: 8 } });
    await expect(claimAxSessionRuntime(second, { ...f.identity, gitlabUserId: 8 })).rejects.toThrow("another user");
    await expect(renewAxSessionRuntime(first, input)).rejects.toThrow("user identity changed");
    expect((await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.runOwner).toBe(row.runOwner);
  });

  it("fences startup ownership and the prepared -> starting launch after another replica closes the Session", async () => {
    const f = await fixture(); const row = await f.claim(); const owner = { ...f.identity, runOwner: row.runOwner };
    await f.store.closeSession(f.task.id);
    // The startup heartbeat keeps its lease but must learn the close and abort.
    expect(await renewAxSessionRuntime(second, owner)).toBe(false);
    await expect(ownedAxSessionRuntime(second, owner)).resolves.toBeDefined();
    await expect(ownedAxSessionRuntime(second, owner, true)).rejects.toThrow("closed or expired");
    const g = guestFixture(f.prepared);
    await expect(startOrRecoverAxSession({ ...f.identity, runOwner: row.runOwner, db: second, guest: g.guest, prepared: f.prepared,
      timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup: async () => {} })).rejects.toThrow("closed or expired");
    expect(g.start).not.toHaveBeenCalled();
    expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: f.session.id } })).checkpointJson).phase).toBe("prepared");
  });

  it("lists every durable OPEN Session of one MR for the lifecycle close sweep", async () => {
    const f = await fixture(false, true);
    expect((await f.store.listOpenMergeRequestSessions(1, 1)).map(entry => [entry.task.id, entry.session.id])).toEqual([[f.task.id, f.session.id]]);
    expect(await f.store.listOpenMergeRequestSessions(1, 2)).toEqual([]);
    expect(await f.store.listOpenMergeRequestSessions(2, 1)).toEqual([]);
    await f.store.closeSession(f.task.id);
    expect(await f.store.listOpenMergeRequestSessions(1, 1)).toEqual([]);
  });

  it("blocks business sandbox retirement even when its runtime Session is closed", async () => {
    const f = await fixture(); await f.claim(); await f.store.closeSession(f.task.id);
    const name = `ci-agent-${createHash("sha256").update(f.task.id).digest("hex").slice(0, 40)}`;
    const route = { name, atespace: "ci-agent-validation" };
    await first.task.update({ where: { id: f.task.id }, data: { status: "COMPLETED", completedAt: new Date(0),
      payloadJson: { runnerSandbox: { ...route, version: 1, backend: "ax", image: "test-image" } },
      runnerExecutionJson: { ...f.prepared, execution: { ...f.prepared.execution, task: route } },
    } });
    expect(await claimAxSandboxRetirement(second, f.task.id, new Date())).toBeUndefined();
    // Removing only the test fixture proves the runtime row was the blocking predicate.
    await first.axSessionRuntime.delete({ where: { sessionId: f.session.id } });
    expect(await claimAxSandboxRetirement(second, f.task.id, new Date())).toBeDefined();
  });

  it("retention skips unresolved closed runtimes and continues deleting ordinary expired sessions", async () => {
    const f = await fixture(); await f.claim(); await f.store.closeSession(f.task.id);
    await first.agentSession.update({ where: { id: f.session.id }, data: { expiresAt: new Date(0) } });
    await first.task.update({ where: { id: f.task.id }, data: { status: "COMPLETED", reportStatus: "REPORTED", completedAt: new Date(0) } });
    const other = await f.store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 2, pathWithNamespace: "test/docker" }, payload: {}, dedupeSuffix: "other" });
    await f.store.createSession(other.id, "codex", undefined, new Date(0).toISOString());
    await f.store.closeSession(other.id);
    await first.task.update({ where: { id: other.id }, data: { status: "COMPLETED", reportStatus: "REPORTED", completedAt: new Date(0) } });
    const cutoff = new Date().toISOString();
    const result = await f.store.applyRetention({ terminalTaskCompletedBefore: cutoff, closedSessionExpiredBefore: cutoff,
      closedLifecycleClosedBefore: cutoff, promptTextCreatedBefore: cutoff, maxLogsPerTask: 10 });
    expect(result.terminalTasksDeleted).toBe(1);
    expect(await f.store.getTask(f.task.id)).toBeDefined();
    expect(await f.store.getSession(f.task.id)).toBeDefined();
    expect(await f.store.getTask(other.id)).toBeUndefined();
  });

  it("applies the additive migration without changing existing Docker Session records", async () => {
    const f = await fixture(); const before = await f.store.getSession(f.task.id);
    await changeSchema('DROP TABLE "AxSessionRuntime"');
    const migration = await readFile(new URL("../apps/server/prisma/migrations/20261001100000_ax_session_runtime/migration.sql", import.meta.url), "utf8");
    for (const statement of migration.split(";").filter(value => value.trim())) await changeSchema(statement);
    expect(await f.store.getSession(f.task.id)).toEqual(before);
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  function guestFixture(prepared: RunnerExecutionCheckpoint) {
    const exit = { processId: "proc-session-1", state: "PROCESS_STATE_EXITED" as const, exitCode: 9 };
    const files = { completed: false, stdout: Buffer.alloc(0) };
    const start = vi.fn(async () => ({ ...exit, state: "PROCESS_STATE_RUNNING" as const }));
    const write = vi.fn(async () => {});
    const stop = vi.fn(async () => { files.completed = true; return exit; });
    const follow = vi.fn<AxGuestClient["followProcess"]>(async () => { files.completed = true; return { process: exit, offsets: { stdout: files.stdout.length, stderr: 0 } }; });
    const guest = { startProcess: start, writeProcessInput: write, stopProcess: stop, followProcess: follow,
      readFile: async function* (_task: unknown, file: string) {
        if (file.endsWith("result.json")) {
          if (!files.completed) throw Object.assign(new Error("Missing durable result"), { code: 5 });
          yield Buffer.from(JSON.stringify({ version: 1, executionId: prepared.execution.executionId, requestHash: prepared.execution.requestHash, exitCode: 9 }));
        } else if (file.endsWith("stdout.log")) yield files.stdout;
        else if (file.endsWith("stderr.log")) yield Buffer.alloc(0);
        else throw new Error("Unexpected private file read");
      },
    } as unknown as AxGuestClient;
    return { guest, start, write, stop, follow, files, exit };
  }

  it("commits starting before RPC and confirms durable exit before cleanup", async () => {
    const f = await fixture(); const g = guestFixture(f.prepared); const cleanup = vi.fn(async () => {
      expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.checkpointJson).phase).toBe("exited");
    });
    g.start.mockImplementation(async () => {
      expect(readAxSessionCheckpoint((await second.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.checkpointJson).phase).toBe("starting");
      return { ...g.exit, state: "PROCESS_STATE_RUNNING" };
    });
    const input = { ...f.identity, db: first, guest: g.guest, prepared: f.prepared, timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup };
    const process = await startOrRecoverAxSession(input); processes.push(process);
    await expect(startOrRecoverAxSession({ ...input, db: second, prepared: undefined })).rejects.toThrow("another worker");
    expect(g.start).toHaveBeenCalledTimes(1);
    await process.terminate(); expect(cleanup).toHaveBeenCalledTimes(1);
    expect(await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } })).toBeNull();
    expect((await f.store.getSession(f.task.id))!.status).toBe("CLOSED");
  });

  it("retains an ambiguous launch and refuses replay after lease expiry", async () => {
    const f = await fixture(); const g = guestFixture(f.prepared); const cleanup = vi.fn(async () => {});
    g.start.mockRejectedValue(new Error("RPC response lost"));
    const input = { ...f.identity, db: first, guest: g.guest, prepared: f.prepared, timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup };
    await expect(startOrRecoverAxSession(input)).rejects.toThrow("response lost");
    const saved = (await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!;
    expect(readAxSessionCheckpoint(saved.checkpointJson)).toMatchObject({ phase: "unconfirmed" });
    expect(readAxSessionCheckpoint(saved.checkpointJson).processId).toBeUndefined();
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    await expect(startOrRecoverAxSession({ ...input, db: second, prepared: undefined })).rejects.toThrow("refusing command replay");
    expect(g.start).toHaveBeenCalledTimes(1); expect(cleanup).not.toHaveBeenCalled();
  });

  it("retains a failed cleanup and reconciles only the saved exit before allowing another user", async () => {
    const f = await fixture(); const g = guestFixture(f.prepared);
    const cleanup = vi.fn(async () => { throw new Error("Native deletion unconfirmed"); });
    const process = await startOrRecoverAxSession({ ...f.identity, db: first, guest: g.guest, prepared: f.prepared,
      timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup }); processes.push(process);
    const failed = vi.fn(); process.on("cleanupError", failed);
    await process.terminate();
    expect(failed).toHaveBeenCalledTimes(1);
    const row = (await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!;
    const saved = readAxSessionCheckpoint(row.checkpointJson);
    expect(saved.phase).toBe("exited");
    await expect(f.store.createSession(f.task.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString())).rejects.toThrow("cleanup is incomplete");
    await f.store.closeSession(f.task.id);
    const confirm = vi.fn(async (checkpoint: RunnerExecutionCheckpoint) => { expect(checkpoint).toEqual(saved); });
    expect(await reconcileExitedAxSession({ ...f.identity, db: second, cleanup: confirm })).toBe(false);
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    expect(await reconcileExitedAxSession({ ...f.identity, db: second, cleanup: confirm })).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1); expect(g.start).toHaveBeenCalledTimes(1);
    expect(await first.axSessionRuntime.count()).toBe(0);
    expect((await f.store.getSession(f.task.id))!.status).toBe("CLOSED");
    await f.store.createSession(f.task.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString());
    expect((await f.store.bindSessionUser(f.task.id, 8, "bob"))!.gitlabUserId).toBe(8);
  });

  it("refuses cleanup for live, stale, mismatched or still-reserved execution identities", async () => {
    const f = await fixture(); const row = await f.claim(); const input = { ...f.identity, runOwner: row.runOwner };
    await expect(completeAxSessionCleanup(first, { ...input, checkpoint: f.prepared })).rejects.toThrow("confirmed exit");
    await checkpointAxSessionRuntime(first, { ...input, checkpoint: { ...f.prepared, phase: "starting", revision: 1 } });
    const exited = { ...f.prepared, phase: "exited" as const, revision: 2, exitCode: 143 };
    await checkpointAxSessionRuntime(first, { ...input, checkpoint: exited });
    await expect(completeAxSessionCleanup(first, { ...input, runOwner: "stale", checkpoint: exited })).rejects.toThrow("live runtime claim");
    await expect(completeAxSessionCleanup(first, { ...input, checkpoint: { ...exited, revision: 3 } })).rejects.toThrow("exact confirmed exit");
    await first.axCredentialReservation.create({ data: { key: "session-auth", taskId: f.task.id, attemptId: exited.execution.executionId } });
    await expect(completeAxSessionCleanup(first, { ...input, checkpoint: exited })).rejects.toThrow("credential cleanup is incomplete");
    expect(await first.axSessionRuntime.count()).toBe(1);
    await first.axCredentialReservation.delete({ where: { key: "session-auth" } });
    await completeAxSessionCleanup(first, { ...input, checkpoint: exited });
    expect(await first.axSessionRuntime.count()).toBe(0);
  });

  it("never invokes reconciliation cleanup for an unconfirmed launch", async () => {
    const f = await fixture(); const row = await f.claim();
    await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: row.runOwner, checkpoint: { ...f.prepared, phase: "starting", revision: 1 } });
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    const cleanup = vi.fn(async () => {});
    await expect(reconcileExitedAxSession({ ...f.identity, db: second, cleanup })).rejects.toThrow("confirmed exit");
    expect(cleanup).not.toHaveBeenCalled(); expect(await first.axSessionRuntime.count()).toBe(1);
  });

  it("preserves the runtime if cleanup loses ownership before its completion transaction", async () => {
    const f = await fixture(); const row = await f.claim(); const input = { ...f.identity, runOwner: row.runOwner };
    await checkpointAxSessionRuntime(first, { ...input, checkpoint: { ...f.prepared, phase: "starting", revision: 1 } });
    await checkpointAxSessionRuntime(first, { ...input, checkpoint: { ...f.prepared, phase: "exited", revision: 2, exitCode: 143 } });
    await f.store.closeSession(f.task.id);
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    let replacementOwner: string | undefined;
    await expect(reconcileExitedAxSession({ ...f.identity, db: first, cleanup: async () => {
      await second.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
      replacementOwner = (await claimAxSessionRuntime(second, { ...f.identity, allowClosed: true }))!.runOwner;
    } })).rejects.toThrow("live runtime claim");
    expect((await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.runOwner).toBe(replacementOwner);
    await expect(f.store.createSession(f.task.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString())).rejects.toThrow("cleanup is incomplete");
  });

  it("recovers only the saved process, fences stale input and rereads an incomplete UTF8 prefix", async () => {
    const f = await fixture(); const g = guestFixture(f.prepared); const cleanup = vi.fn(async () => {});
    const input = { ...f.identity, db: first, guest: g.guest, prepared: f.prepared, timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup };
    const original = await startOrRecoverAxSession(input); processes.push(original);
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    const recovered = await startOrRecoverAxSession({ ...input, db: second, prepared: undefined }); processes.push(recovered);
    const stale = new Promise<void>(resolve => original.once("transportError", () => resolve()));
    original.write("must not reach Guest"); await stale; expect(g.write).not.toHaveBeenCalled();
    const bytes = Buffer.from("你好");
    g.follow.mockImplementationOnce(async (_task, id, options) => {
      expect(id).toBe(g.exit.processId);
      await options.onOutput?.("stdout", bytes.subarray(0, 2), { stdout: 2, stderr: 0 });
      throw new Error("Output disconnect");
    });
    const disconnected = new Promise<void>(resolve => recovered.once("transportError", () => resolve()));
    recovered.resumeOutput(); await disconnected;
    expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.checkpointJson).offsets.stdout).toBe(0);
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    const next = await startOrRecoverAxSession({ ...input, prepared: undefined }); processes.push(next);
    g.follow.mockImplementationOnce(async (_task, _id, options) => {
      expect(options.offsets).toEqual({ stdout: 0, stderr: 0 });
      await options.onOutput?.("stdout", bytes, { stdout: bytes.length, stderr: 0 });
      g.files.completed = true; g.files.stdout = bytes;
      return { process: g.exit, offsets: { stdout: bytes.length, stderr: 0 } };
    });
    let output = ""; next.on("data", data => { output += data; });
    const done = new Promise<void>(resolve => next.once("close", () => resolve())); next.resumeOutput(); await done;
    expect(output).toBe("你好"); expect(g.start).toHaveBeenCalledTimes(1); expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("restores saved terminal modes without replaying private history or changing the follow offset", async () => {
    const f = await fixture(), g = guestFixture(f.prepared), row = await f.claim();
    const prefix = Buffer.from("\u001b[?1049h\u001b[?1003;1006h old-rotated-private-token"), suffix = Buffer.from("fresh terminal text");
    const saved = { ...f.prepared, phase: "running" as const, revision: 2, processId: g.exit.processId,
      offsets: { stdout: prefix.length, stderr: 0 } };
    await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: row.runOwner, checkpoint: { ...f.prepared, phase: "starting", revision: 1 } });
    await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: row.runOwner, checkpoint: saved });
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    g.files.stdout = Buffer.concat([prefix, suffix]);
    const cleanup = vi.fn(async () => {});
    const process = await startOrRecoverAxSession({ ...f.identity, db: second, guest: g.guest,
      timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup, persistOutput: true,
      output: createAxSessionOutput({ guest: g.guest, execution: f.prepared.execution, agent: "codex", secrets: [], readNativeFiles: false }) });
    processes.push(process);
    expect(process.getInitialTerminalModes()).toMatch(/\u001b\[\?[\d;]*1003[\d;]*h/);
    expect(process.getInitialTerminalModes()).not.toContain("old-rotated-private-token");
    expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.checkpointJson)).toEqual(saved);
    expect(g.start).not.toHaveBeenCalled(); expect(g.follow).not.toHaveBeenCalled(); expect(g.write).not.toHaveBeenCalled(); expect(g.stop).not.toHaveBeenCalled();
    g.follow.mockImplementationOnce(async (_task, id, options) => {
      expect(id).toBe(g.exit.processId); expect(options.offsets).toEqual(saved.offsets);
      await options.onOutput?.("stdout", suffix, { stdout: g.files.stdout.length, stderr: 0 });
      g.files.completed = true;
      return { process: g.exit, offsets: { stdout: g.files.stdout.length, stderr: 0 } };
    });
    let output = ""; process.on("data", data => { output += data; });
    const done = new Promise<void>(resolve => process.once("close", () => resolve())); process.resumeOutput(); await done;
    expect(output).toBe("fresh terminal text"); expect(cleanup).toHaveBeenCalledOnce();
    expect((await f.store.getLogs(f.task.id)).filter(log => log.stream === "stdout").map(log => log.message)).toEqual(["fresh terminal text"]);
    expect(g.start).not.toHaveBeenCalled(); expect(g.write).not.toHaveBeenCalled(); expect(g.stop).not.toHaveBeenCalled();
  });

  it("retains a recovered Session identity and offset when its terminal prefix is truncated", async () => {
    const f = await fixture(), g = guestFixture(f.prepared), row = await f.claim();
    const saved = { ...f.prepared, phase: "running" as const, revision: 2, processId: g.exit.processId,
      offsets: { stdout: 100, stderr: 0 } };
    await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: row.runOwner, checkpoint: { ...f.prepared, phase: "starting", revision: 1 } });
    await checkpointAxSessionRuntime(first, { ...f.identity, runOwner: row.runOwner, checkpoint: saved });
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    g.files.stdout = Buffer.from("\u001b[?1003h");
    const cleanup = vi.fn(async () => {});
    await expect(startOrRecoverAxSession({ ...f.identity, db: second, guest: g.guest,
      timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup })).rejects.toThrow("shorter than its saved terminal offset");
    expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.checkpointJson)).toEqual(saved);
    expect(g.start).not.toHaveBeenCalled(); expect(g.follow).not.toHaveBeenCalled(); expect(g.write).not.toHaveBeenCalled(); expect(g.stop).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("keeps close and cleanup unconfirmed when Guest and durable exit codes differ", async () => {
    const f = await fixture(); const g = guestFixture(f.prepared); const cleanup = vi.fn(async () => {});
    const process = await startOrRecoverAxSession({ ...f.identity, db: first, guest: g.guest, prepared: f.prepared,
      timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup }); processes.push(process);
    const close = vi.fn(); process.on("close", close);
    g.stop.mockImplementation(async () => { g.files.completed = true; return { ...g.exit, exitCode: 7 }; });
    await expect(process.terminate()).rejects.toThrow("matching durable private result");
    expect(close).not.toHaveBeenCalled(); expect(cleanup).not.toHaveBeenCalled();
    expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.checkpointJson).phase).toBe("running");
  });

  it("preserves starting when launch succeeds after ownership was lost and never replays it", async () => {
    const f = await fixture(); const g = guestFixture(f.prepared); const cleanup = vi.fn(async () => {});
    g.start.mockImplementation(async () => {
      await second.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runOwner: "replacement", runClaimUntil: new Date(0) } });
      return { ...g.exit, state: "PROCESS_STATE_RUNNING" };
    });
    const input = { ...f.identity, db: first, guest: g.guest, prepared: f.prepared, timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup };
    await expect(startOrRecoverAxSession(input)).rejects.toThrow("live runtime claim");
    expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.checkpointJson)).toMatchObject({ phase: "starting" });
    await expect(startOrRecoverAxSession({ ...input, db: second, prepared: undefined })).rejects.toThrow("refusing command replay");
    expect(g.start).toHaveBeenCalledTimes(1); expect(cleanup).not.toHaveBeenCalled();
  });

  it("recognizes a durable completed result after a lost launch response without launching or releasing", async () => {
    const f = await fixture(); const g = guestFixture(f.prepared); const cleanup = vi.fn(async () => {});
    g.start.mockRejectedValue(new Error("RPC response lost"));
    const input = { ...f.identity, db: first, guest: g.guest, prepared: f.prepared, timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup };
    await expect(startOrRecoverAxSession(input)).rejects.toThrow("response lost");
    await first.axSessionRuntime.update({ where: { sessionId: f.session.id }, data: { runClaimUntil: new Date(0) } });
    g.files.completed = true; g.files.stdout = Buffer.from("completed");
    await expect(startOrRecoverAxSession({ ...input, db: second, prepared: undefined })).rejects.toThrow("confirmed cleanup is required");
    expect(readAxSessionCheckpoint((await first.axSessionRuntime.findUnique({ where: { sessionId: f.session.id } }))!.checkpointJson)).toMatchObject({ phase: "exited", exitCode: 9, offsets: { stdout: 9, stderr: 0 } });
    expect(g.start).toHaveBeenCalledTimes(1); expect(cleanup).not.toHaveBeenCalled();
  });
});
