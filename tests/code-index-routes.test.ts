import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM script shipped into the runner image (docker/), no type declarations
import { buildCodeIndex } from "../docker/ci-agent-code-index.mjs";
import { CodeIndex, type CodeIndexData } from "../apps/server/src/services/code-index/code-index.ts";
import { routeTableOf } from "../apps/server/src/modules/review-view/code-index-routes.ts";
import type { DiffSnapshot, NormalizedReviewView, ReviewViewRouteTable } from "../packages/shared/src/index.ts";

/** §18.5 ④ route table, from a real index of a small checkout (Vue Router + a Fastify stand-in). */
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HEAD = "a".repeat(40);

const files: Record<string, string> = {
  "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true }, include: ["src"] }),
  "src/fastify.d.ts": [
    "export interface FastifyInstance {",
    "  get(path: string, handler: (request: unknown) => unknown): void;",
    "  route(options: { method: string; url: string; handler: (request: unknown) => unknown }): void;",
    "  addHook(name: string, hook: (request: unknown) => unknown): void;",
    "}",
    "",
  ].join("\n"),
  "src/guard.ts": [
    "type Route = { meta?: Record<string, unknown> };", // 1
    "export function routePermissions(route: Route, key: string): unknown {", // 2
    "  return route.meta?.[key];", // 3
    "}", // 4
    "export function canEnter(route: Route): boolean {", // 5
    "  return Boolean(routePermissions(route, 'workspacePermissions'));", // 6
    "}", // 7
    "export function guardFeature(): () => boolean {", // 8
    "  return () => true;", // 9
    "}", // 10
    "",
  ].join("\n"),
  "src/Shell.ts": "export const Shell = { name: 'Shell' };\nexport const Page = { name: 'Page' };\n",
  "src/routes.ts": [
    "import { Page, Shell } from './Shell';", // 1
    "import { guardFeature } from './guard';", // 2
    "", // 3
    "const children = [", // 4
    "  {", // 5
    "    path: 'list',", // 6
    "    name: 'List',", // 7
    "    component: Page,", // 8
    "    meta: { workspacePermissions: ['READ'] },", // 9
    "  },", // 10
    "  { path: 'play', name: 'Play', component: Page, beforeEnter: guardFeature() },", // 11
    "];", // 12
    "", // 13
    "export const routes = [", // 14
    "  { path: '/ws/:wsId', component: Shell, meta: { workspacePermissions: ['ENTER'] }, children },", // 15
    "  { path: '/:pathMatch(.*)*', redirect: '/' },", // 16
    "];", // 17
    "",
  ].join("\n"),
  "src/app.ts": [
    "import type { FastifyInstance } from './fastify';", // 1
    "", // 2
    "function requireUser(request: unknown): boolean {", // 3
    "  return Boolean(request);", // 4
    "}", // 5
    "function taskFor(request: unknown) {", // 6
    "  return requireUser(request) ? {} : undefined;", // 7
    "}", // 8
    "function registerTasks(app: FastifyInstance): void {", // 9
    "  app.get('/api/tasks/:id', async (request) => taskFor(request));", // 10
    "  app.get('/healthz', async () => ({ ok: true }));", // 11
    "}", // 12
    "export function buildApp(app: FastifyInstance): void {", // 13
    "  app.addHook('preValidation', async (request) => request);", // 14
    "  registerTasks(app);", // 15
    "  app.get('/api/named', namedHandler);", // 16
    "  app.route({ method: 'POST', url: '/api/object', handler: async (request) => taskFor(request) });", // 17
    "}", // 18
    "async function namedHandler(request: unknown) {", // 19
    "  return requireUser(request);", // 20
    "}", // 21
    "",
  ].join("\n"),
};

/** The diff touches the `list` record's meta (routes.ts:9) and the guard (guard.ts:6). */
const diff = {
  baseSha: "b".repeat(40),
  startSha: "b".repeat(40),
  headSha: HEAD,
  truncated: false,
  files: [
    { fileId: "f1", oldPath: "src/routes.ts", newPath: "src/routes.ts", change: "modified", binary: false, generated: false, additions: 1, deletions: 0,
      hunks: [{ hunkId: "f1.h1", header: "", oldStart: 9, oldLines: 0, newStart: 9, newLines: 1, lines: [{ kind: "add", text: "", newLine: 9 }] }] },
    { fileId: "f2", oldPath: "src/guard.ts", newPath: "src/guard.ts", change: "modified", binary: false, generated: false, additions: 1, deletions: 0,
      hunks: [{ hunkId: "f2.h1", header: "", oldStart: 6, oldLines: 0, newStart: 6, newLines: 1, lines: [{ kind: "add", text: "", newLine: 6 }] }] },
  ],
} as unknown as DiffSnapshot;
const content = { units: [{ unitId: "g1.u1", title: "列表页要求读权限", hunkIds: ["f1.h1"] }, { unitId: "g1.u2", title: "守卫按父子路由检查权限", hunkIds: ["f2.h1"] }] } as unknown as NormalizedReviewView;

