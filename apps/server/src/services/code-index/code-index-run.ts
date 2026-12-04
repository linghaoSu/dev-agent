/**
 * §18.5: builds a head's code index in a throwaway runner container, next to
 * the hover extraction and on the same checkout (`git archive` of the head,
 * with the cached `node_modules` linked in). Best effort: a failure or a
 * timeout is logged and leaves the head without an index; features that use
 * it then fall back to what they did before.
 */
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ContainerMount, ContainerRunner } from "../../ports/container-exec.ts";
import { type CodeIndexStore } from "./code-index.ts";

/** Where the runner image installs the extractor (next to `ci-agent-hover-ts.mjs`, which it imports). */
export const CODE_INDEX_EXTRACTOR_PATH = "/usr/local/lib/ci-agent/ci-agent-code-index.mjs";

export interface CodeIndexBuildInput {
  projectId: number;
  headSha: string;
  /** The head checkout (repo root), node_modules linked. */
  headDir: string;
  /** Scratch directory of this hover run (mounted read-only into the container). */
  workDir: string;
  /** The node_modules cache directory to mount read-only, when the checkout links into it. */
  nodeCacheDir?: string;
}

export interface CodeIndexBuildDeps {
  store: CodeIndexStore;
  image: string;
  run: ContainerRunner;
  timeoutMs: number;
  fallbackTypescriptDir?: string;
  /** argv inside the container; tests point it at the repo's copy. */
  extractorCommand?: (requestPath: string) => string[];
  log?: (message: string) => unknown;
}

export type CodeIndexBuildOutcome =
  | { status: "exists" }
  | { status: "built"; seconds: number; cached: boolean; files: number; walked: number; edges: number }
  | { status: "failed"; reason: string };

interface ExtractorSummary {
  ok?: boolean;
  error?: string;
  stats?: { files?: number; walked?: number; edges?: number; cached?: boolean; msTotal?: number };
  typescript?: { version?: string; from?: string };
  vue?: { version?: string };
}

/** Builds the head's index unless the store already has it; never throws. */
export async function buildCodeIndex(input: CodeIndexBuildInput, deps: CodeIndexBuildDeps): Promise<CodeIndexBuildOutcome> {
  const outDir = path.join(input.workDir, `code-index-${randomUUID().slice(0, 8)}`);
  try {
    if (await deps.store.has(input.projectId, input.headSha)) return { status: "exists" };
    const started = Date.now();
    await mkdir(outDir, { recursive: true });
    const out = path.join(outDir, "index.json.gz");
    const previous = await deps.store.latest(input.projectId);
    const requestPath = path.join(outDir, "request.json");
    await writeFile(
      requestPath,
      JSON.stringify({
        dir: input.headDir,
        out,
        ...(previous ? { previous } : {}),
        ...(deps.fallbackTypescriptDir ? { fallbackTypescript: deps.fallbackTypescriptDir } : {}),
      }),
    );
    const mounts: ContainerMount[] = [
      { source: input.workDir, destination: input.workDir, readOnly: true },
      // Nested under the read-only work dir: the one place the container writes.
      { source: outDir, destination: outDir, readOnly: false },
    ];
    if (input.nodeCacheDir) mounts.push({ source: input.nodeCacheDir, destination: input.nodeCacheDir, readOnly: true });
    if (previous) mounts.push({ source: previous, destination: previous, readOnly: true });
    const outcome = await deps.run({
      name: `ci-agent-code-index-${randomUUID().slice(0, 12)}`,
      image: deps.image,
      command: (deps.extractorCommand ?? defaultCommand)(requestPath),
      mounts,
      network: "none",
      timeoutMs: deps.timeoutMs,
    });
    if (outcome.timedOut) return failed(deps, `超时（${Math.round(deps.timeoutMs / 1000)} 秒）`);
    let summary: ExtractorSummary | undefined;
    try {
      summary = JSON.parse(outcome.stdout.trimEnd().split("\n").at(-1) ?? "") as ExtractorSummary;
    } catch {
      summary = undefined;
    }
    if (!summary?.ok || outcome.exitCode !== 0) {
      const detail = summary?.error ?? outcome.stderr.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
      if (/Cannot find module .*ci-agent-code-index/.test(outcome.stderr)) return failed(deps, "runner 镜像缺少代码索引程序，需要更新 runner 镜像");
      if (/heap out of memory|ENOMEM/i.test(outcome.stderr)) return failed(deps, "内存不足");
      return failed(deps, detail.slice(0, 200) || "建索引失败");
    }
    await deps.store.save(input.projectId, input.headSha, out);
    const stats = summary.stats ?? {};
    const result = {
      status: "built" as const,
      seconds: Math.round((Date.now() - started) / 100) / 10,
      cached: Boolean(stats.cached),
      files: stats.files ?? 0,
      walked: stats.walked ?? 0,
      edges: stats.edges ?? 0,
    };
    deps.log?.(
      `代码索引：${result.cached ? "增量" : "冷启动"}，${result.files} 个文件（重新分析 ${result.walked} 个），${result.edges} 条边，` +
        `用时 ${result.seconds} 秒；TypeScript ${summary.typescript?.version ?? "?"}${summary.vue?.version ? `，@vue/language-core ${summary.vue.version}` : ""}`,
    );
    return result;
  } catch (error) {
    return failed(deps, error instanceof Error ? error.message : String(error));
  } finally {
    await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function failed(deps: CodeIndexBuildDeps, reason: string): CodeIndexBuildOutcome {
  deps.log?.(`代码索引：未建成（${reason}），依赖它的功能退回原来的做法`);
  return { status: "failed", reason };
}

function defaultCommand(requestPath: string): string[] {
  return ["node", "--max-old-space-size=3072", CODE_INDEX_EXTRACTOR_PATH, requestPath];
}
