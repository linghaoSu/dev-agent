import { execFile } from "node:child_process";
import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { goPrewarmEnvironment, type Config, type GoPrewarmResult } from "./prewarm.ts";
import type { ExtractorResult } from "../../apps/server/src/modules/review-view/hover-index.ts";

interface GoHoverTarget {
  path: string;
  oldPath?: string;
  lines: number[];
  addedLines: number[];
  deletedLines: number[];
}

interface GoExtractInput {
  references?: import("../../apps/server/src/ports/review-view-hover.ts").NativeReferenceLimits;
  headSha: string;
  baseSha?: string;
  targets: GoHoverTarget[];
  timeoutMs: number;
  maxTokensPerFile: number;
  fullFileMaxLines: number;
}

const exec = promisify(execFile);
const validToolchain = /^go1\.\d{1,3}(?:\.\d{1,3}|(?:beta|rc)\d{1,3})?$/;
const boundedInteger = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const validPath = (value: unknown): value is string => typeof value === "string" && value.endsWith(".go")
  && value.length <= 1024 && !/[\\\x00-\x1f\x7f]/.test(value)
  && value.split("/").every(part => part && part !== "." && part !== "..");
const validLines = (value: unknown): value is number[] => Array.isArray(value) && value.length <= 8192
  && value.every(line => boundedInteger(line, 1, 10_000_000));

type ExtractCommand = (request: string, binDir: string, toolchain: string, env: NodeJS.ProcessEnv, timeout: number) => Promise<string>;
const extract: ExtractCommand = async (request, binDir, toolchain, env, timeout) => {
  const { stdout } = await exec("timeout", ["--kill-after=2s", `${timeout / 1000}s`, "ci-agent-goindex", "extract",
    "-toolchain", toolchain, "-bin-dir", binDir, request], { env, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" });
  return stdout;
};

export async function extractPreparedGoHover(value: unknown, prepared: GoPrewarmResult, config: Config,
  command: ExtractCommand = extract): Promise<ExtractorResult> {
  const input = value as GoExtractInput | undefined;
  if (!input || !/^[0-9a-f]{40}$/.test(input.headSha) || input.headSha !== prepared.headSha || input.baseSha !== prepared.baseSha
    || !validToolchain.test(prepared.toolchain)
    || !boundedInteger(input.timeoutMs, 1000, 10 * 60_000) || !boundedInteger(input.maxTokensPerFile, 1, 10_000)
    || !boundedInteger(input.fullFileMaxLines, 0, 10_000) || !Array.isArray(input.targets)
    || input.targets.length < 1 || input.targets.length > 128 || input.targets.some(target => !validPath(target?.path)
      || (target.oldPath !== undefined && (!input.baseSha || !validPath(target.oldPath)))
      || !validLines(target.lines) || !validLines(target.addedLines) || !validLines(target.deletedLines))) {
    throw new Error("Invalid prepared native Go extraction request");
  }
  const dir = { head: resolve(config.snapshotRoot, "head"), base: resolve(config.snapshotRoot, "base") };
  const missing: Array<{ path: string; reason: string }> = [];
  const missingBase: Array<{ path: string; reason: string }> = [];
  const sides: Record<"head" | "base", { dependenciesIncomplete: boolean }> = {
    head: { dependenciesIncomplete: false }, base: { dependenciesIncomplete: false },
  };
  async function add(side: "head" | "base", path: string, alias: string) {
    const absolute = join(dir[side], path);
    if (await realpath(absolute).catch(() => undefined) !== absolute || !(await lstat(absolute)).isFile()) {
      throw new Error("Go hover file is outside its pinned snapshot");
    }
    const module = prepared.modules.filter(item => item.side === side && (item.path === "." || path.startsWith(`${item.path}/`)))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!module || module.state === "toolchain-unavailable") {
      (side === "head" ? missing : missingBase).push({ path: alias, reason: module ? "Go 工具链未准备完成" : "没有 go.mod" });
      return false;
    }
    sides[side].dependenciesIncomplete ||= module.state === "dependencies-incomplete";
    return true;
  }
  const head = [], base = [];
  for (const target of input.targets) {
    if (await add("head", target.path, target.path)) head.push({
      path: target.path, lines: target.lines, added: target.addedLines, ...(input.fullFileMaxLines > 0 ? { full: true } : {}),
    });
    if (target.oldPath && await add("base", target.oldPath, target.path)) base.push({
      path: target.oldPath, as: target.path, ...(target.deletedLines.length > 0 ? { lines: target.deletedLines } : {}),
    });
  }
  if (!head.length) return { head: { files: {}, diagnostics: [], unindexed: missing },
    ...(missingBase.length ? { base: { diagnostics: [], failed: missingBase } } : {}) };
  const scratch = await mkdtemp(join(config.scratchRoot ?? config.cache, "extract-"));
  try {
    const request = join(scratch, "go-extract.json");
    await writeFile(request, JSON.stringify({
      head: { dir: dir.head, files: head, ...sides.head },
      ...(base.length ? { base: { dir: dir.base, files: base, ...sides.base } } : {}),
      references: input.references, maxTokensPerFile: input.maxTokensPerFile, fullMaxLines: input.fullFileMaxLines,
    }), { flag: "wx", mode: 0o600 });
    let result: ExtractorResult;
    try {
      const env = { ...goPrewarmEnvironment(config), GOPROXY: "off", GOTOOLCHAIN: prepared.toolchain };
      const stdout = await command(request, join(config.cache, "bin"), prepared.toolchain, env, input.timeoutMs);
      result = JSON.parse(stdout) as ExtractorResult;
    } catch { throw new Error("Native Go extraction failed or exceeded its time budget"); }
    if (result?.error || result?.go?.version !== prepared.toolchain || !result.head?.files
      || !Array.isArray(result.head.diagnostics) || !Array.isArray(result.head.unindexed)
      || (base.length && !Array.isArray(result.base?.diagnostics))) {
      throw new Error("Invalid native Go hover result");
    }
    return { ...result, head: { ...result.head, unindexed: [...missing, ...result.head.unindexed] },
      ...(result.base || missingBase.length ? { base: {
        ...(result.base ?? { diagnostics: [] }), failed: [...missingBase, ...(result.base?.failed ?? [])],
      } } : {}) };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
