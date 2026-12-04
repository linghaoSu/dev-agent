/**
 * §18.5 ④: the route and permission coverage table of a view's head, put
 * together from the code index's route fragments.
 *
 * - Vue Router: records spread over files, arrays and factory functions are
 *   joined into trees (a factory's parameters bound to the arguments at each
 *   call); each route carries the meta permission keys and `beforeEnter`
 *   guards of its whole parent chain.
 * - Permission keys: where routes declare a key, which functions read it, and
 *   what reaches those readers (≤ 3 calls back).
 * - Fastify / Express: routes, the hooks reaching them (a hook added in a
 *   function that is, on the call graph, an ancestor of the one registering
 *   the route), and the handler's calls that look like authorization checks
 *   (inferred: a guard-like name, or a function answering 401 / 403 itself).
 *
 * Changes: a route whose record (or handler) has an added line of the view's
 * diff is marked with the hunk and the unit it is read in.
 */
import {
  hunkLines,
  type DiffSnapshot,
  type NormalizedReviewView,
  type ReviewViewCodeRef,
  type ReviewViewHttpRoute,
  type ReviewViewPermissionKey,
  type ReviewViewRouteChange,
  type ReviewViewRouteTable,
  type ReviewViewVueRoute,
} from "@ci-agent/shared";
import type { CodeIndex } from "../../services/code-index/code-index.ts";

type Ref =
  | { record: string }
  | { decl: string; args?: Ref[][] }
  | { param: number; fallback?: Ref[] };

interface FnTarget {
  ref?: string;
  text?: string;
  line?: number;
  inline?: boolean;
  factory?: boolean;
}

interface RecordFragment {
  type: "record";
  key: string;
  path: string;
  line: number;
  end?: number;
  name?: string;
  component?: string;
  componentParam?: number;
  permissions?: Record<string, string>;
  beforeEnter?: Array<FnTarget | null>;
  redirect?: string;
  children?: Ref[];
}

interface DeclFragment {
  type: "decl";
  key: string;
  refs: Ref[];
}

interface MetaRead {
  key: string;
  line: number;
  from: string;
}

interface HttpFragment {
  type: "route" | "hook" | "use" | "register";
  framework: "fastify" | "express";
  /** The instance the call is made on (`file:line` of its declaration). */
  receiver?: string;
  method?: string;
  path?: string;
  hook?: string;
  line: number;
  handlerId?: string;
  handler?: FnTarget;
  hooks?: Array<FnTarget & { hook: string }>;
  middlewares?: Array<FnTarget | null>;
  from: string;
}

type Bindings = Array<{ refs: Ref[]; bindings: Bindings | undefined }> | undefined;

/** Paths of tests and their fixtures: their Fastify instances and hooks are not the app's. */
const TEST_PATH = /(^|\/)(tests?|__tests__|e2e)\/|\.(test|spec|e2e)\.[cm]?[jt]sx?$/;
const GUARD_NAME = /^(?:authorized?|(?:require|assert|ensure|authorize|check|can|has|verify)[A-Z]\w*)$/;
const GUARD_WORD = /auth|perm|owner|admin|level|role|user|manager|access|login|scope|member|group|project/i;
const MAX_READER_CALLERS = 8;

export function routeTableOf(index: CodeIndex, diff: DiffSnapshot, content?: NormalizedReviewView): ReviewViewRouteTable {
  const changes = changeFinder(diff, content);
  const vue = vueRoutes(index, changes);
  return {
    status: "ready",
    headSha: index.headSha,
    vue,
    permissionKeys: permissionKeys(index, vue, changes),
    http: httpRoutes(index, changes),
  };
}

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------

type ChangeFinder = (path: string, from: number, to: number, startLine?: number) => ReviewViewRouteChange | undefined;

function changeFinder(diff: DiffSnapshot, content?: NormalizedReviewView): ChangeFinder {
  const added = new Map<string, Map<number, string>>();
  for (const file of diff.files) {
    if (!file.newPath) continue;
    const lines = new Map<number, string>();
    for (const hunk of file.hunks) {
      // A deleted line counts at the head line it sat next to (the line before it, else the hunk's start):
      // a route that only lost its `beforeEnter` or meta permission is changed too (!236 review).
      let last = Math.max(1, hunk.newStart);
      for (const line of hunkLines(hunk)) {
        if (line.newLine !== undefined) last = line.newLine;
        if (line.kind === "add" && line.newLine !== undefined) lines.set(line.newLine, hunk.hunkId);
        else if (line.kind === "del" && !lines.has(last)) lines.set(last, hunk.hunkId);
      }
    }
    if (lines.size) added.set(file.newPath, lines);
  }
  const unitOf = new Map<string, { unitId: string; title: string }>();
  for (const unit of content?.units ?? []) for (const hunkId of unit.hunkIds) unitOf.set(hunkId, { unitId: unit.unitId, title: unit.title });
  return (path, from, to, startLine) => {
    const lines = added.get(path);
    if (!lines) return undefined;
    for (let line = from; line <= to; line++) {
      const hunkId = lines.get(line);
      if (!hunkId) continue;
      const unit = unitOf.get(hunkId);
      return {
        kind: startLine !== undefined && lines.has(startLine) ? "added" : "modified",
        hunkId,
        ...(unit ? { unitId: unit.unitId, unitTitle: unit.title } : {}),
      };
    }
    return undefined;
  };
}

