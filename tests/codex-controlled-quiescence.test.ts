import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { assertStableProcIdentity, codexQuiescenceHash as hash, collectLinuxProcessCensusPair, readLinuxProcessCensus, reduceControlledQuiescence as reduce } from "../docker/codex-controlled-quiescence.mjs";

const modulePath = path.resolve("docker/codex-controlled-quiescence.mjs");
const moduleHash = hash(fs.readFileSync(modulePath));
const digest = (text: string) => hash(text);
const birth = (pid: number) => ({ platform: "linux", pid, startTicks: String(100 + pid), bootId: "synthetic-boot" });
const processRow = (pid: number, name = "node") => ({ pid, birth: birth(pid), ppid: pid === 1 ? 0 : 1, pgrp: pid, session: 1, state: "S", numThreads: 1,
  startTicks: birth(pid).startTicks, executableBasename: name, executableHash: digest("exe-" + name), executableError: null,
  cmdlineHash: digest("cmd-" + pid), commandHash: digest("argv-" + pid), tidsHash: hash([String(pid)]), fdCount: 3, stoppedThreadsVerified: false });
const ref = (p: any) => ({ pid: p.pid, birth: p.birth, commandHash: p.commandHash, cmdlineHash: p.cmdlineHash, executableHash: p.executableHash });
function fixture() {
  const rows: any[] = [processRow(1, "ax-task-runner"), processRow(2), processRow(3, "codex"), processRow(4), processRow(5, "sleep")];
  rows[4].commandHash = hash(["sleep", "infinity"]);
  const control = { processId: "owned-native", pid: 3, birthTime: hash(rows[2].birth), threadId: "thread", model: "synthetic", modelProvider: "synthetic", cwd: "/workspace", executableHash: rows[2].executableHash };
  const binding = { nativeHash: hash(control), executionId: "exec", requestHash: digest("request"), threadId: "thread", turnId: "turn", epoch: 7,
    turnEndReceiptHash: digest("turn-end"), journalCursor: "100" };
  const request: any = { version: 1, isolation: { kind: "exclusive-linux-pid-namespace", bootId: "synthetic-boot", pidNamespace: "pid:[42]", receiptHash: digest("owned-isolation") }, binding,
    runtime: { guest: ref(rows[0]), daemon: ref(rows[1]), native: { ...ref(rows[2]), control }, collector: { ...ref(rows[3]), moduleHash, receiptHash: digest("daemon-owned-helper") }, anchor: ref(rows[4]) } };
  const state = { nativeHash: binding.nativeHash, threadId: "thread", turnId: "turn", epoch: 7, turnEndReceiptHash: binding.turnEndReceiptHash, journalCursor: "100",
    turnEnded: true, turnStatus: "interrupted", bridgeHealthy: true, activeToolItems: [], unknownNativeRequests: 0, subsequentTurnStarted: false };
  const sample = { census: { platform: "linux", startedAtNs: "100000000", finishedAtNs: "110000000", bootId: "synthetic-boot", pidNamespace: "pid:[42]", collectorPid: 4, collectorModuleHash: moduleHash, processes: rows }, state };
  const first = structuredClone(sample), second = structuredClone(sample); second.census.startedAtNs = "200000000"; second.census.finishedAtNs = "210000000";
  return { request, first, second };
}
const result = (f: ReturnType<typeof fixture>) => reduce(f.request, f.first, f.second);
function nodeAnchorFixture() {
  const f = fixture(), row = { ...processRow(5), commandHash: hash(["/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"]) };
  f.request.runtime.anchor = ref(row);
  for (const sample of [f.first, f.second]) sample.census.processes[4] = structuredClone(row);
  return f;
}
const unknown = (f: ReturnType<typeof fixture>, values: Record<string, unknown> = {}) => {
  const row = { ...processRow(6, "node"), ...values };
  f.first.census.processes.push(structuredClone(row)); f.second.census.processes.push(structuredClone(row));
};

