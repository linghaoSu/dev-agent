import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/types.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { codexBridgeBindingHash } from "../packages/runner/src/codex-controlled-bridge.ts";
import { prepareControlledRuntime, type ControlledRuntimeRecord } from "../apps/server/src/task-control-runtime.ts";
import { taskControlHash } from "../apps/server/src/task-control.ts";
import { syntheticBirth, syntheticIsolationPolicy, syntheticIsolationRecord } from "./helpers/controlled-runtime-fixture.ts";
import { axHistorySecrets, prepareAxSessionHistory, readAxExecutionSessionHistory } from "../apps/server/src/runtime/ax/session/history.ts";

const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const synthetic = (name: string) => ["fixture", name, "1234567890"].join("-");
function fixture() {
  const source: Task = { id: "business-task", agent: "codex", status: "COMPLETED", trigger: "SLASH_FIX", dedupeKey: "test", createdAt: "2026-10-02T00:00:00Z",
    project: { id: 1, pathWithNamespace: "test/project" }, issue: { iid: 2 }, headSha: "b".repeat(40), generation: 1,
    workspacePath: "/workspace/source", triggerActor: { gitlabUserId: 7, username: "alice" },
    payload: { providerResolved: { actual: "default", credentialId: "credential-a" } } };
  const secret = synthetic("old");
  const request = { version: 1, executionId: "agent-business-1", cwd: source.workspacePath,
    env: { CI_AGENT_RUNNER_AGENT: "codex", GITLAB_TOKEN: secret },
    files: [{ path: ".codex/auth.json", content: Buffer.from(JSON.stringify({ tokens: { refresh_token: synthetic("refresh") } })).toString("base64") }] };
  const raw = JSON.stringify(request);
  const execution = { task: { name: "business-sandbox", atespace: "validation" }, executionId: request.executionId,
    requestHash: hash(raw), requestPath: "/workspace/requests/business.json", directory: "/workspace/.ci-agent/executions/agent-business-1" };
  source.runnerExecution = { backend: "ax", phase: "exited", revision: 3, exitCode: 0, offsets: { stdout: 0, stderr: 0 }, execution };
  const rollout = (id: string, timestamp: string, body = "remember the completed change", extra: Record<string, unknown> = {}) => {
    const content = Buffer.from([
      { timestamp, type: "session_meta", payload: { id, cwd: source.workspacePath, source: "exec", originator: "codex_exec", ...extra } },
      { type: "turn_context", payload: { cwd: source.workspacePath } },
      { type: "event_msg", payload: { message: body } },
    ].map(line => JSON.stringify(line)).join("\n") + "\n");
    return { path: `.codex/sessions/2026/10/02/${id}.jsonl`, sessionId: id, sha256: hash(content), content: content.toString("base64") };
  };
  const manifest = { version: 1, executionId: execution.executionId, requestHash: execution.requestHash, agent: "codex", cwd: source.workspacePath,
    status: "available", files: [rollout("older", "2026-10-01T00:00:00Z"), rollout("selected", "2026-10-02T00:00:00Z",
      [secret, encodeURIComponent(secret), synthetic("refresh"), synthetic("current")].join(" "))] };
  const files = new Map<string, Buffer>([[execution.requestPath, Buffer.from(raw)],
    [`${execution.directory}/result.json`, Buffer.from(JSON.stringify({ version: 1, executionId: execution.executionId, requestHash: execution.requestHash, exitCode: 0 }))],
    [`${execution.directory}/stdout.log`, Buffer.alloc(0)], [`${execution.directory}/stderr.log`, Buffer.alloc(0)]]);
  const store = { getTask: vi.fn(async () => structuredClone(source)), getMergeRequestLifecycle: vi.fn(async () => undefined) };
  const reads: string[] = [];
  const guest = { readFile: async function* (_ref: unknown, filename: string) {
    reads.push(filename);
    if (filename.endsWith("session-history.json")) { yield Buffer.from(JSON.stringify(manifest)); return; }
    const value = files.get(filename);
    if (!value) throw Object.assign(new Error("not found"), { code: 5 });
    yield value;
  } } as unknown as AxGuestClient;
  const input = { store, guest, task: structuredClone(source), gitlabUserId: 7, sessionId: "user-session", workspace: "/workspace/new-session",
    headSha: source.headSha!, provider: "default" as const, credentialId: "credential-a", currentSecrets: [synthetic("current")] };
  return { source, manifest, files, execution, input, reads, rollout, secret };
}

