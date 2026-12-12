import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { taskControlHash as hash } from "../apps/server/src/task-control.ts";
import { CONTROLLED_BOOTSTRAP_FAILURE_PINS, CONTROLLED_BOOTSTRAP_RECEIPT_MS, ControlledTaskRuntimeFactory, prepareControlledRuntime, assertControlledRuntimeTransition, assertControlledBootstrapFailure,
  createDockerControlledTransport, createLocalDockerControlledDriver, type ControlledRuntimePersistence, type ControlledRuntimeSnapshot,
  type ControlledDockerDriver, type ControlledRuntimeTransport } from "../apps/server/src/task-control-runtime.ts";
import { CONTROLLED_SINGLE_THREAD_BRIDGE_HASH, codexBridgeBindingHash, codexControlledNativeCommand, type CodexBridgeQuietFence } from "../packages/runner/src/codex-controlled-bridge.ts";
import { syntheticBootstrapFailureRecord } from "./helpers/controlled-bootstrap-failure.ts";

const legacyBridgeHash = "99f531563ad7c05b08f17cccd7e1846ffa60ab80063a3cfa2fe692d9a504667e";
const digest = "a".repeat(64), fullId = "b".repeat(64), execId = "c".repeat(64);
const birth = (pid: number) => ({ platform: "linux" as const, pid, bootId: "a27e2ca4-836c-4ce9-902b-0d4e1903a7d4", startTicks: String(100 + pid) });
function prepared(backend: "ax" | "docker" = "ax", overrides: Partial<Parameters<typeof prepareControlledRuntime>[0]> = {}) {
  return prepareControlledRuntime({ backend, route: backend === "ax" ? { name: "own-task", atespace: "own-space" }
    : { containerId: fullId, imageId: `sha256:${digest}`, labels: { "ci-agent.controlled": "own-nonce" }, isolationReceiptHash: digest },
    binding: { taskId: "task", userId: 1, credentialId: "credential", provider: "default", model: "synthetic", modelProvider: "synthetic", cwd: "/repository" },
    executionRoot: "/workspace", executionId: "own-execution", executable: "/native/codex", executableHash: digest, sandbox: "read-only",
    pins: { bridgeModuleHash: digest, censusModuleHash: digest, executeModuleHash: digest, environmentModuleHash: digest },
    isolationPolicy: { kind: "exclusive-linux-pid-namespace", receiptHash: digest, nodeExecutableHash: digest,
      pid1: { role: backend === "ax" ? "guest" : "anchor", command: backend === "ax" ? ["/opt/ax/guest", "serve"] : ["sleep", "infinity"], executableHash: digest } },
    privateFiles: [{ path: "home/.codex/auth.json", content: "synthetic-private-marker" }],
    ...overrides,
  });
}
/** Test fixture only: production Docker has no memory persistence fallback. */
function fixture(backend: "ax" | "docker" = "ax", writer = false, bridgeModuleHash = digest) {
  const p = prepared(backend, writer ? { pins: { bridgeModuleHash, censusModuleHash: digest, executeModuleHash: digest, environmentModuleHash: digest,
    gitProof: { workspaceModuleHash: digest, gitExecutableHash: digest } }, writeScope: { kind: "ax-mr-writer", trigger: "SLASH_FIX", projectId: 1, mergeRequestIid: 42,
    headSha: "a".repeat(40), generation: 1, sourceProjectId: 2, sourceBranch: "fork-feature", targetBranch: "main" } } : {
    pins: { bridgeModuleHash, censusModuleHash: digest, executeModuleHash: digest, environmentModuleHash: digest },
  }), events: string[] = [];
  let snapshot: ControlledRuntimeSnapshot | undefined, calls = 0;
  const persistence: ControlledRuntimePersistence = {
    async read() { return snapshot && structuredClone(snapshot); },
    async compareAndSet(expected, record) {
      events.push(`cas:${record.phase}:${record.initialize.state}:${record.threadStart.state}`);
      if (expected !== snapshot?.revision) throw Error("CAS rejected");
      assertControlledRuntimeTransition(snapshot?.record, record);
      snapshot = { revision: (expected ?? -1) + 1, record: structuredClone(record) }; return structuredClone(snapshot);
    },
    async registerLaunch(launch) { expect(snapshot?.record.plan.launch).toEqual(launch); events.push("register"); },
  };
  const status: any = { version: 1, bindingHash: codexBridgeBindingHash(p.plan.bridgeLaunch.binding), kind: "status", runtime: "LIVE",
    native: { pid: 3, birth: birth(3) }, initialized: true, threadId: "owned-thread", journalOffset: "2", operations: [],
    toolsQuiescent: false, capabilities: { watch: true, takeover: false } };
  const journal: any[] = [
    { version: 1, bindingHash: status.bindingHash, sequence: 1, kind: "native-started", pid: 3, birth: birth(3), argvHash: hash(codexControlledNativeCommand(p.plan.bridgeLaunch.executable, p.plan.pins.bridgeModuleHash)) },
    { version: 1, bindingHash: status.bindingHash, sequence: 2, kind: "bridge-ready", daemon: birth(4) },
  ];
  const row = (pid: number, command: readonly string[], executableHash = digest) => ({ pid, ppid: pid === 1 ? 0 : 1, birth: birth(pid), state: "S",
    commandHash: hash(command), cmdlineHash: hash(["raw", pid]), executableHash,
    executableBasename: pid === 1 && backend === "ax" ? "ax-task-runner" : command[0].includes("sleep") ? "sleep" : command[0] === "/native/codex" ? "codex" : "node" });
  const censusCommand = ["node", "/opt/ci-agent/codex-controlled-quiescence.mjs", "census-pair"];
  const processes = [row(1, p.plan.isolationPolicy.pid1.command), row(2, ["node", "/opt/ci-agent/ax-execute.mjs", p.plan.execution.requestPath, p.plan.execution.directory, p.plan.execution.requestHash]),
    row(3, codexControlledNativeCommand(p.plan.bridgeLaunch.executable, p.plan.pins.bridgeModuleHash)), row(4, ["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "daemon", "--root", p.plan.root]), row(5, censusCommand)];
  const sample = { platform: "linux", startedAtNs: "1000000000", finishedAtNs: "1001000000", pidNamespace: "pid:[12345]", bootId: birth(1).bootId,
    collectorPid: 5, collectorModuleHash: digest, processes };
  const pair: any = { version: 1, kind: "census-pair", moduleHash: digest, samples: [structuredClone(sample), { ...structuredClone(sample), startedAtNs: "2001000000", finishedAtNs: "2002000000" }] };
  const transport: ControlledRuntimeTransport = {
    backend, async assertTarget() { events.push("target"); },
    ...(writer ? { assertWriterHeadPins: vi.fn(async () => undefined) } : {}),
    async upload() { events.push("upload"); },
    ...(backend === "docker" ? { async createOwner() { events.push("create"); return execId; } } : {}),
    async startOwner(_, id) { calls++; events.push("start"); expect(snapshot?.record.phase).toBe("starting"); if (backend === "docker") expect(snapshot?.record.processId).toBe(execId);
      return { processId: id ?? "managed-owner", pid: 2 }; },
    async inspectOwner() { events.push("inspect"); return { running: true, pid: 2 }; },
    bridge: () => async invocation => {
      expect(invocation.argv).toEqual(["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "client", "--root", p.plan.root]);
      const command = JSON.parse(invocation.stdin); events.push(command.kind);
      if (command.kind === "status") return JSON.stringify(status);
      if (command.kind === "observe") {
        const after = Number(command.afterOffset), records = journal.slice(after, after + command.limit), next = after + records.length;
        return JSON.stringify({ version: 1, bindingHash: command.bindingHash, kind: "observe", nextOffset: String(next), hasMore: next < journal.length, records });
      }
      const operation = { opId: command.opId, kind: command.kind, state: "ACKNOWLEDGED", bodyHash: hash(command) };
      if (["initialize", "thread-start"].includes(command.kind)) {
        const stage = command.kind === "initialize" ? "initialize" : "threadStart";
        expect(snapshot?.record[stage].state).toBe("DISPATCHING");
      }
      status.operations.push(operation);
      journal.push({ version: 1, bindingHash: command.bindingHash, sequence: journal.length + 1, kind: "operation-receipt", opId: operation.opId,
        bodyHash: operation.bodyHash, state: operation.state, threadId: status.threadId, toolsQuiescent: false });
      status.journalOffset = String(journal.length);
      return JSON.stringify({ version: 1, bindingHash: command.bindingHash, kind: "operation", operation, toolsQuiescent: false });
    },
    async censusPair() { events.push("census"); return { processId: "owned-collector", pid: 5, command: censusCommand, exitCode: 0, stdout: JSON.stringify(pair) }; },
  };
  const reservations = { assertHeld: vi.fn(async () => { events.push("held"); }), bindExecution: vi.fn(async () => { events.push("bind-reservations"); }) };
  const factory = () => new ControlledTaskRuntimeFactory(p.plan, persistence, transport, reservations);
  return { p, events, persistence, transport, status, journal, pair, row, reservations, factory, get snapshot() { return snapshot; }, get starts() { return calls; },
    setSnapshot(value: ControlledRuntimeSnapshot) { snapshot = structuredClone(value); } };
}

describe("private controlled runtime factory", () => {
  async function completedFixture(backend: "ax" | "docker" = "ax", lostAck = false, writer = false, outcome = "completed", passiveChildReplay = false) {
    const f = fixture(backend, writer), runtime = f.factory(), launched = await runtime.launch(f.p);
    const facade = runtime.coordinatorRuntime(launched), bridge = f.transport.bridge;
    const end = { version: 1, bindingHash: f.status.bindingHash, sequence: f.journal.length + 1, kind: "turn-ended",
      threadId: "owned-thread", turnId: "final-auto", status: outcome, toolsQuiescent: false };
    f.journal.push(end); f.status.journalOffset = String(f.journal.length);
    const quietFence: CodexBridgeQuietFence = { journalCursor: f.status.journalOffset, turnEndReceiptHash: hash(end), turnId: "final-auto", epoch: outcome === "completed" ? 2 : 0,
      threadId: "owned-thread", nativeBirthHash: hash(birth(3)) };
    const input = { completionHash: hash({ final: "synthetic-AUTO-marker" }), quietFence };
    let exitReady = true, shutdowns = 0;
    f.transport.bridge = plan => async invocation => {
      const command = JSON.parse(invocation.stdin);
      if (command.kind !== "shutdown") return bridge(plan)(invocation);
      shutdowns++; f.events.push("shutdown");
      expect(f.snapshot?.record.shutdown?.state).toBe("DISPATCHING");
      const bodyHash = hash(command), append = (kind: string, fields: Record<string, unknown>) => {
        const row = { ...fields, version: 1, bindingHash: command.bindingHash, sequence: f.journal.length + 1, kind };
        f.journal.push(row); return row;
      };
      if (passiveChildReplay) append("native-child-evidence", { method: "turn/completed", replay: true, status: "completed", threadId: "owned-child" });
      append("operation-intent", { opId: command.opId, bodyHash, state: "DISPATCHING", command, method: "stdin/eof" });
      append("bridge-stopping", { toolsQuiescent: false });
      const nativeExit = append("native-exit", { pid: 3, birth: birth(3), code: 0, signal: null });
      append("operation-receipt", { opId: command.opId, bodyHash, state: "ACKNOWLEDGED", threadId: "owned-thread", turnId: "final-auto", nativeExitHash: hash(nativeExit) });
      f.status.journalOffset = String(f.journal.length);
      for (const sample of f.pair.samples) sample.processes = sample.processes.filter((row: any) => [1, 5].includes(row.pid));
      if (lostAck) throw Error("synthetic transport lost ACK");
      return JSON.stringify({ version: 1, bindingHash: command.bindingHash, kind: "operation", toolsQuiescent: false,
        operation: { opId: command.opId, kind: "shutdown", bodyHash, state: "DISPATCHING" } });
    };
    f.transport.readOwnerExit = async (plan, processId) => {
      f.events.push("owner-exit");
      return exitReady && shutdowns ? { processId, executionId: plan.execution.executionId, requestHash: plan.execution.requestHash,
        exitCode: 0, resultHash: hash("sealed-synthetic-result"), offsets: { stdout: 47, stderr: 0 } } : undefined;
    };
    return { f, runtime, facade, launched, input, get shutdowns() { return shutdowns; }, setExitReady(value: boolean) { exitReady = value; } };
  }

  it("records a distinct fenced-handoff failure EOF stop and recovers its real lost ACK without another send", async () => {
    const c = await completedFixture("ax", true, true, "interrupted"), failure = { failureHash: hash("actual-interrupted-AUTO-proof"), quietFence: c.input.quietFence };
    const done = await c.runtime.finalizeFailedHandoff(failure);
    expect(done.record.shutdown).toMatchObject({ state: "CONFIRMED", failure: { reason: "writer_head_fenced_handoff", hash: failure.failureHash } });
    expect(done.record.shutdown?.completionHash).toBeUndefined(); expect(c.shutdowns).toBe(1);
    expect(await c.f.factory().finalizeFailedHandoff(failure)).toEqual(done); expect(c.shutdowns).toBe(1);
    await expect(c.runtime.finalizeCompleted(c.input)).rejects.toThrow("shutdown_intent_already_frozen");
    await expect(c.runtime.finalizeFailedHandoff({ ...failure, failureHash: hash("replacement") })).rejects.toThrow("shutdown_intent_already_frozen");
  });

  it.each(["owner-unknown", "native-ACK-missing"])("retains a failure shutdown with %s across recovery", async fault => {
    const c = await completedFixture("ax", false, true, "interrupted"), failure = { failureHash: hash("actual-interrupted-AUTO-proof"), quietFence: c.input.quietFence };
    if (fault === "owner-unknown") c.setExitReady(false);
    else {
      const bridge = c.f.transport.bridge;
      c.f.transport.bridge = plan => async invocation => {
        const reply = await bridge(plan)(invocation);
        if (JSON.parse(invocation.stdin).kind === "shutdown") c.f.journal.splice(c.f.journal.findIndex(row => row.kind === "native-exit"), 1);
        return reply;
      };
    }
    expect((await c.runtime.finalizeFailedHandoff(failure)).record.shutdown?.state).toBe("UNKNOWN");
    expect((await c.f.factory().finalizeFailedHandoff(failure)).record.shutdown?.state).toBe("UNKNOWN"); expect(c.shutdowns).toBe(1);
  });

  it("keeps failure stopping unavailable for default Docker and legacy AX launches", async () => {
    for (const backend of ["ax", "docker"] as const) {
      const c = await completedFixture(backend);
      expect(() => c.runtime.finalizeFailedHandoff({ failureHash: hash("failure"), quietFence: c.input.quietFence })).toThrow("fenced_writer_required");
      expect(c.shutdowns).toBe(0);
    }
  });

  it.each(["completion", "failure"])("does not restore a scoped %s stop without its early Git proof pair", async kind => {
    const c = await completedFixture("ax", false, true, kind === "failure" ? "interrupted" : "completed");
    delete c.f.p.plan.pins.gitProof;
    const saved = c.f.snapshot!; delete saved.record.plan.pins.gitProof;
    saved.record.isolationRoles!.executionWrapper.launchReceiptHash = hash({ backend: saved.record.plan.launch.backend,
      processId: saved.record.processId, ownerPid: saved.record.ownerPid, execution: saved.record.plan.execution, pins: saved.record.plan.pins });
    saved.record.executionWrapper = structuredClone(saved.record.isolationRoles!.executionWrapper); c.f.setSnapshot(saved);
    const factory = c.f.factory();
    await expect(kind === "failure" ? factory.finalizeFailedHandoff({ failureHash: hash("actual-failure"), quietFence: c.input.quietFence })
      : factory.finalizeCompleted(c.input)).rejects.toThrow("writer_git_pins_required");
    expect(c.shutdowns).toBe(0); expect(c.f.snapshot!.record.shutdown).toBeUndefined();
  });

  it.each(["ax", "docker"] as const)("confirms %s final stop only after native ACK, owner result and two whole-process samples", async backend => {
    const c = await completedFixture(backend), done = await c.runtime.finalizeCompleted(c.input);
    expect(done.record.phase).toBe("exited"); expect(done.record.shutdown?.state).toBe("CONFIRMED");
    expect(done.record.shutdown?.receipt?.owner).toMatchObject({ exitCode: 0, offsets: { stdout: 47, stderr: 0 } });
    expect(done.record.isolationRoles).toEqual(c.launched.record.isolationRoles);
    expect(c.f.events.indexOf("shutdown")).toBeLessThan(c.f.events.indexOf("owner-exit"));
    const before = c.f.events.length;
    expect(await c.runtime.finalizeCompleted(c.input)).toEqual(done);
    expect(await c.runtime.recover()).toEqual(done);
    expect(c.f.events.slice(before).filter(event => ["status", "initialize", "thread-start", "start", "shutdown"].includes(event))).toEqual([]);
    await expect(c.facade.client.startTurn("late", "must not send", c.input.quietFence)).rejects.toMatchObject({ code: "runtime_shutdown_started" });
    await expect(c.facade.client.interruptTurn("late", "final-auto")).rejects.toMatchObject({ code: "runtime_shutdown_started" });
    expect(() => c.runtime.freshThreadReceipt(done)).toThrow("fresh_thread_receipt_missing");
    expect(c.shutdowns).toBe(1); expect(Object.keys(c.f.reservations).sort()).toEqual(["assertHeld", "bindExecution"]);
    const replaced = structuredClone(done.record); replaced.shutdown!.receipt!.owner.resultHash = hash("replacement");
    expect(() => assertControlledRuntimeTransition(done.record, replaced)).toThrow("shutdown_intent_already_frozen");
  });
  it("reconciles an actual native receipt after lost helper ACK without another EOF", async () => {
    const c = await completedFixture("ax", true), done = await c.runtime.finalizeCompleted(c.input);
    expect(done.record.phase).toBe("exited"); expect(c.shutdowns).toBe(1);
    expect(c.f.events.some(event => event.startsWith("cas:running"))).toBe(true);
    expect(await c.runtime.finalizeCompleted(c.input)).toEqual(done); expect(c.shutdowns).toBe(1);
  });
  it("holds UNKNOWN while owner or another live writer remains and recovery only observes", async () => {
    const c = await completedFixture(); c.setExitReady(false);
    const pending = await c.runtime.finalizeCompleted(c.input);
    expect(pending.record.phase).toBe("running"); expect(pending.record.shutdown?.state).toBe("UNKNOWN");
    const before = c.f.events.length; expect(await c.runtime.recover()).toEqual(pending);
    expect(c.f.events.slice(before)).not.toContain("status");
    c.setExitReady(true);
    for (const sample of c.f.pair.samples) sample.processes.push(c.f.row(9, ["synthetic-late-writer"]));
    expect((await c.runtime.finalizeCompleted(c.input)).record.shutdown?.state).toBe("UNKNOWN");
    expect(c.shutdowns).toBe(1);
    for (const sample of c.f.pair.samples) sample.processes = sample.processes.filter((row: any) => row.pid !== 9);
    expect((await c.runtime.finalizeCompleted(c.input)).record.phase).toBe("exited"); expect(c.shutdowns).toBe(1);
    await expect(c.runtime.finalizeCompleted({ ...c.input, completionHash: hash("other-completion") })).rejects.toMatchObject({ code: "shutdown_intent_already_frozen" });
  });
  it("requires the owner receipt and post-stop census even for a terminal-only stop", async () => {
    const c = await completedFixture("ax", false, false, "completed", true);
    const input = { ...c.input, quietFence: { ...c.input.quietFence, terminalOnly: true as const } };
    c.setExitReady(false);
    expect((await c.runtime.finalizeCompleted(input)).record.shutdown).toMatchObject({ state: "UNKNOWN", quietFence: { terminalOnly: true } });
    await expect(c.facade.client.startTurn("takeover", "must not send", input.quietFence)).rejects.toMatchObject({ code: "runtime_shutdown_started" });
    c.setExitReady(true);
    for (const sample of c.f.pair.samples) sample.processes.push(c.f.row(9, ["synthetic-late-writer"]));
    expect((await c.runtime.finalizeCompleted(input)).record.shutdown?.state).toBe("UNKNOWN");
    for (const sample of c.f.pair.samples) sample.processes = sample.processes.filter((row: any) => row.pid !== 9);
    expect((await c.runtime.finalizeCompleted(input)).record.shutdown?.state).toBe("CONFIRMED");
    expect(c.shutdowns).toBe(1);
  });
  it("cannot confirm owner EXIT0 when the native exit receipt is absent", async () => {
    const c = await completedFixture(), bridge = c.f.transport.bridge;
    c.f.transport.bridge = plan => async invocation => {
      const result = await bridge(plan)(invocation);
      if (JSON.parse(invocation.stdin).kind === "shutdown") c.f.journal.splice(c.f.journal.findIndex(row => row.kind === "native-exit"), 1);
      return result;
    };
    expect((await c.runtime.finalizeCompleted(c.input)).record.shutdown?.state).toBe("UNKNOWN");
    expect(c.shutdowns).toBe(1);
  });
  it("waits past a slow bridge start under gVisor using read-only status only", async () => {
    const f = fixture(), bridge = f.transport.bridge.bind(f.transport);
    let now = Date.now(), notReady = 12;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    f.transport.bridge = plan => {
      const invoke = bridge(plan);
      return async invocation => {
        // Each status helper is a Guest round trip; the bridge first hashes the native executable.
        if (JSON.parse(invocation.stdin).kind === "status" && notReady-- > 0) { now += 1_000; throw new Error("bridge socket not ready"); }
        return invoke(invocation);
      };
    };
    try {
      const result = await f.factory().launch(f.p);
      expect(result.record.initialize.state).toBe("ACKNOWLEDGED");
      expect(f.starts).toBe(1);
      expect(f.events.filter(event => event === "initialize")).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it.each(["ax", "docker"] as const)("persists %s launch and bootstrap intents before one native dispatch, freezes thread/birth", async backend => {
    const f = fixture(backend), result = await f.factory().launch(f.p);
    expect(f.starts).toBe(1); expect(result.record.frozen?.native).toMatchObject({ processId: backend === "ax" ? "managed-owner" : execId, pid: 3,
      birthTime: hash(birth(3)), threadId: "owned-thread", model: "synthetic", modelProvider: "synthetic", cwd: "/repository" });
    const i = (text: string) => f.events.indexOf(text);
    expect(i("register")).toBeLessThan(i("upload")); expect(i("bind-reservations")).toBeLessThan(i("start"));
    expect(i("cas:starting:PLANNED:PLANNED")).toBeLessThan(i("start"));
    expect(i("cas:running:DISPATCHING:PLANNED")).toBeLessThan(i("initialize"));
    expect(i("cas:running:ACKNOWLEDGED:DISPATCHING")).toBeLessThan(i("thread-start"));
    expect(Object.keys(f.factory().coordinatorRuntime(result).client).sort()).toEqual(["interruptTurn", "observe", "startTurn", "status"]);
    expect(JSON.stringify(result)).not.toContain("synthetic-private-marker");
    expect(f.factory().freshThreadReceipt(result)).toMatchObject({ freshThread: true, usageBaseline: { kind: "fresh_thread_zero", receiptHash: result.record.frozen?.threadStartReceiptHash } });
  });
  it.each(["ax", "docker"] as const)("seals the %s daemon command and private HOME without changing Docker or sealed environment", backend => {
    const p = prepared(backend), request = JSON.parse(p.upload.request);
    const daemon = ["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "daemon", "--root", p.plan.root];
    if (backend === "docker") {
      expect(request.command).toEqual(daemon);
    } else {
      expect(request.command.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
      expect(request.command[2]).toContain("'initialize-node-cache' '/workspace/.ci-agent/executions/own-execution/private/home' '/workspace/.ci-agent/executions/own-execution/private/home/.cache'");
      expect(request.command[2]).toMatch(new RegExp(`&& exec 'node' '/opt/ci-agent/codex-controlled-bridge.mjs' 'daemon' '--root' '${p.plan.root}'$`));
    }
    expect(request.env).toBeUndefined(); expect(request.stdinMode).toBeUndefined(); expect(request.stdinFile).toBeUndefined();
    expect(createHash("sha256").update(p.upload.request).digest("hex")).toBe(p.plan.execution.requestHash);
    expect(p.plan.launch.home).toBe("/workspace/.ci-agent/executions/own-execution/private/home");
    expect(p.plan.bootstrap.initialize.opId.length).toBeLessThanOrEqual(64);
    expect(JSON.stringify(p.plan)).not.toContain("synthetic-private-marker");
  });
  it.each([legacyBridgeHash, CONTROLLED_SINGLE_THREAD_BRIDGE_HASH])("recovers the owned process using its sealed bridge pin %s", async bridgeHash => {
    const f = fixture("ax", false, bridgeHash);
    const launched = await f.factory().launch(f.p);
    const command = codexControlledNativeCommand(f.p.plan.bridgeLaunch.executable, bridgeHash);
    expect(command.includes("multi_agent_v2")).toBe(bridgeHash === CONTROLLED_SINGLE_THREAD_BRIDGE_HASH);
    expect(command.includes("agents.enabled=false")).toBe(bridgeHash === CONTROLLED_SINGLE_THREAD_BRIDGE_HASH);
    expect(launched.record.isolationRoles?.native.commandHash).toBe(hash(command));
    expect(await f.factory().recover()).toEqual(launched);
    expect(f.starts).toBe(1);
  });

  it.each([
    [{ code: "native_turn_binding_mismatch" }, "native_turn_binding_mismatch"],
    [{ code: "unsupported_native_server_request" }, "unsupported_native_server_request"],
    [{ code: "bridge_unavailable", native: undefined }, "bridge_unavailable"],
    [{ native: { pid: 3, birth: birth(3), exit: { code: 0, signal: null } } }, "controlled_native_exited"],
  ])("retains the original frozen execution and reports its late fault %j", async (patch, code) => {
    const f = fixture();
    const launched = await f.factory().launch(f.p);
    Object.assign(f.status, { runtime: "UNKNOWN", ...patch });
    await expect(f.factory().recover()).rejects.toMatchObject({ code });
    expect(f.snapshot).toEqual(launched);
    expect(f.starts).toBe(1);
  });

  it("refuses replay from any already persisted phase, including prepared", async () => {
    const f = fixture(); await f.factory().launch(f.p); const count = f.events.length;
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "existing_runtime_observe_only" });
    expect(f.starts).toBe(1); expect(f.events.slice(count)).not.toContain("initialize"); expect(f.events.slice(count)).not.toContain("upload");
  });
  it.each(["starting", "unconfirmed"] as const)("does not repeat an unknown owner start with phase %s", async phase => {
    const f = fixture(), start = f.transport.startOwner;
    f.transport.startOwner = async (plan, id) => { await start(plan, id); throw Error("lost start ACK"); };
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "owner_start_unknown" });
    const saved = f.snapshot!; saved.record.phase = phase; f.setSnapshot(saved);
    await expect(f.factory().recover()).rejects.toMatchObject({ code: "owner_identity_unknown" });
    expect(f.starts).toBe(1); expect(f.events).not.toContain("initialize");
  });
  it("Docker recovery inspects the saved exec ID after a lost Start ACK and never issues another Start", async () => {
    const f = fixture("docker"), start = f.transport.startOwner;
    f.transport.startOwner = async (plan, id) => { await start(plan, id); throw Error("lost ACK"); };
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "owner_start_unknown" });
    expect(f.snapshot?.record.processId).toBe(execId);
    await expect(f.factory().recover()).rejects.toMatchObject({ code: "bootstrap_observe_only" });
    expect(f.events.filter(e => e === "create")).toHaveLength(1); expect(f.starts).toBe(1); expect(f.events).toContain("inspect");
  });
  it("unknown bootstrap ACK reconciles the original operation by status without dispatching the next stage", async () => {
    const f = fixture(), bridge = f.transport.bridge;
    f.transport.bridge = plan => async invocation => { const result = await bridge(plan)(invocation); if (JSON.parse(invocation.stdin).kind === "initialize") throw Error("lost helper ACK"); return result; };
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "bootstrap_unknown" });
    expect(f.snapshot?.record.initialize.state).toBe("UNKNOWN");
    await expect(f.factory().recover()).rejects.toMatchObject({ code: "bootstrap_observe_only" });
    expect(f.events.filter(e => e === "initialize")).toHaveLength(1); expect(f.events).not.toContain("thread-start");
  });
  it("unknown thread ACK can freeze the existing thread through actual status/journal only", async () => {
    const f = fixture(), bridge = f.transport.bridge;
    f.transport.bridge = plan => async invocation => { const result = await bridge(plan)(invocation); if (JSON.parse(invocation.stdin).kind === "thread-start") throw Error("lost helper ACK"); return result; };
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "bootstrap_unknown" });
    const recovered = await f.factory().recover(); expect(recovered.record.frozen?.native.threadId).toBe("owned-thread");
    expect(f.events.filter(e => e === "thread-start")).toHaveLength(1); expect(f.starts).toBe(1);
  });
  it("fresh CAS rejection launches nothing, and reservation loss is never replaced or released", async () => {
    const f = fixture(); f.persistence.compareAndSet = async () => { throw Error("CAS rejected"); };
    await expect(f.factory().launch(f.p)).rejects.toThrow("CAS rejected"); expect(f.starts).toBe(0); expect(f.events).not.toContain("upload");
    const g = fixture(); g.reservations.assertHeld.mockRejectedValueOnce(Error("reservation lost"));
    await expect(g.factory().launch(g.p)).rejects.toThrow("reservation lost"); expect(g.starts).toBe(0); expect(g.events).not.toContain("upload");
    expect(Object.keys(g.reservations).sort()).toEqual(["assertHeld", "bindExecution"]);
  });
  it("a sealed upload mismatch cannot reach target, persistence or process I/O", async () => {
    const f = fixture(), p = structuredClone(f.p); p.upload.request += " ";
    await expect(f.factory().launch(p)).rejects.toMatchObject({ code: "sealed_request_changed" }); expect(f.events).toEqual([]);
  });
  it("recovery keeps an already frozen native/thread with an active turn and never calls bootstrap", async () => {
    const f = fixture(); await f.factory().launch(f.p); f.status.activeTurnId = "in-progress";
    const before = f.events.length; const recovered = await f.factory().recover();
    expect(recovered.record.frozen?.native.threadId).toBe("owned-thread");
    expect(f.events.slice(before).filter(e => ["start", "initialize", "thread-start", "upload"].includes(e))).toEqual([]);
  });
  it("same PID with changed birth or thread cannot be rebound by recovery", async () => {
    const f = fixture(); await f.factory().launch(f.p); f.status.threadId = "other-thread";
    await expect(f.factory().recover()).rejects.toMatchObject({ code: "native_identity_changed" }); expect(f.starts).toBe(1);
  });
  it("the durable port rejects UNKNOWN back to dispatch, replacement owners and mutable native binding", async () => {
    const f = fixture(); await f.factory().launch(f.p);
    const previous = structuredClone(f.snapshot!.record), changed = structuredClone(previous);
    changed.processId = "different-owner";
    expect(() => assertControlledRuntimeTransition(previous, changed)).toThrow("invalid_isolation_roles");
    const unknown = structuredClone(previous); unknown.threadStart = { state: "UNKNOWN" }; delete unknown.frozen; delete unknown.isolationRoles; delete unknown.executionWrapper;
    const retry = structuredClone(unknown); retry.threadStart = { state: "DISPATCHING" };
    expect(() => assertControlledRuntimeTransition(unknown, retry)).toThrow("bootstrap_transition_rejected");
    const altered = structuredClone(previous); altered.frozen!.native.threadId = "changed";
    expect(() => assertControlledRuntimeTransition(previous, altered)).toThrow("runtime_transition_rejected");
  });
  it("status ACK without a durable initialization receipt fails closed, times out, and never replays", async () => {
    const f = fixture(), bridge = f.transport.bridge;
    f.transport.bridge = plan => async invocation => {
      const output = await bridge(plan)(invocation), value = JSON.parse(output);
      if (value.kind === "observe") value.records = value.records.filter((row: any) => row.kind !== "operation-receipt");
      return JSON.stringify(value);
    };
    vi.useFakeTimers();
    try {
      const rejected = expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "bootstrap_unknown" });
      await vi.runAllTimersAsync(); await rejected;
      // Bounded only by the receipt deadline: one observe per 250ms poll.
      expect(f.events.filter(event => event === "observe")).toHaveLength(CONTROLLED_BOOTSTRAP_RECEIPT_MS / 250);
      expect(f.snapshot?.record.initialize.state).toBe("UNKNOWN"); expect(f.snapshot?.record.threadStart.state).toBe("PLANNED");
      await expect(f.factory().recover()).rejects.toMatchObject({ code: "bootstrap_observe_only" });
      expect(f.events.filter(event => event === "initialize")).toHaveLength(1); expect(f.events).not.toContain("thread-start");
      expect(f.snapshot?.record.frozen).toBeUndefined(); expect(f.starts).toBe(1);
    } finally { vi.useRealTimers(); }
  });
  it("reconciles asynchronous DISPATCHING to the exact journal ACK for each stage, with one dispatch each", async () => {
    const f = fixture(), bridge = f.transport.bridge, pending = new Map<string, any>();
    f.transport.bridge = plan => async invocation => {
      const command = JSON.parse(invocation.stdin);
      // Native replies become durable between short helper exit and observation.
      if (command.kind === "status") {
        for (const receipt of pending.values()) {
          receipt.sequence = f.journal.length + 1; f.journal.push(receipt);
          const operation = f.status.operations.find((item: any) => item.opId === receipt.opId); operation.state = "ACKNOWLEDGED";
        }
        pending.clear(); f.status.journalOffset = String(f.journal.length);
      }
      const result = JSON.parse(await bridge(plan)(invocation));
      if (["initialize", "thread-start"].includes(command.kind)) {
        pending.set(command.opId, f.journal.pop());
        result.operation.state = "DISPATCHING";
        f.status.operations.at(-1).state = "DISPATCHING";
      }
      return JSON.stringify(result);
    };
    const result = await f.factory().launch(f.p);
    expect(result.record.initialize.state).toBe("ACKNOWLEDGED"); expect(result.record.threadStart.state).toBe("ACKNOWLEDGED");
    expect(f.events.filter(event => event === "initialize")).toHaveLength(1); expect(f.events.filter(event => event === "thread-start")).toHaveLength(1);
    expect(result.record.frozen?.native).toMatchObject({ pid: 3, threadId: "owned-thread", birthTime: hash(birth(3)) });
    expect(f.journal.filter(row => row.kind === "operation-receipt")).toHaveLength(2);
  });
  it.each(["receiptBodyHash", "nativeBirth", "nativeArgv", "statusBodyHash", "nativeExit", "nativeUnknown", "rejectedReceipt"])("rejects an initialization %s mismatch before dispatching thread/start", async field => {
    const f = fixture(), bridge = f.transport.bridge;
    f.transport.bridge = plan => async invocation => {
      const command = JSON.parse(invocation.stdin), result = JSON.parse(await bridge(plan)(invocation));
      if (command.kind === "initialize") {
        if (field === "receiptBodyHash") f.journal.at(-1).bodyHash = "f".repeat(64);
        if (field === "nativeArgv") f.journal[0].argvHash = "f".repeat(64);
        if (field === "statusBodyHash") f.status.operations.at(-1).bodyHash = "f".repeat(64);
        if (field === "nativeExit") f.status.native.exit = { code: 1, signal: null };
        if (field === "nativeUnknown") f.status.runtime = "UNKNOWN";
        if (field === "rejectedReceipt") f.journal.at(-1).state = "REJECTED";
      }
      if (field === "nativeBirth" && command.kind === "status" && f.status.operations.length) result.native.birth.startTicks = "999";
      return JSON.stringify(result);
    };
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "bootstrap_unknown" });
    expect(f.snapshot?.record.initialize.state).toBe("UNKNOWN"); expect(f.events).not.toContain("thread-start");
    expect(f.events.filter(event => event === "initialize")).toHaveLength(1); expect(f.starts).toBe(1);
  });
  it("waits for fresh initialized status when the journal ACK arrives after an earlier status snapshot", async () => {
    const f = fixture(), bridge = f.transport.bridge; f.status.initialized = false;
    let observedOldStatus = false;
    f.transport.bridge = plan => async invocation => {
      const command = JSON.parse(invocation.stdin), output = await bridge(plan)(invocation);
      if (command.kind === "status" && f.status.operations.length && !observedOldStatus) {
        observedOldStatus = true; f.status.initialized = true;
      }
      return output;
    };
    vi.useFakeTimers();
    try {
      const launch = f.factory().launch(f.p); await vi.runAllTimersAsync();
      expect((await launch).record.frozen?.native.threadId).toBe("owned-thread");
      expect(observedOldStatus).toBe(true); expect(f.events.filter(event => event === "initialize")).toHaveLength(1);
      expect(f.events.filter(event => event === "thread-start")).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
  it("a journal ACK cannot replace initialized status and timeout cannot authorize replay", async () => {
    const f = fixture(); f.status.initialized = false;
    vi.useFakeTimers();
    try {
      const rejected = expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "bootstrap_unknown" });
      await vi.runAllTimersAsync(); await rejected;
      expect(f.snapshot?.record.initialize.state).toBe("UNKNOWN"); expect(f.events).not.toContain("thread-start");
      expect(f.events.filter(event => event === "initialize")).toHaveLength(1);
      await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "existing_runtime_observe_only" });
      expect(f.starts).toBe(1);
    } finally { vi.useRealTimers(); }
  });
  it("a native ACK observed after the fixed stage deadline remains UNKNOWN", async () => {
    const f = fixture(), bridge = f.transport.bridge;
    f.transport.bridge = plan => async invocation => {
      if (JSON.parse(invocation.stdin).kind === "status" && f.status.operations.length) vi.advanceTimersByTime(CONTROLLED_BOOTSTRAP_RECEIPT_MS);
      return bridge(plan)(invocation);
    };
    vi.useFakeTimers();
    try {
      await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "bootstrap_unknown" });
      expect(f.snapshot?.record.initialize.state).toBe("UNKNOWN"); expect(f.events).not.toContain("thread-start");
      expect(f.events.filter(event => event === "initialize")).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
  it("requires the durable thread ACK to name the actual LIVE thread before freezing", async () => {
    const f = fixture(), bridge = f.transport.bridge;
    f.transport.bridge = plan => async invocation => {
      const command = JSON.parse(invocation.stdin), output = await bridge(plan)(invocation);
      if (command.kind === "thread-start") f.journal.at(-1).threadId = "other-thread";
      return output;
    };
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "bootstrap_unknown" });
    expect(f.snapshot?.record.initialize.state).toBe("ACKNOWLEDGED"); expect(f.snapshot?.record.threadStart.state).toBe("UNKNOWN");
    expect(f.snapshot?.record.frozen).toBeUndefined(); expect(f.events.filter(event => event === "thread-start")).toHaveLength(1);
  });
  it("reads a bounded second journal page to find a durable ACK", async () => {
    const f = fixture();
    for (let index = 0; index < 100; index++) f.journal.push({ version: 1, bindingHash: f.status.bindingHash, sequence: f.journal.length + 1, kind: "initialized-dispatch" });
    const result = await f.factory().launch(f.p);
    expect(result.record.frozen?.native.threadId).toBe("owned-thread");
    expect(f.events.filter(event => event === "observe")).toHaveLength(10);
  });
  it("stops at eight journal pages instead of reading an unbounded history or dispatching the next stage", async () => {
    const f = fixture();
    for (let index = 0; index < 800; index++) f.journal.push({ version: 1, bindingHash: f.status.bindingHash, sequence: f.journal.length + 1, kind: "synthetic-notification" });
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "bootstrap_unknown" });
    expect(f.events.filter(event => event === "observe")).toHaveLength(8); expect(f.events).not.toContain("thread-start");
    expect(f.snapshot?.record.initialize.state).toBe("UNKNOWN"); expect(f.events.filter(event => event === "initialize")).toHaveLength(1);
  });
  it("cancellation while awaiting ACK keeps the next stage unstarted", async () => {
    const f = fixture(), bridge = f.transport.bridge;
    f.transport.bridge = plan => async invocation => {
      const command = JSON.parse(invocation.stdin), output = await bridge(plan)(invocation);
      if (command.kind === "initialize") f.reservations.assertHeld.mockRejectedValue(Error("reservation lost"));
      return output;
    };
    await expect(f.factory().launch(f.p)).rejects.toThrow("reservation lost");
    expect(f.events.filter(event => event === "initialize")).toHaveLength(1); expect(f.events).not.toContain("thread-start");
  });
});

