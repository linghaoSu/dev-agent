import { createHash } from "node:crypto";
import type { AxExecutionIdentity } from "@ci-agent/shared";
import type { AxHistoryArchiveBinding, AxSessionNativeObservation } from "../../../ax-session-types.ts";

export type { AxSessionNativeObservation } from "../../../ax-session-types.ts";

export interface AxSessionRecoveryCommandInput {
  taskId: string;
  sessionId: string;
  gitlabUserId: number;
  execution: AxExecutionIdentity;
  savedNativeProcessId: string;
  /** Missing is a positive gRPC NOT_FOUND observation, never an exit receipt. */
  nativeObservation: AxSessionNativeObservation;
  archive: Omit<AxHistoryArchiveBinding, "execution">;
}

/** A maintenance launch, never a replacement agent launch. The caller must
 * persist its one-shot intent under the CLOSED Session claim before the RPC. */
export function buildAxSessionRecoveryCommand(input: AxSessionRecoveryCommandInput): { command: string[]; cwd: string } {
  const identityHash = createHash("sha256").update(JSON.stringify([input.sessionId, input.gitlabUserId])).digest("hex");
  const executionId = `session-agent-${identityHash}`;
  const directory = `/workspace/.ci-agent/executions/${executionId}`;
  const ref = input.execution?.task;
  const native = input.nativeObservation;
  const nativeCommandHash = createHash("sha256").update(JSON.stringify(["node", "/opt/ci-agent/ax-execute.mjs",
    input.execution?.requestPath, directory, input.execution?.requestHash])).digest("hex");
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.sessionId) ||
      !Number.isSafeInteger(input.gitlabUserId) || input.gitlabUserId <= 0 || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.taskId) ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(input.savedNativeProcessId) ||
      !native || !["missing", "exited"].includes(native.state) ||
      (native.state === "exited" && (!Number.isSafeInteger(native.osPid) || native.osPid <= 1 ||
        !Number.isInteger(native.exitCode) || native.exitCode < 0 || native.exitCode > 255 || native.commandHash !== nativeCommandHash)) ||
      input.execution?.executionId !== executionId || input.execution.directory !== directory ||
      !/^[a-f0-9]{64}$/.test(input.execution.requestHash) ||
      !input.execution.requestPath.startsWith(`${directory}/inputs/`) ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/request\.json$/i.test(input.execution.requestPath.slice(`${directory}/inputs/`.length)) ||
      ref?.name !== `ci-agent-session-${identityHash.slice(0, 32)}` ||
      !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(ref?.atespace ?? "") || ref.atespace.length > 63 ||
      input.archive?.version !== 1 || input.archive.taskId !== input.taskId || input.archive.sourceSessionId !== input.sessionId ||
      input.archive.gitlabUserId !== input.gitlabUserId || !Number.isSafeInteger(input.archive.projectId) || input.archive.projectId <= 0 ||
      [input.archive.mergeRequestIid, input.archive.issueIid, input.archive.generation].some(value => value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) ||
      !/^\/workspace\/\.ci-agent-runtime\/repositories\/[A-Za-z0-9_.-]+$/.test(input.archive.workspace) ||
      [".", ".."].includes(input.archive.workspace.split("/").at(-1)!) ||
      !/^[a-f0-9]{40}$/.test(input.archive.headSha ?? "") || input.archive.workspaceHeadSha !== input.archive.headSha ||
      !input.archive.credentialId || !["default", "copilot", "custom"].includes(input.archive.provider)) {
    throw new Error("Invalid AX Session recovery binding");
  }
  const archive = Object.fromEntries((["version", "taskId", "projectId", "mergeRequestIid", "issueIid", "headSha", "generation",
    "workspace", "workspaceHeadSha", "sourceSessionId", "gitlabUserId", "credentialId", "provider"] as const)
    .filter(key => input.archive[key] !== undefined).map(key => [key, input.archive[key]]));
  const binding = { taskId: input.taskId, sessionId: input.sessionId, gitlabUserId: input.gitlabUserId,
    execution: { executionId, directory, requestPath: input.execution.requestPath, requestHash: input.execution.requestHash, task: { name: ref.name, atespace: ref.atespace } },
    savedNativeProcessId: input.savedNativeProcessId, nativeObservation: native.state === "missing" ? { state: "missing" }
      : { state: "exited", osPid: native.osPid, exitCode: native.exitCode, commandHash: native.commandHash }, archive };
  return { command: ["node", "-e", AX_SESSION_RECOVERY_SCRIPT, JSON.stringify(binding)], cwd: "/workspace" };
}