function controlledFixture(rewrite?: (request: Record<string, unknown>) => void) {
  const f = fixture();
  const syntheticProcess = "controlled-process";
  const { plan, upload } = prepareControlledRuntime({
    backend: "ax", route: f.execution.task, executionId: "controlled-review", executionRoot: "/workspace/.ci-agent-runtime",
    binding: { taskId: f.source.id, userId: f.input.gitlabUserId, credentialId: f.input.credentialId,
      provider: "default", model: "synthetic", modelProvider: "openai", cwd: f.source.workspacePath! },
    executable: "/opt/native/codex", executableHash: hash("native"), sandbox: "danger-full-access",
    pins: { bridgeModuleHash: hash("bridge"), censusModuleHash: hash("census"), executeModuleHash: hash("execute"),
      environmentModuleHash: hash("environment") },
    isolationPolicy: syntheticIsolationPolicy("ax", hash("isolation")),
    environment: { NO_PROXY: "127.0.0.1", CI_AGENT_AX_SOCKS_PROXY_FILE: "/workspace/.ci-agent-runtime/.ci-agent/executions/controlled-review/private/network/socks-proxy-url" },
    socksProxyUrl: "socks5h://fixture.invalid:8080",
  });
  const request = JSON.parse(upload.request);
  let raw = upload.request;
  if (rewrite) {
    rewrite(request);
    raw = JSON.stringify(request);
    plan.launch.initialRequestHash = plan.execution.requestHash = hash(raw);
  }
  const { execution } = plan;
  const threadStart = { ...plan.bootstrap.threadStart, kind: "thread-start" as const, state: "ACKNOWLEDGED" as const };
  const nativeBirth = syntheticBirth(3);
  const result = JSON.stringify({ version: 1, executionId: execution.executionId, requestHash: execution.requestHash, exitCode: 0, signal: null });
  const quietFence = { journalCursor: "100", turnEndReceiptHash: hash("turn-end"), turnId: "turn", epoch: 0,
    threadId: "thread", nativeBirthHash: taskControlHash(nativeBirth) };
  const completionHash = hash("completion");
  const opId = taskControlHash({ kind: "shutdown", taskId: plan.launch.taskId, executionId: execution.executionId,
    requestHash: execution.requestHash, completionHash, quietFence });
  const record: ControlledRuntimeRecord = syntheticIsolationRecord({
    version: 1, plan, phase: "exited", processId: syntheticProcess, ownerPid: 2,
    initialize: { state: "ACKNOWLEDGED", receipt: { ...plan.bootstrap.initialize, kind: "initialize", state: "ACKNOWLEDGED" } },
    threadStart: { state: "ACKNOWLEDGED", receipt: threadStart },
    frozen: { daemonBirth: syntheticBirth(4), nativeBirth, native: { processId: syntheticProcess, pid: 3,
      birthTime: taskControlHash(nativeBirth), threadId: "thread", model: plan.launch.model, modelProvider: plan.launch.modelProvider,
      cwd: plan.launch.cwd, executableHash: plan.launch.executableHash }, freshThread: true, threadStartReceiptHash: taskControlHash(threadStart) },
    shutdown: { opId, bodyHash: taskControlHash({ version: 1, bindingHash: codexBridgeBindingHash(plan.bridgeLaunch.binding),
      kind: "shutdown", opId, quietFence }), quietFence, completionHash, state: "CONFIRMED",
      receipt: { nativeExitHash: hash("native-exit"), acknowledgementHash: hash("shutdown"),
        journalCursor: "200", postCensusHash: hash("post-census"), owner: { processId: syntheticProcess,
          executionId: execution.executionId, requestHash: execution.requestHash, exitCode: 0, resultHash: hash(result),
          offsets: { stdout: 0, stderr: 0 } } } },
  });
  const checkpoint = { ...f.source.runnerExecution!, execution, processId: syntheticProcess, controlledRuntime: record };
  f.source.runnerExecution = checkpoint;
  f.input.task = structuredClone(f.source);
  f.files.set(execution.requestPath, Buffer.from(raw));
  f.files.set(`${execution.directory}/result.json`, Buffer.from(result));
  return { ...f, execution, checkpoint };
}

