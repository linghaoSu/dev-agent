#!/usr/bin/env node
/**
 * 路由与权限覆盖表（spike 版）：
 *   node routes.mjs <idx.json> [--json]
 * Vue Router：每条路由的完整路径、组件、沿父链继承的 meta 权限、beforeEnter；
 *   以及每个 meta 权限键在哪里被读取、读取它的函数又被哪些组件用到（反向调用 ≤3 跳）。
 * Fastify / Express：方法、路径、handler、路由级 hook、同实例上的全局 hook、handler 里的鉴权调用。
 */
import { readFileSync } from "node:fs";
import { assemble, callersOf, routeTree } from "./index.mjs";

const [idxPath, flag] = process.argv.slice(2);
const index = JSON.parse(readFileSync(idxPath, "utf8"));
const graph = assemble(index);
const vue = routeTree(index);
const reads = new Map();
// 只保留路由记录里真的作为 meta 权限键出现过的键（字面量参数那一路噪声大）。
const permKeys = new Set(vue.flatMap((r) => r.permissions.flatMap((p) => Object.keys(p).filter((k) => k !== "at"))));
for (const [path, file] of Object.entries(index.files)) {
  for (const r of file?.metaReads ?? []) {
    if (!permKeys.has(r.key)) continue;
    if (!reads.has(r.key)) reads.set(r.key, []);
    const callers = callersOf(graph, r.from, { depth: 3 });
    const components = [...callers.keys()].filter((id) => id.endsWith(".vue#default"));
    reads.get(r.key).push({ at: `${path}:${r.line}`, via: r.via, in: r.from, usedBy: components.slice(0, 8) });
  }
}
const http = [];
const hooks = [];
// 测试里自建的 Fastify 实例和 hook 不算生产路由（测试会调用 registerXRoutes，否则会被当成祖先）。
const isTest = (path) => /(^|\/)(tests?|__tests__|e2e)\/|\.(test|spec|e2e)\.[cm]?[jt]sx?$/.test(path);
for (const [path, file] of Object.entries(index.files)) {
  if (isTest(path)) continue;
  for (const h of file?.http ?? []) {
    if (h.type === "route") http.push({ ...h, at: `${path}:${h.line}` });
    if (h.type === "hook" || h.type === "use") hooks.push({ ...h, at: `${path}:${h.line}` });
  }
}
// 全局 hook：挂在根实例（Fastify() 的结果）上的 hook 作用于所有路由；挂在 register 回调参数上的只作用于同一接收者。
// Fastify 的封装上下文会继承父上下文的 hook：hook 所在函数是注册路由的函数本身、或在调用链上是它的祖先
// （`buildApp` → `registerXRoutes(fastify)` → `fastify.get(...)`），就认为 hook 作用于这条路由。
// 不看注册顺序，也不看 hook 里按路径的判断（那要求值，静态索引做不到，只列出）。
const fastifyHooks = hooks.filter((h) => h.framework === "fastify" && h.type === "hook");
// handler 里的守卫：沿调用图向下最多两跳，遇到守卫命名的函数（requireUser、authorizeProject、hasWriteScope…），
// 或函数体直接回 401 / 403 的函数，就把 handler 直接调用的那个函数记为守卫（封装函数如 taskForUser 也算）。
const GUARD_NAME = /^(?:authorized?|(?:require|assert|ensure|authorize|check|can|has|verify)[A-Z]\w*)$/;
const GUARD_WORD = /auth|perm|owner|admin|level|role|user|manager|access|login|scope|member|group|project/i;
const isGuardSymbol = (id) => {
  const name = id.split(/[#./]/).pop() ?? "";
  return (GUARD_NAME.test(name) && GUARD_WORD.test(name)) || Boolean(graph.symbols.get(id)?.denies);
};
const guardsOf = (handlerId) => {
  if (!handlerId) return [];
  const out = [];
  for (const edge of graph.out.get(handlerId) ?? []) {
    if (edge.kind !== "call") continue;
    let via;
    if (isGuardSymbol(edge.to)) via = edge.to;
    else {
      const second = (graph.out.get(edge.to) ?? []).find((e) => e.kind === "call" && isGuardSymbol(e.to))
        ?? (graph.out.get(edge.to) ?? []).flatMap((e) => (e.kind === "call" ? graph.out.get(e.to) ?? [] : [])).find((e) => e.kind === "call" && isGuardSymbol(e.to));
      if (second) via = second.to;
    }
    if (via && !out.some((g) => g.callee === edge.to)) out.push({ callee: edge.to, line: edge.line, ...(via !== edge.to ? { via } : {}) });
  }
  return out;
};
for (const route of http) {
  route.guards = guardsOf(route.handlerId);
  const ancestors = callersOf(graph, route.from, { depth: 4, kinds: ["call", "ref"] });
  route.scopeHooks = fastifyHooks
    .filter((h) => h.from === route.from || ancestors.has(h.from))
    .map((h) => ({ hook: h.hook, at: h.at, guardCalls: h.guardCalls }));
}
const result = {
  vue,
  vueRedirects: vue.filter((r) => r.redirect && !r.component).length,
  metaReads: Object.fromEntries(reads),
  http,
  hooks,
};
if (flag === "--json") process.stdout.write(JSON.stringify(result, null, 2));
else {
  for (const r of result.vue) {
    const perms = r.permissions.map((p) => Object.entries(p).filter(([k]) => k !== "at").map(([k, v]) => `${k}=${v}`).join(" ")).join(" + ");
    process.stdout.write(`${r.fullPath}\t${r.name ?? ""}\t${r.component ?? ""}\t${perms}\t${(r.beforeEnter ?? []).map((g) => g.ref ?? g.text).join(",")}\n`);
  }
  for (const r of result.http) {
    process.stdout.write(`${r.method} ${r.path}\t${r.at}\thooks=${r.hooks.map((h) => h.hook).join(",")}\tscope=${r.scopeHooks.map((h) => h.hook + "@" + h.at).join(",")}\tguards=${r.guards.map((g) => g.callee.split("#").pop()).join(",")}\n`);
  }
}
