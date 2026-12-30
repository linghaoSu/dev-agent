import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { DiffSnapshot, ReviewViewComponentDoc, ReviewViewHoverFile, ReviewViewHoverIndex, ReviewViewHoverStatus, ReviewViewStatus, Task } from "../packages/shared/src/index.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultReviewViewHoverConfig } from "../apps/server/src/config.ts";
import { computeDiffSnapshot } from "../apps/server/src/modules/review-view/diff.ts";
import { CodeIndexStore } from "../apps/server/src/services/code-index/code-index.ts";
import type { MergeRequestLifecycle, ReviewViewRecord } from "../apps/server/src/store.ts";
import {
  computeReviewViewHover,
  gitArchive,
  prewarmReviewViewHover,
  HOVER_INTERRUPTED_REASON,
  notCurrentReason,
  recoverOrphanedReviewViewHovers,
  runningReviewViewHover,
} from "../apps/server/src/modules/review-view/hover.ts";
import {
  evictHoverCache,
  linkNodeModules,
  listCacheUnits,
  NodeModulesCache,
} from "../apps/server/src/modules/review-view/hover-cache.ts";
import { runProcess } from "../apps/server/src/container-exec/child-process.ts";
import type { ContainerRun, ContainerRunner } from "../apps/server/src/ports/container-exec.ts";

const execFileAsync = promisify(execFile);

/** §18.8.21 documentation lookups, replaceable per test: the TS fixture names no component library. */
const docsHook = vi.hoisted(() => ({ attach: undefined as undefined | ((index: ReviewViewHoverIndex, deps: { log?: unknown }) => void) }));
vi.mock("../apps/server/src/modules/review-view/component-docs.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../apps/server/src/modules/review-view/component-docs.ts")>();
  return {
    ...actual,
    attachComponentDocs: async (...args: Parameters<typeof actual.attachComponentDocs>) =>
      docsHook.attach ? docsHook.attach(args[0], args[1]) : actual.attachComponentDocs(...args),
  };
});
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const extractorPath = path.join(repoRoot, "docker/ci-agent-hover-ts.mjs");
const codeIndexPath = path.join(repoRoot, "docker/ci-agent-code-index.mjs");

const TSCONFIG = JSON.stringify({
  compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true },
  include: ["src"],
});

/** `@acme/proto`: like a generated `.pb.ts` client, a dependency whose types are `.ts` sources. */
const PROTO_SOURCE = [
  "export interface ExportRequest { id: string }",
  "export interface ExportResponse { url: string; owner: Account }",
  "export interface Account { login: string }",
  "export class Svc {",
  "  static Export(req: ExportRequest): Promise<ExportResponse> {",
  "    return Promise.resolve({ url: req.id, owner: { login: \"a\" } });",
  "  }",
  "}",
  "",
].join("\n");

interface Saved {
  status: ReviewViewHoverStatus;
  summary: { status: ReviewViewHoverStatus; reason?: string; newDiagnostics: number; oldSide?: { status: string; reason?: string }; finalFileIds?: string[]; diffFinalFileIds?: string[]; fullFile?: { status: string; reason?: string } };
  files?: Record<string, ReviewViewHoverFile>;
}

/**
 * `viewStatus` is what `getReviewView` answers when a backfill asks whether the
 * view is still current. Like the real stores (§18.8.3), a save into a view
 * that is not GENERATING / READY is refused and clears the stored row.
 */
function fakeStore(viewStatus: ReviewViewStatus = "READY") {
  const saves: Saved[] = [];
  const store = {
    saves,
    viewStatus,
    /** The stored row's status, undefined once deleted. */
    row: undefined as ReviewViewHoverStatus | undefined,
    /** Set: a newer READY view of the generation exists (§18.8.3: this one is no longer current). */
    newerReady: undefined as string | undefined,
    lifecycleOpen: true,
    lastViewId: "",
    async saveReviewViewHover(_viewId: string, input: Saved) {
      if (store.viewStatus !== "GENERATING" && store.viewStatus !== "READY") {
        store.row = undefined;
        return false;
      }
      saves.push(input);
      store.row = input.status;
      return true;
    },
    async deleteReviewViewHover() {
      store.row = undefined;
    },
    async getReviewView(id: string) {
      store.lastViewId = id;
      return { id, status: store.viewStatus, projectId: 7, mergeRequestIid: 3, generation: 1, createdAt: "2026-11-10T00:00:00.000Z" } as unknown as ReviewViewRecord;
    },
    async listReviewViews() {
      return store.newerReady ? [{ id: store.newerReady, createdAt: "2026-11-10T01:00:00.000Z" } as unknown as ReviewViewRecord] : [];
    },
    async getMergeRequestLifecycle() {
      return { status: store.lifecycleOpen ? "OPEN" : "CLOSED", generation: 1 } as unknown as MergeRequestLifecycle;
    },
  };
  return store;
}

/** Stored statuses in order, consecutive repeats folded: §18.8.5 incremental writes are `pending` too. */
function statuses(store: { saves: Array<{ status: string }> }): string[] {
  return store.saves.map((save) => save.status).filter((status, index, all) => index === 0 || all[index - 1] !== status);
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout.trim();
}

async function commitAll(repo: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), content);
  }
  await git(repo, "add", "-A");
  await git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

/**
 * Stands in for `docker run`: an install writes a fake `@acme/kit` into the
 * entry's temp dir (counting installs), extraction runs the real extractor
 * with Node on this machine.
 */
/** The extraction containers of a `localRunner`, in order (installs left out). */
function extractionRuns(local: { runs: ContainerRun[] }): ContainerRun[] {
  return local.runs.filter((run) => !run.name.startsWith("ci-agent-hover-install-"));
}

/** Every gate not yet released; `afterEach` opens what a failed test left shut. */
const shutGates = new Set<() => void>();

/** A promise the test opens by hand: the install waits on it instead of on the clock. */
function gate(): { opened: Promise<void>; open: () => void } {
  let resolve!: () => void;
  const opened = new Promise<void>((done) => (resolve = done));
  const open = () => {
    shutGates.delete(open);
    resolve();
  };
  shutGates.add(open);
  return { opened, open };
}

function localRunner(options: {
  installDelayMs?: number;
  /** Every install waits for this gate; the test opens it once the state it needs is reached. */
  installGate?: Promise<void>;
  /** Called as each install container starts, before it waits. */
  onInstallStart?: () => void;
  installFails?: boolean;
  /** Overrides the first extraction's hover deadline (1 ms: every identifier is left for a follow-up pass). */
  firstBudgetMs?: number;
  /** Runs after each extraction, with how many have run. */
  afterExtract?: (count: number) => void;
  /** §18.8.12 drill-down fixture: also links the repo's `vue` / `vue-tsc` and installs `@acme/proto`, a dependency shipping `.ts` sources. */
  drill?: boolean;
} = {}) {
  const runs: ContainerRun[] = [];
  const requests: Array<{
    head: { files: Array<{ path: string; lines: number[]; added: number[] }> };
    base: { files: Array<{ path: string; as: string; lines?: number[] }> };
    budgetMs: number;
    diagnostics?: boolean;
    symbolIdPrefix?: string;
  }> = [];
  const runner: ContainerRunner = async (run) => {
    runs.push(run);
    if (run.name.startsWith("ci-agent-hover-install-")) {
      options.onInstallStart?.();
      if (options.installGate) await options.installGate;
      if (options.installDelayMs) await new Promise((resolve) => setTimeout(resolve, options.installDelayMs));
      if (options.installFails) return { exitCode: 1, stdout: "", stderr: "ERR_PNPM_FETCH_404 GET https://registry/@acme%2fkit: Not Found", timedOut: false };
      const pkg = path.join(run.workdir!, "node_modules/@acme/kit");
      await mkdir(pkg, { recursive: true });
      await writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: "@acme/kit", version: "2.1.0", types: "index.d.ts" }));
      await writeFile(path.join(pkg, "index.d.ts"), "/** Formats a price. */\nexport declare function price(cents: number): string;\n");
      if (options.drill) {
        for (const name of ["vue", "vue-tsc"]) {
          await symlink(await realpath(path.join(repoRoot, "node_modules", name)), path.join(run.workdir!, "node_modules", name));
        }
        const proto = path.join(run.workdir!, "node_modules/@acme/proto");
        await mkdir(proto, { recursive: true });
        await writeFile(path.join(proto, "package.json"), JSON.stringify({ name: "@acme/proto", version: "1.0.0", types: "index.ts" }));
        await writeFile(path.join(proto, "index.ts"), PROTO_SOURCE);
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    }
    const [command, ...args] = run.command;
    const requestPath = args.at(-1)!;
    const request = JSON.parse(await readFile(requestPath, "utf8"));
    requests.push(request);
    if (requests.length === 1 && options.firstBudgetMs !== undefined) {
      await writeFile(requestPath, JSON.stringify({ ...request, budgetMs: options.firstBudgetMs }));
    }
    const outcome = await runProcess(command!, args, run.timeoutMs, undefined, undefined, run.onStdout);
    options.afterExtract?.(requests.length);
    return outcome;
  };
  return { runner, runs, requests, installs: () => runs.filter((run) => run.name.startsWith("ci-agent-hover-install-")).length };
}

