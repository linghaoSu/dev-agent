import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, cpus } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import { buildBundledCodeIndex, buildCodeIndex } from "../ci-agent-code-index.mjs";
import { CodeIndexStore, CODE_INDEX_VERSION } from "./services/code-index/code-index.js";
import { codeImpactProvider } from "./services/code-index/code-impact.js";
import { decideIncrementalReview, incrementalReviewStatement } from "./review-incremental.js";
import { readSubstrateIncrementalGit } from "./runtime/substrate/review-incremental-git.js";
import { compareDiffs, compareLookups, countSources, elapsed, timeGit } from "./measure.mjs";

const config = { enabled: true, maxChangedRatio: 0.3, fullEvery: 5, affectedMaxFiles: 30 };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: {
  PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test",
  GIT_COMMITTER_EMAIL: "fixture@example.test", GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
} }).trim();

function seed(cwd, large) {
  const write = (path, text) => writeFileSync(join(cwd, path), text);
  const commit = name => {
    git(cwd, "add", "-A");
    git(cwd, "commit", "--allow-empty", "-qm", name);
    return git(cwd, "rev-parse", "HEAD");
  };
  mkdirSync(cwd);
  git(cwd, "init", "-q", "--initial-branch=main", "--template=", "--object-format=sha1");
  const base = commit("empty repository"), empty = commit("still empty");
  const modules = large ? ["fees", "limits"] : ["fees"];
  mkdirSync(join(cwd, "src"));
  const compilerOptions = {
    target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noLib: true, types: [],
    paths: { "@fixture/*": ["./packages/*/index.ts"] },
  };
  write("tsconfig.json", JSON.stringify({ compilerOptions }));
  for (const name of modules) {
    mkdirSync(join(cwd, "packages", name), { recursive: true });
    write("packages/" + name + "/package.json", JSON.stringify({ name: "@fixture/" + name, exports: "./index.ts" }));
    write("src/" + name + ".ts", 'import { amount } from "@fixture/' + name + '";\n' +
      "export function receipt() {\n  const zero: 0 = amount();\n  return zero;\n}\n");
  }
  if (large) {
    for (let i = 0; i < 128; i++) write("src/helper-" + i + ".ts", "export const id = " + i + ";\n");
  }
  const body = large ? Array.from({ length: 4096 }, (_, i) => "export const item" + i + " = " + i + ";\n").join("") : "";
  const change = (n, names = modules) => {
    for (const name of names) write("packages/" + name + "/index.ts",
      "export function amount() {\n  return " + n + " as const;\n}\n" + (name === "fees" ? body : ""));
  };
  change(0);
  const previous = commit("reviewed");
  const cases = [];
  if (large) {
    change(1, ["fees"]);
    cases.push(["large-file", previous, commit("large file only"), "incremental"]);
  }
  change(1);
  const current = commit("regression");
  cases.push([large ? "multiple-packages" : "small", previous, current, "incremental"]);
  if (!large) {
    const unchanged = commit("empty change");
    renameSync(join(cwd, "src/fees.ts"), join(cwd, "src/moved.ts"));
    const moved = commit("rename");
    renameSync(join(cwd, "src/moved.ts"), join(cwd, "src/fees.ts"));
    change(0);
    write("src/legacy.cjs", 'module.exports = require("../packages/fees/index.ts").amount;\n');
    const legacy = commit("reviewed with unindexed caller");
    change(1);
    const gap = commit("change consumed by script");
    cases.push(["empty-repo", base, empty, "没有改动"], ["no-change", current, unchanged, "没有改动"],
      ["rename", unchanged, moved, "重命名"], ["obsolete-index", previous, current, "没有代码索引"],
      ["script-caller", legacy, gap, "未覆盖 src/legacy.cjs"]);
  } else {
    // Keep the original eight commit pairs intact. These changes compile cleanly.
    write("tsconfig.json", JSON.stringify({ compilerOptions: {
      ...compilerOptions, allowImportingTsExtensions: true, noEmit: true,
    } }));
    write("src/fees.ts", 'import { shipping } from "../packages/fees/index.ts";\n' +
      "export function checkout(cents: number) {\n  return cents + shipping(511);\n}\n");
    write("src/limits.ts", 'import { capacity } from "../packages/limits/index.ts";\n' +
      "export function reserve(units: number) {\n  return units <= capacity();\n}\n");
    const rates = price => write("packages/fees/index.ts",
      "export function shipping(zone: number) {\n  switch (zone) {\n" +
      Array.from({ length: 512 }, (_, zone) => "    case " + zone + ": return " + price(zone) + ";\n").join("") +
      "    default: return 0;\n  }\n}\n" + body);
    const capacity = units => write("packages/limits/index.ts", "export function capacity() {\n  return " + units + ";\n}\n");
    rates(zone => zone === 511 ? 0 : 100 + zone);
    capacity(10);
    const reviewed = commit("free shipping for zone 511 and ten units in stock");
    rates(zone => 200 + zone);
    const largeChange = commit("replace 512 rates including the exempt zone");
    capacity(100);
    const multi = commit("inflate stock limit");
    for (const [name, head, changed] of [["rates", largeChange, ["fees"]], ["rates-stock", multi, modules]]) {
      for (const [index, expected] of [["complete", "incremental"], ["missing", "当前 head 没有代码索引"],
        ["obsolete", "上次审查的提交没有代码索引"], ["partial", "未覆盖 src/fees.ts"]]) {
        cases.push([name + "-" + index, reviewed, head, expected, { index, changed }]);
      }
    }
  }
  return { base, modules, cases };
}

