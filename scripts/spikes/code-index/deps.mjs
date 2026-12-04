#!/usr/bin/env node
/**
 * 用索引推出审查视图单元之间的依赖，并与 agent 声明的 `dependsOn` 对比：
 *   node deps.mjs <idx.json> <view.json>   （view.json 是 GET /api/review-views/:id 的响应，含 diff 与 content）
 *
 * 规则（spike 版）：
 * - 单元 U「改了」符号 S：U 的某条新增行落在 S 的范围内（取最内层符号），或 S 的名字行是新增行；
 * - 单元 U「用到」符号 T：U 的某条新增行上有一条指向 T 的边（call / render / lazy / ref / value / type）；
 * - U 依赖 V（V 是上游）：U 用到的符号里有 V 改了的符号；
 * - 另加 meta 依赖：U 的新增行在路由记录里声明了权限键 K，V 的新增行读取 K（守卫），则 U 依赖 V。
 */
import { readFileSync } from "node:fs";
import { assemble, symbolAt } from "./index.mjs";

const [idxPath, viewPath] = process.argv.slice(2);
const index = JSON.parse(readFileSync(idxPath, "utf8"));
const view = JSON.parse(readFileSync(viewPath, "utf8"));
const graph = assemble(index);
const hunks = new Map();
for (const file of view.diff.files) for (const h of file.hunks) hunks.set(h.hunkId, { path: file.newPath, h });
const units = view.content.units;
const groupOf = new Map(units.map((u) => [u.unitId, u.unitId.split(".")[0]]));
const added = new Map(); // unit -> Set("path:line")
for (const u of units) {
  const set = new Set();
  for (const id of u.hunkIds) {
    const hunk = hunks.get(id);
    if (!hunk) continue;
    for (const line of hunk.h.lines) if (line.kind === "add") set.add(`${hunk.path}:${line.newLine}`);
  }
  added.set(u.unitId, set);
}
const defines = new Map();
const uses = new Map();
const metaDecl = new Map();
const metaRead = new Map();
const edgesBySite = new Map();
for (const e of graph.edges) {
  const key = `${e.from.split("#")[0]}:${e.line}`;
  if (!edgesBySite.has(key)) edgesBySite.set(key, []);
  edgesBySite.get(key).push(e);
}
const recordsByLine = new Map();
for (const [path, file] of Object.entries(index.files)) {
  for (const r of file?.routes ?? []) if (r.type === "record" && r.permissions) recordsByLine.set(`${path}:${r.line}`, r);
}
for (const u of units) {
  const d = new Set();
  const us = new Map();
  const md = new Set();
  const mr = new Set();
  for (const site of added.get(u.unitId)) {
    const [path, lineText] = [site.slice(0, site.lastIndexOf(":")), site.slice(site.lastIndexOf(":") + 1)];
    const line = Number(lineText);
    const sym = symbolAt(index, path, line);
    if (sym && sym.kind !== "module") d.add(sym.id);
    for (const s of index.files[path]?.symbols ?? []) if (s.nameLine === line) d.add(s.id);
    for (const e of edgesBySite.get(site) ?? []) if (!us.has(e.to)) us.set(e.to, e.kind);
    for (const r of index.files[path]?.metaReads ?? []) if (r.line === line) mr.add(r.key);
    // 新增行落在带权限 meta 的路由记录里：取包含它的记录（记录起始行 ≤ line，且在同一个对象里；spike 用最近的上方记录近似）
    for (const s of index.files[path]?.routes ?? []) {
      if (s.type === "record" && s.permissions && s.line <= line && line - s.line < 12) for (const k of Object.keys(s.permissions)) md.add(k);
    }
  }
  defines.set(u.unitId, d);
  uses.set(u.unitId, us);
  metaDecl.set(u.unitId, md);
  metaRead.set(u.unitId, mr);
}
const derived = new Map();
for (const u of units) {
  const deps = new Map();
  for (const v of units) {
    if (u === v) continue;
    const via = [];
    for (const [to, kind] of uses.get(u.unitId)) if (defines.get(v.unitId).has(to)) via.push(`${kind}:${to}`);
    for (const k of metaDecl.get(u.unitId)) if (metaRead.get(v.unitId).has(k)) via.push(`meta:${k}`);
    if (via.length) deps.set(v.unitId, via);
  }
  derived.set(u.unitId, deps);
}
// 传递闭包，用来判断「声明的依赖是否至少间接成立」
const reach = (from) => {
  const seen = new Set();
  const stack = [from];
  while (stack.length) for (const next of derived.get(stack.pop())?.keys() ?? []) if (!seen.has(next)) { seen.add(next); stack.push(next); }
  return seen;
};
let declared = 0, direct = 0, transitive = 0, missing = [];
for (const u of units) {
  for (const v of u.dependsOn ?? []) {
    declared++;
    if (derived.get(u.unitId).has(v)) direct++;
    else if (reach(u.unitId).has(v)) transitive++;
    else missing.push(`${u.unitId} → ${v}`);
  }
}
const pairs = [...derived].flatMap(([u, deps]) => [...deps].map(([v, via]) => ({ u, v, via, declared: (units.find((x) => x.unitId === u).dependsOn ?? []).includes(v), crossGroup: groupOf.get(u) !== groupOf.get(v) })));
const out = {
  units: units.length,
  declaredPairs: declared,
  declaredFoundDirect: direct,
  declaredFoundTransitive: transitive,
  declaredMissing: missing,
  derivedPairs: pairs.length,
  derivedNotDeclared: pairs.filter((p) => !p.declared).length,
  derivedCrossGroup: pairs.filter((p) => p.crossGroup).length,
  pairs: pairs.map((p) => ({ ...p, via: p.via.slice(0, 4) })),
};
process.stdout.write(JSON.stringify(out, null, 2));