describe("notCurrentReason (§18.8.3)", () => {
  const open = { status: "OPEN" as const, generation: 1 };
  const a = { id: "a", status: "READY" as const, generation: 1, createdAt: "2026-11-10T00:00:00.000Z" };
  const b = { id: "b", createdAt: "2026-11-10T01:00:00.000Z" };

  it("keeps A current while a newer B generates, failed or was skipped — only a newer READY B ends it", () => {
    // listReviewViews(READY) is all the check sees of B: generating / failed / skipped B is not in it.
    for (const label of ["B GENERATING", "B FAILED", "B SKIPPED"]) expect(notCurrentReason(a, open, a), label).toBeUndefined();
    expect(notCurrentReason(a, open, undefined)).toBeUndefined();
    expect(notCurrentReason(a, open, b)).toBe("已有更新的就绪视图");
    // B itself may compute while GENERATING, with A still READY.
    expect(notCurrentReason({ ...b, status: "GENERATING", generation: 1 }, open, a)).toBeUndefined();
  });

  it("drops historical, FAILED, deleted views and closed lifecycles", () => {
    expect(notCurrentReason({ ...a, status: "SUPERSEDED" }, open, undefined)).toBe("视图已是 SUPERSEDED");
    expect(notCurrentReason({ ...a, status: "FAILED" }, open, undefined)).toBe("视图已是 FAILED");
    expect(notCurrentReason(undefined, open, undefined)).toBe("视图已删除");
    expect(notCurrentReason(a, { status: "CLOSED", generation: 1 }, undefined)).toBe("MR 已关闭");
    expect(notCurrentReason(a, { status: "OPEN", generation: 2 }, undefined)).toBe("MR 已关闭");
  });
});

describe("recoverOrphanedReviewViewHovers (§18.8.5 startup)", () => {
  const diffOf = (headSha: string): DiffSnapshot => ({ baseSha: `${headSha}-base`, startSha: "s", headSha, files: [], truncated: false });
  function recoveryStore(views: Array<{ id: string; status: ReviewViewStatus; createdAt: string; viewTaskId?: string; diff?: DiffSnapshot }>) {
    const rows = new Map<string, { status: ReviewViewHoverStatus; reason?: string }>(views.map((view) => [view.id, { status: "pending" }]));
    return {
      rows,
      async listPendingReviewViewHovers() {
        return [...rows].filter(([, row]) => row.status === "pending").map(([id]) => id);
      },
      async deleteReviewViewHover(viewId: string) {
        rows.delete(viewId);
      },
      async saveReviewViewHover(viewId: string, input: { status: ReviewViewHoverStatus; summary: { reason?: string } }) {
        rows.set(viewId, { status: input.status, ...(input.summary.reason ? { reason: input.summary.reason } : {}) });
        return true;
      },
      async getTask(id: string) {
        return { id, workspacePath: id === "task-gone-ws" ? undefined : `/ws/${id}` } as unknown as Task;
      },
      async getReviewView(id: string) {
        const view = views.find((candidate) => candidate.id === id);
        return view ? ({ projectId: 7, mergeRequestIid: 3, generation: 1, ...view } as unknown as ReviewViewRecord) : undefined;
      },
      async listReviewViews() {
        return views
          .filter((view) => view.status === "READY")
          .sort((left, right) => right.createdAt.localeCompare(left.createdAt)) as unknown as ReviewViewRecord[];
      },
      async getMergeRequestLifecycle() {
        return { status: "OPEN", generation: 1 } as unknown as MergeRequestLifecycle;
      },
    };
  }

  it("deletes rows of views no longer current, computes current ones again, and marks the rest interrupted", async () => {
    const store = recoveryStore([
      { id: "old", status: "READY", createdAt: "2026-11-10T00:00:00.000Z", viewTaskId: "t-old", diff: diffOf("h-old") },
      { id: "superseded", status: "SUPERSEDED", createdAt: "2026-11-09T00:00:00.000Z", viewTaskId: "t-s", diff: diffOf("h-s") },
      { id: "current", status: "READY", createdAt: "2026-11-10T01:00:00.000Z", viewTaskId: "t-cur", diff: diffOf("h-cur") },
      { id: "generating", status: "GENERATING", createdAt: "2026-11-10T02:00:00.000Z", viewTaskId: "t-gen", diff: diffOf("h-gen") },
      { id: "no-ws", status: "GENERATING", createdAt: "2026-11-10T03:00:00.000Z", viewTaskId: "task-gone-ws", diff: diffOf("h-nows") },
      { id: "no-diff", status: "GENERATING", createdAt: "2026-11-10T04:00:00.000Z", viewTaskId: "t-nd" },
    ]);
    const resumed: string[] = [];
    const counts = await recoverOrphanedReviewViewHovers({
      store,
      resume: async (view, workspacePath) => {
        resumed.push(`${view.id}@${workspacePath}`);
        return true;
      },
      // The workspace of "generating" lost its head commit (re-cloned, or retention).
      hasCommit: async (workspacePath, sha) => !(workspacePath === "/ws/t-gen" && sha === "h-gen"),
    });
    // "old" has a newer READY view, "superseded" is historical, "no-diff" has nothing to compute from.
    expect([...store.rows.keys()].sort()).toEqual(["current", "generating", "no-ws"]);
    expect(resumed).toEqual(["current@/ws/t-cur"]);
    expect(store.rows.get("generating")).toEqual({ status: "unavailable", reason: HOVER_INTERRUPTED_REASON });
    expect(store.rows.get("no-ws")).toEqual({ status: "unavailable", reason: HOVER_INTERRUPTED_REASON });
    expect(counts).toEqual({ deleted: 3, resumed: 1, interrupted: 2 });
    // Nothing is left pending without a run behind it.
    expect(await store.listPendingReviewViewHovers()).toEqual(["current"]);
  });

  it("resumes from the MR's workspace before the view task's own snapshot (§17.2)", async () => {
    const store = recoveryStore([{ id: "v", status: "GENERATING", createdAt: "2026-11-10T00:00:00.000Z", viewTaskId: "t", diff: diffOf("h") }]);
    store.getMergeRequestLifecycle = async () => ({ status: "OPEN", generation: 1, workspacePath: "/ws/mr-3" }) as unknown as MergeRequestLifecycle;
    const resumed: string[] = [];
    await recoverOrphanedReviewViewHovers({ store, resume: async (_view, workspacePath) => { resumed.push(workspacePath); return true; }, hasCommit: async () => true });
    expect(resumed).toEqual(["/ws/mr-3"]);

    // The MR workspace lost the commit: the task's path (still there) is tried next.
    const fallback = recoveryStore([{ id: "v", status: "GENERATING", createdAt: "2026-11-10T00:00:00.000Z", viewTaskId: "t", diff: diffOf("h") }]);
    fallback.getMergeRequestLifecycle = store.getMergeRequestLifecycle;
    const resumedFallback: string[] = [];
    await recoverOrphanedReviewViewHovers({
      store: fallback,
      resume: async (_view, workspacePath) => { resumedFallback.push(workspacePath); return true; },
      hasCommit: async (workspacePath) => workspacePath !== "/ws/mr-3",
    });
    expect(resumedFallback).toEqual(["/ws/t"]);
  });

  it("marks the row interrupted when resuming does not run (hover types turned off)", async () => {
    const store = recoveryStore([{ id: "v", status: "READY", createdAt: "2026-11-10T00:00:00.000Z", viewTaskId: "t", diff: diffOf("h") }]);
    await recoverOrphanedReviewViewHovers({ store, resume: async () => false, hasCommit: async () => true });
    expect(store.rows.get("v")?.status).toBe("unavailable");
    expect(await store.listPendingReviewViewHovers()).toEqual([]);
  });
});

