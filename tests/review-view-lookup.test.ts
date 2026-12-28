import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { defaultReviewViewHoverConfig } from "../apps/server/src/config.ts";
import { evictHoverCache, findInstallRoot, listCacheUnits, NodeModulesCache } from "../apps/server/src/modules/review-view/hover-cache.ts";
import { lookupPreparer } from "../apps/server/src/modules/review-view/lookup-prepare.ts";
import type { MergeRequestLifecycle } from "../apps/server/src/store.ts";
import {
  DEFAULT_LOOKUP_CONFIG,
  LookupService,
  LookupUnavailable,
  classifySessionExit,
  lookupOwner,
  type LookupDeps,
  type LookupTarget,
} from "../apps/server/src/modules/review-view/lookup.ts";
import { processOf } from "../apps/server/src/container-exec/docker.ts";
import type { SessionExit, SessionProcess } from "../apps/server/src/ports/container-exec.ts";

/** §18.8.19 lookup sessions: start, answer, cache, limits and recycling. */

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** A session process answering from a function, without a container. */
function fakeProcess(answer: (request: Record<string, unknown>) => Record<string, unknown> | undefined, options: { ready?: boolean; delayMs?: number } = {}): SessionProcess & { asked: Array<Record<string, unknown>>; killed: boolean; exit: (exit?: SessionExit) => void } {
  const lineListeners: Array<(line: string) => void> = [];
  const exitListeners: Array<(exit?: SessionExit) => void> = [];
  const process = {
    asked: [] as Array<Record<string, unknown>>,
    killed: false,
    write(line: string) {
      const request = JSON.parse(line) as Record<string, unknown>;
      process.asked.push(request);
      const reply = answer(request);
      if (reply) setTimeout(() => lineListeners.forEach((listener) => listener(JSON.stringify({ id: request.id, ...reply }))), options.delayMs ?? 0);
    },
    onLine(listener: (line: string) => void) {
      lineListeners.push(listener);
      setTimeout(() => listener(JSON.stringify(options.ready === false ? { ready: false, error: "boom" } : { ready: true })), 0);
    },
    onExit(listener: (exit?: SessionExit) => void) {
      exitListeners.push(listener);
    },
    kill() {
      process.killed = true;
      exitListeners.forEach((listener) => listener({ code: 137, signal: null, oomKilled: false }));
    },
    /** Ends the process on its own (not through `kill`): an OOM, a crash, or a kill from outside. */
    exit(exit?: SessionExit) {
      exitListeners.forEach((listener) => listener(exit));
    },
  };
  return process;
}

const target = (over: Partial<LookupTarget> = {}): LookupTarget => ({
  projectId: 7, mergeRequestIid: 3, sha: "a".repeat(40), language: "ts", file: { kind: "repo", path: "src/a.ts" }, from: "src/a.ts", ...over,
});

