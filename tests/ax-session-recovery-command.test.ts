import { createHash } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildAxSessionRecoveryCommand, type AxSessionRecoveryCommandInput } from "../apps/server/src/runtime/ax/session/recovery-command.ts";

const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const sessionId = "581c90f2-ec6d-446a-b47d-9d2d32e623e7";
const identityHash = hash(JSON.stringify([sessionId, 79]));
const executionId = `session-agent-${identityHash}`;
const directory = `/workspace/.ci-agent/executions/${executionId}`;
const requestPath = `${directory}/inputs/11111111-1111-1111-1111-111111111111/request.json`;
const workspace = "/workspace/.ci-agent-runtime/repositories/fixture";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

interface Proc { pid: number; ppid: number; state?: string; group?: number; session?: number; cwd?: string; exe: string; args: string[]; start?: string; numThreads?: number; threads?: string[]; threadState?: string; taskError?: string;
  fds?: string[]; fdError?: string; exeError?: string; deadExePresent?: boolean; deadCmdline?: Buffer; cmdlineError?: string }
function procStat(row: Proc) {
  const fields = [row.state ?? "S", row.ppid, row.group ?? row.pid, row.session ?? 1, ...Array(15).fill(0), row.start ?? "123456", ...Array(8).fill(0)];
  fields[17] = row.numThreads ?? 1;
  return `${row.pid} (fixture process) ${fields.join(" ")}\n`;
}

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "ci-agent-session-recovery-"))); roots.push(root);
  const physical = (filename: string) => filename.startsWith("/workspace/") ? path.join(root, filename.slice("/workspace/".length)) : filename;
  const archive = { version: 1 as const, taskId: "business-task", projectId: 3533, issueIid: 7,
    headSha: "b".repeat(40), generation: 1, workspace, workspaceHeadSha: "b".repeat(40), sourceSessionId: sessionId,
    gitlabUserId: 79, credentialId: "credential-a", provider: "default" as const };
  const metadata = { agent: "codex", sessionId, gitlabUserId: 79, nativeMethod: "oauth", actualProvider: "default",
    injection: { credentialId: "credential-a" }, archive, history: { status: "resumed", sessionId: "saved-thread" } };
  const marker = "synthetic-auth-no-output";
  const request = { version: 1, executionId, command: ["sh", "-c", "touch /workspace/replayed-agent"], cwd: workspace,
    stdinMode: "interactive", env: { CI_AGENT_RUNNER_AGENT: "codex", HOME: `${directory}/private`, GITLAB_TOKEN: marker,
      CI_AGENT_AX_SESSION_METADATA: JSON.stringify(metadata) }, files: [] };
  const raw = JSON.stringify(request);
  const input: AxSessionRecoveryCommandInput = { taskId: "business-task", sessionId, gitlabUserId: 79,
    execution: { executionId, directory, requestPath, requestHash: hash(raw), task: { name: `ci-agent-session-${identityHash.slice(0, 32)}`, atespace: "validation" } },
    savedNativeProcessId: "proc-original", nativeObservation: { state: "exited", osPid: 125, exitCode: 137,
      commandHash: hash(JSON.stringify(["node", "/opt/ci-agent/ax-execute.mjs", requestPath, directory, hash(raw)])) }, archive: structuredClone(archive) };
  await fs.mkdir(path.dirname(physical(requestPath)), { recursive: true });
  await fs.mkdir(physical(`${directory}/private`), { recursive: true });
  await fs.writeFile(physical(requestPath), raw, { mode: 0o600 });
  const { command } = buildAxSessionRecoveryCommand(input);
  const proc = new Map<number, Proc>([
    [1, { pid: 1, ppid: 0, exe: "/usr/local/bin/ax-task-runner", args: ["/usr/local/bin/ax-task-runner"] }],
    [5, { pid: 5, ppid: 1, exe: "/usr/bin/sleep", args: ["sleep", "infinity"] }],
    [200, { pid: 200, ppid: 1, exe: process.execPath, args: ["node", "-e", command[2]!, command[3]!] }],
  ]);
  let beforeExport: (() => Promise<void>) | undefined;
  const exporter = vi.fn(async (_directory: string, sealed: typeof request, binding: { version: number; executionId: string; requestHash: string }) => {
    await beforeExport?.();
    const content = Buffer.from(JSON.stringify({ type: "session_meta", payload: { id: "saved-thread", cwd: sealed.cwd } }) + "\n");
    const manifest = { ...binding, agent: "codex", cwd: sealed.cwd, status: "available",
      files: [{ path: ".codex/sessions/fixture.jsonl", sessionId: "saved-thread", sha256: hash(content), content: content.toString("base64") }] };
    await fs.writeFile(physical(`${directory}/session-history.json.tmp`), JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
    await fs.rename(physical(`${directory}/session-history.json.tmp`), physical(`${directory}/session-history.json`));
  });
  const errors: string[] = [];
  const observations = {
    ...fs,
    open: (filename: string, flags: number, mode?: number) => fs.open(physical(filename), flags, mode),
    lstat: (filename: string) => fs.lstat(physical(filename)),
    realpath: async (filename: string) => {
      const result = await fs.realpath(physical(filename));
      return result === root ? "/workspace" : result.startsWith(`${root}/`) ? `/workspace/${result.slice(root.length + 1)}` : result;
    },
    stat: (filename: string) => filename === "/usr/bin/sleep" || filename === "/bin/sleep" ? fs.stat(process.execPath) : fs.stat(physical(filename)),
    readdir: async (filename: string) => {
      if (filename === "/proc") return [...proc.keys()].map(String);
      const descriptors = /^\/proc\/(\d+)\/fd$/.exec(filename);
      if (descriptors) {
        const row = proc.get(Number(descriptors[1])); if (!row) throw new Error("unknown proc");
        if (row.fdError) throw Object.assign(new Error("fd directory unavailable"), { code: row.fdError });
        return row.fds ?? [];
      }
      const match = /^\/proc\/(\d+)\/task$/.exec(filename);
      if (match) {
        const row = proc.get(Number(match[1])); if (!row) throw new Error("unknown proc");
        if (row.taskError) throw Object.assign(new Error("task directory unavailable"), { code: row.taskError });
        return row.threads ?? [match[1]!];
      }
      return fs.readdir(physical(filename));
    },
    readlink: async (filename: string) => {
      const match = /^\/proc\/(\d+)\/(exe|cwd)$/.exec(filename);
      if (match) {
        const row = proc.get(Number(match[1])); if (!row) throw new Error("unknown proc");
        if (match[2] === "exe" && row.exeError) throw Object.assign(new Error("executable unavailable"), { code: row.exeError });
        if (match[2] === "exe" && ["Z", "X", "x"].includes(row.state ?? "S") && !row.deadExePresent) throw Object.assign(new Error("dead executable absent"), { code: "ENOENT" });
        return match[2] === "exe" ? row.exe : row.cwd ?? "/workspace";
      }
      return fs.readlink(physical(filename));
    },
    readFile: async (filename: string, encoding?: "utf8") => {
      const thread = /^\/proc\/(\d+)\/task\/(\d+)\/stat$/.exec(filename);
      if (thread) {
        const row = proc.get(Number(thread[1])); if (!row || thread[1] !== thread[2]) throw new Error("unknown thread");
        return procStat({ ...row, state: row.threadState ?? row.state });
      }
      const match = /^\/proc\/(\d+)\/(stat|cmdline)$/.exec(filename);
      if (match) {
        const row = proc.get(Number(match[1])); if (!row) throw new Error("unknown proc");
        if (match[2] === "cmdline" && row.cmdlineError) throw Object.assign(new Error("cmdline unavailable"), { code: row.cmdlineError });
        return match[2] === "stat" ? procStat(row) : ["Z", "X", "x"].includes(row.state ?? "S") ? row.deadCmdline ?? Buffer.alloc(0) : Buffer.from(row.args.join("\0") + "\0");
      }
      return encoding ? fs.readFile(physical(filename), encoding) : fs.readFile(physical(filename));
    },
    link: (source: string, target: string) => fs.link(physical(source), physical(target)),
    unlink: (filename: string) => fs.unlink(physical(filename)),
  };
  async function run() {
    const built = buildAxSessionRecoveryCommand(input);
    proc.get(200)!.args = ["node", "-e", built.command[2]!, built.command[3]!];
    const script = built.command[2]!
      .replace('await import("node:fs/promises")', "__deps.fs")
      .replace('await import("node:fs")', "__deps.constants")
      .replace('await import("node:crypto")', "__deps.crypto")
      .replace('await import("/opt/ci-agent/ax-session-history.mjs")', "__deps.exporter");
    expect(script).not.toContain("await import(");
    const runtime = { platform: "linux", pid: 200, ppid: 1, execPath: process.execPath,
      argv: [process.execPath, built.command[3]!], execArgv: ["-e", built.command[2]!],
      stderr: { write: (value: string) => errors.push(value) }, exitCode: 0 };
    await runInNewContext(script, { Buffer, process: runtime, __deps: { fs: observations, constants: { constants }, crypto: { createHash },
      exporter: { snapshotAxSessionHistory: exporter } } });
    return runtime.exitCode;
  }
  return { input, request, metadata, marker, physical, proc, exporter, observations, run, errors,
    beforeExport: (callback: () => Promise<void>) => { beforeExport = callback; },
    rewrite: async () => {
      const next = JSON.stringify(request); input.execution.requestHash = hash(next);
      if (input.nativeObservation.state === "exited") input.nativeObservation.commandHash = hash(JSON.stringify(["node", "/opt/ci-agent/ax-execute.mjs", requestPath, directory, hash(next)]));
      await fs.writeFile(physical(requestPath), next);
    } };
}