function postflightFixture() {
  const f = fixture();
  const nativeResult = { ...structuredClone(f.execution), agentResult: { execution: structuredClone(f.execution), exitCode: 0,
    providerResolved: structuredClone((f.source.payload as any).providerResolved) } };
  (f.source.payload as any).axNativeResult = nativeResult;
  const request = { version: 1, executionId: "workspace-postflight-1", cwd: "/workspace", env: {}, files: [],
    command: ["node", "/opt/ci-agent/ax-workspace.mjs", "operate"] };
  const raw = JSON.stringify(request);
  const postflight = { ...structuredClone(f.execution), executionId: request.executionId, requestHash: hash(raw),
    requestPath: "/workspace/requests/postflight.json", directory: "/workspace/.ci-agent/executions/workspace-postflight-1" };
  f.source.runnerExecution = { ...f.source.runnerExecution!, revision: 7, execution: postflight };
  f.input.task = structuredClone(f.source);
  f.files.set(postflight.requestPath, Buffer.from(raw));
  f.files.set(`${postflight.directory}/result.json`, Buffer.from(JSON.stringify({ version: 1, executionId: postflight.executionId,
    requestHash: postflight.requestHash, exitCode: 0 })));
  f.files.set(`${postflight.directory}/stdout.log`, Buffer.alloc(0));
  f.files.set(`${postflight.directory}/stderr.log`, Buffer.alloc(0));
  return { ...f, nativeResult, postflight };
}