describe("local Docker Engine fixed transport framing", () => {
  it("uploads only private sealed paths and half-closes helper stdin while retaining its full multiplexed response", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ci-agent-fixed-engine-")); fs.chmodSync(directory, 0o700);
    const socketPath = path.join(directory, "engine.sock"), p = prepared("docker"), requests: string[] = [], stdin: string[] = [], tarEntries: { name: string; mode: number; bytes: Buffer }[] = [];
    const upgraded = new Set<import("node:stream").Duplex>();
    const server = http.createServer(async (request, response) => {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); const raw = Buffer.concat(chunks);
      requests.push(`${request.method} ${request.url}`);
      if (request.method === "PUT") {
        for (let offset = 0; offset + 512 <= raw.length && raw[offset];) {
          const header = raw.subarray(offset, offset + 512), leaf = header.subarray(0, 100).toString().split("\0")[0], prefix = header.subarray(345, 500).toString().split("\0")[0];
          const size = parseInt(header.subarray(124, 136).toString().split("\0")[0], 8), mode = parseInt(header.subarray(100, 108).toString().split("\0")[0], 8);
          tarEntries.push({ name: prefix ? `${prefix}/${leaf}` : leaf, mode, bytes: raw.subarray(offset + 512, offset + 512 + size) }); offset += 512 + Math.ceil(size / 512) * 512;
        }
        response.writeHead(200); response.end(); return;
      }
      if (request.url?.endsWith("/exec")) { response.end(JSON.stringify({ Id: execId })); return; }
      if (request.url?.endsWith("/start")) { expect(JSON.parse(raw.toString())).toEqual({ Detach: true, Tty: false }); response.end(); return; }
      response.end(JSON.stringify({ ID: execId, ContainerID: fullId, Running: false, ExitCode: 0, Pid: 9999,
        ProcessConfig: { entrypoint: "node", arguments: ["/opt/ci-agent/codex-controlled-bridge.mjs", "client", "--root", p.plan.root] } }));
    });
    server.on("upgrade", (request, socket, head) => {
      upgraded.add(socket); socket.on("close", () => upgraded.delete(socket));
      socket.allowHalfOpen = true; let bytes = Buffer.from(head);
      socket.on("data", chunk => { bytes = Buffer.concat([bytes, chunk]); });
      socket.on("end", () => {
        const length = Number(request.headers["content-length"]);
        // Node's HTTP parser may consume the upgrade request body before the
        // raw socket is handed over. Only raw stdin belongs to this helper.
        stdin.push(bytes.toString().startsWith('{"Detach":') ? bytes.subarray(length).toString() : bytes.toString());
        const frame = (stream: number, text: string) => { const content = Buffer.from(text), header = Buffer.alloc(8); header[0] = stream; header.writeUInt32BE(content.length, 4); return Buffer.concat([header, content]); };
        socket.end(Buffer.concat([frame(1, '{"safe":"synthetic"}\n'), frame(2, '{"version":1,"kind":"error","code":"ENOENT"}\n')]));
      });
      socket.write("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    });
    server.listen(socketPath); await once(server, "listening");
    try {
      const driver = createLocalDockerControlledDriver(socketPath);
      await driver.upload(fullId, p.plan.execution.requestPath, p.upload.request);
      expect(requests[0]).toContain("archive?path=%2Fworkspace&noOverwriteDirNonDir=true");
      expect(tarEntries.every(entry => !entry.name.startsWith("/") && !entry.name.includes(".."))).toBe(true);
      expect(tarEntries.slice(0, -1).every(entry => entry.mode === 0o700)).toBe(true);
      expect(tarEntries.at(-1)?.mode).toBe(0o600); expect(tarEntries.at(-1)?.bytes.toString()).toBe(p.upload.request);
      expect(await driver.createExec(fullId, ["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "client", "--root", p.plan.root], "/repository", true, true)).toBe(execId);
      const output = await driver.runAttached(execId, '{"kind":"status"}\n');
      expect(stdin).toEqual(['{"kind":"status"}\n']); expect(output).toEqual({ stdout: '{"safe":"synthetic"}\n', stderrBytes: 45, stderrCode: "ENOENT" });
      await driver.startDetached(execId); expect((await driver.inspectExec(execId)).ExitCode).toBe(0);
      expect(() => driver.inspectExec("short-container-name")).toThrow("full_docker_identity_required");
    } finally { for (const socket of upgraded) socket.destroy(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(directory, { recursive: true, force: true }); }
  });
});

describe("isolated Docker controlled transport", () => {
  function docker() {
    const p = prepared("docker"), commands = new Map<string, readonly string[]>(); let count = 0;
    const container = { Id: fullId, Image: `sha256:${digest}`, Config: { Labels: p.plan.docker!.labels }, State: { Running: true },
      HostConfig: { PidMode: "", Privileged: false, Tmpfs: {} }, Mounts: [] };
    const driver: ControlledDockerDriver = {
      inspectContainer: vi.fn(async () => container), upload: vi.fn(async () => {}),
      createExec: vi.fn(async (_, command) => { const id = (++count).toString(16).padStart(64, "0"); commands.set(id, command); return id; }),
      startDetached: vi.fn(async () => {}),
      inspectExec: vi.fn(async id => ({ ID: id, ContainerID: fullId, Running: false, Pid: 99999, ExitCode: 0,
        ProcessConfig: { entrypoint: commands.get(id)![0], arguments: [...commands.get(id)!.slice(1)] } })),
      runAttached: vi.fn(async () => ({ stdout: "{}\n", stderrBytes: 0 })),
    };
    return { p, driver, container, transport: createDockerControlledTransport(driver) };
  }
  it.each([{ PidMode: "host" }, { PidMode: "container:other" }, { Privileged: true }])("rejects an unisolated runtime %j", async change => {
    const f = docker(); Object.assign(f.container.HostConfig, change);
    await expect(f.transport.createOwner!(f.p.plan)).rejects.toMatchObject({ code: "docker_isolation_changed" }); expect(f.driver.createExec).not.toHaveBeenCalled();
  });
  it.each([
    { HostConfig: { Tmpfs: { "/workspace": "mode=700" } } },
    { Mounts: [{ Type: "tmpfs", Destination: "/workspace/.ci-agent", RW: true }] },
    { Mounts: [{ Type: "bind", Destination: "/workspace", RW: false }] },
    { HostConfig: { ReadonlyRootfs: true } },
  ])("rejects private upload layouts that cannot reach the native process before upload/start: %j", async change => {
    const f = docker();
    vi.mocked(f.driver.inspectContainer).mockResolvedValue({ ...f.container, ...change,
      HostConfig: { ...f.container.HostConfig, ...change.HostConfig } });
    await expect(f.transport.upload(f.p)).rejects.toMatchObject({ code: "private_upload_mount_unsupported" });
    expect(f.driver.upload).not.toHaveBeenCalled(); expect(f.driver.createExec).not.toHaveBeenCalled(); expect(f.driver.startDetached).not.toHaveBeenCalled();
  });
  it("allows unrelated tmpfs mounts and a writable private volume without confusing path prefixes", async () => {
    const f = docker();
    vi.mocked(f.driver.inspectContainer).mockResolvedValue({ ...f.container,
      HostConfig: { ...f.container.HostConfig, Tmpfs: { "/workspace-other": "mode=700", "/repository": "mode=700" } },
      Mounts: [{ Type: "volume", Destination: "/workspace", RW: true }] });
    await f.transport.upload(f.p);
    expect(f.driver.upload).toHaveBeenCalledTimes(1); expect(f.driver.createExec).not.toHaveBeenCalled();
  });
  it("requires exact immutable full container/image/owned labels before every helper", async () => {
    const f = docker(); f.container.Config.Labels = { other: "unowned" };
    await expect(f.transport.censusPair(f.p.plan)).rejects.toMatchObject({ code: "docker_isolation_changed" }); expect(f.driver.createExec).not.toHaveBeenCalled();
  });
  it("does not confuse Docker daemon host PID with the collector's namespace PID", async () => {
    const f = docker(); const receipt = await f.transport.censusPair(f.p.plan);
    expect(receipt.pid).toBeUndefined(); expect(receipt.exitCode).toBe(0);
    expect(f.driver.createExec).toHaveBeenCalledWith(fullId, ["node", "/opt/ci-agent/codex-controlled-quiescence.mjs", "census-pair"], "/repository", false, true);
  });
  it("lost attached ACK never creates a replacement helper", async () => {
    const f = docker(); vi.mocked(f.driver.runAttached).mockRejectedValueOnce(Error("unknown ACK"));
    await expect(f.transport.censusPair(f.p.plan)).rejects.toThrow("unknown ACK"); expect(f.driver.createExec).toHaveBeenCalledTimes(1);
    expect(f.driver.runAttached).toHaveBeenCalledTimes(1); expect(f.driver.startDetached).not.toHaveBeenCalled();
  });
});

describe("controlled census transport receipt", () => {
  async function censusFixture() {
    const f = fixture(); await f.factory().launch(f.p);
    f.status.turnObservation = { turnId: "owned-turn", activeToolItems: [], unknownNativeRequests: 0, unsupportedChildThreads: false, turnEnded: true, turnEndReceiptHash: digest };
    return { f, pair: f.pair };
  }
  it("compares the early frozen roles without writing a later process baseline or asserting tools stopped", async () => {
    const { f } = await censusFixture(), saved = f.snapshot!, result = await f.factory().collectCensusPair();
    expect(result.executionWrapper.pid).toBe(2); expect(result.executionWrapper.execution.requestHash).toBe(f.p.plan.execution.requestHash);
    expect(result.collector.pid).toBe(5); expect(result.collector.moduleHash).toBe(digest); expect(result).not.toHaveProperty("toolsQuiescent");
    expect(f.snapshot?.record.executionWrapper).toEqual(result.executionWrapper);
    expect(f.snapshot).toEqual(saved); expect(result.isolationRoles).toEqual(saved.record.isolationRoles);
  });
  it.each(["commandHash", "birth", "executableHash"])("rejects changed wrapper %s between two actual helper samples", async field => {
    const { f, pair } = await censusFixture(); pair.samples[1].processes[1][field] = field === "birth" ? birth(99) : "f".repeat(64);
    await expect(f.factory().collectCensusPair()).rejects.toMatchObject({ code: field === "birth" ? "invalid_census_identity" : "census_role_identity_changed" });
  });
  it("a journal advance while the collector runs invalidates the entire observation", async () => {
    const { f } = await censusFixture(), census = f.transport.censusPair;
    f.transport.censusPair = async plan => { const result = await census(plan); f.status.journalOffset = "301"; return result; };
    await expect(f.factory().collectCensusPair()).rejects.toMatchObject({ code: "journal_changed_during_census" });
  });
  it("active tools reject before starting the collector, even after turn ended", async () => {
    const { f } = await censusFixture(); f.status.turnObservation.activeToolItems = ["writer"]; const census = vi.fn(f.transport.censusPair); f.transport.censusPair = census;
    await expect(f.factory().collectCensusPair()).rejects.toMatchObject({ code: "turn_not_ready_for_census" }); expect(census).not.toHaveBeenCalled();
  });
});

describe("model-before immutable isolation roles", () => {
  const startupNotifications = () => [
    { method: "remoteControl/status/changed", params: { status: "disabled", serverName: "synthetic", installationId: "installation", environmentId: null } },
    { method: "account/updated", params: { authMode: "chatgpt", planType: "plus" } },
    { method: "mcpServer/startupStatus/updated", params: { threadId: null, name: "synthetic-mcp", status: "starting", error: null, failureReason: null } },
    { method: "mcpServer/startupStatus/updated", params: { threadId: "owned-thread", name: "synthetic-mcp", status: "ready", error: null, failureReason: null } },
    { method: "configWarning", params: { summary: "Synthetic configuration warning", details: null, path: "/configuration", range: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } } },
    { method: "thread/started", params: { thread: { id: "owned-thread", model: "synthetic", modelProvider: "synthetic", cwd: "/repository", turns: [] } } },
  ];
  function withStartupNotifications(f: ReturnType<typeof fixture>, messages: unknown[]) {
    const bridge = f.transport.bridge;
    f.transport.bridge = plan => async invocation => {
      const output = await bridge(plan)(invocation);
      if (JSON.parse(invocation.stdin).kind === "thread-start") {
        for (const message of messages) f.journal.push({ version: 1, bindingHash: f.status.bindingHash, sequence: f.journal.length + 1, kind: "native-notification", message });
        f.status.journalOffset = String(f.journal.length);
      }
      return output;
    };
  }
  it.each(["ax", "docker"] as const)("recovers %s bootstrap with typed native 0.160 startup metadata without replaying it", async backend => {
    const f = fixture(backend), census = f.transport.censusPair;
    withStartupNotifications(f, startupNotifications());
    f.transport.censusPair = async () => { throw Error("synthetic census unavailable"); };
    await expect(f.factory().launch(f.p)).rejects.toThrow("synthetic census unavailable");
    const frozen = f.snapshot!.record.frozen;
    expect(frozen).toBeDefined(); expect(f.snapshot!.record.isolationRoles).toBeUndefined();
    f.transport.censusPair = census;
    const recovered = await f.factory().recover();
    expect(recovered.record.frozen).toEqual(frozen);
    expect(recovered.record.isolationRoles?.native).toMatchObject({ pid: 3, birth: birth(3) });
    expect(f.events.filter(event => event === "initialize")).toHaveLength(1);
    expect(f.events.filter(event => event === "thread-start")).toHaveLength(1);
    expect(f.events.filter(event => event === "census")).toHaveLength(1);
    expect(f.events).not.toContain("turn-start"); expect(f.starts).toBe(1);
  });
  it("recovers bootstrap when native 0.164 stamps startup notifications with emittedAtMs", async () => {
    const f = fixture(), census = f.transport.censusPair;
    withStartupNotifications(f, startupNotifications().map((message, index) => ({ emittedAtMs: 1793165086403 + index, ...message })));
    f.transport.censusPair = async () => { throw Error("synthetic census unavailable"); };
    await expect(f.factory().launch(f.p)).rejects.toThrow("synthetic census unavailable");
    f.transport.censusPair = census;
    const recovered = await f.factory().recover();
    expect(recovered.record.isolationRoles?.native).toMatchObject({ pid: 3, birth: birth(3) });
    expect(f.events.filter(event => event === "initialize")).toHaveLength(1);
  });
  it.each([["string", "1793165086403"], ["negative", -1], ["fractional", 1.5]])("rejects a %s emittedAtMs before the isolation freeze", async (_name, emittedAtMs) => {
    const f = fixture();
    withStartupNotifications(f, [{ ...startupNotifications()[0], emittedAtMs }]);
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "early_isolation_freeze_required" });
  });
  it.each([
    ["unknown notification", { method: "unknown/updated", params: {} }],
    ["client initialized", { method: "initialized", params: {} }],
    ["server request", { ...startupNotifications()[1], id: "request" }],
    ["turn notification", { method: "turn/completed", params: { threadId: "owned-thread", turn: {} } }],
    ["item notification", { method: "item/started", params: { threadId: "owned-thread", item: {} } }],
    ["remote status", { ...startupNotifications()[0], params: { ...startupNotifications()[0].params, status: "active" } }],
    ["remote connected", { ...startupNotifications()[0], params: { ...startupNotifications()[0].params, status: "connected" } }],
    ["account credential field", { method: "account/updated", params: { authMode: "chatgpt", planType: "plus", apiKey: "synthetic" } }],
    ["account missing field", { method: "account/updated", params: { authMode: "chatgpt" } }],
    ["foreign MCP thread", { ...startupNotifications()[2], params: { ...startupNotifications()[2].params, threadId: "foreign-thread" } }],
    ["MCP turn field", { ...startupNotifications()[2], params: { ...startupNotifications()[2].params, turnId: "hidden-turn" } }],
    ["warning malformed range", { method: "configWarning", params: { summary: "synthetic", details: null, range: { start: { line: 0, column: 1 }, end: { line: 1, column: 1 } } } }],
  ])("rejects %s before census even when the native status reports no active turn", async (_, message) => {
    const f = fixture(); withStartupNotifications(f, [message]);
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "early_isolation_freeze_required" });
    expect(f.snapshot!.record.isolationRoles).toBeUndefined(); expect(f.events).not.toContain("census"); expect(f.events).not.toContain("turn-start");
  });
  it("startup metadata cannot authorize an additional MCP process at the isolation census", async () => {
    const f = fixture(); withStartupNotifications(f, startupNotifications());
    for (const sample of f.pair.samples) sample.processes.push(f.row(6, ["/bin/synthetic-mcp"]));
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "unexpected_census_process" });
    expect(f.events).toContain("census"); expect(f.snapshot!.record.isolationRoles).toBeUndefined(); expect(f.events).not.toContain("turn-start");
  });
  it("requires independent backend/image policy and exact Node/PID1 pins at preparation", () => {
    expect(() => prepared("ax", { isolationPolicy: undefined as never })).toThrow("isolation_policy_required");
    const docker = prepared("docker").plan.isolationPolicy;
    expect(() => prepared("docker", { isolationPolicy: { ...docker, receiptHash: "f".repeat(64) } })).toThrow("isolation_policy_required");
    expect(() => prepared("ax", { isolationPolicy: docker })).toThrow("isolation_policy_required");
    expect(() => prepared("docker", { isolationPolicy: { ...docker, nodeExecutableHash: "" } })).toThrow("isolation_policy_required");
  });
  it.each(["ax", "docker"] as const)("freezes %s namespace, PID1 and all fixed roles before any turn/start", async backend => {
    const f = fixture(backend), snapshot = await f.factory().launch(f.p), roles = snapshot.record.isolationRoles!;
    expect(roles.isolation).toEqual({ kind: "exclusive-linux-pid-namespace", pidNamespace: "pid:[12345]", bootId: birth(1).bootId, receiptHash: digest });
    expect(roles.pid1).toMatchObject({ role: backend === "ax" ? "guest" : "anchor", reference: { pid: 1, birth: birth(1) } });
    expect([roles.native.pid, roles.daemon.pid, roles.executionWrapper.pid]).toEqual([3, 4, 2]);
    expect(roles.bootstrapJournalOffset).toBe(f.status.journalOffset); expect(roles.censusReceiptHash).toMatch(/^[a-f0-9]{64}$/);
    expect(f.events.filter(event => event === "census")).toHaveLength(1); expect(f.events).not.toContain("turn-start");
    f.status.activeTurnId = "original-running-turn";
    expect((await f.factory().recover()).record.isolationRoles).toEqual(roles);
    expect(f.events.filter(event => event === "census")).toHaveLength(1); expect(f.starts).toBe(1);
  });
  it("cannot establish an early baseline after even a completed model intent hidden from active status", async () => {
    const f = fixture(), bridge = f.transport.bridge;
    f.transport.bridge = plan => async invocation => {
      const output = await bridge(plan)(invocation);
      if (JSON.parse(invocation.stdin).kind === "thread-start") {
        f.journal.push({ version: 1, bindingHash: f.status.bindingHash, sequence: f.journal.length + 1, kind: "operation-intent", opId: "prior-model-intent", method: "turn/start" });
        f.status.journalOffset = String(f.journal.length);
      }
      return output;
    };
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "early_isolation_freeze_required" });
    expect(f.snapshot!.record.frozen).toBeDefined(); expect(f.snapshot!.record.isolationRoles).toBeUndefined(); expect(f.events).not.toContain("census");
    expect(() => f.factory().freshThreadReceipt(f.snapshot!)).toThrow("fresh_thread_receipt_missing");
    expect(() => f.factory().coordinatorRuntime(f.snapshot!)).toThrow("early_isolation_roles_required");
    await expect(f.factory().recover()).rejects.toMatchObject({ code: "early_isolation_freeze_required" });
    expect(f.starts).toBe(1); expect(f.events.filter(event => event === "thread-start")).toHaveLength(1);
  });
  it.each(["namespace", "node-ELF", "PID1-argv", "extra-process", "collector-argv", "native-argv", "sample-gap"])("rejects early %s evidence and never enables model dispatch", async change => {
    const f = fixture();
    if (change === "namespace") f.pair.samples[1].pidNamespace = "pid:[99999]";
    if (change === "node-ELF") for (const sample of f.pair.samples) sample.processes.find((row: any) => row.pid === 4).executableHash = "f".repeat(64);
    if (change === "PID1-argv") for (const sample of f.pair.samples) sample.processes[0].commandHash = hash(["guest", "serve"]);
    if (change === "extra-process") for (const sample of f.pair.samples) sample.processes.push(f.row(6, ["/bin/writer"]));
    if (change === "collector-argv") for (const sample of f.pair.samples) sample.processes.find((row: any) => row.pid === 5).commandHash = hash(["node", "codex-controlled-quiescence.mjs", "census-pair"]);
    if (change === "native-argv") for (const sample of f.pair.samples) sample.processes.find((row: any) => row.pid === 3).commandHash = hash(codexControlledNativeCommand("codex", f.p.plan.pins.bridgeModuleHash));
    if (change === "sample-gap") f.pair.samples[1].startedAtNs = "1002000000";
    await expect(f.factory().launch(f.p)).rejects.toThrow();
    expect(f.snapshot!.record.isolationRoles).toBeUndefined(); expect(f.snapshot!.record.executionWrapper).toBeUndefined();
    expect(() => f.factory().freshThreadReceipt(f.snapshot!)).toThrow("fresh_thread_receipt_missing");
    expect(f.events).not.toContain("turn-start"); expect(f.starts).toBe(1);
  });
  it("requires an actual EXIT0 census and stable status/journal across the two samples", async () => {
    const f = fixture(), census = f.transport.censusPair;
    f.transport.censusPair = async plan => ({ ...await census(plan), exitCode: 1 });
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: "census_exit_unconfirmed" }); expect(f.snapshot!.record.isolationRoles).toBeUndefined();
    const g = fixture(), collect = g.transport.censusPair;
    g.transport.censusPair = async plan => { const value = await collect(plan); g.status.journalOffset = "1000"; return value; };
    await expect(g.factory().launch(g.p)).rejects.toMatchObject({ code: "journal_changed_during_census" }); expect(g.snapshot!.record.isolationRoles).toBeUndefined();
  });
  it("lost early-freeze CAS acknowledgement is observed without new launch, bootstrap or census", async () => {
    const f = fixture(), save = f.persistence.compareAndSet;
    f.persistence.compareAndSet = async (revision, record) => {
      const result = await save(revision, record); if (record.isolationRoles) throw Error("lost role CAS acknowledgement"); return result;
    };
    await expect(f.factory().launch(f.p)).rejects.toThrow("lost role CAS acknowledgement");
    const saved = f.snapshot!, recovered = await f.factory().recover(); expect(recovered).toEqual(saved);
    expect(f.starts).toBe(1); expect(f.events.filter(event => event === "census")).toHaveLength(1);
    expect(f.events.filter(event => event === "initialize")).toHaveLength(1); expect(f.events.filter(event => event === "thread-start")).toHaveLength(1);
  });
  it("freezes only an explicitly pinned unique AX sleep anchor and rejects a second matching anchor", async () => {
    const f = fixture(); f.p.plan.isolationPolicy.anchor = { command: ["/usr/bin/sleep", "infinity"], executableHash: digest };
    for (const sample of f.pair.samples) sample.processes.push(f.row(6, f.p.plan.isolationPolicy.anchor.command));
    const frozen = await f.factory().launch(f.p); expect(frozen.record.isolationRoles?.anchor?.pid).toBe(6);
    const g = fixture(); g.p.plan.isolationPolicy.anchor = f.p.plan.isolationPolicy.anchor;
    for (const sample of g.pair.samples) sample.processes.push(g.row(6, g.p.plan.isolationPolicy.anchor!.command), g.row(7, g.p.plan.isolationPolicy.anchor!.command));
    await expect(g.factory().launch(g.p)).rejects.toMatchObject({ code: "anchor_identity_unconfirmed" });
  });
  it("freezes the exact AX Node anchor before model input and preserves its identity at later census", async () => {
    const f = fixture(); f.p.plan.isolationPolicy.anchor = { command: ["/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"], executableHash: digest };
    for (const sample of f.pair.samples) sample.processes.push(f.row(6, f.p.plan.isolationPolicy.anchor.command));
    const frozen = await f.factory().launch(f.p);
    expect(frozen.record.isolationRoles?.anchor).toMatchObject({ pid: 6, executableHash: digest, commandHash: hash(f.p.plan.isolationPolicy.anchor.command) });
    expect(f.events).not.toContain("turn-start");
    f.status.turnObservation = { turnId: "owned-turn", activeToolItems: [], unknownNativeRequests: 0, unsupportedChildThreads: false, turnEnded: true, turnEndReceiptHash: digest };
    expect((await f.factory().collectCensusPair()).isolationRoles).toEqual(frozen.record.isolationRoles);
  });
  it.each(["argv", "executable", "basename", "parent", "duplicate"])("refuses AX Node anchor %s mismatch at early census before any model input", async change => {
    const f = fixture(); f.p.plan.isolationPolicy.anchor = { command: ["/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"], executableHash: digest };
    for (const sample of f.pair.samples) sample.processes.push(f.row(6, f.p.plan.isolationPolicy.anchor.command));
    const second = f.pair.samples[1].processes.at(-1);
    if (change === "argv") for (const sample of f.pair.samples) sample.processes.at(-1).commandHash = hash(["/usr/local/bin/node", "-e", "setInterval(()=>{},1)"]);
    if (change === "executable") second.executableHash = "f".repeat(64);
    if (change === "basename") second.executableBasename = "sleep";
    if (change === "parent") second.ppid = 2;
    if (change === "duplicate") for (const sample of f.pair.samples) sample.processes.push(f.row(7, f.p.plan.isolationPolicy.anchor.command));
    await expect(f.factory().launch(f.p)).rejects.toMatchObject({ code: change === "executable" ? "census_role_identity_changed" : "anchor_identity_unconfirmed" });
    expect(f.snapshot?.record.isolationRoles).toBeUndefined(); expect(f.events).not.toContain("turn-start");
  });
  it.each(["namespace", "PID1-birth", "wrapper-birth", "extra-process"])("later %s changes cannot be adopted into the early baseline", async change => {
    const f = fixture(), saved = await f.factory().launch(f.p);
    f.status.turnObservation = { turnId: "ended", activeToolItems: [], unknownNativeRequests: 0, unsupportedChildThreads: false, turnEnded: true, turnEndReceiptHash: digest };
    for (const sample of f.pair.samples) {
      if (change === "namespace") sample.pidNamespace = "pid:[99999]";
      if (change === "PID1-birth") sample.processes[0].birth.startTicks = "999";
      if (change === "wrapper-birth") sample.processes[1].birth.startTicks = "999";
      if (change === "extra-process") sample.processes.push(f.row(6, ["/bin/writer"]));
    }
    await expect(f.factory().collectCensusPair()).rejects.toThrow(); expect(f.snapshot).toEqual(saved);
  });
  it("the coordinator rechecks early roles before turn/start instead of trusting a stale facade", async () => {
    const f = fixture(), saved = await f.factory().launch(f.p), runtime = f.factory().coordinatorRuntime(saved), unready = structuredClone(saved);
    delete unready.record.isolationRoles; delete unready.record.executionWrapper; f.setSnapshot(unready);
    await expect(runtime.client.startTurn("new-model-op", "synthetic input")).rejects.toMatchObject({ code: "early_isolation_roles_required" });
    expect(f.events).not.toContain("turn-start");
  });
  it("the checked coordinator facade forwards the complete quiet fence without changing the bridge body hash",async()=>{
    const f=fixture(), saved=await f.factory().launch(f.p), base=f.transport.bridge, commands:any[]=[];
    f.transport.bridge=plan=>{const transport=base(plan);return async invocation=>{commands.push(JSON.parse(invocation.stdin));return transport(invocation);};};
    const runtime=f.factory().coordinatorRuntime(saved), quietFence={journalCursor:f.status.journalOffset,turnEndReceiptHash:digest,turnId:"prior-auto-turn",epoch:0,
      threadId:f.status.threadId,nativeBirthHash:hash(birth(3))};
    const response=await runtime.client.startTurn("new-model-op","synthetic input",quietFence), command=commands.find(value=>value.kind==="turn-start");
    expect(command.quietFence).toEqual(quietFence); expect(response.bodyHash).toBe(hash(command)); expect(f.starts).toBe(1);
  });
  it("already frozen recovery observes identity without replaying or re-reading an unbounded model history", async () => {
    const f = fixture(), saved = await f.factory().launch(f.p);
    for (let index = 0; index < 850; index++) f.journal.push({ version: 1, bindingHash: f.status.bindingHash, sequence: f.journal.length + 1, kind: "native-notification", message: { method: "item/started" } });
    f.status.journalOffset = String(f.journal.length); f.status.activeTurnId = "long-running-original-turn";
    const before = f.events.length; expect(await f.factory().recover()).toEqual(saved);
    expect(f.events.slice(before)).not.toContain("observe"); expect(f.events.slice(before)).not.toContain("census"); expect(f.starts).toBe(1);
  });
  it("persisted role identities cannot upgrade a status-only or dispatch-only thread ACK", async () => {
    const f = fixture(), saved = await f.factory().launch(f.p);
    const statusOnly = structuredClone(saved); delete statusOnly.record.threadStart.receipt; f.setSnapshot(statusOnly);
    await expect(f.factory().recover()).rejects.toMatchObject({ code: "invalid_bootstrap_receipt" });
    const dispatchOnly = structuredClone(saved); dispatchOnly.record.threadStart.receipt!.state = "DISPATCHING"; f.setSnapshot(dispatchOnly);
    expect(() => f.factory().freshThreadReceipt(dispatchOnly)).toThrow("invalid_bootstrap_receipt");
    expect(f.starts).toBe(1);
  });
  it("accepts only the pinned code-mode host as the frozen native's own child after bootstrap", async () => {
    const hostHash = "d".repeat(64), ended = { turnId: "ended", activeToolItems: [], unknownNativeRequests: 0, unsupportedChildThreads: false, turnEnded: true, turnEndReceiptHash: digest };
    const host = (f: ReturnType<typeof fixture>) => ({ ...f.row(6, ["/native/codex-code-mode-host"], hostHash), ppid: 3, executableBasename: "codex-code-mode-host" });
    const withHost = async (change: Record<string, unknown> = {}, pinned = true) => {
      const f = fixture(); if (pinned) f.p.plan.isolationPolicy.codeModeHostExecutableHash = hostHash;
      await f.factory().launch(f.p); f.status.turnObservation = ended;
      for (const sample of f.pair.samples) sample.processes.push({ ...host(f), ...change });
      return f;
    };
    const f = await withHost(), row = host(f);
    expect((await f.factory().collectCensusPair()).codeModeHost).toEqual({ pid: 6, birth: row.birth, commandHash: row.commandHash, cmdlineHash: row.cmdlineHash, executableHash: hostHash });
    for (const [change, pinned] of [[{ ppid: 1 }, true], [{ executableHash: digest }, true], [{ executableBasename: "node" }, true], [{ state: "D" }, true], [{}, false]] as const) {
      await expect((await withHost(change, pinned)).factory().collectCensusPair()).rejects.toMatchObject({ code: "unexpected_census_process" });
    }
    // Its tool children are never covered, and it can never become an early role.
    const child = await withHost();
    for (const sample of child.pair.samples) sample.processes.push({ ...child.row(7, ["/bin/bash"]), ppid: 6 });
    await expect(child.factory().collectCensusPair()).rejects.toMatchObject({ code: "unexpected_census_process", detail: expect.stringContaining("pid=7 ppid=6(codex-code-mode-host)") });
    const bootstrap = fixture(); bootstrap.p.plan.isolationPolicy.codeModeHostExecutableHash = hostHash;
    for (const sample of bootstrap.pair.samples) sample.processes.push(host(bootstrap));
    await expect(bootstrap.factory().launch(bootstrap.p)).rejects.toMatchObject({ code: "unexpected_census_process" });
  });
  it("later exact kernel-dead remnants remain raw reducer evidence and can never become early roles", async () => {
    const f = fixture(), saved = await f.factory().launch(f.p);
    f.status.turnObservation = { turnId: "ended", activeToolItems: [], unknownNativeRequests: 0, unsupportedChildThreads: false, turnEnded: true, turnEndReceiptHash: digest };
    const dead = { ...f.row(6, ["/bin/dead-writer"]), state: "Z", pgrp: 6, session: 6, startTicks: birth(6).startTicks, numThreads: 1, fdCount: 0,
      stoppedThreadsVerified: true, tidsHash: digest, executableHash: null, executableError: "ENOENT", commandHash: null,
      cmdlineHash: createHash("sha256").update(Buffer.alloc(0)).digest("hex") };
    for (const sample of f.pair.samples) sample.processes.push(structuredClone(dead));
    const collected = await f.factory().collectCensusPair(); expect(collected.isolationRoles).toEqual(saved.record.isolationRoles); expect(f.snapshot).toEqual(saved);
    expect(collected.isolationRoles).not.toHaveProperty("allowedProcesses"); expect(collected.collector.pid).toBe(5);
    // gVisor reports a zombie's executable as EACCES rather than ENOENT.
    for (const sample of f.pair.samples) sample.processes.at(-1).executableError = "EACCES";
    expect((await f.factory().collectCensusPair()).isolationRoles).toEqual(saved.record.isolationRoles);
    for (const sample of f.pair.samples) sample.processes.at(-1).executableError = "EPERM";
    await expect(f.factory().collectCensusPair()).rejects.toMatchObject({ code: "unexpected_census_process" });
    for (const sample of f.pair.samples) Object.assign(sample.processes.at(-1), { state: "S", ppid: 1, executableBasename: "esbuild", executableError: "ENOENT" });
    // A live leftover is named by pid, parent and executable basename only.
    await expect(f.factory().collectCensusPair()).rejects.toMatchObject({ code: "unexpected_census_process",
      detail: "pid=6 ppid=1(ax-task-runner) state=S exe=esbuild" });
    const bootstrap = fixture(); for (const sample of bootstrap.pair.samples) sample.processes.push(structuredClone(dead));
    await expect(bootstrap.factory().launch(bootstrap.p)).rejects.toMatchObject({ code: "unexpected_census_process" });
    expect(bootstrap.snapshot!.record.isolationRoles).toBeUndefined();
  });
});