describe("route and permission table from the code index (§18.5 ④)", () => {
  let dir: string;
  let table: ReviewViewRouteTable;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "code-index-routes-"));
    const repo = path.join(dir, "repo");
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await writeFile(path.join(repo, file), text);
    }
    await mkdir(path.join(repo, "node_modules"), { recursive: true });
    await symlink(await realpath(path.join(repoRoot, "node_modules", "typescript")), path.join(repo, "node_modules", "typescript"));
    buildCodeIndex({ dir: repo, out: path.join(dir, "index.json.gz"), fallbackTypescript: repoRoot });
    const data = JSON.parse(gunzipSync(await readFile(path.join(dir, "index.json.gz"))).toString("utf8")) as CodeIndexData;
    table = routeTableOf(new CodeIndex(data, HEAD), diff, content);
  }, 120_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("puts the route tree together with full paths, inherited permissions and guards", () => {
    expect(table.status).toBe("ready");
    expect(table.vue.map((route) => [route.fullPath, route.name ?? "", route.redirect ?? ""])).toEqual([
      ["/ws/:wsId", "", ""],
      ["/ws/:wsId/list", "List", ""],
      ["/ws/:wsId/play", "Play", ""],
      ["/:pathMatch(.*)*", "", "'/'"],
    ]);
    const list = table.vue[1]!;
    expect(list.permissions).toEqual([
      { key: "workspacePermissions", value: "['ENTER']", at: { path: "src/routes.ts", line: 15 }, inherited: true },
      { key: "workspacePermissions", value: "['READ']", at: { path: "src/routes.ts", line: 5 }, inherited: false },
    ]);
    expect(list.definedAt).toEqual({ path: "src/routes.ts", line: 5 });
    expect(table.vue[2]!.beforeEnter).toEqual([{ name: "guardFeature", at: { path: "src/guard.ts", line: 8 }, inherited: false }]);
  });

  it("marks the routes and readers this MR touched, with their unit", () => {
    expect(table.vue.filter((route) => route.change).map((route) => [route.fullPath, route.change])).toEqual([
      ["/ws/:wsId/list", { kind: "modified", hunkId: "f1.h1", unitId: "g1.u1", unitTitle: "列表页要求读权限" }],
    ]);
    expect(table.permissionKeys).toEqual([
      {
        key: "workspacePermissions",
        routes: 2,
        changedRoutes: 1,
        readers: [{
          symbol: "canEnter",
          at: { path: "src/guard.ts", line: 6 },
          usedBy: [],
          change: { kind: "modified", hunkId: "f2.h1", unitId: "g1.u2", unitTitle: "守卫按父子路由检查权限" },
        }],
      },
    ]);
  });

  it("lists Fastify routes with the global hook and the inferred guard behind a wrapper", () => {
    expect(table.http.map((route) => `${route.method} ${route.path}`)).toEqual(["GET /api/tasks/:id", "GET /healthz", "GET /api/named", "POST /api/object"]);
    for (const route of table.http) expect(route.hooks).toEqual([{ hook: "preValidation", scope: "global", at: { path: "src/app.ts", line: 14 } }]);
    expect(table.http[0]!.guards).toEqual([{ name: "taskFor", at: { path: "src/app.ts", line: 6 }, via: "requireUser", reason: "name" }]);
    expect(table.http[1]!.guards).toEqual([]);
    // A named handler and the handler of route({ … }) are followed too (!236 review).
    expect(table.http[2]!.guards).toEqual([{ name: "requireUser", at: { path: "src/app.ts", line: 3 }, reason: "name" }]);
    expect(table.http[3]!.guards).toEqual([{ name: "taskFor", at: { path: "src/app.ts", line: 6 }, via: "requireUser", reason: "name" }]);
  });
});

