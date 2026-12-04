import { setTimeout as delay } from "node:timers/promises";

import { ScopedAxToolBusyError, type ContainerExecutionPort, type ScopedAxToolResult, type ScopedAxToolRun } from "../../ports/container-exec.ts";
import { HOVER_EXTRACTOR_PATH, HOVER_FALLBACK_TYPESCRIPT_DIR } from "../../runner-image-paths.ts";
import {
  DIAGNOSTIC_POSITION_REWRITES, DIAGNOSTIC_QUOTED_TYPE, fullFileOf, isTypescriptPath, isVuePath,
  UNRESOLVED_IMPORT_CODES, UNRESOLVED_IMPORT_SPECIFIER, VUE_INSTANCE_TYPE, type ExtractorResult, type HoverTarget,
} from "./hover-index.ts";

export function supportsAxTypescriptHover(targets: readonly HoverTarget[]): boolean {
  return targets.length > 0 && targets.every(target => isTypescriptPath(target.path) && !(target.oldPath && isVuePath(target.oldPath)));
}

const REQUEST = "hover-request.json";
const RESULT = "hover-result.json";
const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const EXTRACTOR_UNAVAILABLE = 78;
const WORKSPACE_DEPENDENCIES_REQUIRED = 79;

export class AxHoverExtractorUnavailableError extends Error {
  constructor(message = "AX runner lacks the required hover diagnostic metadata") {
    super(message);
    this.name = "AxHoverExtractorUnavailableError";
  }
}
const TRANSPORT_CUT = "结果超过 AX 传输上限";
const TOOL_BUSY_RECHECK_MS = 2_000;
const MAX_RETURN_RESERVE_MS = 15_000;

