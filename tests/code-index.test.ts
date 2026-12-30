import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CODE_INDEX_VERSION, CodeIndex, CodeIndexStore, codeIndexNamesOf, codeIndexStoreFor, type CodeIndexData } from "../apps/server/src/services/code-index/code-index.ts";
import { buildCodeIndex } from "../apps/server/src/services/code-index/code-index-run.ts";
import { CodeIndexService } from "../apps/server/src/services/code-index/service.ts";
import { hoverRootStorageArea } from "../apps/server/src/storage-area.ts";
import { defaultReviewViewHoverConfig } from "../apps/server/src/config.ts";
import type { ContainerRun } from "../apps/server/src/ports/container-exec.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

/** A tiny index: ui → service → (interface) Store.save → MemoryStore.save, and a lone helper. */
function sample(): CodeIndexData {
  return {
    version: CODE_INDEX_VERSION,
    files: {
      "src/ui.ts": {
        hash: "1",
        symbols: [
          { id: "src/ui.ts#<module>", kind: "module", line: 1, end: 20 },
          { id: "src/ui.ts#onSave", kind: "function", line: 3, end: 8, nameLine: 3 },
        ],
        edges: [{ from: "src/ui.ts#onSave", to: "src/service.ts#Service.save", kind: "call", line: 5 }],
      },
      "src/service.ts": {
        hash: "2",
        symbols: [
          { id: "src/service.ts#<module>", kind: "module", line: 1, end: 30 },
          { id: "src/service.ts#Service", kind: "class", line: 2, end: 20, nameLine: 2 },
          { id: "src/service.ts#Service.save", kind: "method", line: 4, end: 9, nameLine: 4 },
          { id: "src/service.ts#helper", kind: "function", line: 22, end: 25, nameLine: 22 },
        ],
        edges: [
          { from: "src/service.ts#Service.save", to: "src/store.ts#Store.save", kind: "call", line: 6 },
          { from: "src/service.ts#Service.save", to: "src/store.ts#Store", kind: "type", line: 5 },
        ],
      },
      "src/store.ts": {
        hash: "3",
        symbols: [
          { id: "src/store.ts#Store", kind: "type", line: 1, end: 3, nameLine: 1 },
          { id: "src/store.ts#Store.save", kind: "method", line: 2, end: 2, nameLine: 2 },
          { id: "src/store.ts#MemoryStore.save", kind: "method", line: 6, end: 8, nameLine: 6 },
        ],
        edges: [{ from: "src/store.ts#Store.save", to: "src/store.ts#MemoryStore.save", kind: "impl", line: 5 }],
      },
    },
  };
}