describe("Linux census stat identity", () => {
  const stat = { startTicks: "42", ppid: 1, pgrp: 2, session: 1, numThreads: 1, state: "R" };
  it.each([["R", "S"], ["S", "R"], ["R", "R"], ["S", "S"]])("permits live scheduling %s to %s with exact unchanged identity", (before, after) => {
    expect(() => assertStableProcIdentity(2, { ...stat, state: before }, { ...stat, state: after }, ["2"], ["2"])).not.toThrow();
  });
  it.each(["startTicks", "ppid", "pgrp", "session", "numThreads"])("rejects changed %s and returns only a fixed field summary", field => {
    try { assertStableProcIdentity(2, stat, { ...stat, [field]: field === "startTicks" ? "99" : 99 }, ["2"], ["2"]); throw Error("accepted"); }
    catch (error: any) {
      expect(error).toMatchObject({ code: "proc_identity_changed", pid: 2, changedFields: [field] });
      expect(JSON.stringify(error)).not.toContain("cmdline");
    }
  });
  it.each([["R", "Z"], ["Z", "R"], ["S", "X"], ["X", "S"], ["Z", "X"], ["R", "?"], ["?", "?"], ["D", "R"]])("refuses stopped/unknown transitions %s to %s", (before, after) => {
    expect(() => assertStableProcIdentity(2, { ...stat, state: before }, { ...stat, state: after }, ["2"], ["2"])).toThrow("proc_identity_changed");
  });
  it("rejects a replaced TID even when the thread count is unchanged", () => {
    try { assertStableProcIdentity(2, stat, stat, ["2"], ["3"]); throw Error("accepted"); }
    catch (error: any) { expect(error).toMatchObject({ code: "proc_identity_changed", changedFields: ["tids"] }); }
  });

  /** Executes the production collector against fixed synthetic /proc bytes,
   * including both stat/TID reads and streaming executable hashing. */
  function mockProc(change: "scheduling" | "tids" | "cmdline" | "executable" | "unknown" | "threads", argv = ["node", "/proof/collector.mjs"],
    /** A second process as gVisor shows it: no task directory, EACCES executable. */
    other?: { state: "Z" | "S" }) {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...originalPlatform, value: "linux" });
    const pid = process.pid, descriptors = new Map<number, { name: string; position: number }>(), reads = new Map<string, number>(); let next = 100;
    const original = { open: fs.openSync, close: fs.closeSync, read: fs.readSync, stat: fs.fstatSync };
    const executable = Buffer.from("synthetic-pinned-executable");
    const count = (name: string) => { const n = (reads.get(name) ?? 0) + 1; reads.set(name, n); return n; };
    const statBytes = (read: number) => {
      const fields = Array<string>(22).fill("0"); fields[0] = read === 1 ? "R" : change === "unknown" ? "?" : "S";
      fields[1] = "1"; fields[2] = String(pid); fields[3] = "1"; fields[17] = change === "threads" && read > 1 ? "2" : "1"; fields[19] = "42";
      return Buffer.from(`${pid} (synthetic-node) ${fields.join(" ")}\n`);
    };
    const OTHER = 99999, otherBase = `/proc/${OTHER}/`, errno = (code: string) => Object.assign(Error(code), { code });
    vi.spyOn(fs, "readdirSync").mockImplementation(((name: fs.PathLike) => {
      if (String(name) === "/proc") return other ? [String(pid), String(OTHER)] : [String(pid)];
      if (other && String(name).startsWith(otherBase)) { if (String(name).endsWith("/fd")) return []; throw errno("ENOENT"); }
      if (String(name).endsWith("/fd")) return ["0", "1", "2"];
      if (String(name).endsWith("/task")) return [String(change === "tids" && count("task") > 1 ? pid + 1 : pid)];
      throw Error("unexpected synthetic path");
    }) as any);
    vi.spyOn(fs, "readlinkSync").mockImplementation(((name: fs.PathLike) => {
      if (other && String(name).startsWith(otherBase)) throw errno("EACCES");
      return String(name).endsWith("/ns/pid") ? "pid:[42]" : "/synthetic/node";
    }) as any);
    vi.spyOn(fs, "openSync").mockImplementation(((name: fs.PathLike, flags: any, mode: any) => {
      if (!String(name).startsWith("/proc/")) return original.open(name, flags, mode);
      if (other && String(name) === `${otherBase}exe`) throw errno("EACCES");
      const fd = next++; descriptors.set(fd, { name: String(name), position: 0 }); return fd;
    }) as any);
    vi.spyOn(fs, "closeSync").mockImplementation(fd => { if (descriptors.has(fd)) descriptors.delete(fd); else original.close(fd); });
    vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, options: any) => !descriptors.has(fd) ? original.stat(fd, options) : ({ isFile: () => true, dev: 1n,
      ino: change === "executable" && count("exeStat") > 2 ? 2n : 1n, size: BigInt(executable.length), mtimeNs: 0n, ctimeNs: 0n })) as any);
    vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (!descriptors.has(fd)) return original.read(fd, buffer, offset, length, position);
      const file = descriptors.get(fd)!; let bytes: Buffer;
      if (other && file.name.startsWith(otherBase)) {
        const fields = Array<string>(22).fill("0"); fields[0] = other.state; fields[1] = "1"; fields[2] = String(OTHER); fields[3] = "1"; fields[17] = "1"; fields[19] = "77";
        bytes = file.name.endsWith("/stat") ? Buffer.from(`${OTHER} (gone) ${fields.join(" ")}\n`) : Buffer.alloc(0);
      } else if (file.name.endsWith("/stat")) bytes = statBytes(count("stat"));
      else if (file.name.endsWith("/cmdline")) bytes = Buffer.from(change === "cmdline" && count("cmdline") > 1 ? "other\0" : argv.join("\0") + "\0");
      else if (file.name.endsWith("/boot_id")) bytes = Buffer.from("synthetic-boot\n");
      else if (file.name.endsWith("/exe")) { bytes = executable; count("exeRead"); }
      else throw Error("unexpected synthetic read");
      const start = position ?? file.position, n = Math.min(length, Math.max(0, bytes.length - start)); bytes.copy(buffer, offset, start, start + n);
      if (position === null) file.position += n; return n;
    }) as any);
    return { pid, reads, cleanup() { vi.restoreAllMocks(); Object.defineProperty(process, "platform", originalPlatform); } };
  }
  it("actual collector path accepts R/S scheduling and retains executable/birth/metadata", () => {
    const f = mockProc("scheduling");
    try { const census = readLinuxProcessCensus(); expect(census.processes).toHaveLength(1);
      expect(census.processes[0]).toMatchObject({ pid: f.pid, birth: { startTicks: "42" }, state: "R", numThreads: 1, fdCount: 3, executableHash: digest("synthetic-pinned-executable") });
    } finally { f.cleanup(); }
  });
  it("records a gVisor zombie with no task directory and an EACCES executable as a verified stopped process", () => {
    const f = mockProc("scheduling", undefined, { state: "Z" });
    try {
      const zombie = readLinuxProcessCensus().processes.find((value: any) => value.pid === 99999);
      expect(zombie).toMatchObject({ state: "Z", numThreads: 1, fdCount: 0, executableHash: null, executableError: "EACCES", commandHash: null,
        cmdlineHash: hash(Buffer.alloc(0)), tidsHash: hash([]), stoppedThreadsVerified: true });
    } finally { f.cleanup(); }
  });
  it("still fails the census when a live process has no task directory", () => {
    const f = mockProc("scheduling", undefined, { state: "S" });
    try { expect(() => readLinuxProcessCensus()).toThrow("ENOENT"); } finally { f.cleanup(); }
  });
  it("hashes each unchanged executable once per census pair while both samples keep its identity", async () => {
    const f = mockProc("scheduling");
    try {
      const pair = await collectLinuxProcessCensusPair();
      expect(pair.samples.map((sample: any) => sample.processes[0].executableHash)).toEqual([digest("synthetic-pinned-executable"), digest("synthetic-pinned-executable")]);
      // One streaming hash (data read + EOF read) shared by both samples.
      expect(f.reads.get("exeRead")).toBe(2);
    } finally { f.cleanup(); }
  });
  it.each([
    ["/first/node", "node", "/proof/collector.mjs"],
    ["/different/node", "node", "/proof/collector.mjs"],
    ["/first/node", "node", "/proof/collector.mjs", "--extra"],
  ])("actual collector binds all argv entries without same-basename prefix normalization: %j", (...argv) => {
    const f = mockProc("scheduling", argv);
    try {
      const row = readLinuxProcessCensus().processes[0];
      expect(row.commandHash).toBe(hash(argv));
      expect(row.cmdlineHash).toBe(hash(Buffer.from(argv.join("\0") + "\0")));
      expect(row.commandHash).not.toBe(hash(["node", "/proof/collector.mjs"]));
    } finally { f.cleanup(); }
  });
  it.each([["tids", "proc_identity_changed"], ["threads", "proc_identity_changed"], ["unknown", "proc_identity_changed"],
    ["cmdline", "proc_command_changed"], ["executable", "proc_executable_changed"]] as const)("actual collector path rejects %s instead of accepting a partial census", (change, code) => {
    const f = mockProc(change);
    try { expect(() => readLinuxProcessCensus()).toThrow(code); } finally { f.cleanup(); }
  });
});

