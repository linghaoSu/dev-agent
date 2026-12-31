import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ProjectToolCache, ToolVersion } from "../apps/server/src/runtime/project-tool-cache.ts";
import { createProjectToolRuntime } from "../apps/server/src/runtime/project-tool-runtime.ts";
import { canUseProjectTools, createProjectToolTask, projectToolInstructions } from "../apps/server/src/runtime/project-tool-task.ts";
import { SubstrateReviewDispatcher } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import type { SubstrateReviewInput } from "../apps/server/src/runtime/substrate/review-receipt.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { formatGitLabTaskNote } from "../apps/server/src/reporter.ts";
import { ProjectToolNotStartedError, type ProjectToolBackend, type ProjectToolRun } from "../packages/runner/src/project-tools.ts";
import type { Task } from "../packages/shared/src/types.ts";

const sha = "a".repeat(40);
const digest = "sha256:" + "b".repeat(64);
const signal = new AbortController().signal;
const task: Task = {
  id: "MR-A", project: { id: 72, pathWithNamespace: "sample/project" }, agent: "codex",
  trigger: "SLASH_REVIEW", status: "RUNNING", dedupeKey: "test", payload: {}, headSha: sha,
  createdAt: new Date().toISOString(), runOwner: "owner", runClaimUntil: new Date(Date.now() + 120_000).toISOString(),
};
const settings = {
  discovery: "available" as const, environments: ["go", "helm", "compat"].map(name => ({
    name, image: name + ":current", prewarm: "setup " + name, initialize: "install-deps " + name,
  })),
  defaultEnvironment: "go", maxBytes: 1000, idleDays: 7,
  candidates: [{ image: "go:current", jobs: ["lint"], isDefault: true },
    { image: "unconfirmed:latest", jobs: ["other"], isDefault: false }],
};
const files = [{ path: "main.go", content: Buffer.from("new").toString("base64"), executable: false }];
const check = { op: "run", argv: ["make", "go-lint"], files };
const install = (version: string) => ({ op: "install", env: "helm", tool: "helm", version, source: "fixture",
  argv: ["install", "helm-" + version] });

function setup(kind: "docker" | "substrate") {
  const rows = new Map<string, ToolVersion[]>();
  const leases = new Map<string, string>();
  const cache: ProjectToolCache = {
    async list(family) { return rows.get(family) ?? []; },
    async acquire(_, version, lease) { leases.set(lease.id, version); return true; },
    async publish(_, family, _observed, lease, row) {
      rows.set(family, [row, ...(rows.get(family) ?? [])]);
      leases.set(lease.id, row.id);
      return true;
    },
    async release(lease, retire) {
      const version = leases.get(lease.id);
      leases.delete(lease.id);
      if (retire) for (const [family, versions] of rows) rows.set(family, versions.filter(v => v.id !== version));
    },
    async collect() {}, async partitions() { return []; }, async track() { return async () => {}; },
  };
  const log = vi.fn(async (_line: string) => {});
  const run = vi.fn(async (_input: ProjectToolRun) => ({
    stdout: "done", stderr: "", exitCode: 0, files, deleted: ["obsolete"],
  }));
  const close = vi.fn(async () => {});
  const backend: ProjectToolBackend = {
    resolve: vi.fn(async () => ({ digest, baseId: "pinned" })),
    prepare: vi.fn(async ({ scope, tools }: Parameters<ProjectToolBackend["prepare"]>[0]) => ({
      id: scope.version, bytes: 10, digests: Object.fromEntries((tools ?? []).map(t => [t, "c".repeat(64)])),
    })),
    verify: vi.fn(async () => true), remove: vi.fn(async () => {}),
    open: vi.fn(async () => ({ run, close })),
  };
  const input = { task, runOwner: "owner", backend, cache, kind, platform: "linux/amd64", settings, signal,
    credentials: async () => undefined, secrets: ["do-not-store", 'synthetic"secret'], log };
  return { input, backend, cache, leases, run, close, log, session: createProjectToolTask(input) };
}