describe("AX Session-only recovery maintenance command", () => {
  it("exports only after the exact init/sleep tree is quiescent, without executing the sealed command or publishing an agent result", async () => {
    const f = await fixture(); const original = await fs.readFile(f.physical(requestPath));
    expect(JSON.stringify(buildAxSessionRecoveryCommand(f.input).command)).not.toContain(f.marker);
    expect(await f.run()).toBe(0); expect(f.exporter).toHaveBeenCalledTimes(1); expect(f.errors).toEqual([]);
    const proofFile = f.physical(`${directory}/session-cleanup-export.json`);
    const proof = JSON.parse(await fs.readFile(proofFile, "utf8"));
    expect(proof).toMatchObject({ version: 1, taskId: f.input.taskId, sessionId, gitlabUserId: 79, executionId,
      requestHash: f.input.execution.requestHash, savedNativeProcessId: "proc-original", nativeObservation: f.input.nativeObservation,
      quiescence: { method: "linux-proc-all", maintenancePid: 200, maintenanceStartTicks: "123456", observedPids: [1, 5, 200],
        systemPids: [{ pid: 1, kind: "ax-task-runner", startTicks: "123456" }, { pid: 5, kind: "sleep-infinity", startTicks: "123456" }] } });
    expect(proof.manifestHash).toBe(hash(await fs.readFile(f.physical(`${directory}/session-history.json`))));
    expect((await fs.stat(proofFile)).mode & 0o777).toBe(0o600);
    expect(await fs.readFile(f.physical(requestPath))).toEqual(original);
    for (const filename of ["/workspace/replayed-agent", `${directory}/result.json`, `${directory}/session-cleanup-export.json.tmp`]) {
      await expect(fs.stat(f.physical(filename))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("records a pruned native process as missing and relies on fresh proc quiescence without inventing an exit", async () => {
    const f = await fixture(); f.input.nativeObservation = { state: "missing" };
    expect(await f.run()).toBe(0);
    const proof = JSON.parse(await fs.readFile(f.physical(`${directory}/session-cleanup-export.json`), "utf8"));
    expect(proof.nativeObservation).toEqual({ state: "missing" });
    expect(proof).not.toHaveProperty("nativeExitCode"); expect(proof).not.toHaveProperty("nativeProcessOsPid");
    expect(proof.quiescence.observedPids).toEqual([1, 5, 200]);
  });

  it("rejects a business execution, foreign route and unknown archive instead of producing any command", async () => {
    const f = await fixture();
    for (const patch of [
      { execution: { ...f.input.execution, executionId: "agent-business" } },
      { execution: { ...f.input.execution, task: { ...f.input.execution.task, name: "business-sandbox" } } },
      { archive: { ...f.input.archive, workspaceHeadSha: "c".repeat(40) } },
      { nativeObservation: { state: "exited" as const, osPid: 1, exitCode: 137, commandHash: "a".repeat(64) } },
    ]) expect(() => buildAxSessionRecoveryCommand({ ...f.input, ...patch })).toThrow("Invalid AX Session recovery binding");
  });

  it.each(["hash", "user", "task", "archive", "home", "mode"])("refuses changed sealed %s before any export", async failure => {
    const f = await fixture();
    if (failure === "hash") await fs.appendFile(f.physical(requestPath), " ");
    else {
      if (failure === "user") f.metadata.gitlabUserId = 80;
      if (failure === "task") f.metadata.archive.taskId = "another-task";
      if (failure === "archive") f.metadata.archive.headSha = "c".repeat(40);
      if (failure === "home") f.request.env.HOME = "/foreign/home";
      if (failure === "mode") f.request.stdinMode = "not-interactive";
      f.request.env.CI_AGENT_AX_SESSION_METADATA = JSON.stringify(f.metadata);
      await f.rewrite();
    }
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
    expect(f.errors.join("")).toBe("AX Session recovery export is unconfirmed; stage=request\n");
    expect(f.errors.join("")).not.toContain(f.marker);
  });

  it.each(["symlink", "hardlink"])("refuses a %s sealed request", async link => {
    const f = await fixture(); const original = f.physical(requestPath);
    await fs.rename(original, `${original}.source`);
    if (link === "symlink") await fs.symlink(`${original}.source`, original);
    else await fs.link(`${original}.source`, original);
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
  });

  it("refuses an unexpected live process in a different process group", async () => {
    const f = await fixture();
    f.proc.set(300, { pid: 300, ppid: 1, group: 999, exe: process.execPath, args: ["node", "orphan-writer.mjs"] });
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
    await expect(fs.stat(f.physical(`${directory}/session-cleanup-export.json`))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["ENOENT", "EACCES"])("accepts a sole stable dead zombie thread with exe %s", async exeError => {
    const f = await fixture();
    f.proc.set(300, { pid: 300, ppid: 1, state: "Z", numThreads: 1, threads: ["300"], exeError, exe: "/former/writer", args: [] });
    expect(await f.run()).toBe(0); expect(f.exporter).toHaveBeenCalledTimes(1);
    const proof = JSON.parse(await fs.readFile(f.physical(`${directory}/session-cleanup-export.json`), "utf8"));
    expect(proof.quiescence.observedPids).toEqual([1, 5, 200, 300]);
  });

  it.each(["ENOENT", "EACCES"])("accepts a stable single missing-task gVisor zombie with exe %s", async exeError => {
    const f = await fixture(); f.proc.get(1)!.cwd = "/";
    f.proc.set(300, { pid: 300, ppid: 1, state: "Z", numThreads: 1, taskError: "ENOENT", exeError, exe: "/former/writer", args: [] });
    expect(await f.run()).toBe(0); expect(f.exporter).toHaveBeenCalledTimes(1);
    const proof = JSON.parse(await fs.readFile(f.physical(`${directory}/session-cleanup-export.json`), "utf8"));
    expect(proof.quiescence.observedPids).toEqual([1, 5, 200, 300]);
    expect(proof.quiescence.systemPids).toEqual([
      { pid: 1, kind: "ax-task-runner", startTicks: "123456" },
      { pid: 5, kind: "sleep-infinity", startTicks: "123456" },
    ]);
  });

  it.each(["ENOENT", "EACCES"].flatMap(exeError =>
    ["fd-present", "fd-permission", "exe-present", "cmdline-present", "cmdline-permission", "late-fd", "late-exe"].map(failure => ({ exeError, failure }))))(
    "refuses unconfirmed zombie handles with exe $exeError: $failure", async ({ exeError, failure }) => {
    const f = await fixture();
    const zombie: Proc = { pid: 300, ppid: 1, state: "Z", taskError: "ENOENT", exeError, exe: "/former/writer", args: [] };
    f.proc.set(300, zombie);
    if (failure === "fd-present") zombie.fds = ["7"];
    if (failure === "fd-permission") zombie.fdError = "EACCES";
    if (failure === "exe-present") { delete zombie.exeError; zombie.deadExePresent = true; }
    if (failure === "cmdline-present") zombie.deadCmdline = Buffer.from("writer\0");
    if (failure === "cmdline-permission") zombie.cmdlineError = "EACCES";
    const readdir = f.observations.readdir; let descriptorReads = 0;
    f.observations.readdir = async filename => {
      if (filename === "/proc/300/fd" && ++descriptorReads === 2) {
        if (failure === "late-fd") zombie.fds = ["8"];
        if (failure === "late-exe") { delete zombie.exeError; zombie.deadExePresent = true; }
      }
      return readdir(filename);
    };
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
    await expect(fs.stat(f.physical(`${directory}/session-cleanup-export.json`))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["R", "S", "D", "X", "x"])("does not accept exe EACCES for a %s process", async state => {
    const f = await fixture();
    f.proc.set(300, { pid: 300, ppid: 1, state, numThreads: 1, exeError: "EACCES", exe: "/writer", args: ["writer"] });
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
    await expect(fs.stat(f.physical(`${directory}/session-cleanup-export.json`))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("accepts repeated missing fd directories only with the independent stable dead-thread proof", async () => {
    const f = await fixture();
    f.proc.set(300, { pid: 300, ppid: 1, state: "Z", taskError: "ENOENT", fdError: "ENOENT", exe: "/former/writer", args: [] });
    expect(await f.run()).toBe(0); expect(f.exporter).toHaveBeenCalledTimes(1);
  });

  it.each(["dead-X", "dead-x", "multiple-threads", "permission-denied", "second-permission-denied", "task-reappeared",
    "birth-changed", "birth-changed-late", "parent-changed", "group-changed", "session-changed", "threads-changed", "state-changed",
    "leader-missing", "pid-list-changed"])("refuses unconfirmed missing-task zombie observations: %s", async failure => {
    const f = await fixture();
    const zombie: Proc = { pid: 300, ppid: 1, state: "Z", numThreads: 1, taskError: "ENOENT", exeError: "EACCES", exe: "/former/writer", args: [] };
    f.proc.set(300, zombie);
    if (failure === "dead-X") zombie.state = "X";
    if (failure === "dead-x") zombie.state = "x";
    if (failure === "multiple-threads") zombie.numThreads = 2;
    if (failure === "permission-denied") zombie.taskError = "EACCES";
    const readFile = f.observations.readFile, readdir = f.observations.readdir;
    let leaderReads = 0, taskReads = 0, listingReads = 0;
    f.observations.readdir = async filename => {
      if (filename === "/proc/300/task" && ++taskReads === 2) {
        if (failure === "second-permission-denied") zombie.taskError = "EACCES";
        if (failure === "task-reappeared") delete zombie.taskError;
      }
      if (filename === "/proc" && ++listingReads === 2 && failure === "pid-list-changed") {
        f.proc.set(301, { ...zombie, pid: 301 });
      }
      return readdir(filename);
    };
    f.observations.readFile = async (filename, encoding) => {
      if (filename === "/proc/300/stat") {
        leaderReads++;
        if (leaderReads === 2) {
          if (failure === "birth-changed") zombie.start = "123457";
          if (failure === "parent-changed") zombie.ppid = 99;
          if (failure === "group-changed") zombie.group = 999;
          if (failure === "session-changed") zombie.session = 999;
          if (failure === "threads-changed") zombie.numThreads = 2;
          if (failure === "state-changed") zombie.state = "R";
          if (failure === "leader-missing") throw Object.assign(new Error("leader unavailable"), { code: "ENOENT" });
        }
        if (leaderReads === 3 && failure === "birth-changed-late") zombie.start = "123457";
      }
      return readFile(filename, encoding);
    };
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
    await expect(fs.stat(f.physical(`${directory}/session-cleanup-export.json`))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("still rejects a live Session-derived writer alongside missing-task zombies", async () => {
    const f = await fixture(); f.proc.get(1)!.cwd = "/";
    f.proc.set(300, { pid: 300, ppid: 1, state: "Z", numThreads: 1, taskError: "ENOENT", exeError: "EACCES", exe: "/former/writer", args: [] });
    f.proc.set(295, { pid: 295, ppid: 1, group: 295, session: 295, cwd: workspace, exe: "/opt/codex", args: ["codex", "app-server"] });
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
    expect(f.errors).toEqual(["AX Session recovery export is unconfirmed; stage=quiescence-before:systems\n"]);
    await expect(fs.stat(f.physical(`${directory}/session-cleanup-export.json`))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["multiple-threads", "hidden-live-thread", "live-leader-thread", "missing-task", "missing-thread-stat", "changed-leader"])("refuses unconfirmed zombie thread quiescence: %s", async failure => {
    const f = await fixture();
    const zombie: Proc = { pid: 300, ppid: 1, state: "Z", numThreads: 1, threads: ["300"], exeError: "EACCES", exe: "/former/writer", args: [] };
    f.proc.set(300, zombie);
    if (failure === "multiple-threads") zombie.numThreads = 2;
    if (failure === "hidden-live-thread") zombie.threads = ["300", "301"];
    if (failure === "live-leader-thread") zombie.threadState = "R";
    const readFile = f.observations.readFile, readdir = f.observations.readdir;
    let leaderReads = 0;
    f.observations.readdir = async filename => {
      if (failure === "missing-task" && filename === "/proc/300/task") throw new Error("task enumeration unavailable");
      return readdir(filename);
    };
    f.observations.readFile = async (filename, encoding) => {
      if (failure === "missing-thread-stat" && filename === "/proc/300/task/300/stat") throw new Error("thread stat unavailable");
      if (failure === "changed-leader" && filename === "/proc/300/stat" && ++leaderReads === 2) zombie.start = "123457";
      return readFile(filename, encoding);
    };
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
    await expect(fs.stat(f.physical(`${directory}/session-cleanup-export.json`))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([0, 4097, Number.MAX_SAFE_INTEGER + 1])("refuses invalid proc num_threads %s", async numThreads => {
    const f = await fixture(); f.proc.get(1)!.numThreads = numThreads;
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
  });

  it("retains the manifest and temp when a dead leader gains threads during export", async () => {
    const f = await fixture();
    const zombie: Proc = { pid: 300, ppid: 1, state: "Z", numThreads: 1, exe: "/former/writer", args: [] };
    f.proc.set(300, zombie); f.beforeExport(async () => { zombie.numThreads = 2; zombie.threads = ["300", "301"]; });
    expect(await f.run()).toBe(75); expect(f.exporter).toHaveBeenCalledTimes(1);
    await expect(fs.stat(f.physical(`${directory}/session-cleanup-export.json`))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.stat(f.physical(`${directory}/session-cleanup-export.json.tmp`))).toBeDefined();
    expect(await fs.stat(f.physical(`${directory}/session-history.json`))).toBeDefined();
  });

  it.each(["live-leader", "multiple-threads", "task-reappeared", "birth-reused"])("retains export files when a missing-task zombie changes during export: %s", async failure => {
    const f = await fixture();
    const zombie: Proc = { pid: 300, ppid: 1, state: "Z", numThreads: 1, taskError: "ENOENT", exe: "/former/writer", args: [] };
    f.proc.set(300, zombie);
    f.beforeExport(async () => {
      if (failure === "live-leader") zombie.state = "R";
      if (failure === "multiple-threads") zombie.numThreads = 2;
      if (failure === "task-reappeared") delete zombie.taskError;
      if (failure === "birth-reused") zombie.start = "123457";
    });
    expect(await f.run()).toBe(75); expect(f.exporter).toHaveBeenCalledTimes(1);
    await expect(fs.stat(f.physical(`${directory}/session-cleanup-export.json`))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.stat(f.physical(`${directory}/session-cleanup-export.json.tmp`))).toBeDefined();
    expect(await fs.stat(f.physical(`${directory}/session-history.json`))).toBeDefined();
  });

  it("refuses a changed system thread count even when the observed PID list is unchanged", async () => {
    const f = await fixture(); f.beforeExport(async () => { f.proc.get(1)!.numThreads = 2; });
    expect(await f.run()).toBe(75); expect(f.exporter).toHaveBeenCalledTimes(1);
    await expect(fs.stat(f.physical(`${directory}/session-cleanup-export.json`))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.stat(f.physical(`${directory}/session-cleanup-export.json.tmp`))).toBeDefined();
  });

  it.each(["init-argv", "init-exe", "init-cwd", "sleep-argv", "sleep-parent", "sleep-group", "sleep-session", "sleep-cwd", "sleep-root-cwd", "maintenance-root-cwd", "second-sleep"])("refuses an unverified system tree: %s", async failure => {
    const f = await fixture(); const init = f.proc.get(1)!, sleep = f.proc.get(5)!;
    if (failure === "init-argv") init.args.push("--unverified");
    if (failure === "init-exe") init.exe = "/usr/local/bin/ax-task-runner (deleted)";
    if (failure === "init-cwd") init.cwd = "/foreign";
    if (failure === "sleep-argv") sleep.args = ["sleep", "10"];
    if (failure === "sleep-parent") sleep.ppid = 99;
    if (failure === "sleep-group") sleep.group = 1;
    if (failure === "sleep-session") sleep.session = 99;
    if (failure === "sleep-cwd") sleep.cwd = "/foreign";
    if (failure === "sleep-root-cwd") { init.cwd = "/"; sleep.cwd = "/"; }
    if (failure === "maintenance-root-cwd") { init.cwd = "/"; f.proc.get(200)!.cwd = "/"; }
    if (failure === "second-sleep") f.proc.set(6, { ...sleep, pid: 6 });
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
  });

  it("accepts the verified /bin/sleep alias only when it is the same executable inode", async () => {
    const f = await fixture(); f.proc.get(5)!.exe = "/bin/sleep";
    expect(await f.run()).toBe(0);
    const g = await fixture(); g.proc.get(5)!.exe = "/bin/sleep";
    const original = g.observations.stat;
    g.observations.stat = async filename => filename === "/bin/sleep" ? fs.stat(g.physical(requestPath)) : original(filename);
    expect(await g.run()).toBe(75); expect(g.exporter).not.toHaveBeenCalled();
  });

  it("does not treat an exited PID reused by the maintenance process as its own authority", async () => {
    const f = await fixture(); if (f.input.nativeObservation.state !== "exited") throw new Error("fixture exit");
    f.input.nativeObservation.osPid = 200;
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
  });

  it("retains the manifest and intent temp if another writer appears during export", async () => {
    const f = await fixture();
    f.beforeExport(async () => { f.proc.set(300, { pid: 300, ppid: 1, group: 999, exe: process.execPath, args: ["node", "writer.mjs"] }); });
    expect(await f.run()).toBe(75); expect(f.exporter).toHaveBeenCalledTimes(1);
    await expect(fs.stat(f.physical(`${directory}/session-cleanup-export.json`))).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await fs.readFile(f.physical(`${directory}/session-cleanup-export.json.tmp`), "utf8"))).toMatchObject({ state: "exporting" });
    expect(await fs.stat(f.physical(`${directory}/session-history.json`))).toBeDefined();
  });

  it.each(["session-history.json", "session-history.json.tmp", "session-cleanup-export.json", "session-cleanup-export.json.tmp"])("never replaces an existing %s on retry", async name => {
    const f = await fixture(); const filename = f.physical(`${directory}/${name}`);
    await fs.writeFile(filename, "earlier-proof-or-outcome", { mode: 0o600 });
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
    expect(await fs.readFile(filename, "utf8")).toBe("earlier-proof-or-outcome");
  });

  it("retains an export failure temp and refuses to repeat the helper after unknown output", async () => {
    const f = await fixture(); f.exporter.mockRejectedValueOnce(new Error(f.marker));
    expect(await f.run()).toBe(75); expect(await f.run()).toBe(75); expect(f.exporter).toHaveBeenCalledTimes(1);
    expect(f.errors.join("")).not.toContain(f.marker);
    expect((await fs.stat(f.physical(`${directory}/session-cleanup-export.json.tmp`))).mode & 0o777).toBe(0o600);
  });

  it("retains malformed or unavailable exports without producing cleanup proof", async () => {
    const f = await fixture();
    f.exporter.mockImplementationOnce(async () => { await fs.writeFile(f.physical(`${directory}/session-history.json`), JSON.stringify({
      version: 1, executionId, requestHash: f.input.execution.requestHash, agent: "codex", cwd: workspace, status: "unavailable", files: [],
    })); });
    expect(await f.run()).toBe(75);
    await expect(fs.stat(f.physical(`${directory}/session-cleanup-export.json`))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.stat(f.physical(`${directory}/session-cleanup-export.json.tmp`))).toBeDefined();
  });

  it("publishes proof exclusively even if a pre-existing proof appears before the final link", async () => {
    const f = await fixture(); const original = f.observations.link;
    f.observations.link = async (source, target) => { await fs.writeFile(f.physical(target), "foreign-proof"); await original(source, target); };
    expect(await f.run()).toBe(75);
    expect(await fs.readFile(f.physical(`${directory}/session-cleanup-export.json`), "utf8")).toBe("foreign-proof");
    expect(await fs.stat(f.physical(`${directory}/session-cleanup-export.json.tmp`))).toBeDefined();
  });

  it("refuses incomplete proc observation rather than inferring absence", async () => {
    const f = await fixture(); const original = f.observations.readFile;
    f.observations.readFile = async (filename, encoding) => { if (filename === "/proc/1/stat") throw new Error("observation failed"); return original(filename, encoding); };
    expect(await f.run()).toBe(75); expect(f.exporter).not.toHaveBeenCalled();
  });
});