describe("private controlled Codex quiescence reducer", () => {
  it("accepts Codex's code-mode host only as the bound native's child", () => {
    const host = (values: Record<string, unknown> = {}) => ({ ...processRow(6, "codex-code-mode-host"), ppid: 3, ...values });
    const f = fixture(); unknown(f, host());
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "unowned_process" });
    f.request.runtime.codeModeHost = ref(host());
    expect(result(f)).toMatchObject({ toolsQuiescent: true });
    const reparented = fixture(); unknown(reparented, host({ ppid: 1 })); reparented.request.runtime.codeModeHost = ref(host({ ppid: 1 }));
    expect(result(reparented)).toMatchObject({ toolsQuiescent: false, code: "code_mode_host_identity_changed" });
    const renamed = fixture(); unknown(renamed, host({ executableBasename: "node" })); renamed.request.runtime.codeModeHost = ref(host());
    expect(result(renamed)).toMatchObject({ toolsQuiescent: false, code: "code_mode_host_identity_changed" });
    // A tool process under the host is not covered by the host's role.
    const child = fixture(); unknown(child, host()); child.request.runtime.codeModeHost = ref(host());
    const tool = { ...processRow(7, "bash"), ppid: 6 };
    child.first.census.processes.push(structuredClone(tool)); child.second.census.processes.push(structuredClone(tool));
    expect(result(child)).toMatchObject({ toolsQuiescent: false, code: "unowned_process" });
  });
  it("binds a separate quiet receipt to native, exact turn end, journal cursor and full census", () => {
    const f = fixture(), quiet = result(f);
    expect(quiet.toolsQuiescent).toBe(true);
    expect(quiet.receipt).toEqual({ kind: "codex_bridge_tools_quiescent", nativeHash: f.request.binding.nativeHash, executionId: "exec", requestHash: f.request.binding.requestHash,
      turnId: "turn", epoch: 7, turnEndReceiptHash: f.request.binding.turnEndReceiptHash, journalCursor: "100", evidenceHash: hash(quiet.evidence) });
    expect(quiet.evidence.samples).toHaveLength(2);
    expect(JSON.stringify(quiet.evidence)).not.toContain("rawCommand");
  });
  it("accepts the exact AX Node anchor only with its frozen guest and the same image Node ELF as the daemon", () => {
    expect(result(nodeAnchorFixture())).toMatchObject({ toolsQuiescent: true });
  });
  it.each(["command", "executable-hash", "no-guest", "basename", "parent"])("refuses changed AX Node anchor %s without permitting arbitrary Node processes", change => {
    const f = nodeAnchorFixture();
    if (change === "command") f.request.runtime.anchor.commandHash = hash(["/usr/local/bin/node", "-e", "setInterval(()=>{},1)"]);
    if (change === "executable-hash") f.request.runtime.anchor.executableHash = digest("other-node-elf");
    if (change === "no-guest") delete f.request.runtime.guest;
    if (change === "basename") f.second.census.processes[4].executableBasename = "sleep";
    if (change === "parent") f.second.census.processes[4].ppid = 2;
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: ["basename", "parent"].includes(change) ? "anchor_executable_changed" : "invalid_anchor_identity" });
  });
  it("accepts only an independently frozen exact ax-execute wrapper, with launch receipt and sealed request identity", () => {
    const f = fixture(), row = processRow(6);
    const execution = { directory: "/private/.ci-agent/executions/exec", requestPath: "/private/.ci-agent/executions/exec/inputs/owned-upload/request.json", requestHash: f.request.binding.requestHash };
    row.commandHash = hash(["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash]);
    f.request.runtime.executionWrapper = { ...ref(row), execution, launchReceiptHash: digest("actual-owner-start-receipt") };
    f.first.census.processes.push(structuredClone(row)); f.second.census.processes.push(structuredClone(row));
    expect(result(f)).toMatchObject({ toolsQuiescent: true });
    const changed = structuredClone(f); changed.second.census.processes.at(-1)!.commandHash = hash(["node", "/opt/ci-agent/ax-execute.mjs", "different-argument"]);
    expect(result(changed)).toMatchObject({ toolsQuiescent: false, code: "executionWrapper_identity_changed" });
    const wrongWhitelist = structuredClone(changed); wrongWhitelist.request.runtime.executionWrapper.commandHash = wrongWhitelist.second.census.processes.at(-1)!.commandHash;
    expect(result(wrongWhitelist)).toMatchObject({ toolsQuiescent: false, code: "invalid_execution_wrapper_identity" });
  });
  it.each(["launchReceiptHash", "requestPath", "requestHash"])("rejects an execution wrapper without exact trusted %s", field => {
    const f = fixture(), row = processRow(6), execution = { directory: "/private/.ci-agent/executions/exec", requestPath: "/private/.ci-agent/executions/exec/inputs/owned-upload/request.json", requestHash: f.request.binding.requestHash };
    row.commandHash = hash(["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash]);
    f.request.runtime.executionWrapper = { ...ref(row), execution, launchReceiptHash: digest("actual-owner-start-receipt") };
    if (field === "launchReceiptHash") delete f.request.runtime.executionWrapper.launchReceiptHash;
    else f.request.runtime.executionWrapper.execution[field] = "different";
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "invalid_execution_wrapper_identity" });
  });
  it.each(["threadId", "turnId", "nativeHash", "turnEndReceiptHash", "journalCursor", "epoch"])("rejects a different %s in either journal projection", (field) => {
    const f = fixture(); (f.second.state as any)[field] = field === "epoch" ? 8 : "different";
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "turn_end_binding_changed" });
  });
  it.each([{ activeToolItems: ["tool-1"] }, { unknownNativeRequests: 1 }, { subsequentTurnStarted: true }])("does not treat turn ended as tool writer proof: %j", (change) => {
    const f = fixture(); Object.assign(f.first.state, change);
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "active_tool_or_unknown_request" });
  });
  it("rejects an opaque native hash unrelated to frozen process/thread identity", () => {
    const f = fixture(); f.request.binding.nativeHash = digest("other-native");
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "native_control_binding_changed" });
  });
  it("requires the exact digest of the actual native birth, with no alternate JSON contract", () => {
    const f = fixture(); f.request.runtime.native.control.birthTime = JSON.stringify(f.request.runtime.native.birth);
    f.request.binding.nativeHash = hash(f.request.runtime.native.control);
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "native_control_binding_changed" });
  });
  it.each(["birth", "executableHash", "cmdlineHash", "commandHash"])("rejects native %s replacement with the same process name", (field) => {
    const f = fixture(); (f.second.census.processes[2] as any)[field] = field === "birth" ? { ...birth(3), startTicks: "999" } : digest("replaced");
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "native_identity_changed" });
  });
  it.each([{ ppid: 3 }, { ppid: 1, pgrp: 6, session: 6 }])("blocks an unauthorized writer even with child/orphan/setsid topology: %j", (topology) => {
    const f = fixture(); unknown(f, topology);
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "unowned_process", blockedProcesses: [{ pid: 6 }, { pid: 6 }] });
  });
  it("cannot whitelist arbitrary baseline roles or a different helper process", () => {
    const f = fixture(); f.request.runtime.baseline = ref(processRow(6));
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "unexpected_runtime_role" });
    delete f.request.runtime.baseline; f.request.runtime.collector = { ...ref(processRow(6)), moduleHash, receiptHash: digest("helper") };
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "collector_identity_changed" });
  });
  it("requires PID1 and fixed sleep infinity rather than an arbitrary anchor command", () => {
    const f = fixture(); f.request.runtime.anchor.commandHash = digest("sleep-with-writer");
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "invalid_anchor_identity" });
  });
  it("fails on missing/empty or oversized inventories rather than treating them as quiet", () => {
    const f = fixture(); f.second.census.processes = [];
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "invalid_census" });
    f.second.census.processes = Array.from({ length: 129 }, (_, index) => processRow(index + 1));
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "invalid_census" });
  });
  it("requires independent ordered samples rather than reusing one snapshot", () => {
    const f = fixture();
    expect(reduce(f.request, f.first, f.first)).toMatchObject({ toolsQuiescent: false, code: "independent_census_samples_required" });
  });
  it("requires stable full process membership and identity in both samples", () => {
    const f = fixture(); f.second.census.processes[2]!.fdCount++;
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "authorized_process_changed" });
  });
  it("permits only R/S scheduling between independent census snapshots", () => {
    const f = fixture(); f.second.census.processes[2]!.state = "R";
    expect(result(f).toolsQuiescent).toBe(true);
    f.first.census.processes[2]!.state = "D";
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "authorized_process_changed" });
  });
  it("rejects a changed TID set between snapshots even with the same thread count", () => {
    const f = fixture(); f.second.census.processes[2]!.tidsHash = digest("replacement-tid");
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "authorized_process_changed" });
  });
  it("never accepts an unknown process state even for an otherwise exact native role", () => {
    const f = fixture(); f.first.census.processes[2]!.state = "?"; f.second.census.processes[2]!.state = "?";
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "invalid_proc_identity" });
  });
  it("permits only the actual collector's changing sampling handles", () => {
    const f = fixture(); f.second.census.processes[3]!.fdCount++;
    expect(result(f).toolsQuiescent).toBe(true);
  });
  const zombie = { state: "Z", numThreads: 1, fdCount: 0, executableHash: null, executableBasename: null, executableError: "ENOENT", commandHash: null,
    cmdlineHash: hash(Buffer.alloc(0)), stoppedThreadsVerified: true };
  it("records a stable kernel-confirmed single-thread zombie as stopped", () => {
    const f = fixture(); unknown(f, zombie);
    expect(result(f).toolsQuiescent).toBe(true);
    expect(result(f).evidence.samples[0].processes.at(-1)).toMatchObject({ pid: 6, role: "kernel-stopped" });
  });
  it("records a gVisor zombie whose executable reads EACCES as stopped", () => {
    const f = fixture(); unknown(f, { ...zombie, executableError: "EACCES", tidsHash: hash([]) });
    expect(result(f)).toMatchObject({ toolsQuiescent: true });
  });
  it.each([{ numThreads: 2 }, { fdCount: 1 }, { executableHash: digest("exe") }, { executableError: "EPERM" }, { stoppedThreadsVerified: false }, { cmdlineHash: digest("not-empty") }])("blocks incomplete zombie evidence: %j", (change) => {
    const f = fixture(); unknown(f, { ...zombie, ...change });
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "unowned_process" });
  });
  it("rejects a changed zombie birth or a vanished process between samples", () => {
    const f = fixture(); unknown(f, zombie); f.second.census.processes.at(-1)!.birth.startTicks = "999";
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "stopped_process_changed" });
    f.second.census.processes.pop();
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "process_inventory_changed" });
  });
  it("rejects shared sandboxes, Darwin and namespace changes", () => {
    const f = fixture(); f.request.isolation.kind = "shared";
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "exclusive_linux_sandbox_required" });
    f.request.isolation.kind = "exclusive-linux-pid-namespace"; f.second.census.platform = "darwin";
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "invalid_census" });
    f.second.census.platform = "linux"; f.second.census.pidNamespace = "pid:[43]";
    expect(result(f)).toMatchObject({ toolsQuiescent: false, code: "invalid_census" });
  });
  it.skipIf(process.platform === "linux")("refuses host Darwin census explicitly", () => {
    expect(() => readLinuxProcessCensus()).toThrow("linux_quiescence_required");
  });
});