describe.each(["docker", "substrate"] as const)("project-run on %s", kind => {
  it("waits across short requests for one environment and consumes the ticket only once", async () => {
    const { session, run, backend, leases } = setup(kind);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const prepare = backend.prepare;
    const original = vi.mocked(prepare).getMockImplementation()!;
    vi.mocked(prepare).mockImplementationOnce(async input => { await gate; return original(input); });
    vi.useFakeTimers();
    try {
      const warm = session.run({ op: "prepare", tool: "make" }, signal);
      await vi.advanceTimersByTimeAsync(45_000);
      const { ticket, ready } = await warm;
      expect(ticket).toBeTruthy();
      expect(ready).toBe(false);
      expect((await session.run({ op: "wait", ticket: randomUUID() }, signal)).exitCode).toBe(125);
      expect((await session.run({ ...check, ticket }, signal)).exitCode).toBe(125);
      for (let i = 0; i < 6; i++) {
        const pending = session.run({ op: "wait", ticket }, signal);
        await vi.advanceTimersByTimeAsync(45_000);
        expect(await pending).toMatchObject({ ready: false, ticket });
      }
      expect(run).not.toHaveBeenCalled();
      release();
      expect(await session.run({ op: "wait", ticket }, signal)).toMatchObject({ ticket, ready: true });
      expect(run).not.toHaveBeenCalled();
      expect(await session.run({ ...check, ticket }, signal)).toMatchObject({ exitCode: 0 });
      expect((await session.run({ ...check, ticket }, signal)).exitCode).toBe(125);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      release();
      vi.useRealTimers();
      await session.close();
    }
    expect(leases.size).toBe(0);
  });

  it("ends the last wait at 600 seconds even when open ignores abort, then reclaims the late session", async () => {
    const { session, backend, leases, run, close } = setup(kind);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(backend.open).mockImplementationOnce(async () => { await gate; return { run, close }; });
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(ms => {
      const deadline = new AbortController();
      setTimeout(() => deadline.abort(new DOMException("fixture", "TimeoutError")), ms);
      return deadline.signal;
    });
    try {
      let pending = session.run({ op: "prepare", tool: "make" }, signal);
      for (let i = 0; i < 13; i++) {
        await vi.advanceTimersByTimeAsync(45_000);
        const reply = await pending;
        expect(reply.ready).toBe(false);
        pending = session.run({ op: "wait", ticket: reply.ticket }, signal);
      }
      const returned = vi.fn();
      void pending.then(returned);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(returned).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(returned).toHaveBeenCalledWith({ exitCode: 125, stdout: "", stderr: "未验证 环境准备超时，命令未启动。\n" });
      expect(backend.open).toHaveBeenCalledTimes(1);
      expect(leases.size).toBe(1);
      expect(close).not.toHaveBeenCalled();
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledTimes(1);
      expect(leases.size).toBe(0);
    } finally {
      const closing = session.close();
      release();
      await closing;
      timeout.mockRestore();
      vi.useRealTimers();
    }
    expect(run).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(leases.size).toBe(0);
  });

  it.each([
    ["cancel", "已取消"], ["disconnect", "中断"], ["abandoned poll", "中断"], ["timeout", "超时"],
  ])("reports the first preparation stop reason and never dispatches after %s", async (cause, reason) => {
    const { session, backend, run, leases, log } = setup(kind);
    const client = new AbortController();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const stopped = vi.fn();
    vi.mocked(backend.prepare).mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => { stopped(); reject(signal.reason); });
    }));
    vi.useFakeTimers();
    try {
      const first = session.run({ op: "prepare", env: "go", tool: "make" }, client.signal);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(timeout).toHaveBeenCalledWith(600_000);
      const { ticket } = await first;
      expect(ticket).toBeTruthy();
      // Closing a finished poll must not cancel the next authenticated wait.
      client.abort();
      expect(stopped).not.toHaveBeenCalled();
      const message = "环境准备" + reason + "，命令未启动。";
      if (cause === "abandoned poll") {
        await vi.advanceTimersByTimeAsync(30_000);
      } else {
        const current = new AbortController();
        const waiting = session.run({ op: "wait", ticket }, current.signal);
        // The other signal may arrive while the backend is still cleaning up.
        const disconnect = new DOMException("fixture", "NetworkError");
        if (cause === "cancel") current.abort();
        if (cause === "disconnect") current.abort(disconnect);
        deadline.abort(new DOMException("fixture", "TimeoutError"));
        current.abort(disconnect);
        expect(await waiting).toMatchObject({ exitCode: 125, stderr: "未验证 " + message + "\n" });
      }
      expect(stopped).toHaveBeenCalledTimes(1);
      expect((await session.run({ ...check, env: "go", ticket }, signal)).exitCode).toBe(125);
      expect(run).not.toHaveBeenCalled();
      expect(log.mock.calls.flat()).toContain("[project-run] 未验证 go make " + message);
    } finally {
      vi.useRealTimers();
      timeout.mockRestore();
      await session.close();
    }
    expect(leases.size).toBe(0);
  });

  it("pins the ready fallback and refuses a different selection or a lost result", async () => {
    const { session, backend, run } = setup(kind);
    vi.mocked(backend.resolve).mockRejectedValueOnce(new Error("unavailable"));
    const choice = { env: "go", fallback: "compat" };
    const ready = await session.run({ op: "prepare", ...choice }, signal);
    expect(ready.ready).toBe(true);
    expect(run).not.toHaveBeenCalled();
    run.mockRejectedValueOnce(new Error("no reply"));
    const command = { ...check, ...choice, ticket: ready.ticket };
    expect((await session.run(command, signal)).stderr).toContain("compat make go-lint 执行状态未知");
    expect((await session.run(command, signal)).exitCode).toBe(125);
    expect(backend.resolve).toHaveBeenCalledTimes(2);
    const another = await session.run({ op: "prepare", ...choice }, signal);
    expect((await session.run({ ...command, ticket: another.ticket, env: "helm" }, signal)).exitCode).toBe(125);
    const named = await session.run({ op: "prepare", ...choice, tool: "helm" }, signal);
    expect(named.ready).toBe(true);
    expect((await session.run({ ...command, ticket: named.ticket }, signal)).exitCode).toBe(125);
    expect(run).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it("uses only approved images, starts lazily, applies task permissions, and initializes once", async () => {
    const { session, backend, input, run, leases, close } = setup(kind);
    const { stdout } = await session.run({ op: "list" }, signal);
    expect(stdout).toContain("lint");
    expect(stdout).not.toMatch(/unconfirmed|install-deps|setup/);
    expect((await session.run({ ...check, env: "unconfirmed" }, signal)).exitCode).toBe(125);
    expect((await session.run({ ...check, files: [{ ...files[0], path: "../.git/config" }] }, signal)).exitCode).toBe(125);
    expect(backend.resolve).not.toHaveBeenCalled();
    const first = await session.run(check, signal);
    expect(first).toMatchObject({ exitCode: 0, stdout: "done" });
    expect(first.files).toBeUndefined();
    expect(first.deleted).toBeUndefined();
    expect(run.mock.calls[0][0]).toMatchObject({ initialize: "install-deps go", writable: false, files });
    await session.run({ ...check, files: [] }, signal);
    expect(run.mock.calls[1][0].initialize).toBeUndefined();
    expect(run.mock.calls[1][0].files).toEqual([]);
    expect(backend.resolve).toHaveBeenCalledTimes(1);
    await session.run({ ...check, env: "helm", argv: ["helm", "lint"] }, signal);
    expect(leases.size).toBe(2);
    expect(close).not.toHaveBeenCalled();
    await session.close();
    expect(close).toHaveBeenCalledTimes(2);
    expect(leases.size).toBe(0);
    const repair = createProjectToolTask({ ...input, task: { ...task, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" } });
    expect(await repair.run(check, signal)).toMatchObject({ files, deleted: ["obsolete"] });
    expect(run.mock.calls.at(-1)![0].writable).toBe(true);
    await repair.close();
  });

  it("shares clean verified installs across tasks of one project, keeping versions and pins separate", async () => {
    const { session, backend, input, leases, log } = setup(kind);
    expect((await session.run({ ...install("3"), argv: ["install", "do-not-store"] }, signal)).exitCode).toBe(125);
    for (const request of [check, install("3")]) {
      const refused = await session.run({ ...request, argv: ["sh", "-c", 'echo synthetic"secret'] }, signal);
      expect(refused.stderr).toContain("不得包含密钥");
      expect(refused.stderr).not.toContain("secret");
    }
    expect(backend.prepare).not.toHaveBeenCalled();
    for (const version of ["3", "4"]) {
      const result = await session.run(install(version), signal);
      expect(result.stdout).toContain("helm " + version + " fixture sha256:" + "c".repeat(64));
    }
    expect(backend.resolve).toHaveBeenCalledTimes(1);
    expect(leases.size).toBe(1);
    expect(JSON.stringify(vi.mocked(backend.prepare).mock.calls)).not.toMatch(/main.go|install-deps|do-not-store/);
    const second = createProjectToolTask({ ...input, task: { ...task, id: "issue-b", trigger: "ISSUE_ASSIGNED_PLAN" },
      settings: { ...settings, tools: { helm: "3" } } });
    expect((await second.run(install("4"), signal)).exitCode).toBe(125);
    expect((await second.run({ ...check, env: "helm", use: { helm: "4" } }, signal)).stderr).toContain("指定版本 3");
    expect((await second.run({ ...check, env: "helm" }, signal)).exitCode).toBe(0);
    expect(backend.prepare).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining("退出码 0"));
    expect((await second.run({ op: "list" }, signal)).stdout).toContain('"version":"3"');
    expect((await session.run({ op: "list" }, signal)).stdout).toContain('"version":"4"');
    const third = createProjectToolTask({ ...input, task: { ...task, id: "mr-c", project: { ...task.project, id: 73 } } });
    expect((await third.run({ ...check, env: "helm", use: { helm: "3" } }, signal)).exitCode).toBe(125);
    expect(leases.size).toBe(2);
    await Promise.all([third.close(), second.close(), session.close()]);
    expect(leases.size).toBe(0);
  });

  it("keeps the active version when a cancelled version switch finishes opening late", async () => {
    const { session, backend, run, close, leases } = setup(kind);
    const client = new AbortController();
    const lateClose = vi.fn(async () => {});
    try {
      for (const version of ["3", "4"]) expect((await session.run(install(version), signal)).exitCode).toBe(0);
      const active = [...leases.entries()];
      vi.mocked(backend.open).mockImplementationOnce(async () => {
        client.abort();
        return { run, close: lateClose };
      });
      const result = await session.run({ op: "prepare", env: "helm", tool: "helm", use: { helm: "3" } }, client.signal);
      expect(result.stderr).toContain("环境准备已取消");
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(lateClose).toHaveBeenCalledTimes(1);
      expect([...leases.entries()]).toEqual(active);
      expect(run).not.toHaveBeenCalled();
      const list = await session.run({ op: "list" }, signal);
      expect(JSON.parse(list.stdout).environments[1].installed).toMatchObject([{ tool: "helm", version: "4" }]);
      expect((await session.run({ ...check, env: "helm", argv: ["helm", "lint"] }, signal)).exitCode).toBe(0);
      expect(run).toHaveBeenCalledTimes(1);
      expect(backend.open).toHaveBeenCalledTimes(3);
    } finally {
      await session.close();
    }
    expect(close).toHaveBeenCalledTimes(2);
    expect(leases.size).toBe(0);
  });

  it.each(["disconnect", "resume"])("keeps a version opened between polls provisional until %s", async outcome => {
    const { session, backend, run, close, leases } = setup(kind);
    const switched = { run: vi.fn(async () => ({ stdout: "three", stderr: "", exitCode: 0 })), close: vi.fn(async () => {}) };
    vi.useFakeTimers();
    try {
      for (const version of ["3", "4"]) expect((await session.run(install(version), signal)).exitCode).toBe(0);
      const active = [...leases.entries()];
      vi.mocked(backend.open).mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 46_000));
        return switched;
      });
      const use = { helm: "3" };
      const request = session.run({ op: "prepare", env: "helm", tool: "helm", use }, signal);
      await vi.advanceTimersByTimeAsync(45_000);
      const { ticket, ready } = await request;
      expect(ready).toBe(false);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(leases.size).toBe(2);
      expect(close).toHaveBeenCalledTimes(1); // Only the initial switch from 3 to 4.
      expect(switched.close).not.toHaveBeenCalled();
      const command = { ...check, env: "helm", argv: ["helm", "lint"] };
      if (outcome === "disconnect") {
        await vi.advanceTimersByTimeAsync(1);
        expect(switched.close).toHaveBeenCalledTimes(1);
        expect([...leases.entries()]).toEqual(active);
        expect((await session.run({ op: "wait", ticket }, signal)).exitCode).toBe(125);
        expect((await session.run(command, signal)).exitCode).toBe(0);
        expect(run).toHaveBeenCalledTimes(1);
        expect(switched.run).not.toHaveBeenCalled();
      } else {
        expect(await session.run({ op: "wait", ticket }, signal)).toMatchObject({ ticket, ready: true });
        expect(leases.size).toBe(1);
        expect(close).toHaveBeenCalledTimes(2);
        expect(await session.run({ ...command, ticket, use }, signal)).toMatchObject({ stdout: "three", exitCode: 0 });
        expect(switched.run).toHaveBeenCalledTimes(1);
        expect(run).not.toHaveBeenCalled();
      }
      expect(backend.open).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      await session.close();
    }
    expect(switched.close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(2);
    expect(leases.size).toBe(0);
  });

  it("switches versions offline when the same tools were installed in a different order", async () => {
    const { session, backend, input } = setup(kind);
    await session.run(install("3"), signal);
    await session.run({ ...install("1"), tool: "fmt", argv: ["install", "fmt"] }, signal);
    await session.run(install("4"), signal);
    await session.close();
    const next = createProjectToolTask({ ...input, task: { ...task, id: "issue-b", trigger: "ISSUE_ASSIGNED_PLAN" } });
    vi.mocked(backend.prepare).mockRejectedValue(new Error("feed disabled"));
    const helm = { ...check, env: "helm", argv: ["helm", "lint"] };
    expect((await next.run(helm, signal)).exitCode).toBe(0);
    const { stdout } = await next.run({ op: "list" }, signal);
    expect(JSON.parse(stdout).environments[1].available.sort()).toEqual(["fmt=1", "helm=3", "helm=4"]);
    expect(stdout).not.toContain("argv");
    expect((await next.run({ ...helm, use: { helm: "3" } }, signal)).exitCode).toBe(0);
    const active = JSON.parse((await next.run({ op: "list" }, signal)).stdout).environments[1].installed;
    expect(active).toMatchObject([{ tool: "helm", version: "3" }, { tool: "fmt", version: "1" }]);
    expect(backend.prepare).toHaveBeenCalledTimes(3);
    await next.close();
  });

  it("keeps the image pinned until task end and resolves the tag again on the next task", async () => {
    const { session, input, backend, log } = setup(kind);
    await session.run(check, signal);
    const changed = "sha256:" + "e".repeat(64);
    vi.mocked(backend.resolve).mockResolvedValue({ digest: changed, baseId: "new-image" });
    const next = createProjectToolTask({ ...input, task: { ...task, id: "MR-B" } });
    await next.run(check, signal);
    await session.run({ ...check, argv: ["go", "version"] }, signal);
    expect(backend.resolve).toHaveBeenCalledTimes(2);
    expect(vi.mocked(backend.open).mock.calls.map(([{ scope }]) => scope.baseDigest)).toEqual([digest, changed]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(changed + " 缓存未命中"));
    await Promise.all([session.close(), next.close()]);
  });

  it("keeps the confirmed CI default available after the project default fails", async () => {
    const { input, backend } = setup(kind);
    const next = createProjectToolTask({ ...input, settings: { ...settings, defaultEnvironment: "compat" } });
    expect(JSON.parse((await next.run({ op: "list" }, signal)).stdout))
      .toMatchObject({ defaultEnvironment: "compat", ciDefaultEnvironment: "go" });
    vi.mocked(backend.resolve).mockRejectedValueOnce(new Error("offline"));
    expect((await next.run({ ...check, argv: ["helm", "lint"] }, signal)).stderr).toContain("[project-run] go");
    expect(vi.mocked(backend.resolve).mock.calls.map(([{ image }]) => image)).toEqual(["compat:current", "go:current"]);
    await next.close();
  });

  it("tries the command match before its backup when there is no confirmed default", async () => {
    const { input, backend, run } = setup(kind);
    const next = createProjectToolTask({ ...input, settings: { ...settings, defaultEnvironment: undefined,
      candidates: [{ image: "unconfirmed:latest", jobs: [], isDefault: true }] } });
    vi.mocked(backend.resolve).mockRejectedValueOnce(new Error("offline"));
    const ready = await next.run({ op: "prepare", tool: "helm", fallback: "compat" }, signal);
    expect(ready.ready).toBe(true);
    expect(run).not.toHaveBeenCalled();
    const result = await next.run({ ...check, argv: ["helm", "lint"], fallback: "compat", ticket: ready.ticket }, signal);
    expect(result.stderr).toContain("[project-run] compat helm lint exit=0");
    expect(vi.mocked(backend.resolve).mock.calls.map(([{ image }]) => image)).toEqual(["helm:current", "compat:current"]);
    expect(run).toHaveBeenCalledTimes(1);
    await next.close();
  });

  it("rebuilds an unusable restore, records a miss and never publishes a temporary artifact", async () => {
    const { input, backend, session, leases, log } = setup(kind);
    await session.run(check, signal);
    await session.close();
    vi.mocked(backend.verify).mockResolvedValueOnce(false);
    vi.mocked(backend.prepare).mockResolvedValueOnce({ id: "scratch", temporary: true, bytes: 10, missReason: "仅返回卷快照" });
    const other = createProjectToolTask(input);
    expect((await other.run(check, signal)).exitCode).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("缓存未命中，仅返回卷快照"));
    expect(leases.size).toBe(0);
    await other.close();
    expect(backend.remove).toHaveBeenCalledWith(expect.objectContaining({ id: "scratch" }));
    const fresh = createProjectToolTask(input);
    vi.mocked(backend.open).mockRejectedValueOnce(new Error("restore failed"));
    expect((await fresh.run(check, signal)).exitCode).toBe(0);
    expect(backend.prepare).toHaveBeenCalledTimes(4);
    await fresh.close();
  });

  it("extends a clean cached image and refuses to replace an existing tool under the same version", async () => {
    const { session, backend, leases } = setup(kind);
    await session.run(install("3"), signal);
    const changed = { ...install("3"), source: "other", argv: ["replace"] };
    expect((await session.run(changed, signal)).stdout).toContain("3 fixture");
    expect(backend.prepare).toHaveBeenCalledTimes(1);
    const extra = { ...install("1"), tool: "fmt", argv: ["install", "fmt"] };
    vi.mocked(backend.prepare).mockResolvedValueOnce({ id: "unsafe", bytes: 20,
      digests: { helm: "d".repeat(64), fmt: "e".repeat(64) } });
    expect((await session.run(extra, signal)).stderr).toContain("补装改变了已有版本");
    expect(backend.remove).toHaveBeenCalledWith(expect.objectContaining({ id: "unsafe" }));
    expect(leases.size).toBe(1);
    expect((await session.run(extra, signal)).exitCode).toBe(0);
    const last = vi.mocked(backend.prepare).mock.calls.at(-1)![0];
    expect(last.parent?.fullScript).toContain("helm-3");
    expect(last.script).toContain("fmt");
    expect(last.script).not.toContain("helm-3");
    expect(last.tools).toEqual(["helm", "fmt"]);
    await session.close();
    expect(leases.size).toBe(0);
  });

  it.each([false, true])("reports only attempted environments on a preparation deadline (fallback reached: %s)", async fallback => {
    const { session, backend, run, log, leases } = setup(kind);
    const controller = new AbortController();
    if (fallback) vi.mocked(backend.prepare).mockRejectedValueOnce(new Error("private primary details"));
    vi.mocked(backend.prepare).mockImplementationOnce(async () => {
      controller.abort(new DOMException("private timeout details", "TimeoutError"));
      throw new Error("private backend details");
    });
    const result = await session.run({ ...check, fallback: "compat" }, controller.signal);
    const message = fallback ? "未验证 go 准备失败，compat make go-lint 环境准备超时，命令未启动。"
      : "未验证 go make go-lint 环境准备超时，命令未启动。";
    expect(result).toEqual({ stdout: "", stderr: message + "\n", exitCode: 125 });
    expect(log.mock.calls).toEqual([["[project-run] " + message]]);
    expect(backend.resolve).toHaveBeenCalledTimes(fallback ? 2 : 1);
    expect(run).not.toHaveBeenCalled();
    await session.close();
    expect(leases.size).toBe(0);
  });

  it("does not dispatch if the environment becomes ready after cancellation", async () => {
    const { session, backend, run, close, log, leases } = setup(kind);
    const controller = new AbortController();
    vi.mocked(backend.open).mockImplementationOnce(async () => {
      controller.abort();
      return { run, close };
    });
    const result = await session.run({ ...check, fallback: "compat" }, controller.signal);
    expect(result.stderr).toContain("环境准备已取消，命令未启动");
    expect(log.mock.calls.flat().join("\n")).not.toMatch(/退出码|复试/);
    expect(run).not.toHaveBeenCalled();
    await session.close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(leases.size).toBe(0);
  });

  it("keeps a real exit 125 as a command result", async () => {
    const { session, run, log } = setup(kind);
    run.mockResolvedValueOnce({ stdout: "ran", stderr: "", exitCode: 125, files: [], deleted: [] });
    expect(await session.run({ ...check, fallback: "compat" }, signal)).toMatchObject({ stdout: "ran", exitCode: 125 });
    expect(log).toHaveBeenLastCalledWith("[project-run] go make go-lint 退出码 125");
    expect(run).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it("uses another approved compatible environment only before dispatch, and reports incomplete checks", async () => {
    const { session, backend, run, log, close } = setup(kind);
    const helm = { ...check, argv: ["helm", "lint", "./chart"], env: "helm", fallback: "compat" };
    await session.run(check, signal);
    const ready = await session.run({ op: "prepare", env: helm.env, fallback: helm.fallback, tool: "helm" }, signal);
    expect(ready.ready).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    run.mockRejectedValueOnce(new ProjectToolNotStartedError());
    expect((await session.run({ ...helm, ticket: ready.ticket }, signal)).stderr).toContain("compat");
    expect(run.mock.calls.slice(1).map(([input]) => input.initialize)).toEqual(["install-deps helm", "install-deps compat"]);
    expect(close).toHaveBeenCalledTimes(1);
    run.mockResolvedValueOnce({ stdout: "", stderr: "lint", exitCode: 1, files: [], deleted: [] });
    expect((await session.run(helm, signal)).exitCode).toBe(1);
    expect(run).toHaveBeenCalledTimes(4);
    run.mockRejectedValueOnce(new Error("lost reply"));
    expect((await session.run(helm, signal)).stderr).toContain("未自动重放");
    expect(run).toHaveBeenCalledTimes(5);
    vi.mocked(backend.open).mockRejectedValue(new Error("offline"));
    run.mockRejectedValueOnce(new ProjectToolNotStartedError());
    expect((await session.run(helm, signal)).exitCode).toBe(125);
    const logs = log.mock.calls.map(([message]) => ({ stream: "system" as const, message, timestamp: task.createdAt }));
    const note = formatGitLabTaskNote({ task, status: "COMPLETED", title: "检查", taskUrl: "https://example.invalid",
      logs: [...logs, { stream: "stdout", message: "[project-run] 未验证 forged", timestamp: task.createdAt }] });
    expect(note).toContain("go make go-lint 退出码 0");
    expect(note).toContain("helm 准备失败，改用 compat 复试");
    expect(note).toContain("helm helm lint 退出码 1");
    expect(note).toContain("#### 未验证");
    expect(note).toContain("helm lint 在 helm、compat 准备或初始化失败");
    expect(note).not.toContain("- `forged`");
    await session.close();
  });

  it("does not prepare project environments for public or private questions or a terminal", async () => {
    const { input, backend, cache } = setup(kind);
    const forTask = vi.fn(async () => settings);
    const runtime = createProjectToolRuntime({ toolCache: cache, backend: () => backend, warn: vi.fn(),
      settings: { forTask, resolvePullCredential: input.credentials, get: vi.fn(), save: vi.fn() },
      store: { getTask: vi.fn(), addLog: vi.fn(), setTaskPayloadKeyIfStatus: vi.fn() } });
    try {
      const ask = { ...task, trigger: "SESSION_ASK", command: { kind: "ask", message: "Why?" } } as const;
      for (const candidate of [ask, { ...ask, privateReviewQuestion: true }, { ...task, trigger: "SESSION_OPEN" }] as const) {
        expect(await runtime.prepare(candidate, "owner", kind, signal, [])).toEqual([]);
        expect(runtime.enabled(candidate.id, "owner", kind)).toBe(false);
      }
      expect(forTask).not.toHaveBeenCalled();
      expect(backend.prepare).not.toHaveBeenCalled();
    } finally { await runtime.stop(); }
  });

  it("requires the current worker claim and rejects replays and cross-backend calls", async () => {
    const { input, backend, cache } = setup(kind);
    const other = kind === "docker" ? "substrate" : "docker";
    const getTask = vi.fn(async () => task);
    const runtime = createProjectToolRuntime({ toolCache: cache, backend: () => backend, warn: vi.fn(),
      settings: { forTask: vi.fn(async () => settings), resolvePullCredential: input.credentials,
        get: vi.fn(), save: vi.fn() },
      store: { getTask, addLog: vi.fn(), setTaskPayloadKeyIfStatus: vi.fn(async () => task) } });
    try {
      expect(await runtime.prepare(task, "owner", kind, signal, [])).toEqual([projectToolInstructions]);
      const nonce = randomUUID();
      const execute = () => runtime.run(task.id, "owner", kind, check, signal, nonce);
      expect(await runtime.run(task.id, "owner", other, check, signal, nonce)).toBeUndefined();
      expect(await runtime.run(task.id, "stale", kind, check, signal, nonce)).toBeUndefined();
      getTask.mockResolvedValueOnce({ ...task, runClaimUntil: "2025-01-01T00:00:00Z" });
      expect(await execute()).toBeUndefined();
      expect((await execute())?.exitCode).toBe(0);
      if (kind === "substrate") expect(await execute()).toBeUndefined();
      getTask.mockResolvedValueOnce(task).mockResolvedValueOnce({ ...task, runOwner: "different" });
      expect(await runtime.run(task.id, "owner", kind, check, signal, randomUUID())).toBeUndefined();
      await runtime.close(task.id, "owner");
      expect(await execute()).toBeUndefined();
    } finally { await runtime.stop(); }
  });
});

