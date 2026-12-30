import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import ts from "typescript";
// @ts-expect-error -- plain ESM script shipped into the runner image (docker/), no type declarations
import { buildBundledCodeIndex, buildCodeIndex, vueSyntacticRefs } from "../docker/ci-agent-code-index.mjs";
import { CodeIndex, type CodeIndexData } from "../apps/server/src/services/code-index/code-index.ts";
import { affectedCallers } from "../apps/server/src/services/code-index/code-impact.ts";

/**
 * §18.5 code index extractor, run in-process on small checkouts. The repo's
 * own `typescript` (and `vue` / `vue-tsc` for the SFC case) are linked in the
 * way the node_modules cache is.
 */
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const tsconfig = JSON.stringify({
  compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true, jsx: "preserve" },
  include: ["src"],
});

interface Summary {
  ok: boolean;
  stats: { files: number; walked: number; changed: number; rewalkedDependents: number; cached: boolean };
  typescript?: { version: string };
  vue?: { version: string };
}

async function writeTree(root: string, files: Record<string, string>, links: string[]): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  await mkdir(path.join(root, "node_modules"), { recursive: true });
  for (const name of links) await symlink(await realpath(path.join(repoRoot, "node_modules", name)), path.join(root, "node_modules", name));
}

async function build(dir: string, out: string, previous?: string): Promise<{ summary: Summary; index: CodeIndex; data: CodeIndexData }> {
  const summary = buildCodeIndex({ dir, out, ...(previous ? { previous } : {}), fallbackTypescript: repoRoot }) as Summary;
  const data = JSON.parse(gunzipSync(await readFile(out)).toString("utf8")) as CodeIndexData;
  return { summary, index: new CodeIndex(data, "head"), data };
}

it("reuses hashed sources in both programs and leaves BOM decoding to TypeScript", async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "code-index-reads-")));
  const read = vi.spyOn(ts.sys, "readFile");
  try {
    await writeTree(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { noLib: true, types: [] } }),
      "src/use.ts": 'import { api } from "./api";\nexport function run() { api(); }',
    }, []);
    const api = path.join(dir, "src/api.ts");
    await writeFile(api, "\uFEFFexport function api() {}", "utf16le");
    const out = path.join(dir, "index.json.gz");
    for (const extract of [buildCodeIndex, buildBundledCodeIndex]) {
      read.mockClear();
      extract({ dir, out, fallbackTypescript: repoRoot, expectedSources: ["src/api.ts", "src/use.ts"] });
      const reads = read.mock.calls.map(([file]) => file);
      expect(reads).toContain(api);
      expect(reads).not.toContain(path.join(dir, "src/use.ts"));
      const data = JSON.parse(gunzipSync(await readFile(out)).toString("utf8")) as CodeIndexData;
      expect(data.files["src/use.ts"]!.edges).toContainEqual({ from: "src/use.ts#run", to: "src/api.ts#api", kind: "call", line: 2 });
    }
  } finally {
    read.mockRestore();
    await rm(dir, { force: true, recursive: true });
  }
});