// Actual isolated Linux sentinel case is appended below. It is opt-in: a cached
// image ID is required, and the test never pulls/builds/authenticates or models.

const linuxSentinelHarness = String.raw`
import fs from 'node:fs';
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
import {readLinuxProcessCensus,reduceControlledQuiescence as reduce,codexQuiescenceHash as hash} from '/proof-tools/codex-controlled-quiescence.mjs';
const base='/workspace/owned-quiescence';fs.mkdirSync(base,{mode:0o700});fs.mkdirSync(base+'/empty-home',{mode:0o700});process.umask(0o077);
const env={PATH:'/usr/local/bin:/usr/bin:/bin',HOME:base+'/empty-home',LANG:'C.UTF-8'};
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const wait=async(read,ok)=>{const until=Date.now()+4000;while(true){const v=read();if(ok(v))return v;if(Date.now()>until)throw Error('owned-positive-condition-deadline');await delay(15)}};
const birth=pid=>{const raw=fs.readFileSync('/proc/'+pid+'/stat','utf8');return{platform:'linux',pid,startTicks:raw.slice(raw.lastIndexOf(')')+2).trim().split(/\s+/)[19],bootId:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()}};
const ref=p=>({pid:p.pid,birth:p.birth,cmdlineHash:p.cmdlineHash,commandHash:p.commandHash,executableHash:p.executableHash});
const nativeScript="const fs=require('fs');fs.writeFileSync(process.argv[1],JSON.stringify({pid:process.pid}),{mode:0o600});setInterval(()=>{},500);";
const native=spawn(process.execPath,['-e',nativeScript,base+'/native-ready'],{detached:true,stdio:'ignore',env});let sentinelBirth;
const proof={kind:'owned-real-linux-orphan-sentinel',syntheticNative:true,realCodexStarts:0,modelRequests:0,turnRequests:0,credentialsMounted:false,toolsQuiescent:false};
try{
 await wait(()=>fs.existsSync(base+'/native-ready'),Boolean);
 const initial=readLinuxProcessCensus(),n=initial.processes.find(p=>p.pid===native.pid),collector=initial.processes.find(p=>p.pid===process.pid),anchor=initial.processes.find(p=>p.pid===1);
 assert.equal(anchor.executableBasename,'sleep');assert.equal(anchor.commandHash,hash(['/usr/bin/sleep','infinity']));
 const control={processId:'synthetic-idle-native',pid:n.pid,birthTime:hash(n.birth),threadId:'synthetic-thread',model:'synthetic',modelProvider:'synthetic',cwd:base,executableHash:n.executableHash};
 const binding={nativeHash:hash(control),executionId:'synthetic-exec',requestHash:hash('request'),threadId:control.threadId,turnId:'synthetic-ended-turn',epoch:1,turnEndReceiptHash:hash('synthetic-end'),journalCursor:'100'};
 const collectorRef={...ref(collector),moduleHash:initial.collectorModuleHash,receiptHash:hash({kind:'synthetic-trusted-daemon-start',identity:ref(collector),moduleHash:initial.collectorModuleHash})};
 const request={version:1,isolation:{kind:'exclusive-linux-pid-namespace',bootId:initial.bootId,pidNamespace:initial.pidNamespace,receiptHash:hash({owned:true,anchor:ref(anchor)})},binding,
  runtime:{anchor:ref(anchor),native:{...ref(n),control},daemon:ref(collector),collector:collectorRef}};
 const state={nativeHash:binding.nativeHash,threadId:binding.threadId,turnId:binding.turnId,epoch:1,turnEndReceiptHash:binding.turnEndReceiptHash,journalCursor:'100',turnEnded:true,turnStatus:'interrupted',bridgeHealthy:true,activeToolItems:[],unknownNativeRequests:0,subsequentTurnStarted:false};
 const samples=async()=>{const first={census:readLinuxProcessCensus(),state};await delay(60);return[first,{census:readLinuxProcessCensus(),state}]};
 const quietBefore=reduce(request,...await samples());assert.equal(quietBefore.toolsQuiescent,true,JSON.stringify(quietBefore));proof.quietBefore=quietBefore;
 const sentinelScript="const fs=require('fs');const raw=fs.readFileSync('/proc/self/stat','utf8');const f=raw.slice(raw.lastIndexOf(')')+2).trim().split(/\\s+/);const b={platform:'linux',pid:process.pid,startTicks:f[19],bootId:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()};fs.writeFileSync(process.argv[1],JSON.stringify(b),{mode:0o600});let n=0;setInterval(()=>fs.appendFileSync(process.argv[2],String(++n)+'\\n',{mode:0o600}),15);";
 const launcherScript="const {spawn}=require('child_process');const c=spawn(process.execPath,['-e',process.argv[1],process.argv[2],process.argv[3]],{detached:true,stdio:'ignore',env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:process.argv[4],LANG:'C.UTF-8'}});c.unref();";
 const launcher=spawn(process.execPath,['-e',launcherScript,sentinelScript,base+'/sentinel-ready',base+'/sentinel-writes',base+'/empty-home'],{env,stdio:'ignore'});
 await new Promise((resolve,reject)=>{launcher.once('error',reject);launcher.once('close',code=>code===0?resolve():reject(Error('launcher-exit')))});
 sentinelBirth=await wait(()=>{try{return JSON.parse(fs.readFileSync(base+'/sentinel-ready','utf8'))}catch{return null}},Boolean);
 const positiveBytes=await wait(()=>{try{return fs.statSync(base+'/sentinel-writes').size}catch{return 0}},n=>n>0);
 assert.deepEqual(birth(sentinelBirth.pid),sentinelBirth);
 const blockedSamples=await samples(),actual=blockedSamples[0].census.processes.find(p=>p.pid===sentinelBirth.pid);
 assert.equal(actual.ppid,1);assert.equal(actual.pgrp,actual.pid);assert.equal(actual.session,actual.pid);assert.notEqual(actual.ppid,n.pid);
 const blocked=reduce(request,...blockedSamples);assert.equal(blocked.toolsQuiescent,false);assert.equal(blocked.code,'unowned_process');assert.ok(blocked.blockedProcesses.some(p=>p.pid===sentinelBirth.pid&&p.birth.startTicks===sentinelBirth.startTicks));
 proof.positive={sentinel:sentinelBirth,positiveWriteBytes:positiveBytes,actual};proof.blocked=blocked;
 assert.deepEqual(birth(sentinelBirth.pid),sentinelBirth);process.kill(sentinelBirth.pid,'SIGTERM');
 await wait(()=>{try{const raw=fs.readFileSync('/proc/'+sentinelBirth.pid+'/stat','utf8');return raw.slice(raw.lastIndexOf(')')+2).trim().split(/\s+/)[0]}catch(e){if(e.code==='ENOENT')return 'absent';throw e}},s=>['Z','X','absent'].includes(s));
 const quietAfter=reduce(request,...await samples());assert.equal(quietAfter.toolsQuiescent,true,JSON.stringify(quietAfter));
 const bytesAfter=fs.statSync(base+'/sentinel-writes').size;await delay(60);assert.equal(fs.statSync(base+'/sentinel-writes').size,bytesAfter);
 proof.exactBirthSignal={sentinel:sentinelBirth,signal:'SIGTERM',writeBytesAfter:bytesAfter};proof.quietAfter=quietAfter;proof.passed=true;
 assert.equal(fs.existsSync(base+'/empty-home/.codex/auth.json'),false);
}finally{
 if(sentinelBirth){try{if(JSON.stringify(birth(sentinelBirth.pid))===JSON.stringify(sentinelBirth))process.kill(sentinelBirth.pid,'SIGTERM')}catch(e){if(e.code!=='ENOENT'&&e.code!=='ESRCH')throw e}}
 native.kill('SIGTERM');if(native.exitCode===null&&native.signalCode===null)await new Promise(resolve=>native.once('close',resolve));
}
process.stdout.write(JSON.stringify(proof)+'\n');
`;