describe("CodeIndex queries (§18.5)", () => {
  const index = new CodeIndex(sample(), SHA_A);

  it("treats a file the extractor could not analyze as outside the index (!234 review)", () => {
    const withNote = new CodeIndex({ ...sample(), files: { ...sample().files, "src/loose.ts": { hash: "9", symbols: [], edges: [], note: "no tsconfig" } } }, SHA_A);
    expect(withNote.hasFile("src/loose.ts")).toBe(false);
    expect(withNote.symbolAt("src/loose.ts", 1)).toBeUndefined();
    expect(withNote.hasFile("src/ui.ts")).toBe(true);
  });

  it("finds the innermost symbol of a line, the module for top-level lines, nothing for unknown files", () => {
    expect(index.symbolAt("src/service.ts", 6)?.id).toBe("src/service.ts#Service.save");
    expect(index.symbolAt("src/service.ts", 15)?.id).toBe("src/service.ts#Service");
    expect(index.symbolAt("src/service.ts", 28)?.id).toBe("src/service.ts#<module>");
    expect(index.symbolAt("src/other.ts", 1)).toBeUndefined();
    expect(index.hasFile("src/ui.ts")).toBe(true);
  });

  it("matches per-line lookups across nested declarations, gaps and both hunk boundaries", () => {
    for (const file of ["src/service.ts", "src/store.ts", "src/other.ts"]) {
      const expected = Array.from({ length: 7 }, (_, i) => index.symbolAt(file, i + 3)?.id).filter(Boolean);
      expect([...index.symbolIdsInRange(file, 3, 9)]).toEqual(expected);
    }
  });

  it("lists the edges written on a line and filters by kind", () => {
    expect(index.edgesAt("src/service.ts", 6).map((edge) => edge.to)).toEqual(["src/store.ts#Store.save"]);
    expect(index.outgoing("src/service.ts#Service.save", ["type"]).map((edge) => edge.to)).toEqual(["src/store.ts#Store"]);
    expect(index.incoming("src/store.ts#Store.save").map((edge) => edge.from)).toEqual(["src/service.ts#Service.save"]);
  });

  it("finds the shortest call path through interfaces to their implementations, by id or by place", () => {
    const found = index.findCallPath("src/ui.ts#onSave", "src/store.ts#MemoryStore.save");
    expect(found?.symbols).toEqual(["src/ui.ts#onSave", "src/service.ts#Service.save", "src/store.ts#Store.save", "src/store.ts#MemoryStore.save"]);
    expect(found?.edges.map((edge) => [edge.kind, edge.line])).toEqual([["call", 5], ["call", 6], ["impl", 5]]);
    expect(index.findCallPath({ path: "src/ui.ts", line: 5 }, { path: "src/store.ts", line: 7 })?.symbols).toHaveLength(4);
    expect(index.findCallPath("src/ui.ts#onSave", "src/ui.ts#onSave")).toEqual({ symbols: ["src/ui.ts#onSave"], edges: [] });
  });

  it("finds no path against the edges, past maxDepth, through excluded kinds or to unknown places", () => {
    expect(index.findCallPath("src/store.ts#MemoryStore.save", "src/ui.ts#onSave")).toBeUndefined();
    expect(index.findCallPath("src/ui.ts#onSave", "src/store.ts#MemoryStore.save", { maxDepth: 2 })).toBeUndefined();
    expect(index.findCallPath("src/ui.ts#onSave", "src/store.ts#MemoryStore.save", { kinds: ["call"] })).toBeUndefined();
    expect(index.findCallPath("src/ui.ts#onSave", { path: "src/nowhere.ts", line: 1 })).toBeUndefined();
    // A type reference is not a call.
    expect(index.findCallPath("src/service.ts#Service.save", "src/store.ts#Store")).toBeUndefined();
  });

  it("can refuse to pass through a module's top level or a component (phase 5 feedback)", () => {
    const hub = new CodeIndex({
      version: CODE_INDEX_VERSION,
      files: {
        "src/A.vue": {
          hash: "1",
          symbols: [{ id: "src/A.vue#default", kind: "component", line: 1, end: 40 }, { id: "src/A.vue#store", kind: "value", line: 5, end: 5, nameLine: 5 }],
          edges: [
            { from: "src/A.vue#store", to: "src/s.ts#useStore", kind: "call", line: 5 },
            { from: "src/A.vue#default", to: "src/s.ts#other", kind: "call", line: 30 },
          ],
        },
        "src/s.ts": { hash: "2", symbols: [{ id: "src/s.ts#useStore", kind: "function", line: 1, end: 3 }, { id: "src/s.ts#other", kind: "function", line: 5, end: 7 }], edges: [] },
        "src/b.ts": { hash: "3", symbols: [{ id: "src/b.ts#show", kind: "function", line: 1, end: 3 }], edges: [{ from: "src/b.ts#show", to: "src/A.vue#default", kind: "render", line: 2 }] },
      },
    }, SHA_A);
    expect(hub.findCallPath("src/b.ts#show", "src/s.ts#other")?.symbols).toEqual(["src/b.ts#show", "src/A.vue#default", "src/s.ts#other"]);
    expect(hub.findCallPath("src/b.ts#show", "src/s.ts#other", { throughFileNodes: false })).toBeUndefined();
    // Ends may still be file nodes.
    expect(hub.findCallPath("src/A.vue#default", "src/s.ts#other", { throughFileNodes: false })?.symbols).toHaveLength(2);
    expect(hub.findCallPath("src/A.vue#store", "src/s.ts#useStore", { throughFileNodes: false })?.symbols).toHaveLength(2);
  });

  it("names symbols the way code calls them: last segment, a default export or component by its file", () => {
    expect(codeIndexNamesOf("src/store.ts#Store.save")).toEqual(["save"]);
    expect(codeIndexNamesOf("src/use/useModelAvatar.ts#default")).toEqual(["default", "useModelAvatar"]);
    expect(codeIndexNamesOf("src/views/AppIndex.vue#default")).toEqual(["default", "AppIndex"]);
    expect(codeIndexNamesOf("src/ui.ts#<module>")).toEqual([]);
    expect(codeIndexNamesOf("src/routes.ts#register/GET /api/x")).toEqual([]);
    expect(index.symbolsNamed("save").sort()).toEqual(["src/service.ts#Service.save", "src/store.ts#MemoryStore.save", "src/store.ts#Store.save"]);
    expect(index.symbolsNamed("nothing")).toEqual([]);
  });

  it("walks callers backwards with their distance", () => {
    expect([...index.callersOf("src/store.ts#MemoryStore.save").entries()]).toEqual([
      ["src/store.ts#Store.save", 1],
      ["src/service.ts#Service.save", 2],
      ["src/ui.ts#onSave", 3],
    ]);
    expect([...index.callersOf("src/store.ts#MemoryStore.save", { depth: 1 }).keys()]).toEqual(["src/store.ts#Store.save"]);
  });
});