// ---------------------------------------------------------------------------
// Vue Router
// ---------------------------------------------------------------------------

function fileOfKey(key: string): string {
  return key.split("@")[0]!.split("#")[0]!;
}

function componentOf(value: string | undefined): ReviewViewVueRoute["component"] {
  if (!value) return undefined;
  const hash = value.indexOf("#");
  if (hash > 0 && value.endsWith("#default")) {
    const path = value.slice(0, hash);
    return { path, name: path.split("/").pop()!.replace(/\.vue$/, "") };
  }
  return { text: value };
}

function symbolRef(index: CodeIndex, id: string | undefined): ReviewViewCodeRef | undefined {
  const symbol = id ? index.symbol(id) : undefined;
  return symbol ? { path: symbol.path, line: symbol.nameLine ?? symbol.line } : undefined;
}

/** How a symbol reads in the table: its name, a component or a module's top level by its file. */
function shortSymbol(id: string): string {
  const name = id.slice(id.indexOf("#") + 1);
  if (name === "default" || name === "<module>") return id.slice(0, id.indexOf("#")).split("/").pop()!.replace(/\.[^.]+$/, "");
  return name;
}

function vueRoutes(index: CodeIndex, changes: ChangeFinder): ReviewViewVueRoute[] {
  const records = new Map<string, RecordFragment>();
  const decls = new Map<string, DeclFragment>();
  for (const entry of Object.values(index.data.files)) {
    if (!entry || entry.note) continue;
    for (const fragment of (entry.routes ?? []) as Array<RecordFragment | DeclFragment | { type: string }>) {
      if (fragment.type === "record") records.set((fragment as RecordFragment).key, fragment as RecordFragment);
      if (fragment.type === "decl") decls.set((fragment as DeclFragment).key, fragment as DeclFragment);
    }
  }
  const expand = (refs: Ref[] | undefined, bindings: Bindings, depth = 0): Array<{ key: string; bindings: Bindings }> => {
    const out: Array<{ key: string; bindings: Bindings }> = [];
    if (depth > 8) return out;
    for (const ref of refs ?? []) {
      if ("record" in ref) {
        if (records.has(ref.record)) out.push({ key: ref.record, bindings });
      } else if ("param" in ref) {
        const bound = bindings?.[ref.param];
        out.push(...(bound ? expand(bound.refs, bound.bindings, depth + 1) : expand(ref.fallback, bindings, depth + 1)));
      } else if (decls.has(ref.decl)) {
        const args: Bindings = ref.args ? ref.args.map((refs) => ({ refs, bindings })) : undefined;
        out.push(...expand(decls.get(ref.decl)!.refs, args ?? bindings, depth + 1));
      }
    }
    return out;
  };
  const nested = new Set<string>();
  const markChildren = (key: string, bindings: Bindings, chain: string[] = []) => {
    const record = records.get(key);
    if (!record || chain.includes(key)) return;
    for (const child of expand(record.children, bindings)) {
      nested.add(child.key);
      markChildren(child.key, child.bindings, [...chain, key]);
    }
  };
  const contexts = new Map<string, Bindings[]>();
  for (const decl of decls.values()) {
    for (const hit of expand(decl.refs, undefined)) {
      contexts.set(hit.key, [...(contexts.get(hit.key) ?? []), hit.bindings]);
      markChildren(hit.key, hit.bindings);
    }
  }
  for (const key of records.keys()) markChildren(key, undefined);

  const rows: ReviewViewVueRoute[] = [];
  const emitted = new Set<string>();
  const walk = (
    key: string,
    bindings: Bindings,
    prefix: string,
    permissions: ReviewViewVueRoute["permissions"],
    guards: ReviewViewVueRoute["beforeEnter"],
    chain: string[],
  ) => {
    const record = records.get(key);
    if (!record || chain.includes(key)) return;
    const fullPath = record.path.startsWith("/")
      ? record.path
      : record.path === ""
        ? prefix || "/"
        : `${prefix.replace(/\/$/, "")}/${record.path}`.replace(/\/+/g, "/");
    const file = fileOfKey(key);
    const at = { path: file, line: record.line };
    const own = Object.entries(record.permissions ?? {}).map(([permission, value]) => ({ key: permission, value, at, inherited: false }));
    const ownGuards = (record.beforeEnter ?? []).flatMap((guard) => {
      if (!guard) return [];
      const ref = symbolRef(index, guard.ref);
      const name = guard.ref ? shortSymbol(guard.ref) : (guard.text ?? "").slice(0, 80);
      return [{ name, ...(ref ? { at: ref } : guard.line ? { at: { path: file, line: guard.line } } : {}), inherited: false }];
    });
    let component = record.component;
    if (record.componentParam !== undefined) {
      const bound = bindings?.[record.componentParam]?.refs.find((ref): ref is { decl: string } => "decl" in ref);
      if (bound) component = bound.decl.replace(/@decl@\d+$/, "");
    }
    const id = `${key}|${fullPath}|${component ?? ""}`;
    if (!emitted.has(id)) {
      emitted.add(id);
      const change = changes(file, record.line, record.end ?? record.line, record.line);
      const resolved = componentOf(component);
      rows.push({
        id,
        fullPath: fullPath || "/",
        ...(record.name ? { name: record.name } : {}),
        ...(resolved ? { component: resolved } : {}),
        definedAt: at,
        permissions: [...permissions.map((item) => ({ ...item, inherited: true })), ...own],
        beforeEnter: [...guards.map((item) => ({ ...item, inherited: true })), ...ownGuards],
        ...(record.redirect ? { redirect: record.redirect } : {}),
        ...(change ? { change } : {}),
      });
    }
    for (const child of expand(record.children, bindings)) {
      walk(child.key, child.bindings, fullPath, [...permissions, ...own], [...guards, ...ownGuards], [...chain, key]);
    }
  };
  for (const key of records.keys()) {
    if (nested.has(key)) continue;
    const bound = (contexts.get(key) ?? []).filter((bindings) => bindings !== undefined);
    for (const bindings of bound.length ? bound : [undefined]) walk(key, bindings, "", [], [], []);
  }
  return rows;
}

