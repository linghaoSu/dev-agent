import assert from "node:assert/strict";
import { execFile, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createProjectToolTask } from "../../apps/server/src/runtime/project-tool-task.ts";
import { serveProjectTools } from "../../docker/substrate-review/project-tool-socket.ts";
import { PROJECT_TOOL_PREPARE_TIMEOUT_MS, type ProjectToolBackend, type ProjectToolPullCredential,
  type ProjectToolReference } from "../../packages/runner/src/project-tools.ts";

const exec = promisify(execFile);
type Execution = Parameters<typeof createProjectToolTask>[0];

export async function verifyToolWait(backend: ProjectToolBackend, input: {
  kind: Execution["kind"]; cli: string; image: string; pullCredential?: ProjectToolPullCredential;
  inspect(name: string, uid: string): Promise<object>;
}) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(PROJECT_TOOL_PREPARE_TIMEOUT_MS, 600_000);
  const { image, pullCredential } = input;
  async function measure(mode: "timeout" | "cancel" | "ready" | "disconnect") {
    const taskId = "MR-wait-" + mode;
    const seconds = mode === "ready" ? 305 : 630;
    const stop = new AbortController();
    const signal = AbortSignal.timeout(720_000);
    const live = new Map<string, string>();
    const leases = new Set<string>();
    const artifacts: ProjectToolReference[] = [];
    const dispatched: string[] = [];
    const inspections: Promise<void>[] = [];
    const events: { event: string; ms: number; message?: string; reason?: string }[] = [];
    const slices: { op: string; startMs: number; endMs: number; ready?: boolean; exitCode: number }[] = [];
    const root = await mkdtemp("/tmp/tool-wait-");
    const cwd = await mkdtemp(root + "/repo-");
    const socket = root + "/run.sock";
    await exec("git", ["init", "-q"], { cwd });
    await writeFile(cwd + "/main.go", "package demo\n");
    let start = performance.now();
    const ms = () => Math.round(performance.now() - start);
    const note = (event: string, detail = {}) => { events.push({ event, ms: ms(), ...detail }); };
    let preparing = false;
    const state = () => ({ ms: ms(), resources: live.size, leases: leases.size, preparing, replies: slices.length,
      commands: dispatched.length, callbacks: events.length });
    const task = createProjectToolTask({
      task: { id: taskId, project: { id: 101 }, trigger: "MR_ASSIGNED_REVIEW" } as Execution["task"],
      kind: input.kind, runOwner: taskId, dockerNetwork: "none", platform: "linux/amd64",
      signal: AbortSignal.any([signal, stop.signal]),
      settings: { environments: [{ name: "go", image, pullCredentialId: pullCredential?.id,
        prewarm: "test ! -e /work/main.go; go version; sleep " + seconds + "; echo retained > /etc/fixture-go.conf",
        initialize: "test -f main.go" }], candidates: [], discovery: "unavailable", maxBytes: 10 * 1024 ** 3, idleDays: 1 },
      async credentials(projectId, ref, id) {
        assert(pullCredential && ref === image && id === pullCredential.id && projectId === 101);
        return { ...pullCredential, projectId, repositoryPrefix: image.split("/go:")[0] };
      },
      async log(message) { note("task-log", { message }); },
      cache: {
        async list() { return []; },
        async acquire() { return assert.fail("cold task"); },
        async publish(_partition, _family, _observed, lease) { leases.add(lease.id); return true; },
        async release(lease) { assert(leases.delete(lease.id)); },
        async track(_partition, _owner, _version, name, uid) {
          live.set(uid, name);
          note("track", { uid });
          return async () => { live.delete(uid); note("removed", { uid }); };
        },
        async partitions() { return []; },
        async collect() {},
      },
      backend: {
        ...backend,
        async prepare(request) {
          preparing = true;
          note("warm-start");
          const abort = () => note("abort", { reason: request.signal.reason?.name });
          request.signal.addEventListener("abort", abort, { once: true });
          try {
            const artifact = await backend.prepare(request);
            if (!artifact.temporary) artifacts.push({ id: artifact.id, scope: request.scope, signal });
            return artifact;
          } finally {
            request.signal.removeEventListener("abort", abort);
            preparing = false;
            note("warm-settled");
          }
        },
        async open(ref) {
          const session = await backend.open(ref);
          return { close: () => session.close(), run(request) {
            dispatched.push(request.argv[0]);
            return session.run(request);
          } };
        },
      },
    });
    let cliProcess: ChildProcess;
    const close = await serveProjectTools(socket, async (body, client) => {
      const { op, argv, files } = body as { op: string; argv?: string[]; files?: unknown };
      if (op !== "run") assert(!argv && !files);
      const startMs = ms();
      if (op === "wait" && slices.length === 1) {
        if (mode === "cancel") setTimeout(() => { note("manual-cancel"); stop.abort(); }, 1000);
        if (mode === "disconnect") setTimeout(() => { note("client-disconnect"); cliProcess.kill(); }, 1000);
      }
      const reply = await task.run(body, client);
      slices.push({ op, startMs, endMs: ms(), ready: reply.ready, exitCode: reply.exitCode });
      // Observe the sandbox out of band so an inspection cannot delay or terminate a CLI poll.
      if (reply.ready === false && [1, 6, 13].includes(slices.length)) {
        for (const [uid, name] of live) inspections.push(input.inspect(name, uid).then(
          detail => note("running", { uid, ...detail }), error => note("inspection-failed", { uid, reason: error.name })));
      }
      return reply;
    });
    const startedAt = Date.now();
    start = performance.now();
    let result;
    try {
      const command = exec(input.cli, ["--env", "go", "--", "cat", "/etc/fixture-go.conf"], {
        cwd, signal, env: { PATH: process.env.PATH, CI_AGENT_PROJECT_TOOL_SOCKET: socket },
      });
      cliProcess = command.child;
      const cli = await command.then(({ stdout, stderr }) => ({ exitCode: 0, signal: null, stdout, stderr }),
        ({ code, signal, stdout, stderr }) => ({ exitCode: code, signal, stdout, stderr }));
      const atExit = state();
      // Let the backend settle independently of task.close(), including a late reply to the last wait.
      if (mode !== "ready") await delay(mode === "timeout" ? 40_000 : 35_000);
      await Promise.all(inspections);
      result = { source: process.env.GITHUB_SHA, taskId, seconds, startedAt, slices, events, dispatched, cli,
        prepareDeadline: startedAt + slices[0].startMs + PROJECT_TOOL_PREPARE_TIMEOUT_MS, atExit, beforeClose: state() };
    } finally {
      await close();
      await task.close();
      for (const artifact of artifacts) await backend.remove(artifact);
      await rm(root, { recursive: true, force: true });
    }
    const row = { ...result, afterClose: state() };
    console.error(JSON.stringify(row));
    return row;
  }

  const [cancel, disconnect] = await Promise.all([measure("cancel"), measure("disconnect")]);
  const [timeout, ready] = await Promise.all([measure("timeout"), measure("ready")]);
  const rows = [cancel, timeout, ready, disconnect];
  for (const row of rows) {
    assert.equal(row.slices[0].op, "prepare");
    assert(row.slices.slice(1, row === ready ? -1 : undefined).every(s => s.op === "wait"));
    assert(row.events.some(e => e.event === "running"));
    assert.equal(row.events.filter(e => e.event === "warm-start").length, 1);
    assert.deepEqual([row.afterClose.resources, row.afterClose.leases, row.afterClose.preparing], [0, 0, false]);
  }
  assert.equal(timeout.slices.length, 14);
  assert(timeout.atExit.ms >= 600_000);
  assert(timeout.events.some(e => e.event === "running" && e.ms >= 540_000));
  assert.match(timeout.cli.stderr, /环境准备超时，命令未启动/);
  assert.equal(cancel.slices.length, 2);
  assert.match(cancel.cli.stderr, /环境准备已取消，命令未启动/);
  assert.equal(disconnect.slices.length, 2);
  assert.equal(disconnect.cli.signal, "SIGTERM");
  for (const row of [timeout, cancel, disconnect]) {
    if (row !== disconnect) assert.equal(row.cli.exitCode, 125);
    const cause = row.events.find(e => e.event === "abort")?.reason;
    if (row === timeout) assert(cause === "TimeoutError" || cause === "NetworkError");
    else assert.equal(cause, row === cancel ? "AbortError" : "NetworkError");
    const reason = row === cancel ? "已取消" : cause === "TimeoutError" ? "超时" : "中断";
    assert.deepEqual(row.events.filter(e => e.event === "task-log").map(e => e.message),
      ["[project-run] 未验证 go cat 环境准备" + reason + "，命令未启动。"]);
    assert.deepEqual(row.dispatched, []);
    assert.deepEqual([row.beforeClose.resources, row.beforeClose.leases, row.beforeClose.preparing], [0, 0, false]);
  }
  assert(ready.atExit.ms >= 305_000 && ready.slices.at(-2)?.ready);
  assert.equal(ready.slices.at(-1)?.op, "run");
  assert.deepEqual(ready.dispatched, ["cat"]);
  assert.equal(ready.cli.exitCode, 0);
  assert.equal(ready.cli.stdout, "retained\n");
  return rows;
}