/** Synthetic stopped-namespace evidence: no actual owner/native process runs. */
describe("AX audited prebootstrap guard failure convergence", () => {
  function stoppedFixture() {
    const f = fixture();
    const stopped = syntheticBootstrapFailureRecord({ version: 1, plan: f.p.plan, phase: "running", processId: "managed-owner", ownerPid: 2,
      initialize: { state: "PLANNED" }, threadStart: { state: "PLANNED" } });
    f.p.plan = structuredClone(stopped.plan);
    const before = structuredClone(stopped); delete before.bootstrapFailure; before.phase = "running";
    f.setSnapshot({ revision: 10, record: before });
    const { census, ...artifacts } = stopped.bootstrapFailure!;
    f.transport.inspectOwner = vi.fn(async () => ({ running: false, pid: 2 }));
    f.transport.readBootstrapFailure = vi.fn(async () => structuredClone(artifacts));
    f.transport.censusPair = vi.fn(async () => structuredClone(census));
    Object.assign(f.reservations, { assertBootstrapFailureScope: vi.fn(async () => undefined) });
    return { f, stopped, artifacts, census };
  }
  it("saves original EXIT1 with no bootstrap/native/shutdown and never replays it", async () => {
    const { f, stopped } = stoppedFixture(), runtime = f.factory();
    expect((await runtime.recover()).record).toEqual(stopped);
    expect(f.snapshot?.revision).toBe(11); expect(f.starts).toBe(0);
    expect(f.events).not.toContain("upload"); expect(f.events).not.toContain("initialize"); expect(f.events).not.toContain("thread-start");
    expect(f.transport.readBootstrapFailure).toHaveBeenCalledTimes(2);
    expect(f.transport.censusPair).toHaveBeenCalledOnce();
    expect((await runtime.recover()).record).toEqual(stopped);
    expect(f.transport.readBootstrapFailure).toHaveBeenCalledTimes(2); expect(f.starts).toBe(0);
    expect(stopped.frozen).toBeUndefined(); expect(stopped.shutdown).toBeUndefined();
  });
  it.each(["missing result", "unknown bridge pin", "unknown execute pin", "extra stdout", "wrong owner exit", "extra stderr", "intent present", "owner changed", "initialize dispatched", "thread dispatched", "scope changed"])("retains the original intent with %s", async fault => {
    const { f, artifacts } = stoppedFixture();
    if (fault === "missing result") f.transport.readBootstrapFailure = vi.fn(async () => undefined);
    if (fault === "unknown bridge pin") f.p.plan.pins.bridgeModuleHash = digest;
    if (fault === "unknown execute pin") f.p.plan.pins.executeModuleHash = digest;
    if (fault.includes("unknown")) { const base = structuredClone(f.snapshot!); base.record.plan = structuredClone(f.p.plan); f.setSnapshot(base); }
    if (fault === "extra stdout") { artifacts.owner.offsets.stdout = 1; artifacts.stdoutHash = hash("noise"); }
    if (fault === "wrong owner exit") artifacts.owner.exitCode = 0;
    if (fault === "extra stderr") artifacts.stderrHash = hash("extra error");
    if (fault === "intent present") artifacts.readFileAbsence = [];
    if (fault === "owner changed") f.transport.inspectOwner = vi.fn(async () => ({ running: false, pid: 99 }));
    if (fault.includes("dispatched")) { const base = structuredClone(f.snapshot!); base.record[fault.startsWith("initialize") ? "initialize" : "threadStart"] = { state: "DISPATCHING" }; f.setSnapshot(base); }
    if (fault === "scope changed") Object.assign(f.reservations, { assertBootstrapFailureScope: vi.fn(async () => { throw Error("original AUTO changed"); }) });
    const original = structuredClone(f.snapshot);
    await expect(f.factory().recover()).rejects.toThrow();
    expect(f.snapshot).toEqual(original); expect(f.starts).toBe(0); expect(f.events).not.toContain("upload");
  });
  it.each(["live writer", "zombie", "second sample writer", "collector changed", "namespace changed", "PID1 changed", "too short sampling"])("requires the complete stable no-writer census with %s", async fault => {
    const { f, census } = stoppedFixture(), pair = JSON.parse(census.stdout);
    const rogue = { ...pair.samples[0].processes[0], pid: 3, birth: { ...pair.samples[0].processes[0].birth, pid: 3 }, executableBasename: "codex" };
    if (fault === "live writer") pair.samples.forEach((sample: any) => sample.processes.push(rogue));
    if (fault === "zombie") pair.samples.forEach((sample: any) => sample.processes.push({ ...rogue, state: "Z" }));
    if (fault === "second sample writer") pair.samples[1].processes.push(rogue);
    if (fault === "collector changed") pair.samples[1].collectorPid = 9;
    if (fault === "namespace changed") pair.samples[1].pidNamespace = "pid:[4321]";
    if (fault === "PID1 changed") pair.samples[1].processes[0].commandHash = hash("other PID1");
    if (fault === "too short sampling") pair.samples[1].startedAtNs = "1000000010";
    census.stdout = JSON.stringify(pair);
    await expect(f.factory().recover()).rejects.toThrow(); expect(f.snapshot?.record.phase).toBe("running"); expect(f.starts).toBe(0);
  });
  it("retains evidence that changes after the readonly census and a missing scope validator", async () => {
    const { f, artifacts } = stoppedFixture();
    f.transport.readBootstrapFailure = vi.fn().mockResolvedValueOnce(artifacts).mockResolvedValueOnce(undefined);
    await expect(f.factory().recover()).rejects.toThrow("bootstrap_failure_evidence_changed"); expect(f.snapshot?.record.phase).toBe("running");
    delete (f.reservations as any).assertBootstrapFailureScope;
    await expect(f.factory().recover()).rejects.toThrow("bootstrap_failure_scope_required"); expect(f.starts).toBe(0);
  });
  it("makes the disjoint receipt immutable and rejects fake frozen roles or shutdown", () => {
    const { stopped } = stoppedFixture(); assertControlledBootstrapFailure(stopped);
    for (const key of ["frozen", "shutdown", "isolationRoles", "executionWrapper"]) {
      const changed: any = structuredClone(stopped); changed[key] = null;
      expect(() => assertControlledBootstrapFailure(changed)).toThrow();
    }
    const changed = structuredClone(stopped); changed.bootstrapFailure!.census.processId += "-different";
    expect(() => assertControlledRuntimeTransition(stopped, changed)).toThrow("bootstrap_failure_already_frozen");
  });
});