describe("AX Codex history handoff", () => {
  it("opens fresh when the original confirmed controlled review cannot export a Codex history manifest", async () => {
    const f = controlledFixture();
    expect(await prepareAxSessionHistory(f.input)).toEqual({ status: "fresh", reason: "source_controlled_history_not_exported", files: [] });
    expect(f.reads).toEqual([`${f.execution.directory}/result.json`, f.execution.requestPath]);
  });

  it("rejects changed controlled result bytes even with the same execution identity and exit code", async () => {
    const f = controlledFixture();
    const path = `${f.execution.directory}/result.json`;
    f.files.set(path, Buffer.from(JSON.stringify(JSON.parse(f.files.get(path)!.toString()), null, 2)));
    await expect(prepareAxSessionHistory(f.input)).rejects.toThrow("identity changed");
    expect(f.reads).toEqual([path]);
  });

  it("rejects a controlled request whose bytes changed", async () => {
    const f = controlledFixture();
    f.files.set(f.execution.requestPath, Buffer.from("{}"));
    await expect(prepareAxSessionHistory(f.input)).rejects.toThrow("identity changed");
  });

  it("rejects a resealed request with an unknown controlled command", async () => {
    const f = controlledFixture(request => { request.command = ["node", "/workspace/unrelated.mjs"]; });
    await expect(prepareAxSessionHistory(f.input)).rejects.toThrow("identity changed");
  });

  it.each(["owner", "exit", "process"] as const)("rejects changed controlled %s proof", async change => {
    const f = controlledFixture();
    if (change === "owner") f.checkpoint.controlledRuntime.plan.launch.userId++;
    else if (change === "exit") f.checkpoint.exitCode = 1;
    else f.checkpoint.processId = "other-process";
    await expect(prepareAxSessionHistory(f.input)).rejects.toThrow("identity changed");
    expect(f.reads).toEqual([]);
  });

  it("keeps the native agent marker mandatory for ordinary execution history", async () => {
    const f = fixture();
    const request = JSON.parse(f.files.get(f.execution.requestPath)!.toString());
    delete request.env.CI_AGENT_RUNNER_AGENT;
    const raw = JSON.stringify(request);
    f.execution.requestHash = hash(raw);
    f.files.set(f.execution.requestPath, Buffer.from(raw));
    f.files.set(`${f.execution.directory}/result.json`, Buffer.from(JSON.stringify({
      version: 1, executionId: f.execution.executionId, requestHash: f.execution.requestHash, exitCode: 0,
    })));
    await expect(prepareAxSessionHistory(f.input)).rejects.toThrow("identity changed");
  });

  it("selects the latest main conversation, promotes it into the new cwd and redacts old and current auth", async () => {
    const f = fixture();
    const before = structuredClone(f.source);
    const history = await prepareAxSessionHistory(f.input);
    expect(history.status).toBe("resumed");
    if (history.status !== "resumed") throw new Error("expected a resumed conversation");
    expect(history.sessionId).toBe("selected"); expect(history.files).toHaveLength(1);
    const text = history.files[0]!.content.toString();
    expect(text).not.toContain(f.secret); expect(text).not.toContain(synthetic("refresh")); expect(text).not.toContain(synthetic("current"));
    const [meta, context] = text.trim().split("\n").map(line => JSON.parse(line));
    expect(meta.payload).toMatchObject({ cwd: f.input.workspace, source: "cli", originator: "codex-tui",
      ciAgent: { taskId: f.source.id, credentialId: "credential-a", gitlabUserId: 7, agentSessionId: "user-session", headSha: f.source.headSha } });
    expect(context.payload.cwd).toBe(f.input.workspace);
    expect(f.source).toEqual(before);
  });

  it("reads the confirmed native agent result after postflight replaces the checkpoint without changing the source Task", async () => {
    const f = postflightFixture(); const before = structuredClone(f.source);
    expect(await prepareAxSessionHistory(f.input)).toMatchObject({ status: "resumed", sessionId: "selected" });
    expect(f.reads).toContain(f.execution.requestPath);
    expect(f.reads).toContain(`${f.execution.directory}/result.json`);
    expect(f.reads).not.toContain(f.postflight.requestPath);
    expect(f.reads).not.toContain(`${f.postflight.directory}/result.json`);
    expect(f.source).toEqual(before);
  });

  it.each(["executionId", "requestHash", "requestPath", "directory", "name", "atespace"])("rejects native outer/inner %s mismatches before reading history", async key => {
    const f = postflightFixture();
    if (key === "name" || key === "atespace") f.nativeResult.agentResult.execution.task[key] = "other-sandbox";
    else f.nativeResult.agentResult.execution[key as "executionId" | "requestHash" | "requestPath" | "directory"] =
      key === "requestHash" ? "f".repeat(64) : key === "executionId" ? "other-agent" : "/workspace/other";
    await expect(prepareAxSessionHistory(f.input)).rejects.toThrow("identity changed");
    expect(f.reads).toEqual([]);
  });

  it.each(["name", "atespace"] as const)("rejects a native %s that differs from the current terminal checkpoint", async key => {
    const f = postflightFixture();
    f.nativeResult.task[key] = f.nativeResult.agentResult.execution.task[key] = "other-sandbox";
    await expect(prepareAxSessionHistory(f.input)).rejects.toThrow("identity changed");
    expect(f.reads).toEqual([]);
  });

  it.each([null, {}, { agentResult: {} }])("does not fall back to the checkpoint for a malformed persisted native result %j", async native => {
    const f = fixture(); (f.source.payload as any).axNativeResult = native;
    await expect(prepareAxSessionHistory(f.input)).rejects.toThrow("identity changed");
    expect(f.reads).toEqual([]);
  });

  it.each(["credential", "provider", "nativeMethod"])("starts fresh for a native %s snapshot different from the current binding", async kind => {
    const f = postflightFixture();
    const provider = f.nativeResult.agentResult.providerResolved;
    if (kind === "credential") provider.credentialId = "credential-b";
    if (kind === "provider") provider.actual = "custom";
    if (kind === "nativeMethod") provider.nativeMethod = "oauth";
    expect(await prepareAxSessionHistory(f.input)).toMatchObject({ status: "fresh", reason: "source_credential_or_provider_differs" });
    expect(f.reads).toEqual([]);
  });

  it("allows native Codex API-key Sessions to resume only stamped gateway history from the same credential", async () => {
    const f = postflightFixture();
    for (const provider of [(f.source.payload as any).providerResolved, f.nativeResult.agentResult.providerResolved]) {
      provider.actual = "custom";
      provider.gateway = "codex-apikey";
      delete provider.nativeMethod;
    }
    const launch = { ...f.input, nativeMethod: "apiKey" as const };
    expect(await prepareAxSessionHistory({ ...launch, credentialId: "other" })).toMatchObject({ status: "fresh" });
    expect(await prepareAxSessionHistory({ ...launch, nativeMethod: "oauth" })).toMatchObject({ status: "fresh" });
    expect(f.reads).toEqual([]);
    expect(await prepareAxSessionHistory(launch)).toMatchObject({ status: "resumed", sessionId: "selected" });
    delete f.nativeResult.agentResult.providerResolved.gateway;
    expect(await prepareAxSessionHistory(launch)).toMatchObject({ status: "fresh", reason: "source_credential_or_provider_differs" });
  });

  it("resumes legacy native OAuth history only through the same owner's migrated gateway", async () => {
    const f = postflightFixture();
    for (const provider of [(f.source.payload as any).providerResolved, f.nativeResult.agentResult.providerResolved]) {
      provider.nativeMethod = "oauth";
    }
    const launch = { ...f.input, provider: "custom" as const, codexNativeOAuthGateway: true as const };
    expect(await prepareAxSessionHistory({ ...launch, credentialId: "other" })).toMatchObject({ status: "fresh" });
    expect(await prepareAxSessionHistory({ ...launch, gitlabUserId: 88 })).toMatchObject({ status: "fresh" });
    expect(await prepareAxSessionHistory({ ...launch, codexNativeOAuthGateway: undefined })).toMatchObject({ status: "fresh" });
    expect(f.reads).toEqual([]);
    expect(await prepareAxSessionHistory(launch)).toMatchObject({ status: "resumed", sessionId: "selected" });
  });

  it("does not infer a native execution's missing credential from the current binding", async () => {
    const f = postflightFixture(); delete f.nativeResult.agentResult.providerResolved.credentialId;
    expect(await prepareAxSessionHistory(f.input)).toMatchObject({ status: "fresh", reason: "source_credential_binding_unknown" });
    expect(f.reads).toEqual([]);
  });

  it.each(["execution", "provider"])("rejects a changed native %s snapshot during transport", async kind => {
    const f = postflightFixture(); let calls = 0;
    f.input.store.getTask.mockImplementation(async () => {
      if (++calls === 2) {
        if (kind === "execution") f.nativeResult.requestHash = f.nativeResult.agentResult.execution.requestHash = "f".repeat(64);
        else f.nativeResult.agentResult.providerResolved.credentialId = "credential-b";
      }
      return structuredClone(f.source);
    });
    await expect(prepareAxSessionHistory(f.input)).rejects.toThrow("identity changed");
  });

  it.each(["actor", "head", "running"])("keeps the existing %s guard when a confirmed native result exists", async kind => {
    const f = postflightFixture();
    if (kind === "actor") f.source.triggerActor!.gitlabUserId = 8;
    if (kind === "head") f.input.headSha = "c".repeat(40);
    if (kind === "running") f.source.runnerExecution!.phase = "running";
    expect((await prepareAxSessionHistory(f.input)).status).toBe("fresh");
    expect(f.reads).toEqual([]);
  });

  it("uses the persisted actor instead of the caller's projected user", async () => {
    const f = fixture();
    f.source.triggerActor!.gitlabUserId = 8;
    expect(await prepareAxSessionHistory(f.input)).toMatchObject({ status: "fresh", reason: "source_user_differs_or_unknown" });
    expect(f.reads).toEqual([]);
  });

  it("accepts the implementation approver and rejects a different approver despite matching trigger actor", async () => {
    const f = fixture();
    f.source.approvalActor = { gitlabUserId: 8, username: "other" };
    expect((await prepareAxSessionHistory(f.input)).status).toBe("fresh");
    f.source.approvalActor.gitlabUserId = 7;
    f.source.triggerActor!.gitlabUserId = 8;
    expect((await prepareAxSessionHistory(f.input)).status).toBe("resumed");
  });

  it.each(["credential", "provider", "head", "running"])("explicitly starts fresh for changed %s binding without reading private history", async kind => {
    const f = fixture();
    if (kind === "credential") f.input.credentialId = "credential-b";
    if (kind === "provider") (f.source.payload as any).providerResolved.actual = "custom";
    if (kind === "head") f.input.headSha = "c".repeat(40);
    if (kind === "running") f.source.runnerExecution!.phase = "running";
    expect((await prepareAxSessionHistory(f.input)).status).toBe("fresh");
    expect(f.reads).toEqual([]);
  });

  it("does not infer a credential identity from shared legacy auth", async () => {
    const f = fixture(); (f.source.payload as any).providerResolved.credentialId = undefined;
    expect(await prepareAxSessionHistory({ ...f.input, credentialId: undefined }))
      .toMatchObject({ status: "fresh", reason: "source_credential_binding_unknown" });
    expect(f.reads).toEqual([]);
  });

  it.each(["closed", "generation", "head"])("keeps %s MR lifecycle history out of a new Session", async kind => {
    const f = fixture(); f.source.mergeRequest = { iid: 3, title: "MR", sourceBranch: "feature", targetBranch: "main" };
    f.input.task.mergeRequest = structuredClone(f.source.mergeRequest);
    f.input.store.getMergeRequestLifecycle.mockResolvedValue({ status: kind === "closed" ? "CLOSED" : "OPEN",
      generation: kind === "generation" ? 2 : 1, headSha: kind === "head" ? "c".repeat(40) : f.source.headSha } as never);
    expect(await prepareAxSessionHistory(f.input)).toMatchObject({ status: "fresh", reason: "source_lifecycle_changed" });
    expect(f.reads).toEqual([]);
  });

  it("rejects lifecycle closure during transport before promoting history", async () => {
    const f = fixture(); f.source.mergeRequest = { iid: 3, title: "MR", sourceBranch: "feature", targetBranch: "main" };
    f.input.task.mergeRequest = structuredClone(f.source.mergeRequest);
    f.input.store.getMergeRequestLifecycle.mockResolvedValueOnce({ status: "OPEN", generation: 1, headSha: f.source.headSha } as never)
      .mockResolvedValueOnce({ status: "CLOSED", generation: 1, headSha: f.source.headSha } as never);
    await expect(prepareAxSessionHistory(f.input)).rejects.toThrow("identity changed");
  });

  it("bounds a transported manifest before JSON parsing", async () => {
    const f = fixture(); const block = Buffer.alloc(1024 * 1024);
    const guest = { readFile: async function* (ref: unknown, filename: string) {
      if (filename.endsWith("session-history.json")) { for (let i = 0; i < 49; i++) yield block; return; }
      yield* f.input.guest.readFile(ref as never, filename);
    } } as unknown as AxGuestClient;
    await expect(prepareAxSessionHistory({ ...f.input, guest })).rejects.toThrow("cannot be validated");
  });

  it.each(["hash", "execution", "cwd", "path", "duplicate", "base64", "content", "metadata", "body"])("rejects corrupt %s instead of silently resuming another conversation", async kind => {
    const f = fixture(); const selected = f.manifest.files[1]!;
    if (kind === "hash") f.manifest.requestHash = "f".repeat(64);
    if (kind === "execution") f.manifest.executionId = "another-task";
    if (kind === "cwd") f.manifest.cwd = "/foreign";
    if (kind === "path") selected.path = ".codex/sessions/../../auth.jsonl";
    if (kind === "duplicate") f.manifest.files.push(selected);
    if (kind === "base64") selected.content = "not/base64?";
    if (kind === "content") selected.sha256 = "0".repeat(64);
    if (kind === "metadata") f.manifest.files[1] = f.rollout("selected", "2026-10-02T00:00:00Z", "context", { cwd: "/foreign" });
    if (kind === "body") { selected.content = Buffer.from(Buffer.from(selected.content, "base64").toString() + "{broken\n").toString("base64"); selected.sha256 = hash(Buffer.from(selected.content, "base64")); }
    await expect(prepareAxSessionHistory(f.input)).rejects.toThrow("invalid");
  });

  it.each(["empty", "unavailable"])("reports exported %s history explicitly", async status => {
    const f = fixture(); f.manifest.status = status; f.manifest.files = [];
    expect(await prepareAxSessionHistory(f.input)).toMatchObject({ status: "fresh", reason: `source_history_${status}` });
  });

  it("does not select a newer subagent rollout", async () => {
    const f = fixture(); f.manifest.files.push(f.rollout("subagent", "2026-10-03T00:00:00Z", "other context", { source: { subagent: "thread" } }));
    expect(await prepareAxSessionHistory(f.input)).toMatchObject({ status: "resumed", sessionId: "selected" });
  });

  it("recognizes native app-server history only for the sealed user Session execution", async () => {
    const f = fixture();
    f.manifest.files = [f.rollout("native-thread", "2026-10-02T00:00:00Z", "paired conversation", { source: "vscode" })];
    const executionId = `session-app-server-${"a".repeat(64)}`;
    const request = JSON.parse(f.files.get(f.execution.requestPath)!.toString());
    const raw = Buffer.from(JSON.stringify({ ...request, executionId,
      command: ["node", "/opt/ci-agent/ax-codex-session-server.mjs", "--isolated-server"] }));
    const execution = { ...f.execution, executionId, requestHash: hash(raw) };
    Object.assign(f.manifest, { executionId, requestHash: execution.requestHash });
    f.files.set(execution.requestPath, raw);
    f.files.set(`${execution.directory}/result.json`, Buffer.from(JSON.stringify({
      version: 1, executionId, requestHash: execution.requestHash, exitCode: 0,
    })));
    const input = { guest: f.input.guest, task: f.source, execution, sourceWorkspace: f.source.workspacePath!,
      workspace: f.input.workspace, exitCode: 0, currentSecrets: [] };
    await expect(readAxExecutionSessionHistory(input)).resolves.toMatchObject({ status: "fresh", reason: "source_has_no_main_conversation" });
    await expect(readAxExecutionSessionHistory({ ...input, sessionId: f.input.sessionId, gitlabUserId: f.input.gitlabUserId }))
      .resolves.toMatchObject({ status: "resumed", sessionId: "native-thread" });
  });

  it("rejects a changed source checkpoint or actor during private transport", async () => {
    const f = fixture(); let calls = 0;
    f.input.store.getTask.mockImplementation(async () => { if (++calls === 2) f.source.triggerActor!.gitlabUserId = 8; return structuredClone(f.source); });
    await expect(prepareAxSessionHistory(f.input)).rejects.toThrow("identity changed");
  });

  it("requires a matching durable native result and unchanged sealed request", async () => {
    for (const file of ["result", "request"]) {
      const f = fixture();
      f.files.set(file === "request" ? f.execution.requestPath : `${f.execution.directory}/result.json`, Buffer.from("{}"));
      await expect(prepareAxSessionHistory(f.input)).rejects.toThrow();
    }
  });

  it("extracts nested secret values and excludes rollout bodies from secret snapshots", () => {
    const secret = synthetic("nested");
    expect(axHistorySecrets({ env: { CONFIG: JSON.stringify({ nested: { apiKey: secret } }) },
      files: [{ path: ".codex/sessions/test.jsonl", content: Buffer.from("private conversation").toString("base64") }] })).toEqual([secret]);
  });

  it("treats the source Task's Git push grant as a secret, as the worker's redaction does", () => {
    const grant = synthetic("git-grant");
    expect(axHistorySecrets({ env: { CI_AGENT_GIT_CREDENTIAL_GRANT: grant, CI_AGENT_RUNNER_AGENT: "codex" }, files: [] })).toEqual([grant]);
  });
});