describe("CodeIndexStore (§18.5)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "code-index-store-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function built(name: string, data: CodeIndexData = sample()): Promise<string> {
    const file = path.join(dir, name);
    await writeFile(file, gzipSync(JSON.stringify(data)));
    return file;
  }

  it("saves per project and head, loads it back, and names the newest as the next build's cache", async () => {
    const store = new CodeIndexStore({ root: path.join(dir, "code-index") });
    expect(await store.latest(7)).toBeUndefined();
    await store.save(7, SHA_A, await built("a.json.gz"));
    const older = new Date(Date.now() - 60_000);
    await utimes(store.file(7, SHA_A), older, older);
    await store.save(7, SHA_B, await built("b.json.gz"));
    expect(await store.has(7, SHA_A)).toBe(true);
    expect(await store.has(8, SHA_A)).toBe(false);
    expect(await store.latest(7)).toBe(store.file(7, SHA_B));
    const loaded = await store.load(7, SHA_A);
    expect(loaded?.headSha).toBe(SHA_A);
    expect(loaded?.symbol("src/ui.ts#onSave")?.path).toBe("src/ui.ts");
    // Reading touches the file: it is now the most recently used.
    expect(await store.latest(7)).toBe(store.file(7, SHA_A));
  });

  it("ignores files of another format version and unreadable files", async () => {
    const store = new CodeIndexStore({ root: path.join(dir, "code-index") });
    await store.save(7, SHA_A, await built("old.json.gz", { ...sample(), version: CODE_INDEX_VERSION - 1 }));
    expect(await store.load(7, SHA_A)).toBeUndefined();
    // An older format reads as missing, so the next build replaces it (!236 review).
    expect(await store.has(7, SHA_A)).toBe(false);
    await mkdir(store.projectDir(7), { recursive: true });
    await writeFile(store.file(7, SHA_B), "not gzip");
    expect(await store.load(7, SHA_B)).toBeUndefined();
    expect(() => store.file(7, "../escape")).toThrow(/not a commit sha/);
  });

  it("keeps the newest files per project and the whole store under its byte cap", async () => {
    const store = new CodeIndexStore({ root: path.join(dir, "code-index"), keepPerProject: 2 });
    const shas = [SHA_A, SHA_B, SHA_C];
    for (const [position, sha] of shas.entries()) {
      await store.save(7, sha, await built(`${position}.json.gz`));
      const at = new Date(Date.now() - (shas.length - position) * 60_000);
      await utimes(store.file(7, sha), at, at);
    }
    await store.prune(7);
    expect((await readdir(store.projectDir(7))).sort()).toEqual([`${SHA_B}.json.gz`, `${SHA_C}.json.gz`]);

    const capped = new CodeIndexStore({ root: path.join(dir, "code-index"), maxBytes: 1 });
    await capped.prune();
    expect(await readdir(store.projectDir(7))).toEqual([]);
  });

  it("is off with hover types or code indexing off, one shared store otherwise", () => {
    const hover = { ...defaultReviewViewHoverConfig("/w"), root: path.join(dir, "hover") };
    expect(codeIndexStoreFor(undefined)).toBeUndefined();
    expect(codeIndexStoreFor({ ...hover, enabled: false })).toBeUndefined();
    expect(codeIndexStoreFor({ ...hover, codeIndexEnabled: false })).toBeUndefined();
    const store = codeIndexStoreFor(hover);
    expect(store?.root).toBe(path.join(dir, "hover", "code-index"));
    expect(codeIndexStoreFor(hover)).toBe(store);
  });

  it("keeps the service's storage areas where they were before (1.2 M4), sharing the review view's store", async () => {
    const hover = { ...defaultReviewViewHoverConfig("/w"), root: path.join(dir, "hover") };
    const storage = hoverRootStorageArea(hover);
    const service = new CodeIndexService({ storage, enabled: true, maxBytes: hover.codeIndexMaxBytes });
    expect(service.storeFor("review-view")).toBe(codeIndexStoreFor(hover));
    expect(service.storeFor("symbol-scan")?.root).toBe(path.join(dir, "hover", "code-index-symbols"));
    expect(service.storeFor("symbol-scan")).toBe(service.storeFor("symbol-scan"));

    const off = new CodeIndexService({ storage, enabled: false, maxBytes: hover.codeIndexMaxBytes });
    expect(off.storeFor("review-view")).toBeUndefined();
    expect(off.storeFor("symbol-scan")).toBeUndefined();
    const input = { projectId: 7, headSha: SHA_A, headDir: dir, workDir: dir };
    const exec = { run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }), image: "runner", timeoutMs: 1_000 };
    expect(await off.build("symbol-scan", input, exec)).toMatchObject({ status: "failed" });
  });
});