function permissionKeys(index: CodeIndex, vue: ReviewViewVueRoute[], changes: ChangeFinder): ReviewViewPermissionKey[] {
  const keys = new Map<string, { routes: number; changedRoutes: number }>();
  for (const route of vue) {
    for (const permission of route.permissions) {
      if (permission.inherited) continue;
      const entry = keys.get(permission.key) ?? { routes: 0, changedRoutes: 0 };
      entry.routes += 1;
      if (route.change) entry.changedRoutes += 1;
      keys.set(permission.key, entry);
    }
  }
  const readers = new Map<string, ReviewViewPermissionKey["readers"]>();
  for (const [file, entry] of Object.entries(index.data.files)) {
    if (!entry || entry.note || TEST_PATH.test(file)) continue;
    for (const read of (entry.metaReads ?? []) as MetaRead[]) {
      if (!keys.has(read.key)) continue;
      const list = readers.get(read.key) ?? [];
      if (list.some((reader) => reader.symbol === read.from && reader.at.line === read.line)) continue;
      const symbol = index.symbol(read.from);
      const usedBy = [...index.callersOf(read.from, { depth: 3 }).entries()]
        .filter(([id]) => !TEST_PATH.test(id.split("#")[0]!))
        .sort((left, right) => left[1] - right[1])
        .slice(0, MAX_READER_CALLERS)
        .flatMap(([id, distance]) => {
          const at = symbolRef(index, id);
          return at ? [{ symbol: shortSymbol(id), at, distance }] : [];
        });
      const change = symbol ? changes(file, symbol.line, symbol.end) : changes(file, read.line, read.line);
      list.push({ symbol: shortSymbol(read.from), at: { path: file, line: read.line }, usedBy, ...(change ? { change } : {}) });
      readers.set(read.key, list);
    }
  }
  return [...keys.entries()]
    .sort((left, right) => right[1].routes - left[1].routes || left[0].localeCompare(right[0]))
    .map(([key, counts]) => ({ key, ...counts, readers: readers.get(key) ?? [] }));
}

// ---------------------------------------------------------------------------
// Fastify / Express
// ---------------------------------------------------------------------------

