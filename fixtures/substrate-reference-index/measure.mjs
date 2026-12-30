import assert from "node:assert/strict";
import { ChildProcess, execFile } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { reviewDiffs } from "./review-incremental.js";

const exec = promisify(execFile);
export const elapsed = start => Math.round(100 * (performance.now() - start)) / 100;

// Count successful source reads in the synthetic archive, including TypeScript's own reads.
export function countSources(dir, stats, run) {
  const read = fs.readFileSync;
  const files = new Set();
  stats.sourceReads = 0;
  fs.readFileSync = (path, ...args) => {
    const bytes = read(path, ...args);
    if (typeof path === "string" && path.startsWith(dir + "/") && path.endsWith(".ts")) {
      stats.sourceReads++;
      files.add(path);
    }
    return bytes;
  };
  syncBuiltinESMExports();
  try {
    return run();
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
    stats.distinctSources = files.size;
  }
}

// Measure the union of concurrent Git commands. The fixture's synchronous fetch is separate.
export async function timeGit(stats, run) {
  const { spawn } = ChildProcess.prototype;
  const diffs = [];
  let diffStart;
  let active = 0, start = 0, busy = 0;
  stats.gitProcesses = 0;
  ChildProcess.prototype.spawn = function (options) {
    if (options.file === "git") {
      stats.gitProcesses++;
      if (options.args.includes("diff")) {
        diffStart ??= performance.now();
        diffs.push(options.args.slice(1));
        this.once("close", () => { stats.diffMs = elapsed(diffStart); });
      }
      if (active++ === 0) start = performance.now();
      this.once("close", () => {
        if (--active === 0) busy += performance.now() - start;
      });
    }
    return spawn.call(this, options);
  };
  try {
    return { decision: await run(), diffs };
  } finally {
    ChildProcess.prototype.spawn = spawn;
    stats.gitBusyMs = Math.round(busy * 100) / 100;
  }
}

// Replay only the observed commands in the synthetic source repo. Serial is
// the old Docker schedule. The native reader already overlapped distinct reads.
export async function compareDiffs(cwd, diffs, previous, base, head, round) {
  const starts = [...new Set([previous, base])];
  assert.deepEqual(diffs.map(args => args.slice(-3)), starts.map(from => [from, head, "--"]));
  const stats = {};
  const outputs = {};
  for (const key of round === 1 ? ["serial", "shared"] : ["shared", "serial"]) {
    let reads = 0;
    const diff = async from => {
      reads++;
      return (await exec("git", diffs[starts.indexOf(from)], { cwd, timeout: 8000 })).stdout;
    };
    const start = performance.now();
    outputs[key] = key === "serial" ? [await diff(previous), await diff(base)] : await reviewDiffs(previous, base, diff);
    stats[key + "Ms"] = elapsed(start);
    stats[key + "Reads"] = reads;
  }
  assert.deepEqual(outputs.shared, outputs.serial);
  assert.equal(stats.sharedReads, starts.length);
  return stats;
}

// Replay the exact two-sided ranges outside decision timing. Visits are derived
// from the declaration counts, without inserting counters into the timed loops.
export async function compareLookups(store, head, previous, ranges, round) {
  const work = [];
  const stats = { lineVisits: 0, rangeVisits: 0 };
  for (const [side, sha] of [["head", head], ["previous", previous]]) {
    const index = await store.load(1, sha);
    assert.equal(index.headSha, sha);
    for (const [path, spans] of ranges[side]) {
      const symbols = index.data.files[path].symbols;
      for (const [start, end] of spans) {
        const lines = end - start + 1;
        const overlap = symbols.filter(s => s.line <= end && s.end >= start).length;
        stats.lineVisits += symbols.length * lines;
        stats.rangeVisits += symbols.length + (lines === 1 ? 0 : overlap * lines);
        work.push({ index, path, start, end });
      }
    }
  }
  const hits = { line: [], range: [] };
  for (const key of round === 1 ? ["line", "range"] : ["range", "line"]) {
    const started = performance.now();
    for (const { index, path, start, end } of work) {
      if (key === "range") {
        for (const id of index.symbolIdsInRange(path, start, end)) hits.range.push(id);
      } else {
        for (let line = start; line <= end; line++) {
          const symbol = index.symbolAt(path, line);
          if (symbol) hits.line.push(symbol.id);
        }
      }
    }
    stats[key + "Ms"] = elapsed(started);
  }
  assert.deepEqual(hits.range, hits.line);
  return stats;
}