// Independent oracle for the seeded defects. Ask the compiler for diagnostics
// of the selected files, with the whole project's type resolution available.
// This does not call a model or measure model recall.
function diagnostics(ts, dir, paths, stats) {
  if (!paths.length) return [];
  const config = JSON.parse(readFileSync(join(dir, "tsconfig.json"), "utf8"));
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dir);
  assert.equal(parsed.errors.length, 0);
  const start = performance.now();
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  stats.programMs = elapsed(start);
  const found = [];
  for (const path of paths) {
    const source = program.getSourceFile(join(dir, path));
    assert(source, "Missing " + path);
    for (const diagnostic of program.getSemanticDiagnostics(source)) {
      const { line } = source.getLineAndCharacterOfPosition(diagnostic.start);
      found.push(path + ":" + (line + 1) + ":TS" + diagnostic.code);
    }
  }
  return found.sort();
}

// Execute contracts only at caller paths selected for review. The old and new
// trees are separate Git archives, so an import cannot reuse the other revision.
async function regressions(dir, paths) {
  const found = [];
  for (const test of [
    { rule: "free-shipping", path: "src/fees.ts", entry: "checkout", input: 1000, expected: 1000 },
    { rule: "stock-limit", path: "src/limits.ts", entry: "reserve", input: 11, expected: false },
  ]) {
    if (!paths.includes(test.path)) continue;
    const caller = await import(pathToFileURL(join(dir, test.path)));
    const actual = caller[test.entry](test.input);
    if (actual !== test.expected) found.push({ ...test, actual });
  }
  return found;
}