it("rejects an archived index when a local package cannot be resolved", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "code-index-local-package-"));
  try {
    await writeTree(dir, {
      "tsconfig.json": tsconfig,
      "package.json": JSON.stringify({ dependencies: { api: "workspace:@fixture/api@*" } }),
      "packages/api/package.json": JSON.stringify({ name: "@fixture/api", exports: "./index.ts" }),
      "packages/api/index.ts": "export function callApi() {}",
      "src/use.ts": 'import { callApi as invoke } from "api";\nexport function run() { invoke(); }',
    }, []);
    const options = { dir, out: path.join(dir, "index.json.gz"), fallbackTypescript: repoRoot,
      expectedSources: ["packages/api/index.ts", "src/use.ts"] };
    expect(() => buildBundledCodeIndex(options)).toThrow("Archived module resolution unavailable");
    await writeFile(path.join(dir, "tsconfig.json"), JSON.stringify({
      ...JSON.parse(tsconfig), compilerOptions: { ...JSON.parse(tsconfig).compilerOptions, paths: { api: ["./packages/api/index.ts"] } },
    }));
    expect(buildBundledCodeIndex(options)).toMatchObject({ ok: true });
    // The single-line workspace export and its module have identical bounds.
    // Both the archive builder and the ordinary checkout must resolve the alias.
    const archived = new CodeIndex(JSON.parse(gunzipSync(await readFile(options.out)).toString("utf8")), "head");
    const checkout = await build(dir, path.join(dir, "checkout.json.gz"));
    for (const index of [archived, checkout.index]) {
      const path = "packages/api/index.ts";
      const trace = index.findCallPath({ path: "src/use.ts", line: 2 }, { path, line: 1 });
      expect(trace?.symbols).toEqual(["src/use.ts#run", "packages/api/index.ts#callApi"]);
      expect(trace?.edges).toMatchObject([{ kind: "call", line: 2 }]);
      expect(affectedCallers([{ index, ranges: new Map([[path, [[1, 1]] as const]]) }], new Set([path]), 1))
        .toEqual([{ path: "src/use.ts", symbol: "src/use.ts#run", calls: "packages/api/index.ts#callApi" }]);
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

it.each<{ files: Record<string, string>; error: string }>([
  ...[true, false].map(configured => ({
    files: {
      "tsconfig.json": JSON.stringify({ ...JSON.parse(tsconfig),
        compilerOptions: { ...JSON.parse(tsconfig).compilerOptions, ...(configured ? { types: ["fixture-globals"] } : {}) } }),
      "packages/globals/package.json": JSON.stringify({ name: "@types/fixture-globals", types: "./index.d.ts" }),
      "packages/globals/index.d.ts": "declare function fixtureGlobal(): number;",
      "src/use.ts": (configured ? "" : '/// <reference types="fixture-globals" />\n') + "export const value = fixtureGlobal();",
    },
    error: "Archived type-reference caller analysis unavailable",
  })),
  {
    files: {
      "tsconfig.json": tsconfig,
      "src/api.ts": "export function callApi() {}",
      "src/use.ts": 'import { callApi } from "./api"; callApi(;',
    },
    error: "Archived TypeScript caller has syntax errors",
  },
  {
    files: {
      "tsconfig.json": tsconfig,
      "src/api.ts": "export function callApi() {}",
      "src/use.ts": "export async function load(moduleName: string) { return import(moduleName); }",
    },
    error: "Archived dynamic module target unavailable",
  },
  {
    files: {
      "tsconfig.json": tsconfig,
      "src/api.ts": "export function callApi() {}",
      "src/use.cjs": 'const { callApi } = require("./api"); callApi();',
    },
    error: "Archived source coverage unavailable",
  },
  {
    files: {
      "tsconfig.json": JSON.stringify({ extends: "@fixture/tsconfig" }),
      "src/api.ts": "export function callApi() {}",
      "src/use.ts": 'import { callApi } from "app/api"; callApi();',
    },
    error: "TypeScript configuration unavailable",
  },
  {
    files: {
      "tsconfig.json": tsconfig,
      "src/api.ts": "export function callApi() {}",
      "src/Caller.vue": '<script setup lang="ts">import { callApi } from "./api"; callApi();</script>',
    },
    error: "Vue caller analysis unavailable",
  },
  {
    files: {
      "src/tsconfig.json": JSON.stringify({ compilerOptions: { types: [] }, include: ["*.ts"] }),
      "src/api.ts": "export function callApi() {}",
      "scripts/use.ts": 'import { callApi } from "../src/api"; callApi();',
    },
    error: "Archived source coverage unavailable",
  },
])("rejects an archived graph when $error", async ({ files, error }) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "code-index-incomplete-"));
  try {
    await writeTree(dir, files, []);
    const out = path.join(dir, "index.json.gz");
    const expectedSources = Object.keys(files).filter(file => /\.(?:ts|cjs|vue)$/.test(file) && !file.endsWith(".d.ts"));
    expect(() => buildBundledCodeIndex({ dir, out, fallbackTypescript: repoRoot, expectedSources })).toThrow(error);
    await expect(readFile(out)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

const tsFiles: Record<string, string> = {
  "tsconfig.json": tsconfig,
  // A minimal stand-in for fastify's types: the route detection keys on the receiver's type name.
  "src/fastify.d.ts": [
    "export interface FastifyInstance {",
    "  get(path: string, handler: (request: unknown) => unknown): void;",
    "  post(path: string, opts: { preHandler?: unknown }, handler: (request: unknown) => unknown): void;",
    "  addHook(name: string, hook: (request: unknown) => unknown): void;",
    "}",
    "",
  ].join("\n"),
  "src/store.ts": [
    "export interface TaskStore {", // 1
    "  addLog(id: string, text: string): Promise<void>;", // 2
    "  getTask(id: string): Promise<string | undefined>;", // 3
    "}", // 4
    "", // 5
    "export class MemoryStore implements TaskStore {", // 6
    "  async addLog(id: string, text: string): Promise<void> {", // 7
    "    void id; void text;", // 8
    "  }", // 9
    "  async getTask(id: string): Promise<string | undefined> {", // 10
    "    return id;", // 11
    "  }", // 12
    "}", // 13
    "",
  ].join("\n"),
  "src/format.ts": [
    "export default (value: number): string => String(value);", // 1
    "", // 2
    "export function useCounter() {", // 3
    "  const bump = (by: number) => by + 1;", // 4
    "  const reset = () => 0;", // 5
    "  return { bump, reset };", // 6
    "}", // 7
    "",
  ].join("\n"),
  "src/worker.ts": [
    "import type { TaskStore } from \"./store\";", // 1
    "import format from \"./format\";", // 2
    "import { useCounter } from \"./format\";", // 3
    "", // 4
    "export class Worker {", // 5
    "  private stopSweep?: () => void;", // 6
    "  constructor(private readonly store: TaskStore) {}", // 7
    "  async run(id: string): Promise<string> {", // 8
    "    await this.store.addLog(id, format(1));", // 9
    "    const { bump } = useCounter();", // 10
    "    this.stopSweep?.();", // 11
    "    return String(bump(2));", // 12
    "  }", // 13
    "}", // 14
    "",
  ].join("\n"),
  "src/routes.ts": [
    "import type { FastifyInstance } from \"./fastify\";", // 1
    "", // 2
    "function requireUser(request: unknown): boolean {", // 3
    "  return Boolean(request);", // 4
    "}", // 5
    "", // 6
    "function contextFor(request: unknown) {", // 7
    "  if (!requireUser(request)) return undefined;", // 8
    "  return { request };", // 9
    "}", // 10
    "", // 11
    "export function registerRoutes(app: FastifyInstance): void {", // 12
    "  app.addHook(\"preValidation\", async (request) => request);", // 13
    "  app.get(\"/api/tasks/:id\", async (request) => {", // 14
    "    const context = contextFor(request);", // 15
    "    return context;", // 16
    "  });", // 17
    "  app.post(\"/api/tasks\", { preHandler: requireUser }, async (request) => request);", // 18
    "}", // 19
    "",
  ].join("\n"),
};

describe("ci-agent-code-index extractor, TypeScript (§18.5)", () => {
  let dir: string;
  let built: Awaited<ReturnType<typeof build>>;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "code-index-ts-"));
    await writeTree(path.join(dir, "repo"), tsFiles, ["typescript"]);
    built = await build(path.join(dir, "repo"), path.join(dir, "cold.json.gz"));
  }, 120_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("indexes every source file, declarations aside, with the repo's TypeScript", () => {
    expect(built.summary.ok).toBe(true);
    expect(built.summary.stats).toMatchObject({ files: 4, walked: 4, cached: false });
    expect(built.summary.typescript?.version).toMatch(/^\d+\.\d+/);
    expect(Object.keys(built.data.files).sort()).toEqual(["src/format.ts", "src/routes.ts", "src/store.ts", "src/worker.ts"]);
  });

  it("ids symbols by container and name, without lines", () => {
    const { index } = built;
    expect(index.symbol("src/store.ts#TaskStore.addLog")).toMatchObject({ kind: "method", line: 2 });
    expect(index.symbol("src/store.ts#MemoryStore.addLog")).toMatchObject({ kind: "method", line: 7, end: 9 });
    expect(index.symbol("src/format.ts#default")).toMatchObject({ kind: "function", line: 1 });
    expect(index.symbol("src/format.ts#useCounter.bump")).toMatchObject({ kind: "function", line: 4 });
    expect(index.symbolAt("src/worker.ts", 9)?.id).toBe("src/worker.ts#Worker.run");
    expect(index.symbolAt("src/worker.ts", 1)?.id).toBe("src/worker.ts#<module>");
  });

  it("resolves calls through an interface, a default import and a destructured return value", () => {
    const calls = built.index.outgoing("src/worker.ts#Worker.run", ["call"]).map((edge) => `${edge.line}:${edge.to}`);
    expect(calls).toEqual(expect.arrayContaining([
      "9:src/store.ts#TaskStore.addLog",
      "9:src/format.ts#default",
      "10:src/format.ts#useCounter",
      "12:src/format.ts#useCounter.bump",
    ]));
    // A field assigned at run time is no callee: no edge to the class it sits in.
    expect(built.index.edgesAt("src/worker.ts", 11)).toEqual([]);
  });

  it("links interface methods to their implementations, so a call path reaches them", () => {
    expect(built.index.outgoing("src/store.ts#TaskStore.addLog", ["impl"]).map((edge) => edge.to)).toEqual(["src/store.ts#MemoryStore.addLog"]);
    const found = built.index.findCallPath("src/worker.ts#Worker.run", { path: "src/store.ts", line: 8 });
    expect(found?.symbols).toEqual(["src/worker.ts#Worker.run", "src/store.ts#TaskStore.addLog", "src/store.ts#MemoryStore.addLog"]);
    expect(found?.edges.map((edge) => edge.kind)).toEqual(["call", "impl"]);
    expect(built.index.findCallPath("src/store.ts#MemoryStore.getTask", "src/worker.ts#Worker.run")).toBeUndefined();
    expect([...built.index.callersOf("src/store.ts#MemoryStore.addLog").keys()]).toEqual(["src/store.ts#TaskStore.addLog", "src/worker.ts#Worker.run"]);
  });

  it("names route handlers after their route and records routes, hooks and handler calls", () => {
    const handler = "src/routes.ts#registerRoutes/GET /api/tasks/:id";
    expect(built.index.symbol(handler)).toMatchObject({ kind: "handler", line: 14 });
    expect(built.index.outgoing(handler, ["call"]).map((edge) => edge.to)).toEqual(["src/routes.ts#contextFor"]);
    const http = built.data.files["src/routes.ts"]!.http as Array<Record<string, unknown>>;
    expect(http.map((entry) => [entry.type, entry.method ?? entry.hook, entry.path ?? ""])).toEqual([
      ["hook", "preValidation", ""],
      ["route", "GET", "/api/tasks/:id"],
      ["route", "POST", "/api/tasks"],
    ]);
    expect(http[1]).toMatchObject({ framework: "fastify", handlerId: handler, from: "src/routes.ts#registerRoutes" });
    expect(http[2]).toMatchObject({ hooks: [{ hook: "preHandler", ref: "src/routes.ts#requireUser" }] });
  });

  it("rebuilds from the previous index to the same result, walking only what changed", async () => {
    const head = path.join(dir, "head");
    await writeTree(head, { ...tsFiles, "src/format.ts": `// moved down a line\n${tsFiles["src/format.ts"]}` }, ["typescript"]);
    const incremental = await build(head, path.join(dir, "incremental.json.gz"), path.join(dir, "cold.json.gz"));
    const cold = await build(head, path.join(dir, "head-cold.json.gz"));
    // Only lines moved, so the symbol table is the same; worker.ts is walked again all the same: it reads a
    // member of useCounter()'s result, which follows format.ts's code, not just its names.
    expect(incremental.summary.stats).toMatchObject({ files: 4, changed: 1, walked: 2, rewalkedDependents: 1, cached: true });
    expect(incremental.data).toEqual(cold.data);
    expect(incremental.index.symbol("src/format.ts#useCounter.bump")?.line).toBe(5);
  }, 120_000);

  it("follows a barrel re-exporting from elsewhere: same symbols, new target, callers walked again (!233 review)", async () => {
    const barrel = (from: string) => ({
      ...tsFiles,
      "src/a.ts": "export function pick(): number {\n  return 1;\n}\n",
      "src/b.ts": "export function pick(): number {\n  return 2;\n}\n",
      "src/barrel.ts": `export { pick } from "./${from}";\n`,
      "src/use.ts": "import { pick } from \"./barrel\";\nexport const value = pick();\n",
    });
    await writeTree(path.join(dir, "barrel-a"), barrel("a"), ["typescript"]);
    await writeTree(path.join(dir, "barrel-b"), barrel("b"), ["typescript"]);
    await build(path.join(dir, "barrel-a"), path.join(dir, "barrel-a.json.gz"));
    const incremental = await build(path.join(dir, "barrel-b"), path.join(dir, "barrel-b.json.gz"), path.join(dir, "barrel-a.json.gz"));
    const cold = await build(path.join(dir, "barrel-b"), path.join(dir, "barrel-b-cold.json.gz"));
    expect(incremental.summary.stats).toMatchObject({ changed: 1, cached: true });
    expect(incremental.index.edgesAt("src/use.ts", 2).map((edge) => edge.to)).toEqual(["src/b.ts#pick"]);
    expect(incremental.data).toEqual(cold.data);
  }, 120_000);

  it("walks the callers again when a file is only deleted or added and an import now resolves elsewhere (!233 review)", async () => {
    const tree = (withFile: boolean) => ({
      ...tsFiles,
      ...(withFile ? { "src/pick.ts": "export function pick(): number {\n  return 1;\n}\n" } : {}),
      "src/pick/index.ts": "export function pick(): number {\n  return 2;\n}\n",
      "src/use.ts": "import { pick } from \"./pick\";\nexport const value = pick();\n",
    });
    await writeTree(path.join(dir, "with"), tree(true), ["typescript"]);
    await writeTree(path.join(dir, "without"), tree(false), ["typescript"]);
    await build(path.join(dir, "with"), path.join(dir, "with.json.gz"));
    await build(path.join(dir, "without"), path.join(dir, "without.json.gz"));
    // Deleted: `./pick` now resolves to pick/index.ts.
    const deleted = await build(path.join(dir, "without"), path.join(dir, "deleted.json.gz"), path.join(dir, "with.json.gz"));
    expect(deleted.index.edgesAt("src/use.ts", 2).map((edge) => edge.to)).toEqual(["src/pick/index.ts#pick"]);
    expect(deleted.data).toEqual((await build(path.join(dir, "without"), path.join(dir, "without-cold.json.gz"))).data);
    // Added: `./pick` now resolves to pick.ts, though pick/index.ts did not change.
    const added = await build(path.join(dir, "with"), path.join(dir, "added.json.gz"), path.join(dir, "without.json.gz"));
    expect(added.index.edgesAt("src/use.ts", 2).map((edge) => edge.to)).toEqual(["src/pick.ts#pick"]);
    expect(added.data).toEqual((await build(path.join(dir, "with"), path.join(dir, "with-cold.json.gz"))).data);
  }, 120_000);

  it("walks the callers again when a factory's returned member now points elsewhere (!233 review)", async () => {
    const thing = (target: string) => ({
      ...tsFiles,
      "src/thing.ts": `export function a(): number {\n  return 1;\n}\nexport function b(): number {\n  return 2;\n}\nexport function useThing() {\n  return { run: ${target} };\n}\n`,
      "src/caller.ts": "import { useThing } from \"./thing\";\nexport const value = useThing().run();\n",
    });
    await writeTree(path.join(dir, "thing-a"), thing("a"), ["typescript"]);
    await writeTree(path.join(dir, "thing-b"), thing("b"), ["typescript"]);
    await build(path.join(dir, "thing-a"), path.join(dir, "thing-a.json.gz"));
    const incremental = await build(path.join(dir, "thing-b"), path.join(dir, "thing-b.json.gz"), path.join(dir, "thing-a.json.gz"));
    expect(incremental.summary.stats).toMatchObject({ changed: 1, rewalkedDependents: 1 });
    expect(incremental.index.edgesAt("src/caller.ts", 2).map((edge) => edge.to)).toContain("src/thing.ts#b");
    expect(incremental.data).toEqual((await build(path.join(dir, "thing-b"), path.join(dir, "thing-b-cold.json.gz"))).data);
  }, 120_000);

  it("starts cold when tsconfig, package.json, a lockfile or a declaration file changed (!233 review)", async () => {
    const repo = path.join(dir, "paths");
    await writeTree(repo, { ...tsFiles, "tsconfig.json": tsconfig.replace("\"strict\":true", "\"strict\":true,\"baseUrl\":\".\"") }, ["typescript"]);
    const rebuilt = await build(repo, path.join(dir, "paths.json.gz"), path.join(dir, "cold.json.gz"));
    expect(rebuilt.summary.stats).toMatchObject({ changed: 4, walked: 4, cached: true });
  }, 120_000);

  it("walks the files depending on a changed file when its symbol table changed", async () => {
    const head = path.join(dir, "renamed");
    await writeTree(head, { ...tsFiles, "src/format.ts": tsFiles["src/format.ts"]!.replace("const reset", "const clear").replace("bump, reset", "bump, clear") }, ["typescript"]);
    const incremental = await build(head, path.join(dir, "renamed.json.gz"), path.join(dir, "cold.json.gz"));
    const cold = await build(head, path.join(dir, "renamed-cold.json.gz"));
    expect(incremental.summary.stats).toMatchObject({ changed: 1, rewalkedDependents: 1 });
    expect(incremental.data).toEqual(cold.data);
  }, 120_000);
});