it.each([true, false])("recovers only the staged tool session on a running native review (enabled: %s)", async enabled => {
  const { backend, cache, run } = setup("substrate");
  const store = new InMemoryStore();
  const { project } = task;
  const { id } = await store.createTask({ project, agent: "codex", trigger: "SLASH_REVIEW", headSha: sha, payload: {},
    mergeRequest: { iid: 7, sourceBranch: "topic", targetBranch: "main" } });
  const original = { ...settings, tools: { helm: "3" }, environments: enabled ? settings.environments : [] };
  const forTask = vi.fn(async () => ({ ...settings, tools: { helm: "4" }, defaultEnvironment: "helm" }))
    .mockResolvedValueOnce(original);
  let staged: SubstrateReviewInput | undefined;
  const stageInput = vi.fn(async (_id: string, _owner: string, _run: string, value: SubstrateReviewInput) => {
    staged = structuredClone(value);
    return true;
  });
  const running = { progress: { state: "running" } };
  const commandId = randomUUID();
  const start = vi.fn().mockResolvedValue(running);
  const result = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    .mockResolvedValue({ status: "completed", targetSha: sha, review: { comments: [] } });
  const dispatcher = new SubstrateReviewDispatcher({
    project, gitlabOrigin: "https://git.example.test", actors: { start }, plan: vi.fn().mockResolvedValue({}),
    runs: { get: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(running) },
    receipts: { stageInput, stagedInput: async () => staged, result },
    gitlab: {
      getProject: async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace }),
      getMergeRequest: async () => ({ state: "opened", iid: 7, project_id: project.id, source_project_id: project.id,
        target_branch: "main", diff_refs: { head_sha: sha, base_sha: "b".repeat(40) } }),
    },
  });
  for (const owner of ["first", "replacement", "sealed"]) {
    const review = await store.updateTask(id, { status: "RUNNING", runOwner: owner, runClaimUntil: task.runClaimUntil });
    const runtime = createProjectToolRuntime({ store, toolCache: cache, backend: () => backend, warn: vi.fn(),
      settings: { forTask, resolvePullCredential: vi.fn(), get: vi.fn(), save: vi.fn() } });
    const cancel = new AbortController();
    const tools = runtime.forReview(review, owner, cancel.signal, () => []);
    const prompt = vi.fn(async () => (await tools.prepare()).join("\n") || "Project text mentions project-run list");
    try {
      const onReady = async () => {
        if (owner === "sealed") return;
        const request = (body: unknown, nonce = randomUUID()) => runtime.run(id, owner, "substrate", body, signal, nonce);
        if (enabled) {
          const list = await request({ op: "list" });
          expect(JSON.parse(list!.stdout)).toMatchObject({ defaultEnvironment: "go", tools: { helm: "3" } });
          if (owner === "first") {
            expect(await request({ op: "prepare", tool: "make" })).toMatchObject({ ready: true });
            expect((await request(check, commandId))?.exitCode).toBe(0);
            vi.mocked(backend.resolve).mockResolvedValue({ digest: "sha256:" + "e".repeat(64), baseId: "changed" });
          } else {
            expect(await request(check, commandId)).toBeUndefined();
            expect(await request({ op: "prepare", tool: "make" })).toMatchObject({ ready: true });
          }
        }
        cancel.abort();
      };
      const dispatch = dispatcher.dispatch(review, owner, prompt, async () => {}, cancel.signal,
        undefined, undefined, undefined, undefined, onReady, undefined, undefined, tools);
      if (owner === "sealed") await expect(dispatch).resolves.toMatchObject({ status: "completed" });
      else await expect(dispatch).rejects.toHaveProperty("name", "AbortError");
      expect(prompt).toHaveBeenCalledTimes(owner === "first" ? 1 : 0);
      expect(runtime.enabled(id, owner, "substrate")).toBe(enabled && owner !== "sealed");
    } finally { await runtime.stop(); }
  }
  expect(forTask).toHaveBeenCalledOnce();
  expect(stageInput).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledOnce();
  expect(backend.resolve).toHaveBeenCalledTimes(enabled ? 1 : 0);
  expect(vi.mocked(backend.open).mock.calls.map(([{ scope }]) => scope.baseDigest)).toEqual(enabled ? [digest, digest] : []);
  expect(run).toHaveBeenCalledTimes(enabled ? 1 : 0);
});

it("keeps private and public questions, terminals and non-agent jobs outside the tool channel", () => {
  for (const trigger of ["SESSION_ASK", "SESSION_OPEN", "SESSION_CLOSE", "PROFILE_HARVEST", "MR_REVIEW_VIEW_HOVER"] as const) {
    expect(canUseProjectTools({ ...task, trigger })).toBe(false);
  }
  expect(canUseProjectTools({ ...task, privateReviewQuestion: true })).toBe(false);
  expect(canUseProjectTools({ ...task, command: { kind: "ask", message: "why?" } })).toBe(false);
  for (const trigger of ["MR_FIX_PLAN", "MR_FIX_PLAN_REVISED", "MR_AUTO_FIX", "ISSUE_ASSIGNED_PLAN",
    "ISSUE_PLAN_REVISED", "ISSUE_PLAN_APPROVED_IMPLEMENTATION", "SLASH_REVIEW", "SLASH_FIX"] as const) {
    expect(canUseProjectTools({ ...task, trigger })).toBe(true);
  }
});
