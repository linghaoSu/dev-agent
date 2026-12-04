#!/usr/bin/env node
/**
 * 用法：
 *   node build.mjs <repo> <out.json> [--cache <prev.json>]
 * 冷启动不带 --cache；增量带上一次的产物（模拟「工作区缓存命中」）。
 * 耗时与内存打到 stderr，产物写 out.json。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { Indexer, assemble } from "./index.mjs";

const [repo, out, ...rest] = process.argv.slice(2);
if (!repo || !out) {
  process.stderr.write("usage: node build.mjs <repo> <out.json> [--cache <prev.json>]\n");
  process.exit(2);
}
const cacheAt = rest.indexOf("--cache");
const cache = cacheAt >= 0 ? JSON.parse(readFileSync(rest[cacheAt + 1], "utf8")) : undefined;
const t0 = performance.now();
const { index, stats } = new Indexer(repo).index(cache);
const json = JSON.stringify(index);
writeFileSync(out, json);
const graph = assemble(index);
const kinds = {};
for (const e of graph.edges) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
const notes = {};
for (const f of Object.values(index.files)) if (f?.note) notes[f.note] = (notes[f.note] ?? 0) + 1;
process.stderr.write(JSON.stringify({
  ...stats,
  msWall: Math.round(performance.now() - t0),
  symbols: graph.symbols.size,
  edges: graph.edges.length,
  kinds,
  notes,
  bytes: json.length,
  rssMB: Math.round(process.memoryUsage().rss / 1048576),
}) + "\n");