function httpRoutes(index: CodeIndex, changes: ChangeFinder): ReviewViewHttpRoute[] {
  const routes: Array<HttpFragment & { file: string }> = [];
  const hooks: Array<HttpFragment & { file: string }> = [];
  for (const [file, entry] of Object.entries(index.data.files)) {
    if (!entry || entry.note || TEST_PATH.test(file)) continue;
    for (const fragment of (entry.http ?? []) as HttpFragment[]) {
      if (fragment.type === "route") routes.push({ ...fragment, file });
      else if (fragment.type === "hook" || fragment.type === "use") hooks.push({ ...fragment, file });
    }
  }
  const isGuard = (id: string): "name" | "denies" | undefined => {
    const name = id.split(/[#./]/).pop() ?? "";
    if (GUARD_NAME.test(name) && GUARD_WORD.test(name)) return "name";
    return index.symbol(id)?.denies ? "denies" : undefined;
  };
  const guardsOf = (handlerId: string | undefined): ReviewViewHttpRoute["guards"] => {
    if (!handlerId) return [];
    const out: ReviewViewHttpRoute["guards"] = [];
    for (const edge of index.outgoing(handlerId, ["call"])) {
      if (out.some((guard) => guard.name === shortSymbol(edge.to))) continue;
      const direct = isGuard(edge.to);
      if (direct) {
        out.push({ name: shortSymbol(edge.to), ...withRef(symbolRef(index, edge.to)), reason: direct });
        continue;
      }
      // One or two calls further down: the callee wraps a guard (taskForUser → hasProjectAccess).
      const second = index.outgoing(edge.to, ["call"]);
      const inner = second.find((next) => isGuard(next.to))
        ?? second.flatMap((next) => index.outgoing(next.to, ["call"])).find((next) => isGuard(next.to));
      if (inner) out.push({ name: shortSymbol(edge.to), ...withRef(symbolRef(index, edge.to)), via: shortSymbol(inner.to), reason: isGuard(inner.to)! });
    }
    return out;
  };
  const named = (target: FnTarget | null | undefined) => (target?.ref ? shortSymbol(target.ref) : (target?.text ?? "").slice(0, 80));
  return routes.map((route) => {
    const ancestors = index.callersOf(route.from, { depth: 4, kinds: ["call", "ref"] });
    // A hook (or `app.use`) reaches the route when it is added in the function registering it — on the same
    // instance: one function may set up a private and a public app (!236 review) — or in a function above it
    // on the call graph (the instance is passed down, so there it cannot be told apart).
    const reaches = (hook: HttpFragment) =>
      hook.framework === route.framework && (hook.from === route.from ? hook.receiver === route.receiver : ancestors.has(hook.from));
    const scoped = hooks.filter(reaches).flatMap((hook): ReviewViewHttpRoute["hooks"] => {
      if (hook.type === "hook") return [{ hook: hook.hook!, scope: "global" as const, at: { path: hook.file, line: hook.line } }];
      // Express `app.use([path,] …middlewares)`: in registration order (in the same function, a `use` after
      // the route never runs before it), and for routes under its path by whole segments (`/admin` covers
      // `/admin/x`, not `/administrator`) (!236 review).
      if (hook.from === route.from && hook.file === route.file && hook.line > route.line) return [];
      if (hook.path && !underMount(route.path ?? "", hook.path)) return [];
      return (hook.middlewares ?? []).filter(Boolean).map((middleware) => ({
        hook: "middleware", scope: "global" as const, name: named(middleware), ...withRef(symbolRef(index, middleware!.ref) ?? { path: hook.file, line: hook.line }),
      }));
    });
    const own = [
      ...(route.hooks ?? []).map((hook) => ({ hook: hook.hook, scope: "route" as const, name: named(hook), ...withRef(symbolRef(index, hook.ref)) })),
      // Express `app.get(path, requireAdmin, handler)`.
      ...(route.middlewares ?? []).filter(Boolean).map((middleware) => ({ hook: "middleware", scope: "route" as const, name: named(middleware), ...withRef(symbolRef(index, middleware!.ref)) })),
    ];
    // An inline handler has its own symbol; a named one (`app.get("/x", listTasks)`) is the function it names (!236 review).
    const handlerId = route.handlerId ?? (route.handler?.ref && index.symbol(route.handler.ref) ? route.handler.ref : undefined);
    const handler = handlerId ? index.symbol(handlerId) : undefined;
    const change = changes(route.file, route.line, route.line, route.line) ?? (handler ? changes(handler.path, handler.line, handler.end) : undefined);
    return {
      id: `${route.file}:${route.line}:${route.method}`,
      framework: route.framework,
      method: route.method ?? "?",
      path: route.path ?? "?",
      at: { path: route.file, line: route.line },
      hooks: [...scoped, ...own],
      guards: guardsOf(handlerId),
      ...(change ? { change } : {}),
    };
  });
}

/** Express mount paths match whole segments: `/admin` covers `/admin` and `/admin/…`. */
function underMount(path: string, mount: string): boolean {
  const base = mount.replace(/\/+$/, "");
  return base === "" || path === base || path.startsWith(`${base}/`);
}

function withRef(at: ReviewViewCodeRef | undefined): { at?: ReviewViewCodeRef } {
  return at ? { at } : {};
}