it.skipIf(!process.env.CODEX_QUIESCENCE_DOCKER_IMAGE)("actual isolated Linux: orphan setsid writes positively, blocks, then exact birth stop permits quiet", async () => {
  const image = process.env.CODEX_QUIESCENCE_DOCKER_IMAGE!;
  expect(image).toMatch(/^sha256:[a-f0-9]{64}$/);
  const nonce = randomBytes(6).toString("hex"), name = `ci-agent-quiet-${nonce}`;
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "quiet-sentinel-"));fs.chmodSync(directory,0o700);
  fs.writeFileSync(path.join(directory,"codex-controlled-quiescence.mjs"),fs.readFileSync(modulePath),{flag:"wx",mode:0o600});
  fs.writeFileSync(path.join(directory,"harness.mjs"),linuxSentinelHarness,{flag:"wx",mode:0o600});
  const run = promisify(execFile), commands: string[][] = [];
  const docker = async (args: string[]) => { commands.push(args);return run("docker",args,{timeout:25000,maxBuffer:2*1024*1024}); };
  const report: any = { image,nonce,name,hostArchitecture:os.arch(),emulatedAmd64:os.arch()!=="x64",network:"none",volumeCreated:false,networkCreated:false,commands };
  let container: string | undefined;
  try {
    expect(JSON.parse((await docker(["image","inspect",image])).stdout)[0].Id).toBe(image);
    container=(await docker(["run","-d","--pull","never","--platform","linux/amd64","--name",name,"--label",`ci-agent.proof-owner=${nonce}`,"--label","ci-agent.test=controlled-quiescence-sentinel","--network","none","--entrypoint","/usr/bin/sleep","--mount",`type=bind,source=${directory},target=/proof-tools,readonly`,"--tmpfs","/workspace:rw,nosuid,nodev,size=16m,mode=700",image,"infinity"])).stdout.trim();
    const owned=JSON.parse((await docker(["inspect",container])).stdout)[0];expect(owned.Id).toBe(container);expect(owned.Image).toBe(image);expect(owned.Config.Labels["ci-agent.proof-owner"]).toBe(nonce);
    report.containerBefore={Id:owned.Id,Image:owned.Image,Labels:owned.Config.Labels,Mounts:owned.Mounts,NetworkMode:owned.HostConfig.NetworkMode};
    const actual=JSON.parse((await docker(["exec",container,"node","/proof-tools/harness.mjs"])).stdout);report.actual=actual;expect(actual.passed).toBe(true);
    expect(actual.positive.positiveWriteBytes).toBeGreaterThan(0);expect(actual.blocked.toolsQuiescent).toBe(false);expect(actual.quietAfter.toolsQuiescent).toBe(true);
  }finally{
    if(container){const owned=JSON.parse((await docker(["inspect",container])).stdout)[0];expect(owned.Id).toBe(container);expect(owned.Config.Labels["ci-agent.proof-owner"]).toBe(nonce);expect(owned.Config.Labels["ci-agent.test"]).toBe("controlled-quiescence-sentinel");report.containerBeforeCleanup={Id:owned.Id,Image:owned.Image,Labels:owned.Config.Labels};await docker(["rm","-f",container]);
      try{await docker(["inspect",container]);throw Error("owned container still exists")}catch(error:any){expect(error.code).toBe(1);expect(error.stderr).toMatch(/No such|not found/i);expect(error.stderr).toContain(container);report.containerGone=true;}}
    report.commandCount=commands.length;
    fs.writeFileSync(path.join(directory,"os-sentinel-proof.json"),JSON.stringify(report,null,2)+"\n",{flag:"wx",mode:0o600});
    fs.writeFileSync(path.join(directory,"manifest.json"),JSON.stringify({helperHash:hash(fs.readFileSync(modulePath)),harnessHash:hash(linuxSentinelHarness),proofHash:hash(fs.readFileSync(path.join(directory,"os-sentinel-proof.json"))),containerGone:report.containerGone})+"\n",{flag:"wx",mode:0o600});
  }
},30000);