describe("route table edge cases from review (!236)", () => {
  let dir: string;
  let table: ReviewViewRouteTable;
  const extra: Record<string, string> = {
    "tsconfig.json": files["tsconfig.json"]!,
    "src/fastify.d.ts": files["src/fastify.d.ts"]!,
    "src/express.d.ts": "export interface Express {\n  use(...handlers: unknown[]): void;\n  get(path: string, ...handlers: unknown[]): void;\n}\n",
    "src/servers.ts": [
      "import type { FastifyInstance } from './fastify';", // 1
      "import type { Express } from './express';", // 2
      "function requireUser(request: unknown): boolean {", // 3
      "  return Boolean(request);", // 4
      "}", // 5
      "function requireAdmin(request: unknown): boolean {", // 6
      "  return Boolean(request);", // 7
      "}", // 8
      "export function buildApps(privateApp: FastifyInstance, publicApp: FastifyInstance): void {", // 9
      "  privateApp.addHook('preValidation', async (request) => request);", // 10
      "  privateApp.get('/private', async () => 1);", // 11
      "  publicApp.get('/public', async () => 2);", // 12
      "}", // 13
      "export function buildExpress(app: Express): void {", // 14
      "  app.use(requireUser);", // 15
      "  app.get('/admin', requireAdmin, (request: unknown) => request);", // 16
      "}", // 17
      "export function buildOrdered(app: Express): void {", // 18
      "  app.get('/open', (request: unknown) => request);", // 19
      "  app.use('/admin', requireUser);", // 20
      "  app.get('/admin/settings', (request: unknown) => request);", // 21
      "  app.get('/administrator', (request: unknown) => request);", // 22
      "}", // 23
      "",
    ].join("\n"),
    "src/routes.ts": "const Page = {};\nexport const routes = [\n  {\n    path: '/settings',\n    component: Page,\n  },\n];\n",
  };
  /** routes.ts only lost a line (`beforeEnter: requireAdmin,` after line 5): nothing added. */
  const deletionOnly = {
    baseSha: "b".repeat(40), startSha: "b".repeat(40), headSha: HEAD, truncated: false,
    files: [{ fileId: "f1", oldPath: "src/routes.ts", newPath: "src/routes.ts", change: "modified", binary: false, generated: false, additions: 0, deletions: 1,
      hunks: [{ hunkId: "f1.h1", header: "", oldStart: 4, oldLines: 3, newStart: 4, newLines: 2, lines: [
        { kind: "context", text: "", oldLine: 4, newLine: 4 }, { kind: "context", text: "", oldLine: 5, newLine: 5 }, { kind: "del", text: "", oldLine: 6 },
      ] }] }],
  } as unknown as DiffSnapshot;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "code-index-routes-edge-"));
    const repo = path.join(dir, "repo");
    for (const [file, text] of Object.entries(extra)) {
      await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await writeFile(path.join(repo, file), text);
    }
    await mkdir(path.join(repo, "node_modules"), { recursive: true });
    await symlink(await realpath(path.join(repoRoot, "node_modules", "typescript")), path.join(repo, "node_modules", "typescript"));
    buildCodeIndex({ dir: repo, out: path.join(dir, "index.json.gz"), fallbackTypescript: repoRoot });
    const data = JSON.parse(gunzipSync(await readFile(path.join(dir, "index.json.gz"))).toString("utf8")) as CodeIndexData;
    table = routeTableOf(new CodeIndex(data, HEAD), deletionOnly, undefined);
  }, 120_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("marks a route that only lost lines as changed", () => {
    expect(table.vue.map((route) => [route.fullPath, route.change?.kind])).toEqual([["/settings", "modified"]]);
  });

  it("keeps a hook on its own Fastify instance when one function sets up two", () => {
    const byPath = new Map(table.http.map((route) => [route.path, route]));
    expect(byPath.get("/private")!.hooks.map((hook) => hook.hook)).toEqual(["preValidation"]);
    expect(byPath.get("/public")!.hooks).toEqual([]);
  });

  it("applies app.use in registration order and by whole path segments", () => {
    const byPath = new Map(table.http.map((route) => [route.path, route]));
    expect(byPath.get("/open")!.hooks).toEqual([]);
    expect(byPath.get("/admin/settings")!.hooks.map((hook) => hook.name)).toEqual(["requireUser"]);
    expect(byPath.get("/administrator")!.hooks).toEqual([]);
  });

  it("lists Express middlewares, app.use's and the route's own", () => {
    expect(table.http.find((route) => route.path === "/admin")!.hooks).toEqual([
      { hook: "middleware", scope: "global", name: "requireUser", at: { path: "src/servers.ts", line: 3 } },
      { hook: "middleware", scope: "route", name: "requireAdmin", at: { path: "src/servers.ts", line: 6 } },
    ]);
  });
});