const child = [
  "<script setup lang=\"ts\">",
  "defineProps<{ label: string }>();",
  "</script>",
  "",
  "<template>",
  "  <span>{{ label }}</span>",
  "</template>",
  "",
].join("\n");

const hello = [
  "<script setup lang=\"ts\">", // 1
  "import { ref } from \"vue\";", // 2
  "import Child from \"./Child.vue\";", // 3
  "import { useCounter } from \"./counter\";", // 4
  "const emit = defineEmits<{ (event: \"done\"): void }>();", // 5
  "const count = ref(0);", // 6
  "const { bump } = useCounter();", // 7
  "function onClick(): void {", // 8
  "  count.value = bump(count.value);", // 9
  "}", // 10
  "type ChildInstance = InstanceType<typeof Child>;", // 11
  "const instance: ChildInstance | undefined = undefined;", // 12
  "void instance;", // 13
  "</script>", // 14
  "", // 15
  "<template>", // 16
  "  <button @click=\"onClick()\">{{ count }}</button>", // 17
  "  <Child :label=\"String(count)\">", // 18
  "  </Child>", // 19
  "  <button @click=\"emit('done')\">done</button>", // 20
  "</template>", // 21
  "",
].join("\n");

const routes = [
  "import Hello from \"./Hello.vue\";", // 1
  "import type { Component } from \"vue\";", // 2
  "", // 3
  "const childRoutes = [", // 4
  "  { path: \"list\", name: \"List\", component: Hello, meta: { workspacePermissions: [\"read\"] } },", // 5
  "];", // 6
  "", // 7
  "export const makeRoot = (component: Component, children = childRoutes) => ({", // 8
  "  path: \"/admin\",", // 9
  "  component,", // 10
  "  children: [...children, { path: \"edit\", name: \"Edit\", component: () => import(\"./Child.vue\") }],", // 11
  "});", // 12
  "", // 13
  "export const routes = [makeRoot(Hello)];", // 14
  "",
].join("\n");