// The scoped tool receives the prepared repository path and sealed commits.
// Archive and extraction never need the checkout credentials.
const EXTRACT_SNAPSHOTS = String.raw`
  const started = performance.now();
  const { execFileSync, spawn } = require("node:child_process");
  const { once } = require("node:events");
  const { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } = require("node:fs");
  const { resolve } = require("node:path");
  const { pathToFileURL } = require("node:url");
  const { pipeline } = require("node:stream/promises");
  // argv[1] is a wrapper name. The imported extractor uses it to detect
  // whether Node invoked the extractor directly as a CLI script.
  const [extractor, fallbackTypescript, repo, remainingArgument] = process.argv.slice(2);
  const request = JSON.parse(readFileSync("${REQUEST}", "utf8"));
  for (const sha of [request.head.sha, ...(request.base ? [request.base.sha] : [])]) {
    if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("AX hover requires exact commit SHAs");
  }
  const git = (...args) => execFileSync("git", ["--no-replace-objects", "-C", repo, ...args], { encoding: "utf8" }).trim();
  if (git("rev-parse", "HEAD") !== request.head.sha) throw new Error("AX hover checkout does not match head");
  const archiveRepo = resolve("hover-archive.git");
  // Read the pinned objects through a private repository so the checkout's
  // archive attributes cannot omit or transform source files.
  function prepareArchiveRepo() {
    execFileSync("git", ["init", "--bare", "--quiet", "--template=", archiveRepo]);
    const objects = git("rev-parse", "--path-format=absolute", "--git-path", "objects");
    mkdirSync(resolve(archiveRepo, "info"), { mode: 0o700, recursive: true });
    writeFileSync(resolve(archiveRepo, "info/attributes"), "* -export-ignore -export-subst\n", { flag: "wx", mode: 0o600 });
    mkdirSync(resolve(archiveRepo, "objects/info"), { mode: 0o700, recursive: true });
    writeFileSync(resolve(archiveRepo, "objects/info/alternates"), objects + "\n", { flag: "wx", mode: 0o600 });
  }
  function unlinkSnapshotSymlinks(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const leaf = resolve(dir, entry.name);
      if (entry.isSymbolicLink()) unlinkSync(leaf);
      if (entry.isDirectory()) unlinkSnapshotSymlinks(leaf);
    }
  }
  async function snapshot(name, side) {
    const dir = resolve(name);
    mkdirSync(dir, { mode: 0o700 });
    const archive = spawn("git", ["--no-replace-objects", "--git-dir", archiveRepo, "archive", "--format=tar", side.sha],
      { stdio: ["ignore", "pipe", "inherit"] });
    const tar = spawn("tar", ["-x", "-C", dir], { stdio: ["pipe", "ignore", "inherit"] });
    const [gitDone, tarDone, copied] = await Promise.allSettled([
      once(archive, "close"), once(tar, "close"), pipeline(archive.stdout, tar.stdin),
    ]);
    if (gitDone.status !== "fulfilled" || gitDone.value[0] !== 0 || tarDone.status !== "fulfilled" ||
        tarDone.value[0] !== 0 || copied.status !== "fulfilled") {
      const processOutcome = outcome => outcome.status === "fulfilled"
        ? { code: outcome.value[0], signal: outcome.value[1] }
        : { error: outcome.reason?.code ?? outcome.reason?.name };
      throw new Error("AX hover snapshot export failed: " + JSON.stringify({
        snapshot: name, git: processOutcome(gitDone), tar: processOutcome(tarDone),
        pipeline: copied.status === "fulfilled" ? "completed" : copied.reason?.code ?? copied.reason?.name,
      }));
    }
    unlinkSnapshotSymlinks(dir);
    return { dir, files: side.files };
  }
  function limitDiagnostics(head, base, targets, bytes) {
    // Leave room for hovers. This budget applies only when the full wire result does not fit.
    const budget = 1024 * 1024;
    const groups = new Map(), changed = new Map(targets.map(file => [file.path, new Set(file.lines)]));
    let total = 0;
    for (const [side, entries] of [["head", head.diagnostics], ["base", base?.diagnostics ?? []]]) {
      for (const diagnostic of entries) {
        const size = bytes(diagnostic) + 1;
        total += size;
        const group = groups.get(diagnostic.path) ?? { head: [], base: [], size: 0 };
        group[side].push({ diagnostic, size });
        group.size += size;
        groups.set(diagnostic.path, group);
      }
    }
    if (total <= budget) return;
    const codes = new Set(${JSON.stringify([...UNRESOLVED_IMPORT_CODES])});
    const specifier = ${UNRESOLVED_IMPORT_SPECIFIER};
    const quote = ${DIAGNOSTIC_QUOTED_TYPE}, vueType = ${VUE_INSTANCE_TYPE};
    const rewrites = ${JSON.stringify(DIAGNOSTIC_POSITION_REWRITES.map(([pattern, replacement]) =>
      [pattern.source, pattern.flags, replacement]))}.map(([pattern, flags, replacement]) => [new RegExp(pattern, flags), replacement]);
    const missing = new Set();
    let remaining = budget, lost = 0, affected = 0;
    function selectKeys(group, lines) {
      const keys = new Map();
      for (const [side, entries] of [["head", group.head], ["base", group.base]]) {
        for (const { diagnostic, size } of entries) {
          let message = diagnostic.message.replace(quote, quoted => vueType.test(quoted) ? "'<component instance>'" : quoted);
          for (const [pattern, replacement] of rewrites) message = message.replace(pattern, replacement);
          const key = (diagnostic.code ?? "") + "\u0000" + message.trim();
          const match = keys.get(key) ?? { diagnostics: [], size: 0, changed: false };
          match.diagnostics.push(diagnostic);
          match.size += size;
          match.changed ||= side === "head" && (lines?.has(diagnostic.line) ?? false);
          keys.set(key, match);
        }
      }
      const selected = new Set();
      for (const key of [...keys.values()].sort((a, b) => Number(b.changed) - Number(a.changed) || a.size - b.size)) {
        if (key.size > remaining) continue;
        remaining -= key.size;
        for (const diagnostic of key.diagnostics) selected.add(diagnostic);
      }
      return selected;
    }
    head.diagnostics = [];
    if (base) base.diagnostics = [];
    for (const [path, group] of [...groups].sort(([, a], [, b]) => a.size - b.size)) {
      const selected = group.size > remaining ? selectKeys(group, changed.get(path)) : undefined;
      if (!selected) remaining -= group.size;
      let dropped = 0;
      for (const [side, entries] of [[head, group.head], [base, group.base]]) {
        // Preserve the original occurrence order after selecting whole comparison keys.
        for (const { diagnostic } of entries) {
          if (!selected || selected.has(diagnostic)) {
            side.diagnostics.push(diagnostic);
            continue;
          }
          dropped++;
          if (missing.size >= 4 || diagnostic.repositoryImport || !codes.has(diagnostic.code)) continue;
          const name = specifier.exec(diagnostic.message)?.[1];
          if (name && !name.startsWith(".") && !name.startsWith("/")) missing.add(name.length <= 256 ? name : "其他未解析导入");
        }
      }
      lost += dropped;
      if (dropped) affected++;
    }
    if (missing.size) head.unresolvedPackages = [...missing];
    if (lost) (head.notes ??= []).push("结果超过 AX 传输上限，省略了 " + lost + " 条诊断（" + affected + " 个文件）");
  }
  function boundedResult(result, targets) {
    const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
    const { head, base } = result;
    const limit = ${MAX_RESULT_BYTES};
    let output = JSON.stringify(result);
    if (Buffer.byteLength(output) <= limit) return output;
    limitDiagnostics(head, base, targets, bytes);
    function attachments(side, tokens) {
      const symbols = Object.create(null), snippets = Object.create(null);
      const queue = [...tokens];
      for (let i = 0; i < queue.length; i++) {
        const item = queue[i], snippet = item.def?.snippet;
        if (snippet && Object.hasOwn(side.snippets ?? {}, snippet)) snippets[snippet] = side.snippets[snippet];
        for (const ref of item.refs ?? []) {
          if (!ref.id || symbols[ref.id] || !Object.hasOwn(side.symbols ?? {}, ref.id)) continue;
          symbols[ref.id] = side.symbols[ref.id];
          queue.push(symbols[ref.id]);
        }
      }
      return { symbols, snippets };
    }
    function compact(side, candidates, noticeKey) {
      const original = { ...side };
      const symbolBytes = new Map(), snippetBytes = new Map();
      const weight = (table, cache) => Object.entries(table).reduce((total, [key, value]) => {
        if (!cache.has(key)) cache.set(key, bytes(key) + bytes(value) + 2);
        return total + cache.get(key);
      }, 0);
      const wireSize = file => {
        if (!file) return 0;
        const { symbols, snippets } = attachments(original, file.tokens);
        return bytes(file) + weight(symbols, symbolBytes) + weight(snippets, snippetBytes);
      };
      const ranked = candidates.flatMap(({ path, value }) => {
        const before = original.files[path];
        const notice = { path, reason: "${TRANSPORT_CUT}" };
        const noticeBytes = bytes({ [noticeKey]: [notice] });
        const separate = !value || bytes(before) - bytes(value) >= noticeBytes;
        const reduced = value && !separate ? { ...value, transportCut: true } : value;
        // Each step must shrink even when all removed attachments remain shared.
        if (bytes(before) <= (reduced ? bytes(reduced) : 0) + (separate ? noticeBytes : 0)) return [];
        return [{ path, reduced, notice: separate ? notice : undefined, saving: wireSize(before) - wireSize(reduced) }];
      }).sort((a, b) => b.saving - a.saving);
      function render(count) {
        side.files = { ...original.files };
        const omitted = [...(original[noticeKey] ?? [])];
        for (const { path, reduced, notice } of ranked.slice(0, count)) {
          if (reduced) side.files[path] = reduced;
          else delete side.files[path];
          if (notice) omitted.push(notice);
        }
        if (omitted.length || original[noticeKey]) side[noticeKey] = omitted;
        else delete side[noticeKey];
        const kept = attachments(original, Object.values(side.files).flatMap(file => file.tokens));
        if (original.symbols) side.symbols = kept.symbols;
        if (original.snippets) side.snippets = kept.snippets;
        return JSON.stringify(result);
      }
      // Count real reachable data in each trial, using logarithmically many
      // serializations. A shared symbol is released only when its last use is gone.
      let low = 0, high = ranked.length;
      const smallest = render(high);
      if (Buffer.byteLength(smallest) > limit) return smallest;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (Buffer.byteLength(render(middle)) <= limit) high = middle;
        else low = middle + 1;
      }
      return render(low);
    }
    const unchanged = () => targets.flatMap(target => {
      const file = head.files[target.path];
      if (!target.full || !file) return [];
      const lines = new Set(target.lines);
      const value = { ...file, tokens: file.tokens.filter(token => lines.has(token.line)) };
      return value.tokens.length < file.tokens.length ? [{ path: target.path, value }] : [];
    });
    const fullHead = { ...head };
    output = compact(head, unchanged(), "unchangedOmitted");
    if (Buffer.byteLength(output) <= limit) return output;
    const previewOrigins = new WeakMap();
    const mapFiles = (files, map) => Object.fromEntries(Object.entries(files).map(([path, file]) =>
      [path, { ...file, tokens: file.tokens.map(map) }]));
    let headWithoutPreviews = fullHead;
    if (fullHead.snippets) {
      const strip = item => {
        if (!item.def?.snippet) return item;
        const { snippet, ...def } = item.def;
        const stripped = { ...item, def };
        previewOrigins.set(stripped, item);
        return stripped;
      };
      headWithoutPreviews = { ...fullHead, files: mapFiles(fullHead.files, strip), snippets: undefined };
      if (fullHead.symbols) headWithoutPreviews.symbols = Object.fromEntries(
        Object.entries(fullHead.symbols).map(([id, item]) => [id, strip(item)]));
      Object.assign(head, headWithoutPreviews, { unchangedOmitted: fullHead.unchangedOmitted });
      output = JSON.stringify(result);
      if (Buffer.byteLength(output) <= limit) return output;
      output = compact(head, unchanged(), "unchangedOmitted");
    }
    const covered = side => Object.keys(side.files ?? {}).filter(path => side.files[path].tokens.length).map(path => ({ path }));
    if (base) {
      output = compact(base, covered(base), "unindexed");
      if (Buffer.byteLength(output) <= limit) {
        Object.assign(head, headWithoutPreviews, { unchangedOmitted: fullHead.unchangedOmitted });
        output = compact(head, unchanged(), "unchangedOmitted");
        if (fullHead.snippets) {
          // Restore only previews for hovers that survived both cuts.
          const files = mapFiles(head.files, item => previewOrigins.get(item) ?? item);
          const reachable = attachments(fullHead, Object.values(files).flatMap(file => file.tokens));
          const withPreviews = JSON.stringify({ ...result, head: { ...head, files, ...reachable } });
          if (Buffer.byteLength(withPreviews) <= limit) return withPreviews;
        }
        return output;
      }
    }
    if (Buffer.byteLength(output) > limit) output = compact(head, covered(head), "unindexed");
    if (Buffer.byteLength(output) > limit) throw new Error("AX hover result exceeds its limit");
    return output;
  }
  async function run() {
    if (!existsSync(extractor)) {
      process.exitCode = ${EXTRACTOR_UNAVAILABLE};
      return;
    }
    const { extract, AX_BUNDLED_EXTRACTOR_VERSION, AX_HOVER_DIAGNOSTIC_METADATA_VERSION } = await import(pathToFileURL(extractor));
    if (AX_BUNDLED_EXTRACTOR_VERSION !== 1 || AX_HOVER_DIAGNOSTIC_METADATA_VERSION !== 2) {
      process.exitCode = ${EXTRACTOR_UNAVAILABLE};
      return;
    }
    prepareArchiveRepo();
    const head = await snapshot("hover-head", request.head);
    const base = request.base && await snapshot("hover-base", request.base);
    const remaining = Number(remainingArgument);
    const reserve = Math.min(${MAX_RETURN_RESERVE_MS}, Math.floor(remaining / 4));
    const budgetMs = Math.min(request.budgetMs, remaining - reserve - Math.ceil(performance.now() - started));
    if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0) throw new Error("AX hover deadline elapsed while exporting the snapshots");
    const result = extract({
      head, base, fallbackTypescript, bundledOnly: true,
      maxTokensPerFile: request.maxTokensPerFile, fullMaxLines: request.fullMaxLines, budgetMs,
    });
    if ([result.head, result.base].some(side => side?.diagnostics?.some(issue => issue.workspaceImport))) {
      process.exitCode = ${WORKSPACE_DEPENDENCIES_REQUIRED};
      return;
    }
    writeFileSync("${RESULT}", boundedResult(result, head.files), { mode: 0o600, flag: "wx" });
  }
  run().catch(error => { console.error(error.message); process.exitCode = 1; });
`;