describe("buildCodeIndex container step (§18.5)", () => {
  let dir: string;
  let store: CodeIndexStore;
  let logs: string[];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "code-index-run-"));
    store = new CodeIndexStore({ root: path.join(dir, "code-index") });
    logs = [];
    await mkdir(path.join(dir, "work", "head"), { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const input = () => ({ projectId: 7, headSha: SHA_A, headDir: path.join(dir, "work", "head"), workDir: path.join(dir, "work") });
  const deps = (run: (run: ContainerRun) => Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>) => ({
    store,
    image: "runner:test",
    run,
    timeoutMs: 30_000,
    log: (message: string) => logs.push(message),
  });

  it("writes the request, saves what the container wrote, logs a summary and cleans up", async () => {
    const runs: ContainerRun[] = [];
    const outcome = await buildCodeIndex(input(), deps(async (run) => {
      runs.push(run);
      const request = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(run.command.at(-1)!, "utf8"))) as { out: string; dir: string };
      expect(request.dir).toBe(path.join(dir, "work", "head"));
      await writeFile(request.out, gzipSync(JSON.stringify(sample())));
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, stats: { files: 3, walked: 3, edges: 4, cached: false }, typescript: { version: "5.9.3" } }), stderr: "", timedOut: false };
    }));
    expect(outcome).toMatchObject({ status: "built", files: 3, walked: 3, edges: 4, cached: false });
    expect(runs[0]).toMatchObject({ network: "none", timeoutMs: 30_000 });
    expect(runs[0]!.command.slice(0, 3)).toEqual(["node", "--max-old-space-size=3072", "/usr/local/lib/ci-agent/ci-agent-code-index.mjs"]);
    expect((await store.load(7, SHA_A))?.symbol("src/ui.ts#onSave")).toBeDefined();
    expect(logs.at(-1)).toMatch(/^代码索引：冷启动，3 个文件（重新分析 3 个），4 条边/);
    expect(await readdir(path.join(dir, "work"))).toEqual(["head"]);

    // The next head gets this one as its cache, mounted read-only; the same head is not built twice.
    const next = await buildCodeIndex({ ...input(), headSha: SHA_B }, deps(async (run) => {
      const request = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(run.command.at(-1)!, "utf8"))) as { previous?: string };
      expect(request.previous).toBe(store.file(7, SHA_A));
      expect(run.mounts).toContainEqual({ source: store.file(7, SHA_A), destination: store.file(7, SHA_A), readOnly: true });
      return { exitCode: 1, stdout: JSON.stringify({ error: "找不到 typescript" }), stderr: "", timedOut: false };
    }));
    expect(next).toEqual({ status: "failed", reason: "找不到 typescript" });
    expect(await buildCodeIndex(input(), deps(async () => { throw new Error("must not run"); }))).toEqual({ status: "exists" });
  });

  it("reports an old runner image, memory, a timeout and a runner error as failures without throwing", async () => {
    const fail = (stderr: string, extra: Partial<{ timedOut: boolean }> = {}) => deps(async () => ({ exitCode: 1, stdout: "", stderr, timedOut: false, ...extra }));
    expect(await buildCodeIndex(input(), fail("Error: Cannot find module '/usr/local/lib/ci-agent/ci-agent-code-index.mjs'"))).toMatchObject({ reason: "runner 镜像缺少代码索引程序，需要更新 runner 镜像" });
    expect(await buildCodeIndex(input(), fail("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"))).toMatchObject({ reason: "内存不足" });
    expect(await buildCodeIndex(input(), fail("", { timedOut: true }))).toMatchObject({ reason: "超时（30 秒）" });
    expect(await buildCodeIndex(input(), deps(async () => { throw new Error("docker: not found"); }))).toMatchObject({ status: "failed", reason: "docker: not found" });
    expect(logs.every((line) => line.endsWith("依赖它的功能退回原来的做法"))).toBe(true);
    expect(await store.has(7, SHA_A)).toBe(false);
    expect(await readdir(path.join(dir, "work"))).toEqual(["head"]);
  });
});