describe("ci-agent-code-index extractor, Vue SFCs (§18.5)", () => {
  let dir: string;
  let built: Awaited<ReturnType<typeof build>>;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "code-index-vue-"));
    await writeTree(
      path.join(dir, "repo"),
      {
        "tsconfig.json": tsconfig,
        "src/Child.vue": child,
        "src/Hello.vue": hello,
        "src/counter.ts": "export function useCounter() {\n  const bump = (by: number) => by + 1;\n  return { bump };\n}\n",
        "src/routes.ts": routes,
      },
      ["vue", "vue-tsc"],
    );
    built = await build(path.join(dir, "repo"), path.join(dir, "index.json.gz"));
  }, 120_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("loads Volar through the repo's vue-tsc", () => {
    expect(built.summary.vue?.version).toBe("2.1.10");
    expect(built.index.symbol("src/Hello.vue#default")).toMatchObject({ kind: "component", line: 1 });
    expect(built.index.symbol("src/Hello.vue#onClick")).toMatchObject({ kind: "function", line: 8 });
  });

  it("maps template calls and component tags back to SFC lines, without the closing tag or type-only uses", () => {
    const fromComponent = built.index.outgoing("src/Hello.vue#default").map((edge) => `${edge.kind}:${edge.line}:${edge.to}`);
    expect(fromComponent).toEqual(expect.arrayContaining([
      "call:17:src/Hello.vue#onClick",
      "render:18:src/Child.vue#default",
      "call:7:src/counter.ts#useCounter",
      "type:11:src/Child.vue#default",
    ]));
    expect(fromComponent.filter((edge) => edge.startsWith("render:"))).toEqual(["render:18:src/Child.vue#default"]);
    // The template reads <script setup>'s top-level values (`emit` here), never the component itself.
    expect(built.index.edgesAt("src/Hello.vue", 20).map((edge) => `${edge.kind}:${edge.from}->${edge.to}`)).toEqual(["call:src/Hello.vue#default->src/Hello.vue#emit"]);
    // …and a top-level value owns its initializer: count → ref(), bump from useCounter's result.
    expect(built.index.outgoing("src/Hello.vue#emit").map((edge) => edge.to)).toEqual([]);
    expect(built.index.outgoing("src/Hello.vue#default", ["call"]).some((edge) => edge.to === "src/counter.ts#useCounter")).toBe(true);
    expect(built.index.outgoing("src/Hello.vue#onClick", ["call"]).map((edge) => edge.to)).toEqual(["src/counter.ts#useCounter.bump"]);
  });

  it("records route fragments a route tree can be put together from", () => {
    const fragments = built.data.files["src/routes.ts"]!.routes as Array<Record<string, unknown>>;
    const records = fragments.filter((fragment) => fragment.type === "record");
    expect(records.map((record) => [record.path, record.name ?? "", record.component])).toEqual([
      ["list", "List", "src/Hello.vue#default"],
      ["/admin", "", "component"],
      ["edit", "Edit", "src/Child.vue#default"],
    ]);
    expect(records[0]).toMatchObject({ permissions: { workspacePermissions: "[\"read\"]" } });
    expect(records[1]).toMatchObject({ componentParam: 0 });
  });
});

