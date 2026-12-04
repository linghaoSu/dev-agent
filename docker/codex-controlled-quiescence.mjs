// Private Linux census/reducer primitive. Inputs must come from the trusted
// executor/daemon receipts and its authenticated journal projection, never HTTP.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

const MAX_PROCESSES = 128, MAX_FDS = 512, MAX_THREADS = 4096;
// The pinned Codex 0.160 ELF is 289,101,384 bytes. Hash with the fixed 1 MiB
// streaming buffer below, while keeping finite per-file and census budgets.
const MAX_EXE_BYTES = 512 * 1024 * 1024, MAX_EXE_TOTAL = 1024 * 1024 * 1024;
const MAX_METADATA = 1024 * 1024;
const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
export const codexQuiescenceHash = value => crypto.createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : canonical(value)).digest("hex");
const fail = (code, details) => { throw Object.assign(new Error(code), { code, ...details }); };
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const text = value => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 256;
const ownModuleHash = () => codexQuiescenceHash(fs.readFileSync(new URL(import.meta.url)));
const nodeAnchorHash = codexQuiescenceHash(["/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"]);

function parseStat(raw) {
  const end = raw.lastIndexOf(")"), fields = raw.slice(end + 2).trim().split(/\s+/);
  if (end < 0 || fields.length < 22 || !/^[0-9]+$/.test(fields[19])) fail("invalid_proc_stat");
  return { state: fields[0], ppid: Number(fields[1]), pgrp: Number(fields[2]), session: Number(fields[3]), numThreads: Number(fields[17]), startTicks: fields[19] };
}
const PROC_STATES = ["R", "S", "D", "T", "t", "I", "Z", "X"];
/** Scheduling R/S is not process identity. Every other transition remains
 * conservative, especially live/stopped boundaries and unrecognized states. */
export function assertStableProcIdentity(pid, before, after, tids, afterTids) {
  const changedFields = ["startTicks", "ppid", "pgrp", "session", "numThreads"].filter(field => before[field] !== after[field]);
  if (!PROC_STATES.includes(before.state) || !PROC_STATES.includes(after.state)
    || (before.state !== after.state && !(["R", "S"].includes(before.state) && ["R", "S"].includes(after.state)))) changedFields.push("state");
  if (canonical(tids) !== canonical(afterTids)) changedFields.push("tids");
  if (changedFields.length) fail("proc_identity_changed", { pid, changedFields });
}
function boundedRead(filename, bytes) {
  const fd = fs.openSync(filename, "r");
  try {
    const buffer = Buffer.alloc(bytes + 1), count = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (count > bytes) fail("proc_metadata_limit");
    return buffer.subarray(0, count);
  } finally { fs.closeSync(fd); }
}
// Bind every original UTF-8/NUL argv entry exactly. Executable paths, prefixes
// and extra parameters cannot be normalized by basename or dropped.
function commandHash(raw) {
  if (!raw.length || raw.at(-1) !== 0) fail("invalid_proc_cmdline");
  const args = new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, -1)).split("\0");
  return codexQuiescenceHash(args);
}

/** Reads every process in the current PID namespace; disappearance/read failure
 * fails the whole sample. It cannot silently become an empty process list. */