export async function reviewCases(mode, root, compiler) {
  const started = performance.now();
  process.env.TMPDIR = root;
  const ts = createRequire(join(compiler, "package.json"))("typescript");
  const native = mode === "gvisor";
  const facts = [], measurements = [];
  for (const large of [false, true]) {
    const cwd = join(root, large ? "large" : "small");
    const { base, modules, cases } = seed(cwd, large);
    const built = new Map();
    const snapshot = (sha, previous) => {
      if (built.has(sha)) return built.get(sha);
      const start = performance.now();
      const dir = join(root, sha), out = dir + ".gz";
      mkdirSync(dir);
      git(cwd, "archive", "--output=" + dir + ".tar", sha);
      execFileSync("tar", ["-xf", dir + ".tar", "-C", dir]);
      const sources = git(cwd, "ls-tree", "-r", "--name-only", sha).split("\n").filter(Boolean);
      const files = sources.filter(path => path.endsWith(".ts"));
      const archiveMs = elapsed(start);
      const options = { dir, out, fallbackTypescript: compiler };
      // Exercise a previously stored ordinary index on both backends for
      // the script caller: the native archive builder rejects CJS outright.
      const indexStart = performance.now();
      const bundled = native && !sources.includes("src/legacy.cjs");
      const reads = {};
      const result = countSources(dir, reads, () => bundled ? buildBundledCodeIndex({ ...options, expectedSources: files })
        : buildCodeIndex({ ...options, previous: previous?.out }));
      const indexMs = elapsed(indexStart);
      const index = readFileSync(out);
      measurements.push({ sha, archiveMs, indexMs, bundled, compressedBytes: index.length, ...reads, ...result.stats });
      const tree = { dir, files, index, out, tracked: sources.length };
      built.set(sha, tree);
      return tree;
    };
    for (const [name, previous, head, expected, scenario] of cases) {
      const old = snapshot(previous);
      const current = snapshot(head, old);
      const changed = scenario?.changed ?? (name === "large-file" ? ["fees"] : modules);
      const before = scenario && await regressions(old.dir, old.files);
      if (scenario) assert.deepEqual(before, []);
      const review = async (paths, stats) => {
        const errors = countSources(current.dir, stats, () => diagnostics(ts, current.dir, paths, stats));
        if (!scenario) return errors;
        assert.deepEqual(errors, [], name + " must be type-correct");
        return regressions(current.dir, paths);
      };
      const storage = new CodeIndexStore({ root: join(root, "index-" + name) });
      let index = current.index;
      if (scenario?.index === "partial") {
        const partial = JSON.parse(gunzipSync(index));
        delete partial.files["src/fees.ts"];
        index = gzipSync(JSON.stringify(partial));
      }
      if (scenario?.index !== "missing") await storage.publishNewTransferred(1, head, index, 128 << 20);
      if (name === "obsolete-index" || scenario?.index === "obsolete") {
        const stale = { ...JSON.parse(gunzipSync(old.index)), version: CODE_INDEX_VERSION - 1 };
        writeFileSync(storage.file(1, previous), gzipSync(JSON.stringify(stale)));
        assert.equal(await storage.has(1, previous), false);
      } else await storage.publishNewTransferred(1, previous, old.index, 128 << 20);
      const impact = codeImpactProvider(storage);
      const input = { config, task: { trigger: "MR_UPDATED_REVIEW", headSha: head }, cwd, baseSha: base,
        previous: { headSha: previous, findings: scenario ? [] : [
          { title: "Custom configuration cannot be exported", body: "Export failed", location: { path: "src/fees.ts", line: 3 } },
        ], streak: 0 } };
      const measureDecision = async baseSha => {
        const stages = {};
        let ranges;
        const readImpact = async () => {
          const start = performance.now();
          // No replacement index is available in the fallback cases.
          const result = await impact.snapshot(1, head, previous, native ? async () => new Map() : undefined);
          stages.snapshotMs = elapsed(start);
          if (result.ok) {
            const find = result.snapshot.affectedCallers;
            result.snapshot.affectedCallers = (sides, paths, limit) => {
              ranges = sides;
              const lookup = performance.now();
              const callers = find(sides, paths, limit);
              stages.callersMs = elapsed(lookup);
              return callers;
            };
          }
          return result;
        };
        const decisionStart = performance.now();
        const { decision, diffs } = await timeGit(stages, async () => decideIncrementalReview({ ...input, baseSha, ...(native ? {
          readGitEvidence: () => readSubstrateIncrementalGit({ previousHead: previous, head, base: baseSha,
            signal: AbortSignal.timeout(60_000), prepare: async dir => {
              const start = performance.now();
              git(dir, "fetch", "--quiet", "--no-tags", cwd, head);
              stages.fixtureFetchMs = elapsed(start);
            } }),
          readCodeImpact: readImpact,
        } : { codeImpact: await readImpact() }) }));
        return { decision, diffs, stages, ranges, decisionMs: elapsed(decisionStart) };
      };
      let first;
      for (const round of [1, 2]) {
        const fullStart = performance.now();
        const full = await decideIncrementalReview({ ...input, config: { ...config, enabled: false } });
        const fullDecisionMs = elapsed(fullStart);
        assert.equal(full.kind, "full");
        const { decision, diffs, stages, ranges, decisionMs } = await measureDecision(base);
        const narrowed = decision.kind === "incremental";
        assert.equal(narrowed, expected === "incremental", name + ": " + decision.reason);
        if (!narrowed) assert(decision.reason.includes(expected), name + ": " + decision.reason);
        const scope = decision.scope;
        const selected = narrowed ? [...new Set([...scope.files, ...scope.affected].map(entry => entry.path))].sort() : current.files;
        if (narrowed) {
          const prompt = incrementalReviewStatement(scope);
          assert.deepEqual(selected, changed.flatMap(mod => ["packages/" + mod + "/index.ts", "src/" + mod + ".ts"]).sort());
          if (scenario) {
            assert(prompt.includes("packages/fees/index.ts: lines 3-514"));
            assert(prompt.includes("src/fees.ts#checkout calls packages/fees/index.ts#shipping"));
            if (changed.includes("limits")) assert(prompt.includes("src/limits.ts#reserve calls packages/limits/index.ts#capacity"));
          } else {
            assert(prompt.includes("outside the scope of verified /fix decisions"));
            assert(prompt.includes("Custom configuration cannot be exported"));
            for (const mod of changed) {
              assert(prompt.includes("packages/" + mod + "/index.ts: lines 2"));
              assert(prompt.includes("src/" + mod + ".ts#receipt calls packages/" + mod + "/index.ts#amount"));
            }
          }
        }
        // Reverse the order on the second pass so the full check is not always first.
        const checks = {};
        for (const key of round === 1 ? ["full", "selected"] : ["selected", "full"]) {
          const stats = {};
          const start = performance.now();
          const issues = await review(key === "full" ? current.files : selected, stats);
          checks[key] = { issues, ms: elapsed(start) };
          stages[key] = stats;
        }
        const { issues: baseline, ms: fullCheckMs } = checks.full;
        const { issues: found, ms: selectedCheckMs } = checks.selected;
        if (scenario) {
          assert.deepEqual(baseline.map(issue => [issue.rule, issue.actual]),
            changed.includes("limits") ? [["free-shipping", 1711], ["stock-limit", true]] : [["free-shipping", 1711]]);
        } else assert.deepEqual(baseline, name === "empty-repo" ? [] : changed.map(mod =>
          "src/" + (name === "rename" ? "moved" : mod) + ".ts:3:TS2322"));
        assert.deepEqual(found, baseline, name + " omitted a seeded regression");
        const row = { name, previous, head, mode: decision.kind, reason: decision.reason,
          tracked: current.tracked, typeScriptFiles: current.files.length,
          ...(scenario && { index: scenario.index, fullFiles: current.files, before, fullReason: full.reason }),
          selected: narrowed ? selected : "all", changedRanges: scope?.files, calls: scope?.affected, baseline, found };
        if (first) assert.deepEqual(row, first);
        else { first = row; facts.push(row); }
        if (large && narrowed) {
          stages.lookups = await compareLookups(storage, head, previous, ranges, round);
          if (scenario) assert(stages.lookups.rangeVisits < stages.lookups.lineVisits);
          stages.diffs = await compareDiffs(cwd, diffs, previous, base, head, round);
          if (name === "rates-stock-complete") {
            const shared = await measureDecision(previous);
            assert.equal(shared.decision.kind, "full");
            assert(shared.decision.reason.includes("100%"));
            stages.sameBase = { ...shared.stages, base: previous, decisionMs: shared.decisionMs, reason: shared.decision.reason,
              diffs: await compareDiffs(cwd, shared.diffs, previous, previous, head, round) };
          }
        }
        measurements.push({ name, round, fullDecisionMs, fullCheckMs, decisionMs, selectedCheckMs,
          ...(large && narrowed && { stages }) });
      }
    }
  }
  const runtime = { reviewCasesMs: elapsed(started), cpu: cpus()[0]?.model, processors: availableParallelism(),
    nodeMs: Math.round(process.uptime() * 1000), nodeCpuUs: process.cpuUsage() };
  return { backend: mode, oracle: "TypeScript diagnostics and synthetic caller contracts", compiler: ts.version, runtime, facts, measurements };
}