describe("computeReviewViewHover (§18.8, real git + extractor)", () => {
  let dir: string;
  let repo: string;
  let baseSha: string;
  let headSha: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hover-run-"));
    repo = path.join(dir, "repo");
    await mkdir(repo);
    await git(repo, "init", "-q");
    baseSha = await commitAll(repo, {
      "package.json": JSON.stringify({ name: "app", dependencies: { "@acme/kit": "2.1.0" } }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "tsconfig.json": TSCONFIG,
      "src/math.ts": [
        "import { price } from \"@acme/kit\";",
        "export const broken: string = 1;",
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "export const label = price(add(1, 2));",
        "",
      ].join("\n"),
    }, "base");
    headSha = await commitAll(repo, {
      "src/math.ts": [
        "import { price } from \"@acme/kit\";",
        "",
        "export const broken: string = 1;",
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "export const label = price(add(1, 2));",
        "export const wrong = add(1, \"2\");",
        "",
      ].join("\n"),
    }, "head");
  });

  afterEach(async () => {
    // A test that failed before opening its gate would leave its backfill parked on the install and
    // its view id taken (`runningReviewViewHover`), failing later tests that reuse the id with an
    // unrelated `undefined`. Open every gate and let those runs finish before the next test.
    for (const open of [...shutGates]) open();
    await Promise.all(["v1", "v-a", "v-SUPERSEDED", "v-CLOSED"].map((id) => runningReviewViewHover(id)));
    await rm(dir, { recursive: true, force: true });
  });

  async function diff() {
    return computeDiffSnapshot({ cwd: repo, baseSha, startSha: baseSha, headSha, maxFileLines: 2000, generatedGlobs: [] });
  }

  function deps(store: ReturnType<typeof fakeStore>, runner: ContainerRunner, overrides: Partial<ReturnType<typeof defaultReviewViewHoverConfig>> = {}) {
    return {
      store,
      config: { ...defaultReviewViewHoverConfig(dir), root: path.join(dir, "hover"), ...overrides },
      image: "runner:test",
      run: runner,
      extractorCommand: (request: string) => ["node", extractorPath, request],
      fallbackTypescriptDir: repoRoot,
      freePercent: async () => 80,
    };
  }

  it("keeps failed scoped extraction unavailable without installing locally", async () => {
    const store = fakeStore();
    const local = localRunner();
    const scopedExtract = vi.fn(async () => { throw new Error("extractor unavailable"); });
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, diff: await diff() }, {
      ...deps(store, local.runner), scopedExtract,
    });
    expect(index?.status).toBe("unavailable");
    expect(scopedExtract).toHaveBeenCalledTimes(1);
    expect(local.installs()).toBe(0);
  });

  it.each(["cancel", "timeout", "long prepare budget"])("stops waiting for a stalled native receipt on %s, ignoring late results", async cause => {
    const store = fakeStore();
    const input = { viewId: "v1", projectId: 7, diff: await diff() };
    const receipt = gate();
    const abort = new AbortController();
    const log = vi.fn();
    const scopedExtract = vi.fn(async (_targets: unknown, _remaining: number) => {
      await receipt.opened;
      return { head: { files: { "src/math.ts": { tokens: [] } }, diagnostics: [], unindexed: [] } };
    });
    vi.useFakeTimers();
    try {
      const backfill = cause !== "long prepare budget";
      const waiting = computeReviewViewHover(input, {
        ...deps(store, vi.fn(), { timeoutMs: backfill ? 60_000 : 600_000 }), scopedExtract, signal: abort.signal, log,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(scopedExtract).toHaveBeenCalledWith(expect.any(Array), 300_000);
      await vi.advanceTimersByTimeAsync(60_000);
      if (backfill) expect(await waiting).toMatchObject({ status: "pending" });
      const final = backfill ? runningReviewViewHover(input.viewId) : waiting;
      expect(final).toBeDefined();
      if (cause === "cancel") {
        abort.abort();
        expect(await final).toBeUndefined();
        expect(store.row).toBeUndefined();
      } else {
        await vi.advanceTimersByTimeAsync(239_999);
        expect(store.row).toBe("pending");
        await vi.advanceTimersByTimeAsync(1);
        expect(await final).toMatchObject({ status: "unavailable", durationMs: 300_000 });
        expect(store.saves.at(-1)?.summary.reason).toContain("等待原生类型回执超时");
        if (!backfill) expect(log).not.toHaveBeenCalledWith(expect.stringContaining("转入后台回填"));
      }
      expect(runningReviewViewHover(input.viewId)).toBeUndefined();
      receipt.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses(store)).toEqual(cause === "cancel" ? ["pending"] : ["pending", "unavailable"]);
    } finally {
      receipt.open();
      vi.useRealTimers();
    }
  });

  it("writes pending, then a ready index whose only new diagnostic is the planted error, base and head sharing one install", async () => {
    const store = fakeStore();
    const local = localRunner();
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(store, local.runner));

    expect([statuses(store), index?.unavailableReason]).toEqual([["pending", "ready"], undefined]);
    expect(index).toMatchObject({ status: "ready" });
    const fileId = Object.keys(index!.files)[0]!;
    const file = index!.files[fileId]!;
    expect(file.diagnostics).toEqual([
      expect.objectContaining({ line: 8, severity: "error", code: "TS2345", source: "tsc" }),
    ]);
    expect(index!.newDiagnosticsOutsideDiff).toBe(0);
    const priceToken = file.tokens.find((token) => token.line === 7 && token.hover.includes("price("));
    expect(priceToken?.def).toMatchObject({ external: "@acme/kit@2.1.0" });
    expect(JSON.stringify(index)).not.toContain(dir);
    expect(store.saves.at(-1)!.summary.newDiagnostics).toBe(1);
    // Added lines go first (§18.8.8 risk 6); full coverage: even inside the prepare budget, the hover deadline is the 30-minute cap's.
    expect(local.requests[0]!.head.files).toEqual([expect.objectContaining({ path: "src/math.ts", added: [2, 8] })]);
    expect(local.requests[0]!.budgetMs).toBeGreaterThan(29 * 60_000);
    expect(local.requests[0]!.budgetMs).toBeLessThan(extractionRuns(local)[0]!.timeoutMs!);
    // Lockfile unchanged: the base side reused the head's entry.
    expect(local.installs()).toBe(1);
    // Extraction ran without network; scratch checkouts are gone.
    expect(local.runs.at(-1)!.network).toBe("none");
    expect(await readdir(path.join(dir, "hover", "work"))).toEqual([]);

    // Another view of the same project and lockfile hits the cache.
    const again = localRunner();
    await computeReviewViewHover({ viewId: "v2", projectId: 7, workspacePath: repo, diff: await diff() }, deps(fakeStore(), again.runner));
    expect(again.installs()).toBe(0);
  }, 60_000);

  it("installs the base side separately when the lockfile changed", async () => {
    headSha = await commitAll(repo, { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n# bumped\n" }, "bump");
    const local = localRunner();
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(fakeStore(), local.runner));
    expect(index).toMatchObject({ status: "ready" });
    expect(local.installs()).toBe(2);
  });

  it("keeps both mounted entries during extraction even under disk pressure, then releases them", async () => {
    headSha = await commitAll(repo, { "pnpm-lock.yaml": "# changed\n" }, "different dependencies");
    const cacheRoot = path.join(dir, "hover", "cache");
    const local = localRunner();
    const run: ContainerRunner = async (request) => {
      if (!request.name.startsWith("ci-agent-hover-install-")) {
        await evictHoverCache({ cacheRoot, maxBytes: 0, all: true });
        expect((await listCacheUnits(cacheRoot)).map(unit => unit.busy)).toEqual([true, true]);
      }
      return local.runner(request);
    };
    const result = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() },
      deps(fakeStore(), run, { cacheMaxBytes: 1 }));
    expect(result?.status).toBe("ready");
    await evictHoverCache({ cacheRoot, maxBytes: 0, all: true });
    expect(await listCacheUnits(cacheRoot)).toEqual([]);
  });

  it("§18.8.15 hovers deleted lines on base in the same run: old lines, defs at baseSha, no extra install", async () => {
    headSha = await commitAll(repo, {
      "src/math.ts": [
        "import { price } from \"@acme/kit\";",
        "",
        "export const broken: string = 1;",
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "export const wrong = add(1, \"2\");",
        "",
      ].join("\n"),
    }, "drop label");
    const store = fakeStore();
    const local = localRunner();
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(store, local.runner));
    expect(index).toMatchObject({ status: "ready" });
    expect(index?.oldSide).toEqual({ status: "ready" });
    // The deleted `export const label = price(add(1, 2));` was line 6 on base.
    expect(local.requests[0]!.base.files).toEqual([{ path: "src/math.ts", as: "src/math.ts", lines: [6] }]);
    const fileId = Object.keys(index!.files)[0]!;
    const old = index!.files[fileId]!.oldTokens!;
    expect(old.every((token) => token.line === 6)).toBe(true);
    expect(old.find((token) => token.hover.includes("price("))?.def).toMatchObject({ external: "@acme/kit@2.1.0" });
    expect(old.find((token) => token.hover.startsWith("function add("))?.def).toMatchObject({ path: "src/math.ts", line: 3, fileId, side: "base", startLine: 3 });
    // Only the new side's diagnostic; nothing about deleted lines.
    expect(index!.files[fileId]!.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["TS2345"]);
    expect(store.saves.at(-1)!.summary.oldSide).toEqual({ status: "ready" });
    // Cache accounting: one lockfile, one entry — the deleted lines reuse the base install of the diagnostics.
    expect(local.installs()).toBe(1);
  });

  it("§18.8.15 a changed lockfile still means exactly one entry per side, deleted lines or not", async () => {
    headSha = await commitAll(repo, { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n# bumped\n", "src/math.ts": "export const only = 1;\n" }, "bump and delete");
    const local = localRunner();
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(fakeStore(), local.runner));
    expect(index?.oldSide?.status).toBe("ready");
    expect(Object.values(index!.files).some((file) => (file.oldTokens?.length ?? 0) > 0)).toBe(true);
    expect(local.installs()).toBe(2);
  });

  it("is unavailable with the reason when the install fails, and READY is never waited on", async () => {
    const store = fakeStore();
    const index = await computeReviewViewHover(
      { viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() },
      deps(store, localRunner({ installFails: true }).runner),
    );
    expect(index).toMatchObject({ status: "unavailable", unavailableReason: expect.stringContaining("依赖安装失败：ERR_PNPM_FETCH_404") });
    expect(store.saves.at(-1)!.summary).toMatchObject({ status: "unavailable", reason: index!.unavailableReason });
  });

  // The install is held by a gate until the view has gone pending, so «past the budget» never
  // depends on how slow the runner is. The elapsed-time bound stays: not holding the view past
  // its budget is the behaviour under test, and its margin is wide for the shared CI runner.
  it("§18.8.5 past the budget the view keeps a pending index, and the backfill writes the ready one into it", async () => {
    const store = fakeStore("GENERATING");
    const install = gate();
    const local = localRunner({ installGate: install.opened });
    const started = Date.now();
    const index = await computeReviewViewHover(
      { viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() },
      deps(store, local.runner, { timeoutMs: 3000 }),
    );
    // The prepare stage is never held past its budget, and nothing says 「不可用」.
    expect(Date.now() - started).toBeLessThan(7000);
    expect(index).toMatchObject({ status: "pending" });
    expect(statuses(store)).toEqual(["pending"]);

    // The view turns READY meanwhile; the backfill finishes the install, extracts, and fills it in.
    store.viewStatus = "READY";
    install.open();
    const backfilled = await runningReviewViewHover("v1");
    // A cold-start extraction is past the prepare budget: it gets what the 30-minute cap has left, not one more budget.
    expect(local.requests[0]!.budgetMs).toBeGreaterThan(29 * 60_000);
    expect(extractionRuns(local)[0]!.timeoutMs).toBeGreaterThan(local.requests[0]!.budgetMs);
    expect(backfilled).toMatchObject({ status: "ready" });
    expect(statuses(store)).toEqual(["pending", backfilled!.status]);
    expect(store.saves.at(-1)!.summary.newDiagnostics).toBe(1);
    expect(Object.keys(store.saves.at(-1)!.files ?? {})).toHaveLength(1);
    expect(local.installs()).toBe(1);
    expect(runningReviewViewHover("v1")).toBeUndefined();
    expect(await readdir(path.join(dir, "hover", "work"))).toEqual([]);

    // The next view of the project finds the cache warm.
    const next = localRunner();
    const warm = await computeReviewViewHover({ viewId: "v2", projectId: 7, workspacePath: repo, diff: await diff() }, deps(fakeStore(), next.runner));
    expect(next.installs()).toBe(0);
    expect(warm).toMatchObject({ status: "ready" });
  }, 60_000);

  it.each(["SUPERSEDED", "CLOSED"] as const)(
    "§18.8.5 a queued backfill whose view turned %s is dropped: no extraction, no write, no pending row left",
    async (status) => {
      const store = fakeStore();
      const install = gate();
      const local = localRunner({ installGate: install.opened });
      const viewId = `v-${status}`;
      const index = await computeReviewViewHover(
        { viewId, projectId: 7, workspacePath: repo, diff: await diff() },
        deps(store, local.runner, { timeoutMs: 1000 }),
      );
      expect(index).toMatchObject({ status: "pending" });
      expect(store.row).toBe("pending");
      store.viewStatus = status;
      install.open();
      expect(await runningReviewViewHover(viewId)).toBeUndefined();
      expect(statuses(store)).toEqual(["pending"]);
      // The row is gone rather than stuck 「生成中」 (the deploy idle gate counts pending rows).
      expect(store.row).toBeUndefined();
      // The install went on warming the shared cache; the extraction container never started.
      expect(local.installs()).toBe(1);
      expect(local.requests).toHaveLength(0);
    },
    60_000,
  );

  it("§18.8.3 a READY view's backfill is dropped once a newer view of the MR is READY", async () => {
    const store = fakeStore("GENERATING");
    const install = gate();
    const local = localRunner({ installGate: install.opened });
    expect(await computeReviewViewHover(
      { viewId: "v-a", projectId: 7, workspacePath: repo, diff: await diff() },
      deps(store, local.runner, { timeoutMs: 1000 }),
    )).toMatchObject({ status: "pending" });
    // Version A turns READY; version B of a later push turns READY before A's backfill lands (A's SUPERSEDED not yet written).
    store.viewStatus = "READY";
    store.newerReady = "v-b";
    install.open();
    expect(await runningReviewViewHover("v-a")).toBeUndefined();
    expect(statuses(store)).toEqual(["pending"]);
    expect(store.row).toBeUndefined();
    expect(local.requests).toHaveLength(0);
  }, 60_000);

  it("§18.8.5 a final write that fails leaves no pending row behind", async () => {
    const store = fakeStore();
    const save = store.saveReviewViewHover.bind(store);
    store.saveReviewViewHover = async (viewId: string, input: Saved) => {
      if (input.status !== "pending") throw new Error("database unavailable");
      return save(viewId, input);
    };
    await expect(computeReviewViewHover(
      { viewId: "v-fail", projectId: 7, workspacePath: repo, diff: await diff() },
      deps(store, localRunner().runner),
    )).rejects.toThrow("database unavailable");
    expect(store.row).toBeUndefined();
    expect(runningReviewViewHover("v-fail")).toBeUndefined();
  }, 60_000);

  it.each(["SUPERSEDED", "CLOSED", "FAILED"] as const)("§18.8.3 a %s view gets no hover run at all", async (status) => {
    const store = fakeStore(status);
    const local = localRunner();
    const index = await computeReviewViewHover(
      { viewId: `v-old-${status}`, projectId: 7, workspacePath: repo, diff: await diff() },
      deps(store, local.runner),
    );
    expect(index).toBeUndefined();
    expect(store.saves).toEqual([]);
    expect(local.runs).toHaveLength(0);
    expect(runningReviewViewHover(`v-old-${status}`)).toBeUndefined();
  }, 60_000);

  it("runs the replacement while a cancelled older producer is still releasing its resources", async () => {
    const install = gate();
    const outgoing = localRunner({ installGate: install.opened });
    const replacement = localRunner();
    const abort = new AbortController();
    const priorStore = fakeStore();
    const currentStore = fakeStore();
    const input = { viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() };
    await computeReviewViewHover({ ...input, viewTaskId: "outgoing" }, {
      ...deps(priorStore, outgoing.runner, { timeoutMs: 1000 }), signal: abort.signal,
    });
    const oldRun = runningReviewViewHover("v1", "outgoing");
    try {
      expect(oldRun).toBeDefined();
      abort.abort();
      await computeReviewViewHover({ ...input, viewTaskId: "replacement" }, deps(currentStore, replacement.runner, { root: path.join(dir, "replacement-hover") }));
      await runningReviewViewHover("v1", "replacement");
      expect(replacement.runs.length).toBeGreaterThan(0);
      expect(["ready", "partial"]).toContain(statuses(currentStore).at(-1));
    } finally {
      install.open();
      await oldRun;
    }
  }, 60_000);

  it("§18.8.5 runs at most one computation per view: a second prepare during the backfill leaves it to the first", async () => {
    const store = fakeStore();
    const install = gate();
    const local = localRunner({ installGate: install.opened });
    await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(store, local.runner, { timeoutMs: 1000 }));
    const running = runningReviewViewHover("v1");
    expect(running).toBeDefined();

    const again = localRunner();
    const second = fakeStore();
    expect(await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(second, again.runner))).toBeUndefined();
    expect(second.saves).toEqual([]);
    expect(again.runs).toEqual([]);
    expect(runningReviewViewHover("v1")).toBe(running);
    install.open();

    // Only the dedupe and the single write-back matter here; a 1 s budget may leave context lines out (partial).
    const final = await running;
    expect(["ready", "partial"]).toContain(final?.status);
    expect(statuses(store)).toEqual(["pending", final!.status]);
    // Once done, the slot is free for the next computation of the view (e.g. 「重新生成」).
    expect(runningReviewViewHover("v1")).toBeUndefined();
    const third = localRunner();
    const thirdStore = fakeStore();
    await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(thirdStore, third.runner));
    expect(third.runs.length).toBeGreaterThan(0);
    expect(thirdStore.saves[0]?.status).toBe("pending");
  }, 60_000);

  it("§18.8.5 the backfill stops at its own cap with a real reason", async () => {
    const store = fakeStore();
    const local = localRunner({ installDelayMs: 10_000 });
    const started = Date.now();
    const index = await computeReviewViewHover(
      { viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() },
      deps(store, local.runner, { timeoutMs: 1000, backfillTimeoutMs: 3000 }),
    );
    expect(index).toMatchObject({ status: "pending" });
    const final = await runningReviewViewHover("v1");
    expect(Date.now() - started).toBeLessThan(8000);
    expect(final).toMatchObject({ status: "unavailable", unavailableReason: "类型信息未能在 3 秒内生成完成" });
    expect(statuses(store)).toEqual(["pending", "unavailable"]);
    expect(store.saves.at(-1)!.summary.reason).toBe("类型信息未能在 3 秒内生成完成");
  }, 60_000);

  async function dropLabel() {
    headSha = await commitAll(repo, {
      "src/math.ts": [
        "import { price } from \"@acme/kit\";",
        "",
        "export const broken: string = 1;",
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "export const wrong = add(1, \"2\");",
        "",
      ].join("\n"),
    }, "drop label");
  }

  it("§18.8.5 in the backfill, one follow-up pass completes what the first run's deadline left, deleted lines included", async () => {
    await dropLabel();
    const store = fakeStore();
    const logs: string[] = [];
    // The first extraction's deadline passes before any hover: every identifier, new and deleted side, is left.
    const local = localRunner({ installDelayMs: 1500, firstBudgetMs: 1 });
    const index = await computeReviewViewHover(
      { viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() },
      { ...deps(store, local.runner, { timeoutMs: 1000 }), log: (message: string) => logs.push(message) },
    );
    expect(index).toMatchObject({ status: "pending" });
    const final = await runningReviewViewHover("v1");

    expect(local.requests).toHaveLength(2);
    const [first, second] = local.requests;
    // Hovers only, for exactly the lines left, with ids apart from the first run's.
    expect(second).toMatchObject({ diagnostics: false, symbolIdPrefix: "f" });
    // Lines with identifiers only (blank ones and a lone `}` had nothing to ask); the added one stays marked so it goes first.
    expect(second!.head.files).toEqual([{ path: "src/math.ts", lines: [1, 3, 4, 5, 7], added: [7] }]);
    expect(first!.head.files[0]!.added).toEqual([2, 7]);
    expect(second!.base.files).toEqual([{ path: "src/math.ts", as: "src/math.ts", lines: [6] }]);
    expect(second!.budgetMs).toBeGreaterThan(29 * 60_000);

    expect(final).toMatchObject({ status: "ready" });
    expect(final?.oldSide).toEqual({ status: "ready" });
    const fileId = Object.keys(final!.files)[0]!;
    const file = final!.files[fileId]!;
    expect(file.tokens.find((token) => token.line === 1 && token.hover.includes("price("))?.def).toMatchObject({ external: "@acme/kit@2.1.0" });
    expect(file.tokens.some((token) => token.line === 7 && token.hover.startsWith("function add("))).toBe(true);
    expect(file.oldTokens!.find((token) => token.hover.startsWith("function add("))?.def).toMatchObject({ path: "src/math.ts", side: "base" });
    // The diagnostics are the first run's (the follow-up takes none).
    expect(file.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["TS2345"]);
    // Any symbol the slice reaches comes from the follow-up, under its own ids.
    const ids = Object.keys(file.symbols ?? {});
    expect(ids.every((id) => id.startsWith("f") || id.startsWith("bf"))).toBe(true);
    expect(statuses(store)).toEqual(["pending", "ready"]);
    // Each run logs its own timing.
    expect(logs.filter((line) => line.includes("加载") && line.includes("悬停预算"))).toHaveLength(2);
    expect(logs.some((line) => line.startsWith("类型信息（补全）：") && line.includes("删除行"))).toBe(true);
  }, 60_000);

  it("§18.8.5 the backfill never passes its cap: the extractor's budget fits it, and no follow-up starts without time for one", async () => {
    const store = fakeStore();
    const logs: string[] = [];
    const local = localRunner({ installDelayMs: 1500, firstBudgetMs: 1 });
    await computeReviewViewHover(
      { viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() },
      { ...deps(store, local.runner, { timeoutMs: 1000, backfillTimeoutMs: 20_000 }), log: (message: string) => logs.push(message) },
    );
    const final = await runningReviewViewHover("v1");
    const run = extractionRuns(local)[0]!;
    expect(run.timeoutMs).toBeLessThanOrEqual(20_000 - 1500);
    expect(local.requests[0]!.budgetMs).toBeLessThan(run.timeoutMs!);
    // The extraction gets what the 20 s cap has left, not the 1 s prepare budget: far above 1 s
    // even after the 1.5 s install and a slow export (no bound on wall-clock time since the start).
    expect(run.timeoutMs).toBeGreaterThan(5_000);
    // 30 s at least (plus a reload) for a follow-up: with under 20 s left, the first run's partial result is kept.
    expect(local.requests).toHaveLength(1);
    expect(final).toMatchObject({ status: "partial" });
    expect(final?.unavailableReason).toMatch(/^达到 20 秒上限：\d+ 个新增行上的标识符没有类型信息/);
    expect(logs.some((line) => line.includes("不再补全"))).toBe(true);
  }, 60_000);

  it("§18.8.5 a view that stops being current between the passes gets no follow-up and no write", async () => {
    await dropLabel();
    const store = fakeStore();
    const local = localRunner({
      firstBudgetMs: 1,
      afterExtract: (count) => {
        if (count === 1) store.viewStatus = "SUPERSEDED";
      },
    });
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(store, local.runner));
    expect(index).toBeUndefined();
    expect(local.requests).toHaveLength(1);
    expect(statuses(store)).toEqual(["pending"]);
    expect(store.row).toBeUndefined();
  }, 60_000);

  it("§18.8.5 pre-warm installs the dependencies without extracting; the view's run then finds the cache warm", async () => {
    const warm = localRunner();
    expect(await prewarmReviewViewHover({ key: "p1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(fakeStore(), warm.runner))).toEqual({ targets: 1 });
    expect(warm.installs()).toBe(1);
    expect(warm.requests).toHaveLength(0);
    expect(await readdir(path.join(dir, "hover", "work"))).toEqual([]);

    const local = localRunner();
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(fakeStore(), local.runner));
    expect(index).toMatchObject({ status: "ready" });
    expect(local.installs()).toBe(0);
  }, 60_000);

  it("§18.5 pre-warm also builds the head's code index; a view's hover run never builds one", async () => {
    const store = new CodeIndexStore({ root: path.join(dir, "hover", "code-index") });
    const codeIndex = { store, timeoutMs: 60_000, extractorCommand: (request: string) => ["node", codeIndexPath, request] };
    const indexRuns = (local: { runs: ContainerRun[] }) => local.runs.filter((run) => run.name.startsWith("ci-agent-code-index-"));
    const warm = localRunner();
    await prewarmReviewViewHover({ key: "p1", projectId: 7, workspacePath: repo, diff: await diff() }, { ...deps(fakeStore(), warm.runner), codeIndex });
    expect(indexRuns(warm)).toHaveLength(1);
    // Read-only checkout and caches; the container writes only its own output directory, without network.
    expect(indexRuns(warm)[0]).toMatchObject({ network: "none" });
    expect(indexRuns(warm)[0]!.mounts.filter((mount) => !mount.readOnly)).toHaveLength(1);
    const index = await store.load(7, headSha);
    expect(index?.symbol("src/math.ts#add")).toMatchObject({ kind: "function", line: 4 });
    // A top-level const owns its initializer's calls.
    expect(index?.outgoing("src/math.ts#label", ["call"]).map((edge) => `${edge.line}:${edge.to}`)).toContain("7:src/math.ts#add");
    expect(await readdir(path.join(dir, "hover", "work"))).toEqual([]);

    const local = localRunner();
    const hover = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, { ...deps(fakeStore(), local.runner), codeIndex });
    expect(hover).toMatchObject({ status: "ready" });
    expect(indexRuns(local)).toHaveLength(0);
  }, 60_000);

  it("§18.8.5 a view's run started during a pre-warm joins its in-flight install instead of starting another", async () => {
    // The pre-warm's install is held by a gate (it was a 300 ms sleep): the view's run starts once
    // that install is under way, and the gate opens only after the view has exported both sides and
    // gone pending on its 1 s budget — by then it is waiting on the same in-flight entry.
    const install = gate();
    let started!: () => void;
    const installing = new Promise<void>((resolve) => (started = resolve));
    const local = localRunner({ installGate: install.opened, onInstallStart: () => started() });
    const warming = prewarmReviewViewHover({ key: "p1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(fakeStore(), local.runner));
    await installing;
    let exports = 0;
    let exported!: () => void;
    const bothExported = new Promise<void>((resolve) => (exported = resolve));
    const viewDeps = {
      ...deps(fakeStore(), local.runner, { timeoutMs: 1000 }),
      exportTree: async (workspacePath: string, sha: string, target: string) => {
        await gitArchive(workspacePath, sha, target);
        if (++exports === 2) exported();
      },
    };
    const pending = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, viewDeps);
    expect(pending).toMatchObject({ status: "pending" });
    await bothExported;
    install.open();
    const index = await runningReviewViewHover("v1");
    await warming;
    expect(index).toMatchObject({ status: "ready" });
    expect(local.installs()).toBe(1);
  }, 60_000);

  it("§18.8.5 pre-warm respects the disk watermark: nothing is installed", async () => {
    const local = localRunner();
    await expect(prewarmReviewViewHover(
      { key: "p1", projectId: 7, workspacePath: repo, diff: await diff() },
      { ...deps(fakeStore(), local.runner), freePercent: async () => 1 },
    )).rejects.toThrow(/磁盘/);
    expect(local.installs()).toBe(0);
  }, 60_000);

  it("§18.8.5 incremental: per-file slices land while pending, pass by pass, and the final write keeps them", async () => {
    await dropLabel();
    const store = fakeStore();
    const local = localRunner();
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(store, local.runner));
    expect(index).toMatchObject({ status: "ready" });
    const partial = store.saves.slice(1, -1);
    // After the added pass, after the context pass, then the part is done (final): all while `pending`.
    expect(partial.length).toBeGreaterThanOrEqual(2);
    expect(partial.every((save) => save.status === "pending")).toBe(true);
    const fileId = Object.keys(index!.files)[0]!;
    const afterAdded = partial[0]!.files![fileId]!;
    // Readable mid-run: only the added line (7) had been asked; the file is not final yet.
    expect(afterAdded.tokens.length).toBeGreaterThan(0);
    expect(afterAdded.tokens.every((token) => token.line === 7)).toBe(true);
    expect(partial[0]!.summary.finalFileIds).toEqual([]);
    expect(partial.at(-1)!.summary.finalFileIds).toEqual([fileId]);
    expect(partial.at(-1)!.files![fileId]!.oldTokens?.length).toBeGreaterThan(0);
    // Tokens only grow, and the final write keeps every one written before.
    const counts = store.saves.slice(1).map((save) => save.files?.[fileId]?.tokens.length ?? 0);
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    const final = store.saves.at(-1)!.files![fileId]!;
    for (const token of afterAdded.tokens) expect(final.tokens).toContainEqual(token);
  }, 60_000);

  it("§18.8.21 slices written while pending carry their component documentation, looked up quietly", async () => {
    await dropLabel();
    const key = "@demo/ui@1.0.0#DemoCard";
    const doc: ReviewViewComponentDoc = { component: "DemoCard", package: "@demo/ui", title: "Card", props: [], events: [], slots: [], source: { kind: "configured", url: "http://docs.internal/card.md" }, blocks: [] };
    const quiet: boolean[] = [];
    docsHook.attach = (index, docsDeps) => {
      quiet.push(docsDeps.log === undefined);
      const token = Object.values(index.files)[0]?.tokens[0];
      if (!token) return;
      token.component = { name: "DemoCard", package: "@demo/ui", doc: key };
      index.docs = { [key]: doc };
    };
    try {
      const store = fakeStore();
      const componentDocs = {
        options: { enabled: true, sources: [], homepage: false, timeoutMs: 1000, ttlMs: 1000 },
        cacheRoot: dir,
        docsDir: dir,
        fetch: async () => new Response("", { status: 404 }),
        log: () => undefined,
      };
      const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, { ...deps(store, localRunner().runner), componentDocs });
      expect(index).toMatchObject({ status: "ready" });
      const pending = store.saves.filter((save) => save.status === "pending" && Object.values(save.files ?? {}).some((file) => file.tokens.length > 0));
      expect(pending.length).toBeGreaterThan(0);
      for (const save of pending) {
        expect((save as Saved & { docs?: Record<string, ReviewViewComponentDoc> }).docs).toEqual({ [key]: doc });
        expect(Object.values(save.files!)[0]!.tokens[0]!.component?.doc).toBe(key);
      }
      // Each pending write looks up quietly; only the final one reports (once).
      expect(quiet.slice(0, -1).every(Boolean)).toBe(true);
      expect(quiet.at(-1)).toBe(false);
    } finally {
      docsHook.attach = undefined;
    }
  }, 60_000);

  it("§18.8.17 a changed file's unchanged lines come last: diff lines final first (diffFinalFileIds), then the whole file", async () => {
    // A longer file changed at its end: lines 1–10 sit outside the hunk.
    const filler = Array.from({ length: 10 }, (_, i) => `export const keep${i} = add(${i}, 1);`);
    const before = ["export function add(a: number, b: number): number {", "  return a + b;", "}", ...filler, "export const tail = 1;", ""];
    const head = ["export function add(a: number, b: number): number {", "  return a + b;", "}", ...filler, "export const tail = add(2, 3);", ""];
    const longBase = await commitAll(repo, { "src/long.ts": before.join("\n") }, "long base");
    const longHead = await commitAll(repo, { "src/long.ts": head.join("\n") }, "long head");
    const longDiff = await computeDiffSnapshot({ cwd: repo, baseSha: longBase, startSha: longBase, headSha: longHead, maxFileLines: 2000, generatedGlobs: [] });
    const store = fakeStore();
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: longDiff }, deps(store, localRunner().runner));
    expect(index).toMatchObject({ status: "ready" });
    const fileId = longDiff.files[0]!.fileId;
    const shown = new Set(longDiff.files[0]!.hunks.flatMap((hunk) => hunk.lines!.flatMap((line) => (line.newLine !== undefined ? [line.newLine] : []))));
    expect(shown.has(4)).toBe(false);
    // The final index has the unchanged lines too, and their own status.
    const lines = new Set(index!.files[fileId]!.tokens.map((token) => token.line));
    expect(lines.has(1)).toBe(true);
    expect(lines.has(4)).toBe(true);
    expect(index!.fullFile).toEqual({ status: "ready" });
    expect(store.saves.at(-1)!.summary.fullFile).toEqual({ status: "ready" });
    // While pending: one write has the diff lines final and no unchanged-line token yet.
    const diffDone = store.saves.find((save) => save.status === "pending" && save.summary.diffFinalFileIds?.includes(fileId));
    expect(diffDone).toBeDefined();
    expect(diffDone!.summary.finalFileIds).toEqual([]);
    expect(diffDone!.files![fileId]!.tokens.every((token) => shown.has(token.line))).toBe(true);
    expect(diffDone!.summary).not.toHaveProperty("fullFile");
  }, 60_000);

  it("§18.8.17 REVIEW_VIEW_HOVER_FULL_FILE_MAX_LINES=0 keeps to the diff lines, without fullFile", async () => {
    const filler = Array.from({ length: 10 }, (_, i) => `export const keep${i} = ${i};`);
    const longBase = await commitAll(repo, { "src/long.ts": [...filler, "export const tail = 1;", ""].join("\n") }, "long base");
    const longHead = await commitAll(repo, { "src/long.ts": [...filler, "export const tail = 2;", ""].join("\n") }, "long head");
    const longDiff = await computeDiffSnapshot({ cwd: repo, baseSha: longBase, startSha: longBase, headSha: longHead, maxFileLines: 2000, generatedGlobs: [] });
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: longDiff }, deps(fakeStore(), localRunner().runner, { fullFileMaxLines: 0 }));
    const fileId = longDiff.files[0]!.fileId;
    expect(index!.files[fileId]!.tokens.some((token) => token.line === 1)).toBe(false);
    expect(index!.fullFile).toBeUndefined();
  }, 60_000);

  /**
   * §18.8.12 drill-down fixture: a TS file and a Vue SFC naming the repo's
   * own types and a dependency's (`@acme/proto`), each with a deleted line so
   * the base side (`b…` ids) is in the same slice.
   */
  async function useDrillRepo(): Promise<void> {
    repo = path.join(dir, "drill");
    await mkdir(repo);
    await git(repo, "init", "-q");
    const types = [
      "export interface Owner { name: string; account: Account }",
      "export interface Account { login: string }",
      "export interface Task { id: string; owner: Owner }",
      "",
    ].join("\n");
    baseSha = await commitAll(repo, {
      "package.json": JSON.stringify({ name: "app", dependencies: { "@acme/kit": "2.1.0", "@acme/proto": "1.0.0", vue: "3.5.42" } }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true, jsx: "preserve" },
        include: ["src"],
      }),
      "src/types.ts": types,
      "src/use.ts": [
        "import { Svc } from \"@acme/proto\";",
        "import type { Owner, Task } from \"./types\";",
        "export function ownerOf(task: Task): Owner {",
        "  return task.owner;",
        "}",
        "export const svc = Svc;",
        "",
      ].join("\n"),
      "src/Panel.vue": [
        "<script setup lang=\"ts\">",
        "import { Svc } from \"@acme/proto\";",
        "import type { Task } from \"./types\";",
        "const props = defineProps<{ task: Task }>();",
        "const first = props.task.owner;",
        "</script>",
        "",
        "<template>",
        "  <span>{{ first.name }}</span>",
        "</template>",
        "",
      ].join("\n"),
    }, "base");
    headSha = await commitAll(repo, {
      "src/use.ts": [
        "import { Svc } from \"@acme/proto\";",
        "import type { Task } from \"./types\";",
        "export async function exportOf(task: Task): Promise<string> {",
        "  const res = await Svc.Export({ id: task.id });",
        "  return res.url + task.owner.name;",
        "}",
        "export const svc = Svc;",
        "",
      ].join("\n"),
      "src/Panel.vue": [
        "<script setup lang=\"ts\">",
        "import { Svc } from \"@acme/proto\";",
        "import type { Task } from \"./types\";",
        "const props = defineProps<{ task: Task }>();",
        "const pending = Svc.Export({ id: props.task.id });",
        "</script>",
        "",
        "<template>",
        "  <span>{{ props.task.owner.name }}</span>",
        "</template>",
        "",
      ].join("\n"),
    }, "head");
  }

  /**
   * Every ref of a slice (new-side tokens, deleted-line tokens, symbols) names
   * a symbol the slice carries, and the `Svc.Export` call on the new side links
   * `ExportRequest` / `ExportResponse` to head-side ids (no `b` prefix).
   */
  function expectDrillable(file: ReviewViewHoverFile, headPrefix = ""): void {
    const symbols = file.symbols ?? {};
    const carriers = [...file.tokens, ...(file.oldTokens ?? []), ...Object.values(symbols)];
    for (const carrier of carriers) for (const ref of carrier.refs ?? []) if (ref.id !== undefined) expect(symbols).toHaveProperty([ref.id]);
    const headIds = Object.keys(symbols).filter((id) => !id.startsWith("b"));
    expect(headIds.length).toBeGreaterThan(0);
    for (const id of headIds) expect(id.startsWith(headPrefix)).toBe(true);
    const call = file.tokens.find((token) => token.hover.includes("Svc.Export(req: ExportRequest)"));
    expect(call, "the Svc.Export token").toBeDefined();
    const named = (call!.refs ?? []).filter((ref) => ref.id !== undefined).map((ref) => [call!.hover.slice(ref.at, ref.at + ref.len), symbols[ref.id!]?.name]);
    expect(named).toEqual(expect.arrayContaining([["ExportRequest", "ExportRequest"], ["ExportResponse", "ExportResponse"]]));
  }

  it("§18.8.12 the stored slices carry the head-side symbols their refs reach — TS and Vue, deleted lines beside, every incremental write too", async () => {
    await useDrillRepo();
    const store = fakeStore();
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(store, localRunner({ drill: true }).runner));
    expect(index?.unavailableReason).toBeUndefined();
    expect(index).toMatchObject({ status: "ready" });
    const snapshot = await diff();
    const idOf = (file: string) => snapshot.files.find((entry) => entry.newPath === file)!.fileId;
    for (const file of ["src/use.ts", "src/Panel.vue"]) {
      const slice = store.saves.at(-1)!.files![idOf(file)]!;
      expect(slice.oldTokens?.length, `${file} deleted lines`).toBeGreaterThan(0);
      expectDrillable(slice);
    }
    // The pending writes made after the added pass already let the added lines drill.
    const partial = store.saves.slice(1, -1).filter((save) => save.files?.[idOf("src/use.ts")]);
    expect(partial.length).toBeGreaterThan(0);
    for (const save of partial) expectDrillable(save.files![idOf("src/use.ts")]!);
  }, 60_000);

  it("§18.8.12 a follow-up pass's symbols (`f…` ids) reach the stored slices", async () => {
    await useDrillRepo();
    const store = fakeStore();
    const local = localRunner({ drill: true, installDelayMs: 1500, firstBudgetMs: 1 });
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(store, local.runner, { timeoutMs: 1000 }));
    expect(index).toMatchObject({ status: "pending" });
    const final = await runningReviewViewHover("v1");
    expect(local.requests).toHaveLength(2);
    expect(final).toMatchObject({ status: "ready" });
    const snapshot = await diff();
    for (const file of ["src/use.ts", "src/Panel.vue"]) {
      expectDrillable(final!.files[snapshot.files.find((entry) => entry.newPath === file)!.fileId]!, "f");
    }
  }, 60_000);

  it("§18.8.3 incremental: a view that stops being current mid-run gets no further writes", async () => {
    const store = fakeStore();
    const save = store.saveReviewViewHover.bind(store);
    let partials = 0;
    store.saveReviewViewHover = async (viewId: string, input: Saved) => {
      const stored = await save(viewId, input);
      if (input.status === "pending" && input.files && Object.keys(input.files).length > 0 && ++partials === 1) store.viewStatus = "SUPERSEDED";
      return stored;
    };
    const index = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(store, localRunner().runner));
    expect(index).toBeUndefined();
    expect(partials).toBe(1);
    expect(store.saves.filter((entry) => entry.status !== "pending")).toEqual([]);
    expect(store.row).toBeUndefined();
  }, 60_000);

  it("stores an unavailable index for an MR in another language and nothing for a docs-only one", async () => {
    headSha = await commitAll(repo, { "tool.py": "print(1)\n" }, "py");
    baseSha = await git(repo, "rev-parse", "HEAD~1");
    const store = fakeStore();
    const pyIndex = await computeReviewViewHover({ viewId: "v1", projectId: 7, workspacePath: repo, diff: await diff() }, deps(store, localRunner().runner));
    expect(pyIndex).toMatchObject({ status: "unavailable", unavailableReason: "不支持的语言（.py）" });

    baseSha = headSha;
    headSha = await commitAll(repo, { "docs/a.md": "# a\n" }, "docs");
    const docs = fakeStore();
    expect(await computeReviewViewHover({ viewId: "v2", projectId: 7, workspacePath: repo, diff: await diff() }, deps(docs, localRunner().runner))).toBeUndefined();
    expect(docs.saves).toEqual([]);
  });
});