export function readLinuxProcessCensus(executableHashes = new Map()) {
  if (process.platform !== "linux") fail("linux_quiescence_required");
  const startedAtNs = process.hrtime.bigint().toString();
  const bootId = boundedRead("/proc/sys/kernel/random/boot_id", 128).toString().trim();
  const pidNamespace = fs.readlinkSync("/proc/self/ns/pid");
  const pids = fs.readdirSync("/proc").filter(name => /^[1-9][0-9]*$/.test(name)).map(Number).sort((a, b) => a - b);
  if (!pids.length || pids.length > MAX_PROCESSES) fail("proc_process_limit");
  const cache = executableHashes; let executableBytes = 0;
  const processes = pids.map(pid => {
    const base = `/proc/${pid}`, before = parseStat(boundedRead(`${base}/stat`, 4096).toString());
    const cmdline = boundedRead(`${base}/cmdline`, 4096);
    const fds = fs.readdirSync(`${base}/fd`).sort();
    // gVisor removes a zombie's task directory (Linux keeps its one exited
    // thread). Only a process whose stat already says Z/X may list no threads.
    const listTids = () => {
      try { return fs.readdirSync(`${base}/task`).filter(name => /^[1-9][0-9]*$/.test(name)).sort(); }
      catch (error) { if (error.code !== "ENOENT" || !["Z", "X"].includes(before.state)) throw error; return []; }
    };
    const tids = listTids();
    if (fds.length > MAX_FDS || tids.length > MAX_THREADS) fail("proc_metadata_limit");
    let executableHash = null, executableBasename = null, executableError = null, executableKey;
    try {
      executableBasename = path.basename(fs.readlinkSync(`${base}/exe`));
      const fd = fs.openSync(`${base}/exe`, "r");
      try {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile() || stat.size > BigInt(MAX_EXE_BYTES)) fail("proc_executable_limit");
        const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`; executableKey = key;
        if (!cache.has(key)) {
          executableBytes += Number(stat.size); if (executableBytes > MAX_EXE_TOTAL) fail("proc_executable_limit");
          const hash = crypto.createHash("sha256"), buffer = Buffer.alloc(1024 * 1024); let count;
          while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count));
          const after = fs.fstatSync(fd, { bigint: true });
          if (`${after.dev}:${after.ino}:${after.size}:${after.mtimeNs}:${after.ctimeNs}` !== key) fail("proc_executable_changed");
          cache.set(key, hash.digest("hex"));
        }
        executableHash = cache.get(key);
      } finally { fs.closeSync(fd); }
    } catch (error) {
      // A stopped process has no executable: Linux reports ENOENT, gVisor EACCES.
      if (!["ENOENT", "EACCES"].includes(error.code) || !["Z", "X"].includes(before.state)) throw error;
      executableError = error.code;
    }
    if (codexQuiescenceHash(boundedRead(`${base}/cmdline`, 4096)) !== codexQuiescenceHash(cmdline)) fail("proc_command_changed");
    if (executableKey) {
      const currentFd = fs.openSync(`${base}/exe`, "r");
      try {
        const current = fs.fstatSync(currentFd, { bigint: true });
        if (`${current.dev}:${current.ino}:${current.size}:${current.mtimeNs}:${current.ctimeNs}` !== executableKey) fail("proc_executable_changed");
      } finally { fs.closeSync(currentFd); }
    }
    const after = parseStat(boundedRead(`${base}/stat`, 4096).toString());
    const afterTids = listTids();
    if (afterTids.length > MAX_THREADS) fail("proc_metadata_limit");
    assertStableProcIdentity(pid, before, after, tids, afterTids);
    const stopped = ["Z", "X"].includes(before.state);
    // With no task directory, the stable Z/X stat read before and after is the proof.
    if (stopped && (tids.length ? tids.length !== 1 || tids[0] !== String(pid) || !["Z", "X"].includes(parseStat(boundedRead(`${base}/task/${pid}/stat`, 4096).toString()).state)
      : before.numThreads !== 1)) fail("stopped_threads_unproven");
    return { pid, ...before, birth: { platform: "linux", pid, startTicks: before.startTicks, bootId }, executableHash, executableBasename, executableError,
      cmdlineHash: codexQuiescenceHash(cmdline), commandHash: cmdline.length ? commandHash(cmdline) : null, tidsHash: codexQuiescenceHash(tids), fdCount: fds.length, stoppedThreadsVerified: stopped };
  });
  if (fs.readlinkSync("/proc/self/ns/pid") !== pidNamespace || boundedRead("/proc/sys/kernel/random/boot_id", 128).toString().trim() !== bootId) fail("proc_namespace_changed");
  const collector = processes.find(value => value.pid === process.pid);
  if (!collector) fail("collector_missing");
  const result = { platform: "linux", startedAtNs, finishedAtNs: process.hrtime.bigint().toString(), bootId, pidNamespace, collectorPid: process.pid, collectorModuleHash: ownModuleHash(), processes };
  if (Buffer.byteLength(canonical(result)) > MAX_METADATA) fail("proc_metadata_limit");
  return result;
}

const same = (a, b) => canonical(a) === canonical(b);
function validBirth(value) { return value?.platform === "linux" && integer(value.pid) && value.pid > 0 && /^[1-9][0-9]*$/.test(value.startTicks) && text(value.bootId); }
function validReference(value) {
  return validBirth(value?.birth) && value.pid === value.birth.pid && digest(value.commandHash) && digest(value.cmdlineHash) && digest(value.executableHash);
}
function matches(actual, expected) {
  return actual && actual.pid === expected.pid && same(actual.birth, expected.birth) && actual.commandHash === expected.commandHash
    && actual.cmdlineHash === expected.cmdlineHash && actual.executableHash === expected.executableHash;
}
function validateRequest(request) {
  if (request?.version !== 1 || request.isolation?.kind !== "exclusive-linux-pid-namespace" || !/^pid:\[[0-9]+\]$/.test(request.isolation.pidNamespace)
    || !text(request.isolation.bootId) || !digest(request.isolation.receiptHash)) fail("exclusive_linux_sandbox_required");
  if (Buffer.byteLength(canonical(request)) > 64 * 1024) fail("quiescence_input_limit");
  const { binding, runtime } = request;
  if (!binding || !digest(binding.nativeHash) || !text(binding.executionId) || !digest(binding.requestHash) || !text(binding.threadId)
    || !text(binding.turnId) || !integer(binding.epoch) || !digest(binding.turnEndReceiptHash) || !/^(0|[1-9][0-9]{0,8})$/.test(binding.journalCursor)) fail("invalid_quiescence_binding");
  if (!runtime || !validReference(runtime.native) || !validReference(runtime.daemon) || !validReference(runtime.collector)
    || !digest(runtime.collector.receiptHash) || runtime.collector.moduleHash !== ownModuleHash()) fail("invalid_frozen_runtime");
  const control = runtime.native.control;
  if (!control || Object.keys(control).some(key => !["processId", "pid", "birthTime", "threadId", "model", "modelProvider", "cwd", "executableHash"].includes(key))
    || !text(control.processId) || control.pid !== runtime.native.pid || control.birthTime !== codexQuiescenceHash(runtime.native.birth) || control.threadId !== binding.threadId
    || !text(control.model) || !text(control.modelProvider) || typeof control.cwd !== "string" || !path.isAbsolute(control.cwd)
    || control.executableHash !== runtime.native.executableHash || codexQuiescenceHash(control) !== binding.nativeHash) fail("native_control_binding_changed");
  if (runtime.guest && (!validReference(runtime.guest) || runtime.guest.pid !== 1)) fail("invalid_guest_identity");
  if (runtime.anchor && (!validReference(runtime.anchor)
    || !([codexQuiescenceHash(["sleep", "infinity"]), codexQuiescenceHash(["/usr/bin/sleep", "infinity"])].includes(runtime.anchor.commandHash)
      || runtime.guest && runtime.anchor.commandHash === nodeAnchorHash && runtime.anchor.executableHash === runtime.daemon.executableHash))) fail("invalid_anchor_identity");
  if (runtime.executionWrapper) {
    const wrapper = runtime.executionWrapper, execution = wrapper.execution;
    if (!validReference(wrapper) || !digest(wrapper.launchReceiptHash) || !execution || execution.requestHash !== binding.requestHash
      || typeof execution.directory !== "string" || !path.isAbsolute(execution.directory) || path.normalize(execution.directory) !== execution.directory
      || path.basename(execution.directory) !== binding.executionId
      || typeof execution.requestPath !== "string" || !execution.requestPath.startsWith(`${execution.directory}/inputs/`)
      || !/^[-a-zA-Z0-9]+\/request\.json$/.test(execution.requestPath.slice(`${execution.directory}/inputs/`.length))
      || wrapper.commandHash !== codexQuiescenceHash(["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash])) fail("invalid_execution_wrapper_identity");
  }
  if ((!runtime.guest && runtime.anchor?.pid !== 1) || (runtime.guest && runtime.anchor?.pid === 1)) fail("pid1_identity_required");
  if (runtime.codeModeHost && !validReference(runtime.codeModeHost)) fail("invalid_code_mode_host_identity");
  if (Object.keys(runtime).some(key => !["native", "daemon", "collector", "guest", "anchor", "executionWrapper", "codeModeHost"].includes(key))) fail("unexpected_runtime_role");
  const rolePids = [runtime.native.pid, runtime.daemon.pid, ...(runtime.guest ? [runtime.guest.pid] : []), ...(runtime.anchor ? [runtime.anchor.pid] : []),
    ...(runtime.executionWrapper ? [runtime.executionWrapper.pid] : []), ...(runtime.codeModeHost ? [runtime.codeModeHost.pid] : [])];
  if (rolePids.includes(runtime.collector.pid) && runtime.collector.pid !== runtime.daemon.pid) fail("collector_role_collision");
  if (new Set(rolePids).size !== rolePids.length) fail("runtime_role_collision");
  for (const reference of Object.values(runtime)) if (reference.birth.bootId !== request.isolation.bootId) fail("runtime_boot_changed");
}
function validateProjection(binding, state) {
  if (Buffer.byteLength(canonical(state)) > 64 * 1024) fail("quiescence_input_limit");
  if (!state || state.nativeHash !== binding.nativeHash || state.threadId !== binding.threadId || state.turnId !== binding.turnId || state.epoch !== binding.epoch
    || state.turnEndReceiptHash !== binding.turnEndReceiptHash || state.journalCursor !== binding.journalCursor || state.turnEnded !== true
    || !["completed", "interrupted", "failed"].includes(state.turnStatus) || state.bridgeHealthy !== true) fail("turn_end_binding_changed");
  if (!Array.isArray(state.activeToolItems) || state.activeToolItems.length || state.unknownNativeRequests !== 0 || state.subsequentTurnStarted !== false) fail("active_tool_or_unknown_request");
}
function stableProcess(value) {
  const { pid, birth, ppid, pgrp, session, numThreads, executableHash, cmdlineHash, commandHash, tidsHash, fdCount } = value;
  return { pid, birth, ppid, pgrp, session, numThreads, executableHash, cmdlineHash, commandHash, tidsHash, fdCount,
    state: ["R", "S"].includes(value.state) ? "R/S" : value.state };
}

/** Two independently collected samples, each paired with the trusted daemon's
 * journal projection. No general baseline allowlist and no process-tree bypass.
 * A receipt is an observation at this cursor; the coordinator must fence new
 * turn dispatch until its durable transition consumes the receipt. */
export function reduceControlledQuiescence(request, first, second) {
  const blockedProcesses = [], evidence = { version: 1, isolation: request?.isolation, binding: request?.binding, samples: [] };
  try {
    validateRequest(request);
    const accepted = new Map(); const stopped = new Map();
    const a = first?.census, b = second?.census;
    if (!/^[0-9]{1,22}$/.test(a?.startedAtNs) || !/^[0-9]{1,22}$/.test(a?.finishedAtNs) || !/^[0-9]{1,22}$/.test(b?.startedAtNs) || !/^[0-9]{1,22}$/.test(b?.finishedAtNs)
      || BigInt(a.finishedAtNs) < BigInt(a.startedAtNs) || BigInt(b.finishedAtNs) < BigInt(b.startedAtNs)
      || BigInt(b.startedAtNs) - BigInt(a.finishedAtNs) < 50_000_000n || BigInt(b.finishedAtNs) - BigInt(a.startedAtNs) > 5_000_000_000n) fail("independent_census_samples_required");
    for (const [sampleIndex, sample] of [first, second].entries()) {
      const { census, state } = sample ?? {};
      if (!census || census.platform !== "linux" || census.bootId !== request.isolation.bootId || census.pidNamespace !== request.isolation.pidNamespace
        || !Array.isArray(census.processes) || !census.processes.length || census.processes.length > MAX_PROCESSES || Buffer.byteLength(canonical(census)) > MAX_METADATA) fail("invalid_census");
      validateProjection(request.binding, state);
      if (census.collectorPid !== request.runtime.collector.pid || census.collectorModuleHash !== request.runtime.collector.moduleHash) fail("collector_identity_changed");
      if (new Set(census.processes.map(value => value.pid)).size !== census.processes.length) fail("duplicate_proc_identity");
      const roles = new Map(Object.entries(request.runtime).map(([role, reference]) => [reference.pid, { role, reference }]));
      // An imported collector may be the daemon itself; both references must match.
      if (request.runtime.collector.pid === request.runtime.daemon.pid && !matches(request.runtime.collector, request.runtime.daemon)) fail("collector_daemon_mismatch");
      for (const [role, reference] of Object.entries(request.runtime)) {
        const actual = census.processes.find(value => value.pid === reference.pid);
        if (!matches(actual, reference) || ["Z", "X"].includes(actual.state)) fail(`${role}_identity_changed`);
        if (role === "guest" && actual.executableBasename !== "ax-task-runner") fail("guest_executable_changed");
        if (role === "anchor" && (actual.executableBasename !== (reference.commandHash === nodeAnchorHash ? "node" : "sleep")
          || (request.runtime.guest && actual.ppid !== 1))) fail("anchor_executable_changed");
        if (role === "executionWrapper" && actual.executableBasename !== "node") fail("execution_wrapper_executable_changed");
        // Codex's resident tool host: only the live native's own child.
        if (role === "codeModeHost" && (actual.executableBasename !== "codex-code-mode-host" || actual.ppid !== request.runtime.native.pid)) fail("code_mode_host_identity_changed");
      }
      const rows = [];
      for (const actual of census.processes) {
        if (!validBirth(actual.birth) || actual.pid !== actual.birth.pid || actual.birth.bootId !== census.bootId || !integer(actual.fdCount)
          || !integer(actual.numThreads) || actual.numThreads < 1 || !digest(actual.tidsHash) || !PROC_STATES.includes(actual.state)) fail("invalid_proc_identity");
        const role = roles.get(actual.pid)?.role;
        if (role) {
          const stable = stableProcess(actual);
          // Collector file handles are an implementation detail of sampling itself.
          if (role === "collector") delete stable.fdCount;
          if (sampleIndex && !same(accepted.get(actual.pid), stable)) fail("authorized_process_changed");
          accepted.set(actual.pid, stable); rows.push({ role, ...stable }); continue;
        }
        const trulyStopped = ["Z", "X"].includes(actual.state) && actual.numThreads === 1 && actual.stoppedThreadsVerified === true
          && actual.fdCount === 0 && actual.executableHash === null && ["ENOENT", "EACCES"].includes(actual.executableError) && actual.commandHash === null
          && actual.cmdlineHash === codexQuiescenceHash(Buffer.alloc(0));
        if (!trulyStopped) { blockedProcesses.push({ sample: sampleIndex, pid: actual.pid, birth: actual.birth, state: actual.state, reason: "unowned_process" }); continue; }
        const stoppedIdentity = { ...stableProcess(actual), state: actual.state };
        if (sampleIndex && !same(stopped.get(actual.pid), stoppedIdentity)) fail("stopped_process_changed");
        stopped.set(actual.pid, stoppedIdentity); rows.push({ role: "kernel-stopped", ...stoppedIdentity });
      }
      evidence.samples.push({ censusHash: codexQuiescenceHash(census), stateHash: codexQuiescenceHash(state), processes: rows.sort((a, b) => a.pid - b.pid) });
    }
    if (blockedProcesses.length) fail("unowned_process");
    if (!same(evidence.samples[0].processes.map(value => [value.pid, value.birth]), evidence.samples[1].processes.map(value => [value.pid, value.birth]))) fail("process_inventory_changed");
    const evidenceHash = codexQuiescenceHash(evidence), { nativeHash, executionId, requestHash, turnId, epoch, turnEndReceiptHash, journalCursor } = request.binding;
    return { toolsQuiescent: true, evidence, evidenceHash, receipt: { kind: "codex_bridge_tools_quiescent", nativeHash, executionId, requestHash, turnId, epoch, turnEndReceiptHash, journalCursor, evidenceHash } };
  } catch (error) {
    return { toolsQuiescent: false, code: typeof error.code === "string" ? error.code : "invalid_quiescence_input", blockedProcesses, evidence, evidenceHash: codexQuiescenceHash(evidence) };
  }
}

/** Fixed short helper. Both samples share this actual collector birth. The
 * caller accepts output only with an exact invocation and actual EXIT0; it must
 * still authenticate the isolation and daemon journal before reducing it. */
export async function collectLinuxProcessCensusPair() {
  // Hashing the native executables takes seconds under gVisor. The second
  // sample reuses a digest only for the identical dev/ino/size/mtime/ctime key,
  // and every sample still re-checks each executable's identity after reading.
  const executableHashes = new Map();
  const first = readLinuxProcessCensus(executableHashes);
  await new Promise(resolve => setTimeout(resolve, 100));
  const second = readLinuxProcessCensus(executableHashes);
  if (BigInt(second.finishedAtNs) - BigInt(first.startedAtNs) > 5_000_000_000n) fail("census_pair_deadline");
  const collector = first.processes.find(value => value.pid === process.pid);
  const result = { version: 1, kind: "census-pair", moduleHash: ownModuleHash(), collector, samples: [first, second] };
  if (Buffer.byteLength(canonical(result)) > 3 * MAX_METADATA) fail("proc_metadata_limit");
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== "census-pair") fail("invalid_arguments");
    process.stdout.write(JSON.stringify(await collectLinuxProcessCensusPair()) + "\n");
  } catch (error) {
    // Keep the existing stderr code envelope for fixed transports. Additional
    // diagnostics are bounded metadata on stdout, never raw proc/cmd/env data.
    if (error.code === "proc_identity_changed" && integer(error.pid) && error.pid > 0 && Array.isArray(error.changedFields)
      && error.changedFields.length > 0 && error.changedFields.length <= 7
      && error.changedFields.every(field => ["startTicks", "ppid", "pgrp", "session", "numThreads", "state", "tids"].includes(field))) {
      process.stdout.write(JSON.stringify({ version: 1, kind: "census-error", code: error.code, pid: error.pid, changedFields: error.changedFields }) + "\n");
    }
    process.stderr.write(JSON.stringify({ version: 1, kind: "error", code: typeof error.code === "string" ? error.code : "census_failed" }) + "\n");
    process.exitCode = 1;
  }
}