describe("controlled bootstrap failure pins", () => {
  it("match the modules shipped in the AX runner image", () => {
    const fileHash = (name: string) => createHash("sha256").update(fs.readFileSync(path.join(__dirname, "..", "docker", name))).digest("hex");
    expect(CONTROLLED_BOOTSTRAP_FAILURE_PINS).toEqual({
      bridgeModuleHash: fileHash("codex-controlled-bridge.mjs"),
      executeModuleHash: fileHash("ax-execute.mjs"),
      environmentModuleHash: fileHash("codex-controlled-environment.mjs"),
    });
  });
});

describe("controlled runtime upstream SOCKS proxy", () => {
  // axExecutionDirectory("/workspace", "own-execution") + private/network/socks-proxy-url:
  // the only proxy marker value the sealed environment accepts.
  const marker = "/workspace/.ci-agent/executions/own-execution/private/network/socks-proxy-url";
  const proxyUrl = "socks5h://synthetic-user:synthetic-secret@proxy.example:1080";
  const environment = { CI_AGENT_AX_SOCKS_PROXY_FILE: marker, GITLAB_HOST: "gitlab.example" };

  it("passes the URL as its own execution input, never inside the request", () => {
    const { upload, plan } = prepared("ax", { environment, socksProxyUrl: proxyUrl });
    const request = JSON.parse(upload.request) as { env?: Record<string, string>; files?: Array<{ path: string }>; socksProxyFile?: string; socksProxySha256?: string };
    expect(request.socksProxyFile).toBe("socks-proxy-url");
    expect(request.socksProxySha256).toBe(createHash("sha256").update(proxyUrl).digest("hex"));
    expect(upload.socksProxy).toBe(proxyUrl);
    expect(request.env).toEqual({ GITLAB_HOST: "gitlab.example" });
    expect(request.files?.map(file => file.path)).not.toContain("network/socks-proxy-url");
    expect(upload.request).not.toContain("synthetic-secret");
    expect(JSON.stringify(plan)).not.toContain("synthetic-secret");
  });

  it("keeps the proxy expectation sealed for the bridge's broker check", () => {
    const { upload } = prepared("ax", { environment, socksProxyUrl: proxyUrl });
    const request = JSON.parse(upload.request) as { files: Array<{ path: string; content: string }> };
    const sealed = request.files.find(file => file.path === "bridge/task-env.json")!;
    expect(JSON.parse(Buffer.from(sealed.content, "base64").toString("utf8")).env.CI_AGENT_AX_SOCKS_PROXY_FILE).toBe(marker);
  });

  it("requires the URL exactly when the sealed environment expects a proxy", () => {
    expect(() => prepared("ax", { environment })).toThrow("missing_private_proxy");
    expect(() => prepared("ax", { socksProxyUrl: proxyUrl })).toThrow("unexpected_private_proxy");
    expect(() => prepared("ax", { environment: { GITLAB_HOST: "gitlab.example" }, socksProxyUrl: proxyUrl })).toThrow("unexpected_private_proxy");
    expect(prepared("ax").upload.socksProxy).toBeUndefined();
  });

  it("refuses the old private-file form and a proxy for a dedicated Docker container", () => {
    expect(() => prepared("ax", { environment, socksProxyUrl: proxyUrl,
      privateFiles: [{ path: "network/socks-proxy-url", content: proxyUrl }] })).toThrow("private_proxy_in_request");
    expect(() => prepared("docker", { environment, socksProxyUrl: proxyUrl })).toThrow("private_proxy_requires_ax");
  });
});