describe("§18.8.19 LookupService", () => {
  let scratchRoot: string;
  const services: LookupService[] = [];
  /**
   * Until no session of this test's services is still `starting` (2 s at most), then one more 20 ms: a fixed
   * 20 ms alone was too short on a loaded CI runner (the scratch checkout is prepared on disk first).
   */
  const settle = async () => {
    const starting = () => services.some((service) => [...(service as unknown as { sessions: Map<string, { state: string }> }).sessions.values()].some((session) => session.state === "starting"));
    const end = Date.now() + 2_000;
    while (starting() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const make = (deps: Partial<LookupDeps>, config: Partial<typeof DEFAULT_LOOKUP_CONFIG> = {}) => {
    const service = new LookupService({ ...DEFAULT_LOOKUP_CONFIG, ...config }, {
      scratchRoot,
      prepare: async (_target, scratch) => ({ checkout: path.join(scratch, "repo"), cacheRoot: "/cache", command: ["x"], mounts: [], scratch }),
      start: () => fakeProcess(() => ({ status: "ready", token: { line: 1, col: 1, len: 1, hover: "x" } })),
      ...deps,
    });
    services.push(service);
    return service;
  };

  beforeAll(async () => {
    scratchRoot = await mkdtemp(path.join(os.tmpdir(), "lookup-scratch-"));
  });
  afterEach(() => {
    for (const service of services.splice(0)) service.close();
  });
  afterAll(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  it("protects a lookup's installed dependencies until its process exits, including concurrent readers", async () => {
    const root = await mkdtemp(path.join(scratchRoot, "leases-"));
    const cacheRoot = path.join(root, "cache");
    const checkout = path.join(root, "source");
    const exportTree = async (_repo: string, _sha: string, dir: string) => {
      await mkdir(dir, { recursive: true });
      // Only the nested project has cached dependencies.
      await writeFile(path.join(dir, "pnpm-lock.yaml"), "root");
      await mkdir(path.join(dir, "frontend"), { recursive: true });
      await writeFile(path.join(dir, "frontend", "pnpm-lock.yaml"), "synthetic");
    };
    await exportTree("", "", checkout);
    const image = "runner:fixture";
    const cache = new NodeModulesCache({ cacheRoot, maxBytes: 1e9, minFreePercent: 15, installTimeoutMs: 1000, image,
      freePercent: async () => 80, run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }) });
    await cache.ensure(7, checkout, (await findInstallRoot(checkout, "frontend"))!);
    const producer = target({ sourceTaskId: "view-claude", from: "frontend/src/a.ts", file: { kind: "repo", path: "frontend/src/a.ts" } });
    const prepare = lookupPreparer({ image: async taskId => taskId === producer.sourceTaskId ? image : "runner:default",
      exportTree, config: { ...defaultReviewViewHoverConfig(root), root },
      store: { getMergeRequestLifecycle: async () => ({ workspacePath: checkout } as MergeRequestLifecycle) } });
    const images: Array<string | undefined> = [];
    const service = make({ prepare, start: spec => {
      images.push(spec.image);
      return fakeProcess(() => ({ status: "ready", token: { line: 1, col: 1, len: 1, hover: "x" } }));
    } });
    const peer = make({ prepare });
    for (const reader of [service, peer]) await reader.lookup(producer, "quickinfo", 4, 9);
    await settle();
    expect((await service.lookup(producer, "quickinfo", 4, 9)).status).toBe("ready");
    expect(images).toEqual([image]);
    expect((await service.lookup(target({ sourceTaskId: "other" }), "quickinfo", 4, 9)).status).not.toBe("ready");
    await settle();
    service.close();
    await evictHoverCache({ cacheRoot, maxBytes: 0, all: true });
    expect(await listCacheUnits(cacheRoot)).toMatchObject([{ busy: true }]);
    peer.close();
    await evictHoverCache({ cacheRoot, maxBytes: 0, all: true });
    expect(await listCacheUnits(cacheRoot)).toEqual([]);
  });

  it("answers pending while the session starts, then ready; asks the file under the session's checkout; caches the answer", async () => {
    let started: SessionProcess & { asked: Array<Record<string, unknown>> } | undefined;
    const service = make({ start: () => (started = fakeProcess(() => ({ status: "ready", token: { hover: "h" } }))) });
    expect(await service.lookup(target(), "quickinfo", 4, 9)).toEqual({ status: "pending", retryAfterMs: 2_000 });
    await settle();
    const ready = await service.lookup(target(), "quickinfo", 4, 9);
    expect(ready).toEqual({ status: "ready", answer: expect.objectContaining({ status: "ready", token: { hover: "h" } }) });
    expect(started!.asked).toEqual([expect.objectContaining({ kind: "quickinfo", line: 4, col: 9, from: "src/a.ts", file: expect.stringMatching(/\/repo\/src\/a\.ts$/) })]);
    await service.lookup(target(), "quickinfo", 4, 9);
    expect(started!.asked).toHaveLength(1);
    // A dependency file is asked under the cache root.
    await service.lookup(target({ file: { kind: "cache", cachePath: "node/e/node_modules/kit/index.d.ts" } }), "quickinfo", 2, 3);
    expect(started!.asked[1]!.file).toBe("/cache/node/e/node_modules/kit/index.d.ts");
  });

  it("asks one request at a time per session", async () => {
    const process = fakeProcess(() => ({ status: "ready" }), { delayMs: 30 });
    const service = make({ start: () => process });
    await service.lookup(target(), "quickinfo", 1, 1);
    await settle();
    const both = Promise.all([service.lookup(target(), "quickinfo", 2, 1), service.lookup(target(), "quickinfo", 3, 1)]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(process.asked).toHaveLength(1);
    await both;
    expect(process.asked).toHaveLength(2);
  });

  it("a request past its time answers busy; past the queue cap too", async () => {
    const service = make({ start: () => fakeProcess(() => undefined) }, { requestTimeoutMs: 30, queue: 1 });
    await service.lookup(target(), "quickinfo", 1, 1);
    await settle();
    const first = service.lookup(target(), "quickinfo", 2, 1);
    expect(await service.lookup(target(), "quickinfo", 3, 1)).toEqual({ status: "busy", reason: "按需查询繁忙，稍后再试" });
    expect(await first).toEqual({ status: "busy", reason: "按需查询超时，稍后再试" });
  });

  it("at the session cap, closes the least recently used idle session for a new one; all busy → busy", async () => {
    const processes: Array<ReturnType<typeof fakeProcess>> = [];
    const service = make({ start: () => { const process = fakeProcess(() => ({ status: "ready" })); processes.push(process); return process; } }, { maxSessions: 1 });
    await service.lookup(target(), "quickinfo", 1, 1);
    await settle();
    await service.lookup(target({ sha: "b".repeat(40) }), "quickinfo", 1, 1);
    expect(processes[0]!.killed).toBe(true);
    expect(service.liveSessions).toBe(1);
    // The new one is still starting (not idle): a third head has no slot.
    expect(await service.lookup(target({ sha: "c".repeat(40) }), "quickinfo", 1, 1)).toEqual({ status: "busy", reason: "按需查询繁忙，稍后再试" });
  });

  it("closes idle sessions past idleMs and over-age ones once idle", async () => {
    let now = 0;
    const process = fakeProcess(() => ({ status: "ready" }));
    const service = make({ start: () => process, now: () => now }, { idleMs: 1_000, maxLifetimeMs: 5_000 });
    await service.lookup(target(), "quickinfo", 1, 1);
    await settle();
    now = 500;
    service.sweep();
    expect(service.liveSessions).toBe(1);
    now = 2_000;
    service.sweep();
    expect(service.liveSessions).toBe(0);
    expect(process.killed).toBe(true);
  });

  it("a failed preparation answers unavailable with its reason, and the next lookup tries again", async () => {
    let attempts = 0;
    const service = make({
      prepare: async () => {
        attempts += 1;
        throw new LookupUnavailable("当前工程缺少可用的依赖缓存，暂时无法按需查询");
      },
    });
    expect((await service.lookup(target(), "quickinfo", 1, 1)).status).toBe("pending");
    await settle();
    expect(await service.lookup(target(), "quickinfo", 1, 1)).toEqual({ status: "unavailable", reason: "当前工程缺少可用的依赖缓存，暂时无法按需查询" });
    await service.lookup(target(), "quickinfo", 1, 1);
    await settle();
    expect(attempts).toBe(2);
  });

  // §18.8.19 退出原因: only an OOM says memory; a session this server (or someone else) closed is asked again.
  describe("a session that ends while a request waits", () => {
    const startWaiting = async (config: Partial<typeof DEFAULT_LOOKUP_CONFIG> = {}) => {
      const processes: Array<ReturnType<typeof fakeProcess>> = [];
      const logs: string[] = [];
      // The first process never answers (the request waits); the ones after it do.
      const service = make({
        start: () => {
          const process = fakeProcess(processes.length === 0 ? () => undefined : () => ({ status: "ready", token: { hover: "again" } }));
          processes.push(process);
          return process;
        },
        log: (message) => logs.push(message),
      }, config);
      await service.lookup(target(), "quickinfo", 1, 1);
      await settle();
      const waiting = service.lookup(target(), "quickinfo", 2, 1);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(processes[0]!.asked).toHaveLength(1);
      return { service, processes, logs, waiting };
    };

    it("an OOM answers unavailable naming the memory limit, reports it once, then starts anew", async () => {
      const { service, processes, logs, waiting } = await startWaiting({ memoryMb: 1024 });
      processes[0]!.exit({ code: 137, signal: null, oomKilled: true, stderr: "FATAL ERROR: heap out of memory" });
      expect(await waiting).toEqual({ status: "unavailable", reason: "语言服务超出内存上限（1024 MB）已退出，稍后再试" });
      expect(logs.some((line) => line.includes("超出内存上限") && line.includes("退出码 137") && line.includes("OOMKilled=true") && line.includes("heap out of memory"))).toBe(true);
      expect(await service.lookup(target(), "quickinfo", 3, 1)).toEqual({ status: "unavailable", reason: "语言服务超出内存上限（1024 MB）已退出，稍后再试" });
      expect((await service.lookup(target(), "quickinfo", 3, 1)).status).toBe("pending");
      await settle();
      expect(processes).toHaveLength(2);
    });

    it("killed from outside (137, no OOM): the waiting request is not an error — a new session starts and it answers pending", async () => {
      const { service, processes, logs, waiting } = await startWaiting();
      processes[0]!.exit({ code: 137, signal: null, oomKilled: false });
      expect(await waiting).toEqual({ status: "pending", retryAfterMs: 2_000 });
      await settle();
      expect(processes).toHaveLength(2);
      expect(logs.some((line) => line.includes("被外部终止") && line.includes("退出码 137"))).toBe(true);
      expect(await service.lookup(target(), "quickinfo", 2, 1)).toEqual({ status: "ready", answer: expect.objectContaining({ token: { hover: "again" } }) });
      expect(service.liveSessions).toBe(1);
    });

    it("closed by this server: the waiting request is asked again in a new session (pending), not failed", async () => {
      const { service, processes, waiting } = await startWaiting();
      const session = (service as unknown as { sessions: Map<string, unknown> }).sessions.values().next().value;
      (service as unknown as { closeSession: (session: unknown) => void }).closeSession(session);
      expect(processes[0]!.killed).toBe(true);
      expect(await waiting).toEqual({ status: "pending", retryAfterMs: 2_000 });
      await settle();
      expect(processes).toHaveLength(2);
      expect((await service.lookup(target(), "quickinfo", 2, 1)).status).toBe("ready");
    });

    it("requests queued behind the one in flight are answered at once too, never written to the dead process", async () => {
      const { service, processes, waiting } = await startWaiting({ requestTimeoutMs: 5_000 });
      const queued = [service.lookup(target(), "quickinfo", 5, 1), service.lookup(target(), "quickinfo", 6, 1)];
      await new Promise((resolve) => setTimeout(resolve, 10));
      const startedAt = Date.now();
      processes[0]!.exit({ code: 137, signal: null, oomKilled: false });
      expect(await Promise.all([waiting, ...queued])).toEqual([0, 1, 2].map(() => ({ status: "pending", retryAfterMs: 2_000 })));
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(processes[0]!.asked).toHaveLength(1);
    });

    it("any other exit answers unavailable with its exit code, and logs the stderr tail", async () => {
      const { service, processes, logs, waiting } = await startWaiting();
      processes[0]!.exit({ code: 1, signal: null, oomKilled: false, stderr: `${"x".repeat(5_000)}\nError: Cannot find module 'typescript'` });
      expect(await waiting).toEqual({ status: "unavailable", reason: "语言服务异常退出（退出码 1），稍后再试" });
      const line = logs.find((entry) => entry.includes("异常退出"))!;
      expect(line).toContain("Cannot find module 'typescript'");
      expect(line.length).toBeLessThan(1_300);
      expect(await service.lookup(target(), "quickinfo", 3, 1)).toEqual({ status: "unavailable", reason: "语言服务异常退出（退出码 1），稍后再试" });
    });
  });

  it("classifies an exit: closed by us, OOM, killed from outside, crashed", () => {
    expect(classifySessionExit({ code: 137, oomKilled: true }, true)).toBe("closed");
    expect(classifySessionExit({ code: 137, oomKilled: true }, false)).toBe("oom");
    expect(classifySessionExit({ code: 137, oomKilled: false }, false)).toBe("killed");
    expect(classifySessionExit({ code: 143 }, false)).toBe("killed");
    expect(classifySessionExit({ code: null, signal: "SIGKILL" }, false)).toBe("killed");
    expect(classifySessionExit({ code: 1 }, false)).toBe("crashed");
    expect(classifySessionExit(undefined, false)).toBe("crashed");
  });

  it("labels containers per deployment: two scratch roots on one docker host never share an owner", () => {
    expect(lookupOwner("/opt/fe-agent/workspaces/.review-view-hover/ondemand")).not.toBe(lookupOwner("/opt/fe-agent-e2e/workspaces/.review-view-hover/ondemand"));
    expect(lookupOwner("/a/ondemand")).toBe(lookupOwner("/a/ondemand/"));
  });

  it("rate-limits a reader within the window; off when disabled", async () => {
    let now = 0;
    const service = make({ now: () => now }, { rate: 2, rateWindowMs: 1_000 });
    expect([service.allow("u"), service.allow("u"), service.allow("u"), service.allow("v")]).toEqual([true, true, false, true]);
    now = 1_500;
    expect(service.allow("u")).toBe(true);
    const off = make({}, { enabled: false });
    expect(await off.lookup(target(), "quickinfo", 1, 1)).toEqual({ status: "unavailable", reason: "部署关闭了按需查询" });
  });
});

describe("§18.8.19 LookupService with the real TS serve mode", () => {
  let dir: string;
  let service: LookupService;

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "lookup-real-")));
    const files: Record<string, string> = {
      "repo/tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true }, include: ["src"] }),
      "repo/src/a.ts": "export interface Box { size: number }\nexport const box: Box = { size: 1 };\n",
      "repo/src/use.ts": 'import "./a";\n',
    };
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content);
    }
    service = new LookupService(DEFAULT_LOOKUP_CONFIG, {
      scratchRoot: path.join(dir, "scratch"),
      prepare: async (_target, scratch) => {
        const init = path.join(scratch, "init.json");
        await writeFile(init, JSON.stringify({ dir: path.join(dir, "repo"), fallbackTypescript: repoRoot }));
        return { checkout: path.join(dir, "repo"), cacheRoot: dir, command: [], mounts: [], scratch, init } as never;
      },
      start: (spec) => processOf(spawn(process.execPath, [path.join(repoRoot, "docker/ci-agent-hover-ts.mjs"), "--serve", path.join(spec.scratch, "init.json")], { stdio: ["pipe", "pipe", "ignore"] })),
    });
  });
  afterAll(async () => {
    service.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("starts the extractor's serve mode and answers a card and references", async () => {
    let result = await service.lookup(target(), "quickinfo", 2, 14);
    for (let i = 0; i < 100 && result.status === "pending"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      result = await service.lookup(target(), "quickinfo", 2, 14);
    }
    expect(result).toMatchObject({ status: "ready", answer: { token: { hover: expect.stringContaining("const box: Box") } } });
    const refs = await service.lookup(target(), "references", 1, 18);
    expect(refs).toMatchObject({ status: "ready", answer: { set: { total: 1, refs: [{ path: "src/a.ts", line: 2 }] } } });
    const imports = await service.lookup(target(), "fileReferences", 1, 1);
    expect(imports).toMatchObject({ status: "ready", answer: { set: { total: 1, refs: [{ path: "src/use.ts", line: 1 }] } } });
  }, 60_000);
});

describe("§18.8.19 session preparation", () => {
  it("finds every lockfile directory of a checkout (copilot !257: two independent TS projects)", async () => {
    const { lockfileDirs } = await import("../apps/server/src/modules/review-view/lookup-prepare.ts");
    const dir = await mkdtemp(path.join(os.tmpdir(), "lookup-roots-"));
    try {
      for (const file of ["frontend/pnpm-lock.yaml", "tools/cli/package-lock.json", "node_modules/x/yarn.lock", ".git/yarn.lock", "README.md"]) {
        await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        await writeFile(path.join(dir, file), "");
      }
      expect((await lockfileDirs(dir)).sort()).toEqual(["frontend", "tools/cli"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
