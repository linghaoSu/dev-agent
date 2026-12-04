#!/usr/bin/env node
/**
 * 抽样，供人工标注：
 *   node sample.mjs edges <idx.json> <n> <seed> [--kinds call,render]  → 随机抽 n 条边（准确率）
 *   node sample.mjs funcs <idx.json> <n> <seed>                         → 随机抽 n 个函数（召回：人工列出函数体内的调用，再与索引比）
 * 输出 JSON 到 stdout，带调用处的源码行与目标声明所在行，标注者据此判断。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assemble } from "./index.mjs";

const [mode, idxPath, nArg, seedArg, ...rest] = process.argv.slice(2);
const index = JSON.parse(readFileSync(idxPath, "utf8"));
const graph = assemble(index);
let seed = Number(seedArg ?? 1);
const rand = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const lines = new Map();
const lineText = (path, line) => {
  if (!lines.has(path)) lines.set(path, readFileSync(join(index.repo, path), "utf8").split("\n"));
  return (lines.get(path)[line - 1] ?? "").trim().slice(0, 200);
};
const pick = (list, n) => {
  const copy = [...list];
  const out = [];
  while (out.length < n && copy.length) out.push(copy.splice(Math.floor(rand() * copy.length), 1)[0]);
  return out;
};
const n = Number(nArg);
if (mode === "edges") {
  const kindsAt = rest.indexOf("--kinds");
  const kinds = new Set((kindsAt >= 0 ? rest[kindsAt + 1] : "call,render").split(","));
  const pool = graph.edges.filter((e) => kinds.has(e.kind) && !e.from.includes("/tests/") && !/\.test\.|\.spec\./.test(e.from));
  const out = pick(pool, n).map((e) => {
    const path = e.from.split("#")[0];
    const target = graph.symbols.get(e.to);
    return {
      kind: e.kind,
      caller: e.from,
      site: `${path}:${e.line}`,
      siteText: lineText(path, e.line),
      callee: e.to,
      calleeAt: target ? `${target.path}:${target.nameLine ?? target.line}` : undefined,
      calleeText: target ? lineText(target.path, target.nameLine ?? target.line) : undefined,
    };
  });
  process.stdout.write(JSON.stringify(out, null, 2));
} else if (mode === "funcs") {
  const pool = [...graph.symbols.values()].filter((s) => ["function", "method", "component"].includes(s.kind)
    && s.end - s.line >= 6 && s.end - s.line <= 70 && !/\/tests?\/|\.test\.|\.spec\./.test(s.path));
  const out = pick(pool, n).map((s) => ({
    symbol: s.id,
    range: `${s.path}:${s.line}-${s.end}`,
    indexed: (graph.out.get(s.id) ?? []).filter((e) => e.kind === "call" || e.kind === "render")
      .map((e) => ({ line: e.line, kind: e.kind, callee: e.to })),
  }));
  process.stdout.write(JSON.stringify(out, null, 2));
}