describe("ci-agent-code-index extractor, external references (project profile §2.5.3, v9)", () => {
  let dir: string;
  let built: Awaited<ReturnType<typeof build>>;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "code-index-ext-"));
    const repo = path.join(dir, "repo");
    await writeTree(
      repo,
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true, baseUrl: ".", paths: { "@/*": ["src/*"] } },
          include: ["src"],
        }),
        "src/local.ts": "export const local = 1;\n",
        // Namespace forms, two uses on one line.
        "src/more.ts": [
          "import type * as api from \"@acme/client\";",
          "import * as icons from \"@acme/icons\";",
          "import { format } from \"@acme/fmt\";",
          "",
          "export type Request = api.GetRequest;",
          "const { IconUser } = icons;",
          "export const both = [format(1), format(2), icons[\"IconCart\"], IconUser];",
          "",
        ].join("\n"),
        // Shorthand properties, rest elements, a value's own methods, same-named types of two packages.
        "src/extra.ts": [
          "import { format } from \"@acme/fmt\";",
          "import * as icons from \"@acme/icons\";",
          "import { CountryCodes } from \"@acme/geo\";",
          "export const helpers = { format };",
          "const { IconUser, ...remaining } = icons;",
          "export const codes = CountryCodes.map(String);",
          "export const used = [IconUser, remaining];",
          "",
        ].join("\n"),
        // Volar maps it where the extractor has Volar; read syntactically otherwise.
        "src/Card.vue": [
          "<template>",
          "  <div><Button size=\"sm\" :label=\"Users.Label\" /><ui-icon /></div>",
          "</template>",
          "<script setup lang=\"ts\">",
          "import Button from \"@acme/ui/button\";",
          "import UiIcon from \"@acme/icons/ui-icon\";",
          "import { Users } from \"@acme-proto/account/v1/user.pb\";",
          "const load = () => Users.ListUsers({});",
          "</script>",
          "",
        ].join("\n"),
        "src/users.ts": [
          "import { Users, type ListUsersRequest } from \"@acme-proto/account/v1/user.pb\";",
          "import Button from \"@acme/ui\";",
          "import * as icons from \"@acme/icons\";",
          "import { local } from \"@/local\";",
          "",
          "export async function load(id: string) {",
          "  const req: ListUsersRequest = { id, pageSize: 20 };",
          "  const res = await Users.ListUsers(req);",
          "  return [res, Button, icons.IconUser, local, req.pageSize];",
          "}",
          "",
        ].join("\n"),
        // An installed package: types resolve, so its fields count too.
        "node_modules/@acme-proto/account/package.json": JSON.stringify({ name: "@acme-proto/account", version: "0.1.0" }),
        "node_modules/@acme-proto/account/v1/user.pb.ts": [
          "export type ListUsersRequest = { id?: string; pageSize?: number };",
          "export type ListUsersResponse = { total?: number };",
          "export class Users {",
          "  static ListUsers(req: ListUsersRequest): Promise<ListUsersResponse> { return Promise.resolve({}); }",
          "}",
          "",
        ].join("\n"),
      },
      ["typescript"],
    );
    built = await build(repo, path.join(dir, "index.json.gz"));
  }, 120_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("records uses of package imports, installed or not, and leaves repo aliases out", () => {
    expect(built.data.version).toBe(9);
    const refs = (built.data.files["src/users.ts"] as { externalRefs?: Array<{ spec: string; name: string; line: number }> }).externalRefs ?? [];
    const named = refs.map((ref) => `${ref.spec}|${ref.name}|${ref.line}`);
    expect(named).toEqual(expect.arrayContaining([
      "@acme-proto/account/v1/user.pb|ListUsersRequest|7",
      "@acme-proto/account/v1/user.pb|Users.ListUsers|8",
      "@acme/ui|default|9",
      "@acme/icons|IconUser|9",
      // Field level, from the installed package's types.
      "@acme-proto/account/v1/user.pb|ListUsersRequest.pageSize|7",
      "@acme-proto/account/v1/user.pb|ListUsersRequest.pageSize|9",
    ]));
    expect(refs.some((ref) => ref.spec.startsWith("@/"))).toBe(false);
    // One call is one reference, found from the import and from the declaration alike.
    expect(named.filter((ref) => ref === "@acme-proto/account/v1/user.pb|Users.ListUsers|8")).toHaveLength(1);
  });

  it("follows shorthand properties, skips rest elements, and keeps a value's own methods on the export", () => {
    const refs = (built.data.files["src/extra.ts"] as { externalRefs?: Array<{ spec: string; name: string; line: number }> }).externalRefs ?? [];
    const named = refs.map((ref) => `${ref.spec}|${ref.name}|${ref.line}`);
    expect(named).toEqual(expect.arrayContaining(["@acme/fmt|format|4", "@acme/icons|IconUser|5", "@acme/geo|CountryCodes|6"]));
    expect(named.some((ref) => ref.includes("|remaining|") || ref.includes("CountryCodes.map"))).toBe(false);
  });

  it("counts namespace qualified names, string-keyed access, destructuring, and every use on a line", () => {
    const refs = (built.data.files["src/more.ts"] as { externalRefs?: Array<{ spec: string; name: string; line: number }> }).externalRefs ?? [];
    const named = refs.map((ref) => `${ref.spec}|${ref.name}|${ref.line}`);
    expect(named).toEqual(expect.arrayContaining([
      "@acme/client|GetRequest|5",
      "@acme/icons|IconUser|6",
      "@acme/icons|IconCart|7",
    ]));
    expect(named.filter((ref) => ref === "@acme/fmt|format|7")).toHaveLength(2);
  });

  it("records a .vue file's script uses, whether Volar maps it or not", () => {
    // Where Volar is available (CI links it for the extractor) the SFC goes through the Program;
    // otherwise it is read syntactically. Either way its script's package uses are recorded.
    const entry = built.data.files["src/Card.vue"] as { note?: string; externalRefs?: Array<{ spec: string; name: string; line: number }> };
    const named = (entry.externalRefs ?? []).map((ref) => `${ref.spec}|${ref.name}|${ref.line}`);
    expect(named).toContain("@acme-proto/account/v1/user.pb|Users.ListUsers|8");
  });

  it("reads a .vue file syntactically: script uses, component tags and bound expressions", () => {
    const text = [
      "<template>",
      "  <div><Button size=\"sm\" :label=\"Users.Label\" /><ui-icon /></div>",
      "</template>",
      "<script setup lang=\"ts\">",
      "import Button from \"@acme/ui/button\";",
      "import UiIcon from \"@acme/icons/ui-icon\";",
      "import { Users } from \"@acme-proto/account/v1/user.pb\";",
      "const load = () => Users.ListUsers({});",
      "</script>",
      "",
    ].join("\n");
    const refs = vueSyntacticRefs(ts, text, (spec: string) => spec.startsWith("@acme"));
    const named = refs.map((ref: { spec: string; name: string; line: number }) => `${ref.spec}|${ref.name}|${ref.line}`);
    expect(named).toEqual(expect.arrayContaining([
      "@acme/ui/button|default|2",
      "@acme/icons/ui-icon|default|2",
      "@acme-proto/account/v1/user.pb|Users.Label|2",
      "@acme-proto/account/v1/user.pb|Users.ListUsers|8",
    ]));
  });

  it("reads namespaces, commented-out tags and single-quoted bindings in the syntactic fallback", () => {
    const text = [
      "<template>",
      "  <!-- <Button /> -->",
      "  <Icons.User />",
      "  <div :title='format(value)'>{{ api.Users.ListUsers }}</div><button />",
      "</template>",
      "<script setup>",
      "import * as Icons from \"@acme/icons\";",
      "import Button from \"@acme/ui/button\";",
      "import { format } from \"@acme/fmt\";",
      "import * as api from \"@acme-proto/account/v1/user.pb\";",
      "const go = () => api.Users.ListUsers({});",
      "</script>",
      "",
    ].join("\n");
    const refs = vueSyntacticRefs(ts, text, (spec: string) => spec.startsWith("@acme"));
    const named = refs.map((ref: { spec: string; name: string; line: number }) => `${ref.spec}|${ref.name}|${ref.line}`);
    expect(named).toEqual(expect.arrayContaining([
      "@acme/icons|User|3",
      "@acme/fmt|format|4",
      "@acme-proto/account/v1/user.pb|Users.ListUsers|4",
      "@acme-proto/account/v1/user.pb|Users.ListUsers|11",
    ]));
    expect(named.some((ref: string) => ref.startsWith("@acme/ui/button|"))).toBe(false);
  });
});