// Fixed source travels in argv; sealed request bytes and history never do.
// Tests exercise this exact source with filesystem/proc observations supplied
// at the import boundary, rather than a production validation bypass.
const AX_SESSION_RECOVERY_SCRIPT = String.raw`
let recoveryStage = "module-loading";
(async () => {
  const fs = await import("node:fs/promises");
  const { constants } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const { snapshotAxSessionHistory } = await import("/opt/ci-agent/ax-session-history.mjs");
  const fail = () => { throw new Error("unconfirmed"); };
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const expected = JSON.parse(process.argv[1]);
  if (process.platform !== "linux") fail();
  const execution = expected.execution;
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
  async function plainDirectory(filename) {
    const info = await fs.lstat(filename);
    if (!info.isDirectory() || info.isSymbolicLink() || await fs.realpath(filename) !== filename) fail();
  }
  async function boundedFile(filename, limit) {
    if (await fs.realpath(filename) !== filename) fail();
    const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size > limit || before.size < 1) fail();
      const bytes = Buffer.alloc(before.size + 1);
      let size = 0;
      while (size < bytes.length) {
        const next = await handle.read(bytes, size, bytes.length - size, null);
        if (!next.bytesRead) break;
        size += next.bytesRead;
      }
      const after = await handle.stat();
      const current = await fs.lstat(filename);
      if (size !== before.size || after.size !== before.size || before.mtimeMs !== after.mtimeMs ||
          before.ctimeMs !== after.ctimeMs || before.ino !== current.ino || before.dev !== current.dev ||
          !current.isFile() || current.isSymbolicLink() || current.nlink !== 1 || await fs.realpath(filename) !== filename) fail();
      return bytes.subarray(0, size);
    } finally { await handle.close(); }
  }
  async function absent(filename) {
    try { await fs.lstat(filename); } catch (error) { if (error.code === "ENOENT") return; throw error; }
    fail();
  }
  async function readRequest() {
    const raw = await boundedFile(execution.requestPath, 32 * 1024 * 1024);
    if (hash(raw) !== execution.requestHash) fail();
    const request = JSON.parse(raw.toString("utf8"));
    const env = request.env;
    if (request.version !== 1 || request.executionId !== execution.executionId || request.stdinMode !== "interactive" ||
        request.stdinFile !== undefined || request.cwd !== expected.archive.workspace || !Array.isArray(request.command) ||
        !request.command.length || request.command.some(arg => typeof arg !== "string" || arg.includes("\0")) ||
        !env || typeof env !== "object" || Array.isArray(env) || Object.values(env).some(value => typeof value !== "string") ||
        env.CI_AGENT_RUNNER_AGENT !== "codex" || env.HOME !== execution.directory + "/private" ||
        (env.CODEX_HOME !== undefined && env.CODEX_HOME !== env.HOME + "/.codex") || !Array.isArray(request.files) ||
        request.files.some(file => !file || typeof file.path !== "string" || !file.path || file.path.includes("\\") || file.path.includes("\0") ||
          file.path.startsWith("/") || file.path.split("/").some(part => !part || part === "." || part === "..") ||
          typeof file.content !== "string" || Buffer.from(file.content, "base64").toString("base64") !== file.content)) fail();
    const metadata = JSON.parse(env.CI_AGENT_AX_SESSION_METADATA);
    if (metadata.agent !== "codex" || metadata.sessionId !== expected.sessionId || metadata.gitlabUserId !== expected.gitlabUserId ||
        !["apiKey", "oauth", "unknown"].includes(metadata.nativeMethod) ||
        (metadata.actualProvider || "default") !== expected.archive.provider ||
        metadata.injection?.credentialId !== expected.archive.credentialId || !same(metadata.archive, expected.archive) ||
        !metadata.history || !["fresh", "resumed"].includes(metadata.history.status) ||
        (metadata.history.status === "resumed" && !/^[A-Za-z0-9_-]{1,128}$/.test(metadata.history.sessionId))) fail();
    return request;
  }
  function statRecord(raw, expectedPid) {
    const close = raw.lastIndexOf(")");
    const pid = Number(raw.slice(0, raw.indexOf(" ")));
    const fields = raw.slice(close + 2).trim().split(/\s+/);
    const [state, ppid, group, session] = fields;
    if (close < 0 || pid !== expectedPid || !/^[RSDZTtXxIW]$/.test(state) ||
        ![ppid, group, session, fields[17], fields[19]].every(value => /^\d+$/.test(value)) ||
        !Number.isSafeInteger(Number(fields[17])) || Number(fields[17]) < 1 || Number(fields[17]) > 4096 ||
        ![pid, Number(ppid), Number(group), Number(session)].every(value => Number.isSafeInteger(value) && value >= 0)) fail();
    return { pid, state, ppid: Number(ppid), group: Number(group), session: Number(session), numThreads: Number(fields[17]), startTicks: fields[19] };
  }
  async function readStat(filename, pid) {
    const raw = await fs.readFile(filename, "utf8");
    if (raw.length > 16 * 1024) fail();
    return statRecord(raw, pid);
  }
  async function stoppedHandlesAbsent(pid, state) {
    let descriptors;
    try { descriptors = await fs.readdir("/proc/" + pid + "/fd"); }
    catch (error) { if (error?.code !== "ENOENT") throw error; descriptors = []; }
    if (descriptors.length) fail();
    try { await fs.readlink("/proc/" + pid + "/exe"); fail(); }
    catch (error) {
      // gVisor's zombie exe Getlink returns EACCES. This is accepted only
      // inside the repeated stable single-dead-leader proof below; an access
      // error alone cannot establish that a process stopped writing.
      if (error?.code !== "ENOENT" && !(state === "Z" && error?.code === "EACCES")) throw error;
    }
    const cmdline = await fs.readFile("/proc/" + pid + "/cmdline");
    if (cmdline.length) fail();
  }
  async function processRecord(pid) {
    const statPath = "/proc/" + pid + "/stat";
    const first = await readStat(statPath, pid);
    if (["Z", "X", "x"].includes(first.state)) {
      // A dead thread-group leader can still have live threads. Only an
      // observed, stable single dead leader is safe to ignore as a writer.
      const taskPath = "/proc/" + pid + "/task";
      if (first.numThreads !== 1) fail();
      await stoppedHandlesAbsent(pid, first.state);
      let threads;
      try {
        threads = await fs.readdir(taskPath);
      } catch (error) {
        // gVisor can retain a single zombie's stat after removing its task
        // directory. Require repeated ENOENT and the same complete leader
        // record; other dead states and observation errors remain unsafe.
        if (first.state !== "Z" || error?.code !== "ENOENT") throw error;
        if (!same(first, await readStat(statPath, pid))) fail();
        let missingAgain = false;
        try { await fs.readdir(taskPath); }
        catch (error) { if (error?.code !== "ENOENT") throw error; missingAgain = true; }
        if (!missingAgain || !same(first, await readStat(statPath, pid))) fail();
        await stoppedHandlesAbsent(pid, first.state);
        if (!same(first, await readStat(statPath, pid))) fail();
        return { ...first, dead: true, stoppedHandlesAbsent: true, taskDirectoryAbsent: true };
      }
      if (!same(threads, [String(pid)]) ||
          !same(first, await readStat(taskPath + "/" + pid + "/stat", pid)) ||
          !same(first, await readStat(statPath, pid)) || !same(await fs.readdir(taskPath), [String(pid)])) fail();
      await stoppedHandlesAbsent(pid, first.state);
      if (!same(first, await readStat(statPath, pid))) fail();
      return { ...first, dead: true, stoppedHandlesAbsent: true };
    }
    const exe = await fs.readlink("/proc/" + pid + "/exe");
    const cwd = await fs.readlink("/proc/" + pid + "/cwd");
    const bytes = await fs.readFile("/proc/" + pid + "/cmdline");
    if (!bytes.length || bytes.length > 128 * 1024 || bytes.at(-1) !== 0) fail();
    const args = bytes.toString("utf8").slice(0, -1).split("\0");
    const after = await readStat(statPath, pid);
    if (["Z", "X", "x"].includes(after.state) || !same({ ...first, state: undefined }, { ...after, state: undefined })) fail();
    return { ...after, exe, cwd, args, dead: false };
  }
  async function quiescence() {
    const scanStage = recoveryStage;
    recoveryStage = scanStage + ":listing";
    const listing = await fs.readdir("/proc");
    const pids = listing.filter(name => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b);
    if (pids.length > 4096 || new Set(pids).size !== pids.length || !pids.includes(process.pid) || !pids.includes(1)) fail();
    recoveryStage = scanStage + ":records";
    const records = await Promise.all(pids.map(processRecord));
    const current = records.find(row => row.pid === process.pid);
    const init = records.find(row => row.pid === 1);
    recoveryStage = scanStage + ":native-pid";
    if (expected.nativeObservation.state === "exited" && records.some(row => row.pid === expected.nativeObservation.osPid && !row.dead)) fail();
    recoveryStage = scanStage + ":init";
    if (init.dead || init.ppid !== 0 || init.exe !== "/usr/local/bin/ax-task-runner" || !["/", "/workspace"].includes(init.cwd) ||
        !same(init.args, ["/usr/local/bin/ax-task-runner"])) fail();
    recoveryStage = scanStage + ":maintenance";
    if (current.dead || current.ppid !== 1 || process.ppid !== 1 || current.group !== current.pid || current.session !== init.session ||
        current.cwd !== "/workspace" ||
        current.exe !== await fs.realpath(process.execPath) || current.args[0] !== "node" ||
        !same(current.args.slice(1), [...process.execArgv, ...process.argv.slice(1)])) fail();
    // Pinned ax-task-runner launches the Task's fixed sleep command in a new
    // process group. No arbitrary ancestor, shell or other PGID is allowed.
    const systems = [{ pid: 1, kind: "ax-task-runner", startTicks: init.startTicks }];
    let sleepers = 0;
    recoveryStage = scanStage + ":systems";
    for (const row of records) {
      if (row.pid === process.pid || row.pid === 1 || row.dead) continue;
      if (++sleepers > 1 || row.ppid !== 1 || row.group !== row.pid || row.session !== init.session || row.cwd !== "/workspace" ||
          !["/usr/bin/sleep", "/bin/sleep"].includes(row.exe) || !same(row.args, ["sleep", "infinity"])) fail();
      const [actual, known] = await Promise.all([fs.stat(row.exe), fs.stat("/usr/bin/sleep")]);
      if (!actual.isFile() || !known.isFile() || actual.ino !== known.ino || actual.dev !== known.dev) fail();
      systems.push({ pid: row.pid, kind: "sleep-infinity", startTicks: row.startTicks });
    }
    recoveryStage = scanStage + ":stable-listing";
    if ((await fs.readdir("/proc")).filter(name => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b).join(",") !== pids.join(",")) fail();
    return { proof: { method: "linux-proc-all", maintenancePid: process.pid, maintenanceStartTicks: current.startTicks,
      systemPids: systems, observedPids: pids }, records: records.map(row => ({ ...row, state: undefined })) };
  }
  recoveryStage = "directories";
  await plainDirectory(execution.directory);
  await plainDirectory(execution.directory + "/private");
  recoveryStage = "request";
  const request = await readRequest();
  recoveryStage = "quiescence-before";
  const before = await quiescence();
  const manifestPath = execution.directory + "/session-history.json";
  const proofPath = execution.directory + "/session-cleanup-export.json";
  recoveryStage = "exclusive-export";
  for (const filename of [manifestPath, manifestPath + ".tmp", proofPath, proofPath + ".tmp"]) await absent(filename);
  const temporary = await fs.open(proofPath + ".tmp", constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await temporary.writeFile(JSON.stringify({ version: 1, state: "exporting", sessionId: expected.sessionId, executionId: execution.executionId }));
    await temporary.sync();
    recoveryStage = "history-export";
    await snapshotAxSessionHistory(execution.directory, request, { version: 1, executionId: execution.executionId, requestHash: execution.requestHash });
    recoveryStage = "manifest";
    const manifestRaw = await boundedFile(manifestPath, 48 * 1024 * 1024);
    const manifest = JSON.parse(manifestRaw.toString("utf8"));
    if (manifest.version !== 1 || manifest.executionId !== execution.executionId || manifest.requestHash !== execution.requestHash ||
        manifest.agent !== "codex" || manifest.cwd !== request.cwd || !["available", "empty"].includes(manifest.status) ||
        !Array.isArray(manifest.files) || manifest.files.length > 64 || (manifest.status === "available" ? !manifest.files.length : manifest.files.length)) fail();
    recoveryStage = "request-recheck";
    await readRequest();
    recoveryStage = "quiescence-after";
    const after = await quiescence();
    recoveryStage = "stable-processes";
    if (!same(before, after)) fail();
    recoveryStage = "stable-manifest";
    if (hash(await boundedFile(manifestPath, 48 * 1024 * 1024)) !== hash(manifestRaw)) fail();
    const proof = { version: 1, sessionId: expected.sessionId, gitlabUserId: expected.gitlabUserId, taskId: expected.taskId,
      executionId: execution.executionId, requestHash: execution.requestHash, savedNativeProcessId: expected.savedNativeProcessId,
      nativeObservation: expected.nativeObservation,
      quiescence: after.proof, manifestHash: hash(manifestRaw) };
    recoveryStage = "proof-write";
    await temporary.truncate(0);
    const proofBytes = Buffer.from(JSON.stringify(proof));
    let written = 0;
    while (written < proofBytes.length) {
      const next = await temporary.write(proofBytes, written, proofBytes.length - written, written);
      if (!next.bytesWritten) fail();
      written += next.bytesWritten;
    }
    await temporary.sync();
  } finally { await temporary.close(); }
  recoveryStage = "proof-publish";
  await fs.link(proofPath + ".tmp", proofPath);
  await fs.unlink(proofPath + ".tmp");
  const directoryHandle = await fs.open(execution.directory, constants.O_RDONLY);
  try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
})().catch(() => {
  // Only fixed stage identifiers are exposed, never exception text or data.
  process.stderr.write("AX Session recovery export is unconfirmed; stage=" + recoveryStage + "\n");
  process.exitCode = 75;
});
`;