type HoverCheckout = NonNullable<ScopedAxToolRun["checkout"]>;

interface AxTypescriptHoverInput {
  project: ScopedAxToolRun["project"];
  mergeRequest: HoverCheckout["mergeRequest"];
  headSha: string;
  baseSha: string;
  targets: readonly HoverTarget[];
  maxTokensPerFile: number;
  fullFileMaxLines: number;
  budgetMs: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** Analyze pinned TypeScript snapshots without installing project packages. */
export async function extractAxTypescriptHover(
  run: NonNullable<ContainerExecutionPort["scopedAxRun"]>,
  input: AxTypescriptHoverInput,
  runnerPaths = { extractor: HOVER_EXTRACTOR_PATH, fallbackTypescript: HOVER_FALLBACK_TYPESCRIPT_DIR },
): Promise<ExtractorResult> {
  if (!supportsAxTypescriptHover(input.targets)) {
    throw new Error("AX bundled hover requires TypeScript-only targets");
  }
  const oldFiles = input.targets.flatMap(target => target.oldPath && isTypescriptPath(target.oldPath)
    ? [{ path: target.oldPath, as: target.path, ...(target.deletedLines.length ? { lines: target.deletedLines } : {}) }]
    : []);
  const request = {
    head: { sha: input.headSha, files: input.targets.map(target => ({ path: target.path, lines: target.lines,
      added: target.addedLines, ...fullFileOf(input) })) },
    ...(oldFiles.length ? { base: { sha: input.baseSha, files: oldFiles } } : {}),
    maxTokensPerFile: input.maxTokensPerFile,
    fullMaxLines: input.fullFileMaxLines,
    budgetMs: input.budgetMs,
  };
  const deadlineAt = Date.now() + input.timeoutMs;
  const timeout = AbortSignal.timeout(input.timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const toolRequest: ScopedAxToolRun = {
    project: input.project, commit: input.headSha, checkout: { mergeRequest: input.mergeRequest,
      additionalCommits: oldFiles.length ? [input.baseSha] : [] },
    command: ["node", "--max-old-space-size=3072", "--input-type=commonjs", "-e", EXTRACT_SNAPSHOTS,
      "ax-hover-snapshots", runnerPaths.extractor, runnerPaths.fallbackTypescript],
    inputFiles: { [REQUEST]: Buffer.from(JSON.stringify(request)) }, outputFiles: [RESULT],
    timeoutMs: input.timeoutMs, deadlineAt, signal,
  };
  let outcome: ScopedAxToolResult;
  for (;;) {
    signal.throwIfAborted();
    try {
      outcome = await run(toolRequest);
      break;
    } catch (error) {
      if (!(error instanceof ScopedAxToolBusyError)) throw error;
      await delay(TOOL_BUSY_RECHECK_MS, undefined, { signal });
    }
  }
  if (outcome.timedOut) throw new Error("AX hover extraction timed out");
  if (outcome.exitCode === EXTRACTOR_UNAVAILABLE) throw new AxHoverExtractorUnavailableError();
  if (outcome.exitCode === WORKSPACE_DEPENDENCIES_REQUIRED) {
    throw new AxHoverExtractorUnavailableError("AX hover requires installed workspace dependencies");
  }
  const bytes = outcome.files.get(RESULT);
  if (outcome.exitCode !== 0 || !bytes || bytes.byteLength > MAX_RESULT_BYTES) throw new Error("AX hover extraction did not return its result");
  const result = JSON.parse(bytes.toString("utf8")) as ExtractorResult;
  if (result?.error || result?.typescript?.from !== "bundled" || !result.head?.files || !Array.isArray(result.head.diagnostics) ||
      !Array.isArray(result.head.unindexed) || (oldFiles.length && !Array.isArray(result.base?.diagnostics))) {
    throw new Error("AX hover extraction returned an invalid result");
  }
  result.head.bundledWithoutProjectDependencies = true;
  // The wire marker is smaller than a notice containing the file path.
  for (const [path, file] of Object.entries(result.head.files)) {
    const transportFile = file as typeof file & { transportCut?: boolean };
    if (!transportFile.transportCut) continue;
    delete transportFile.transportCut;
    (result.head.unchangedOmitted ??= []).push({ path, reason: TRANSPORT_CUT });
  }
  return result;
}