describe("linkNodeModules", () => {
  it("links third-party packages into the cache and workspace packages to the checkout's own sources", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "hover-link-"));
    try {
      const entry = path.join(root, "entry");
      const checkout = path.join(root, "head");
      await mkdir(path.join(entry, "node_modules/@demo"), { recursive: true });
      await mkdir(path.join(entry, "node_modules/.pnpm/lodash@4/node_modules/lodash"), { recursive: true });
      await mkdir(path.join(entry, "packages/shared"), { recursive: true });
      await symlink("../../packages/shared", path.join(entry, "node_modules/@demo/shared"));
      await symlink(".pnpm/lodash@4/node_modules/lodash", path.join(entry, "node_modules/lodash"));
      await mkdir(path.join(checkout, "packages/shared/src"), { recursive: true });
      await writeFile(path.join(checkout, "packages/shared/src/index.ts"), "export const x = 1;\n");

      expect(await linkNodeModules(entry, checkout)).toBe(1);
      expect(await realpath(path.join(checkout, "node_modules/@demo/shared"))).toBe(await realpath(path.join(checkout, "packages/shared")));
      expect(await realpath(path.join(checkout, "node_modules/lodash"))).toBe(await realpath(path.join(entry, "node_modules/.pnpm/lodash@4/node_modules/lodash")));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("NodeModulesCache LRU and watermark", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "hover-cache-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function entry(name: string, sizeBytes: number, lastUsedAt: string): Promise<void> {
    const dir = path.join(root, "node", name);
    await mkdir(path.join(dir, "node_modules"), { recursive: true });
    await writeFile(path.join(dir, ".ci-agent-cache.json"), JSON.stringify({ kind: "node_modules", sizeBytes, lastUsedAt, createdAt: lastUsedAt }));
  }

  function cache(options: { maxBytes: number; free?: number[] }) {
    const free = [...(options.free ?? [80])];
    return new NodeModulesCache({
      cacheRoot: root,
      maxBytes: options.maxBytes,
      minFreePercent: 15,
      installTimeoutMs: 1000,
      image: "runner:test",
      run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      freePercent: async () => free.shift() ?? 80,
    });
  }

  it.each([true, false])("only takes over a failed shared install if its owner was cancelled (%s)", async (cancelled) => {
    const checkout = path.join(root, "checkout");
    await mkdir(checkout);
    await writeFile(path.join(checkout, "pnpm-lock.yaml"), "x");
    const lockfile = { dir: "", manager: "pnpm" as const, lockfile: "pnpm-lock.yaml", lockfileHash: "a".repeat(64) };
    const owner = new AbortController();
    const entered = gate();
    const finish = gate();
    const outgoing = localRunner({ installGate: finish.opened, onInstallStart: entered.open, installFails: true });
    const current = localRunner();
    const options = { cacheRoot: root, maxBytes: 1e9, minFreePercent: 15, installTimeoutMs: 1000, image: "runner:test", freePercent: async () => 80 };
    const oldCache = new NodeModulesCache({ ...options, run: outgoing.runner, signal: owner.signal });
    const newCache = new NodeModulesCache({ ...options, run: current.runner });
    const observeJoin = vi.spyOn(newCache as unknown as { getOrInstall(): unknown }, "getOrInstall");
    const old = oldCache.ensure(1, checkout, lockfile).then(() => false, () => true);
    let replacement: Promise<boolean> | undefined;
    try {
      await entered.opened;
      replacement = newCache.ensure(1, checkout, lockfile).then(() => true, () => false);
      await vi.waitFor(() => expect(observeJoin).toHaveBeenCalledOnce());
      if (cancelled) owner.abort();
      finish.open();
      expect(await old).toBe(true);
      expect(await replacement).toBe(cancelled);
      expect(current.installs()).toBe(cancelled ? 1 : 0);
      if (cancelled) await expect(newCache.peek(1, lockfile)).resolves.toBeDefined();
    } finally {
      finish.open();
      await Promise.all([old, replacement]);
    }
  });

  it("evicts least recently used entries down to the cap", async () => {
    await entry("old", 600, "2026-11-01T00:00:00.000Z");
    await entry("mid", 600, "2026-11-05T00:00:00.000Z");
    await entry("new", 600, "2026-11-09T00:00:00.000Z");
    await cache({ maxBytes: 1000 }).evict();
    expect((await readdir(path.join(root, "node"))).sort()).toEqual(["new"]);
  });

  it("joins only matching project, dependency and runner references, and reaps expired install leftovers", async () => {
    const checkout = path.join(root, "checkout");
    await mkdir(checkout);
    await writeFile(path.join(checkout, "pnpm-lock.yaml"), "x");
    const lock = { dir: "", manager: "pnpm" as const, lockfile: "pnpm-lock.yaml", lockfileHash: "a".repeat(64) };
    const local = localRunner();
    const create = (digest: string) => new NodeModulesCache({ cacheRoot: root, maxBytes: 1e9, minFreePercent: 15,
      installTimeoutMs: 1000, image: "runner@sha256:" + digest.repeat(64), run: local.runner, freePercent: async () => 80 });
    const first = create("1");
    const [a, b] = await Promise.all([first.ensure(7, checkout, lock), create("1").ensure(7, checkout, lock)]);
    expect(a.dir).toBe(b.dir);
    expect(local.installs()).toBe(1);
    await expect(first.peek(8, lock)).resolves.toBeUndefined();
    await expect(first.peek(7, { ...lock, lockfileHash: "b".repeat(64) })).resolves.toBeUndefined();
    await expect(create("2").peek(7, lock)).resolves.toBeUndefined();
    const expired = a.dir + ".tmp-expired";
    await mkdir(expired);
    await utimes(expired, 1, 1);
    await first.evict();
    expect(await readdir(path.dirname(a.dir))).toEqual([path.basename(a.dir)]);
    await expect(first.ensure(7, checkout, lock)).resolves.toEqual({ dir: a.dir, hit: true });
  });

  it("empties idle entries below the free-space watermark and refuses to install if that is not enough", async () => {
    await entry("a", 100, "2026-11-01T00:00:00.000Z");
    const checkout = path.join(root, "checkout");
    await mkdir(checkout);
    await writeFile(path.join(checkout, "pnpm-lock.yaml"), "x");
    await expect(
      cache({ maxBytes: 1e9, free: [5, 6] }).ensure(1, checkout, { dir: "", manager: "pnpm", lockfile: "pnpm-lock.yaml", lockfileHash: "f".repeat(64) }),
    ).rejects.toThrow("磁盘可用空间不足（6%，低于 15%），未安装依赖");
    expect(await readdir(path.join(root, "node"))).toEqual([]);
  });

  it("copies every workspace package.json and the lockfile for the install, never .pnpmfile.cjs", async () => {
    const checkout = path.join(root, "checkout");
    await mkdir(path.join(checkout, "packages/ui"), { recursive: true });
    await writeFile(path.join(checkout, "pnpm-lock.yaml"), "x");
    await writeFile(path.join(checkout, "package.json"), "{}");
    await writeFile(path.join(checkout, "pnpm-workspace.yaml"), "packages: ['packages/*']\n");
    await writeFile(path.join(checkout, ".pnpmfile.cjs"), "throw 1");
    await writeFile(path.join(checkout, ".yarnrc"), "yarn-path ./evil.js\n");
    await writeFile(path.join(checkout, "packages/ui/package.json"), "{}");
    let seen: string[] = [];
    const installing = new NodeModulesCache({
      cacheRoot: root,
      maxBytes: 1e9,
      minFreePercent: 15,
      installTimeoutMs: 1000,
      image: "runner:test",
      freePercent: async () => 80,
      run: async (run) => {
        const list = await execFileAsync("find", [run.workdir!, "-type", "f"]);
        seen = list.stdout.trim().split("\n").map((file) => path.relative(run.workdir!, file)).sort();
        expect(run.command.join(" ")).toContain("--ignore-scripts");
        // pnpm hooks run code even with --ignore-scripts; `.npmrc` can name one.
        expect(run.command.join(" ")).toContain("--ignore-pnpmfile");
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    });
    const ensured = await installing.ensure(1, checkout, { dir: "", manager: "pnpm", lockfile: "pnpm-lock.yaml", lockfileHash: "e".repeat(64) });
    expect(seen).toEqual(["package.json", "packages/ui/package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
    expect(JSON.parse(await readFile(path.join(ensured.dir, ".ci-agent-cache.json"), "utf8"))).toMatchObject({ projectId: 1, manager: "pnpm" });
  });
});
