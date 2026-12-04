import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, expect, it, vi } from "vitest";

import { buildHoverIndex, newDiagnostics } from "../apps/server/src/modules/review-view/hover-index.ts";
import { ScopedAxToolBusyError, type ScopedAxToolRun } from "../apps/server/src/ports/container-exec.ts";
import { AxHoverExtractorUnavailableError, extractAxTypescriptHover } from "../apps/server/src/modules/review-view/hover-ax.ts";

const execute = promisify(execFile);
const roots: string[] = [];
const project = { id: 41, pathWithNamespace: "team/app" };
const mergeRequest = { iid: 3, sourceBranch: "feature", targetBranch: "main", targetProject: project };
const runnerPaths = {
  extractor: fileURLToPath(new URL("../docker/ci-agent-hover-ts.mjs", import.meta.url)),
  fallbackTypescript: fileURLToPath(new URL("..", import.meta.url)),
};
const targets = [{ fileId: "f1", path: "current.ts", oldPath: "previous.ts", lines: [2], addedLines: [2], deletedLines: [2] }];
const settings = { targets, maxTokensPerFile: 50, fullFileMaxLines: 0, budgetMs: 5_000, timeoutMs: 10_000 };

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture({ previous = "previous.ts", include = "*.ts", sibling = false, nested = false, archiveExit }: {
  previous?: string; include?: string; sibling?: boolean; nested?: boolean; archiveExit?: number;
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hover-ax-"));
  roots.push(root);
  const repo = path.join(root, "repo");
  const scratch = path.join(root, "scratch");
  await mkdir(repo);
  await mkdir(scratch);
  const git = async (...args: string[]) => (await execute("git", ["-C", repo, ...args])).stdout.trim();
  await git("init", "--quiet");
  await git("config", "user.name", "Synthetic");
  await git("config", "user.email", "fixture@example.invalid");
  await writeFile(path.join(repo, "tsconfig.json"), JSON.stringify({
    compilerOptions: { target: "ES2022", strict: true, types: [] }, include: [include],
  }));
  await writeFile(path.join(repo, ".gitattributes"), "previous.ts export-ignore\ncurrent.ts export-ignore\nsource-marker.ts export-subst\n");
  await writeFile(path.join(repo, "source-marker.ts"), 'export const marker = "$Format:%H$";\n');
  await writeFile(path.join(repo, previous), 'const oldValue = "old";\nconsole.log(oldValue);\n');
  if (sibling) await writeFile(path.join(repo, "sibling.ts"),
    "const sharedGlobal: Promise<number> = Promise.resolve(1);\nconsole.log(sharedGlobal);\n");
  // A tracked compiler-shaped module must not execute in bundled-only mode.
  await mkdir(path.join(repo, "node_modules/typescript"), { recursive: true });
  await writeFile(path.join(repo, "node_modules/typescript/index.js"),
    'require("node:fs").writeFileSync("compiler-loaded", "fixture"); throw new Error("repository compiler loaded");\n');
  if (nested) {
    await mkdir(path.join(repo, "packages/app"), { recursive: true });
    await writeFile(path.join(repo, "packages/app/tsconfig.json"), JSON.stringify({
      compilerOptions: { target: "ES2022", strict: true, types: [] }, include: ["../../../**/*.ts"],
    }));
    await writeFile(path.join(repo, "packages/app/app.ts"), "console.log(sharedGlobal);\n");
  }
  await mkdir(path.join(repo, "docs"));
  await writeFile(path.join(root, "outside.ts"), "export const outside = true;\n");
  await symlink(path.join(root, "outside.ts"), path.join(repo, "docs", "unrelated.ts"));
  await git("add", "-f", ".");
  await git("commit", "--quiet", "-m", "base");
  const baseSha = await git("rev-parse", "HEAD");
  await rename(path.join(repo, previous), path.join(repo, "current.ts"));
  await writeFile(path.join(repo, "current.ts"), "const newValue: number = 42;\nconsole.log(newValue);\n");
  await git("add", "-A");
  await git("commit", "--quiet", "-m", "head");
  const headSha = await git("rev-parse", "HEAD");
  // The live working tree differs from HEAD; only the sealed Git trees may be analyzed.
  await writeFile(path.join(repo, "current.ts"), 'const dirty: string = "work tree";\nconsole.log(dirty);\n');
  let toolEnv = process.env;
  const archiveDrained = path.join(root, "archive-drained");
  if (archiveExit !== undefined) {
    const bin = path.join(root, "bin");
    await mkdir(bin);
    const gitPath = (await execute("sh", ["-c", "command -v git"])).stdout.trim();
    await writeFile(path.join(bin, "git"), [
      "#!/bin/sh",
      'if [ "$4" != archive ]; then exec "$AX_HOVER_FIXTURE_GIT" "$@"; fi',
      '"$AX_HOVER_FIXTURE_GIT" "$@" || exit "$?"',
      'dd if=/dev/zero bs=1024 count=1024 2>/dev/null || exit "$?"',
      'touch "$AX_HOVER_FIXTURE_DRAINED"',
      `exit ${archiveExit}`,
    ].join("\n"), { mode: 0o755 });
    toolEnv = { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
      AX_HOVER_FIXTURE_GIT: gitPath, AX_HOVER_FIXTURE_DRAINED: archiveDrained };
  }
  const run = vi.fn(async (request: ScopedAxToolRun) => {
    for (const [name, bytes] of Object.entries(request.inputFiles ?? {})) {
      await writeFile(path.join(scratch, name), bytes);
    }
    const [, ...args] = request.command;
    try {
      const remaining = request.deadlineAt! - Date.now();
      const { stdout, stderr } = await execute(process.execPath, [...args, repo, String(remaining)], { cwd: scratch, timeout: remaining, env: toolEnv });
      const files = new Map<string, Buffer>();
      for (const name of request.outputFiles ?? []) files.set(name, await readFile(path.join(scratch, name)));
      return { exitCode: 0, stdout, stderr, timedOut: false, files };
    } catch (error) {
      const failed = error as NodeJS.ErrnoException & { code?: string | number; signal?: string; killed?: boolean; stderr?: string; stdout?: string };
      return { exitCode: typeof failed.code === "number" ? failed.code : null, stdout: failed.stdout ?? "",
        stderr: [`code=${failed.code} signal=${failed.signal} killed=${failed.killed}`, failed.stderr].filter(Boolean).join("\n"),
        timedOut: false, files: new Map<string, Buffer>() };
    }
  });
  return { run, git, headSha, baseSha, root, scratch, archiveDrained };
}

// These cases need complete compiler output. Leave headroom for bundled
// TypeScript startup and diagnostics on a contended CI runner.
const semanticFixtureTimeoutMs = 35_000;

async function extractSemanticFixture(
  run: Parameters<typeof extractAxTypescriptHover>[0],
  input: Parameters<typeof extractAxTypescriptHover>[1],
) {
  const result = await extractAxTypescriptHover(run, { ...input, budgetMs: 20_000, timeoutMs: 30_000 }, runnerPaths);
  const skipped = { head: result.head.skipped, base: result.base?.skipped };
  expect(skipped, `Compiler fixture budget exhausted: ${JSON.stringify(result.timing)}`)
    .toEqual({ head: undefined, base: undefined });
  return result;
}

it.each([0, 23])("drains archive padding and honors the archive producer exit %i", async archiveExit => {
  const { run, headSha, baseSha, archiveDrained } = await fixture({ archiveExit });
  const extraction = extractSemanticFixture(run, { project, mergeRequest, headSha, baseSha, ...settings });
  if (archiveExit === 0) {
    const result = await extraction;
    expect(result.head.files["current.ts"]?.tokens).toEqual(expect.arrayContaining([
      expect.objectContaining({ line: 2, hover: expect.stringContaining("newValue") }),
    ]));
  } else {
    await expect(extraction).rejects.toThrow("AX hover extraction did not return its result");
    expect((await run.mock.results[0]!.value).exitCode).toBe(1);
  }
  await expect(readFile(archiveDrained)).resolves.toEqual(Buffer.alloc(0));
}, semanticFixtureTimeoutMs);

it("extracts a renamed file from both pinned Git trees even when release archives omit it", async () => {
  const { run, git, headSha, baseSha, root, scratch } = await fixture();
  const result = await extractSemanticFixture(run, { project, mergeRequest, headSha, baseSha, ...settings })
    .catch(async (error: unknown) => {
      const outcome = await run.mock.results[0]?.value;
      throw new Error([outcome?.stderr, outcome?.stdout].filter(Boolean).join("\n") || String(error), { cause: error });
    });
  expect(run.mock.calls[0]![0]).toMatchObject({ project, commit: headSha, checkout: { mergeRequest, additionalCommits: [baseSha] } });
  expect(result.typescript?.from).toBe("bundled");
  expect(result.head.unindexed).toEqual([]);
  expect(result.head.files["current.ts"]?.tokens).toEqual(expect.arrayContaining([
    expect.objectContaining({ line: 2, hover: expect.stringContaining("newValue") }),
  ]));
  expect(result.base?.files?.["current.ts"]?.tokens).toEqual(expect.arrayContaining([
    expect.objectContaining({ line: 2, hover: expect.stringContaining("oldValue") }),
  ]));
  expect(await git("rev-parse", "HEAD")).toBe(headSha);
  expect(await git("status", "--short")).toContain("current.ts");
  await expect(readFile(path.join(scratch, "compiler-loaded"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(path.join(root, "repo", ".git", "info", "attributes"))).rejects.toMatchObject({ code: "ENOENT" });
  for (const side of ["hover-head", "hover-base"]) {
    await expect(readFile(path.join(scratch, side, "docs", "unrelated.ts"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(scratch, side, "source-marker.ts"), "utf8")).toBe('export const marker = "$Format:%H$";\n');
  }
}, semanticFixtureTimeoutMs);

it.each(["scope still retiring", "AX tool has no free workers"])(
  "retries %s within the same deadline", async (reason) => {
  vi.useFakeTimers();
  try {
    const started = Date.now();
    const run = vi.fn(async (_request: ScopedAxToolRun) => ({
      exitCode: 0, stdout: "", stderr: "", timedOut: false,
      files: new Map([["hover-result.json", Buffer.from(JSON.stringify({
        typescript: { from: "bundled", version: "5.9.1" },
        head: { diagnostics: [], unindexed: [], files: {} }, base: { diagnostics: [] },
      }))]]),
    })).mockRejectedValueOnce(new ScopedAxToolBusyError(reason));
    const extraction = extractAxTypescriptHover(run, {
      project, mergeRequest, headSha: "a".repeat(40), baseSha: "b".repeat(40), ...settings,
    }, runnerPaths);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(extraction).resolves.toMatchObject({ head: { bundledWithoutProjectDependencies: true } });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.map(([request]) => request.deadlineAt)).toEqual([started + settings.timeoutMs, started + settings.timeoutMs]);
  } finally {
    vi.useRealTimers();
  }
});

it("distinguishes repository paths from uninstalled external modules", async () => {
  const { run, git, baseSha, root } = await fixture();
  const repo = path.join(root, "repo");
  await mkdir(path.join(repo, "packages/app/src"), { recursive: true });
  await writeFile(path.join(repo, "packages/app/src/existing.ts"), "export const existing = 1;");
  await writeFile(path.join(repo, "packages/app/tsconfig.json"), JSON.stringify({
    compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] }, types: [], moduleResolution: "bundler", module: "esnext" },
  }));
  const file = "packages/app/src/current.ts";
  await writeFile(path.join(repo, file), [
    "import {} from '@/missing';", "import {} from 'src/missing';",
    "import {} from 'date-fns';",
  ].join("\n"));
  await git("add", "-A");
  await git("commit", "--quiet", "-m", "module resolution");
  const result = await extractSemanticFixture(run, {
    project, mergeRequest, baseSha, headSha: await git("rev-parse", "HEAD"), ...settings,
    targets: [{ fileId: "f1", path: file, oldPath: null, lines: [1, 2, 3], addedLines: [1, 2, 3], deletedLines: [] }],
  });
  expect(result.head.diagnostics.filter(issue => issue.code === "TS2307")).toMatchObject([
    { line: 1, repositoryImport: true }, { line: 2, repositoryImport: true },
    { line: 3, repositoryImport: false },
  ]);
}, semanticFixtureTimeoutMs);

it("defers pnpm workspace imports to extraction with installed workspace links", async () => {
  const { run, git, baseSha, root } = await fixture();
  const repo = path.join(root, "repo");
  await mkdir(path.join(repo, "packages/core/src"), { recursive: true });
  await writeFile(path.join(repo, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  await writeFile(path.join(repo, "tsconfig.json"), JSON.stringify({
    compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true, types: [] },
    include: ["*.ts"],
  }));
  await writeFile(path.join(repo, "package.json"), JSON.stringify({ dependencies: { "@work/core": "workspace:*" } }));
  await writeFile(path.join(repo, "packages/core/package.json"), JSON.stringify({ name: "@work/core", types: "src/index.ts" }));
  await writeFile(path.join(repo, "packages/core/src/index.ts"), "export const answer = 42;");
  await writeFile(path.join(repo, "current.ts"), "import { answer } from '@work/core';\nconsole.log(answer);");
  await git("add", "-A");
  await git("commit", "--quiet", "-m", "workspace dependency");
  await expect(extractSemanticFixture(run, {
    project, mergeRequest, baseSha, headSha: await git("rev-parse", "HEAD"), ...settings,
    targets: [{ ...targets[0]!, lines: [1, 2], addedLines: [1, 2] }],
  })).rejects.toThrow("AX hover requires installed workspace dependencies");
}, semanticFixtureTimeoutMs);

it("rejects the older bundled extractor before using its diagnostic results", async () => {
  const { run, headSha, baseSha, root } = await fixture();
  const extractor = path.join(root, "legacy-extractor.mjs");
  await writeFile(extractor, `
    export const AX_BUNDLED_EXTRACTOR_VERSION = 1;
    export function extract() { throw new Error("legacy extraction must not run"); }
  `);
  await expect(extractAxTypescriptHover(run, {
    project, mergeRequest, headSha, baseSha, ...settings,
  }, { ...runnerPaths, extractor })).rejects.toBeInstanceOf(AxHoverExtractorUnavailableError);
  expect(run).toHaveBeenCalledTimes(1);
});

it("returns a partial extraction before the hard timeout after exporting both commits", async () => {
  const { run, headSha, baseSha, root } = await fixture();
  const extractor = path.join(root, "budget-receipt.mjs");
  await writeFile(extractor, `
    export const AX_BUNDLED_EXTRACTOR_VERSION = 1;
    export const AX_HOVER_DIAGNOSTIC_METADATA_VERSION = 2;
    export function extract({ budgetMs }) {
      return { typescript: { from: "bundled", version: "fixture" },
        head: { files: { "current.ts": { tokens: [] } }, diagnostics: [], unindexed: [],
          skipped: { added: 1, context: 0, files: ["current.ts"] }, notes: [String(budgetMs)] },
        base: { diagnostics: [] } };
    }
  `);
  const result = await extractAxTypescriptHover(run, {
    project, mergeRequest, headSha, baseSha, ...settings, budgetMs: 10_000, timeoutMs: 6_000,
  }, { ...runnerPaths, extractor });
  expect(result.head.skipped?.added).toBe(1);
  const budget = Number(result.head.notes?.[0]);
  expect(budget).toBeGreaterThan(0);
  expect(budget).toBeLessThanOrEqual(4_500);
});

it("does not let a parent include glob mix head and base sources", async () => {
  const { run, headSha, baseSha } = await fixture({ include: "../**/*.ts", sibling: true });
  const sibling = { ...targets[0]!, fileId: "f2", path: "sibling.ts", oldPath: "sibling.ts" };
  const result = await extractSemanticFixture(run, {
    project, mergeRequest, headSha, baseSha, ...settings, targets: [...targets, sibling],
  });
  expect(result.head.diagnostics).toEqual([]);
  expect(result.base?.diagnostics).toEqual([]);
  expect(result.head.files["sibling.ts"]?.tokens).toEqual(expect.arrayContaining([
    expect.objectContaining({ hover: expect.stringContaining("sharedGlobal") }),
  ]));
  expect(result.base?.files?.["sibling.ts"]?.tokens).toEqual(expect.arrayContaining([
    expect.objectContaining({ hover: expect.stringContaining("sharedGlobal") }),
  ]));
}, semanticFixtureTimeoutMs);

it("keeps a nested config's glob matches inside its own snapshot", async () => {
  const { run, headSha, baseSha } = await fixture({ sibling: true, nested: true });
  const current = "packages/app/app.ts";
  const app = { ...targets[0]!, path: current, oldPath: current, lines: [1], addedLines: [1], deletedLines: [1] };
  const result = await extractSemanticFixture(run, {
    project, mergeRequest, headSha, baseSha, ...settings, targets: [app],
  });
  expect(result.head.diagnostics).toEqual([]);
  expect(result.base?.diagnostics).toEqual([]);
  expect(result.head.files[current]?.tokens).toEqual(expect.arrayContaining([
    expect.objectContaining({ hover: expect.stringContaining("sharedGlobal") }),
  ]));
}, semanticFixtureTimeoutMs);

it("classifies only unresolved, explicitly configured Node globals as insufficient coverage", async () => {
  const { run, git, baseSha, root } = await fixture();
  const repo = path.join(root, "repo");
  const files = {
    missing: { options: { types: ["node"] }, source: "export const env = process.env.NODE_ENV;\nexport const typo = prosecc;" },
    browser: { options: { types: [] }, source: "export const env = process.env.NODE_ENV;" },
    resolved: { options: { types: ["node"], typeRoots: ["./types"] }, source: "export const env = process.env.NODE_ENV;\nexport const typo = Buffer;" },
  };
  for (const [name, input] of Object.entries(files)) {
    await mkdir(path.join(repo, name), { recursive: true });
    await writeFile(path.join(repo, name, "tsconfig.json"), JSON.stringify({ compilerOptions: input.options }));
    await writeFile(path.join(repo, name, "index.ts"), input.source);
  }
  await writeFile(path.join(repo, "missing/package.json"), JSON.stringify({ devDependencies: { "@types/node": "22.0.0" } }));
  await mkdir(path.join(repo, "resolved/types/node"), { recursive: true });
  await writeFile(path.join(repo, "resolved/types/node/index.d.ts"), "declare const process: { env: { NODE_ENV: string } };\n");
  await git("add", "-A");
  await git("commit", "--quiet", "-m", "node ambient types");
  const result = await extractSemanticFixture(run, { project, mergeRequest, baseSha,
    headSha: await git("rev-parse", "HEAD"), ...settings,
    targets: Object.keys(files).map(name => ({ fileId: name, path: `${name}/index.ts`, oldPath: null,
      lines: [1, 2], addedLines: [1, 2], deletedLines: [] })),
  });
  const messages = result.head.diagnostics;
  expect(messages.filter(issue => issue.missingTypePackage)).toMatchObject([
    { path: "missing/index.ts", line: 1, missingTypePackage: "@types/node" },
  ]);
  expect(messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: "missing/index.ts", line: 2, message: expect.stringContaining("prosecc") }),
    expect.objectContaining({ path: "browser/index.ts", line: 1, message: expect.stringContaining("process") }),
    expect.objectContaining({ path: "resolved/index.ts", line: 2, message: expect.stringContaining("Buffer") }),
  ]));
  expect(messages.some(issue => issue.path === "resolved/index.ts" && issue.line === 1)).toBe(false);
}, semanticFixtureTimeoutMs);

it("keeps the new TypeScript and the batch when the renamed old file was JavaScript", async () => {
  const { run, headSha, baseSha } = await fixture({ previous: "previous.js", sibling: true });
  const renamed = { ...targets[0]!, oldPath: "previous.js" };
  const sibling = { ...targets[0]!, fileId: "f2", path: "sibling.ts", oldPath: "sibling.ts" };
  const result = await extractSemanticFixture(run, {
    project, mergeRequest, headSha, baseSha, ...settings, targets: [renamed, sibling],
  });
  expect(result.head.unindexed).toEqual([]);
  expect(result.head.files["current.ts"]?.tokens.length).toBeGreaterThan(0);
  expect(result.head.files["sibling.ts"]?.tokens.length).toBeGreaterThan(0);
  expect(result.base?.files?.["current.ts"]).toBeUndefined();
  expect(result.base?.files?.["sibling.ts"]?.tokens.length).toBeGreaterThan(0);
}, semanticFixtureTimeoutMs);

it.each(["token", "snippet"] as const)("keeps small full hovers when a large %s exceeds the AX wire budget", async oversized => {
  const { run, headSha, baseSha, root } = await fixture();
  const extractor = path.join(root, "oversized-extractor.mjs");
  await writeFile(extractor, `
    export const AX_BUNDLED_EXTRACTOR_VERSION = 1;
    export const AX_HOVER_DIAGNOSTIC_METADATA_VERSION = 2;
    export function extract() {
      const result = {
        typescript: { version: "fixture", from: "bundled" },
        head: {
          full: true, diagnostics: [], unindexed: [],
          files: {
            "current.ts": { tokens: [{ line: 2, hover: "changed" }] },
            "small.ts": { tokens: [{ line: 1, hover: "small changed" }, { line: 2, hover: "small unchanged", refs: [{ id: "retained" }] }] },
          },
          symbols: { retained: { name: "Retained", text: "type Retained = string", kind: "type" } },
        },
        base: { diagnostics: [], failed: [], files: { "current.ts": { tokens: [{ line: 2, hover: "deleted" }] } } },
      };
      if ("${oversized}" === "token") {
        result.head.files["current.ts"].tokens.push({ line: 3, hover: "x".repeat(8 * 1024 * 1024) });
      } else {
        result.head.files["current.ts"].tokens.push({ line: 3, hover: "x", def: { snippet: "large" } });
        result.head.snippets = { large: { text: "x".repeat(8 * 1024 * 1024) } };
      }
      return result;
    }
  `);
  const small = { fileId: "f2", path: "small.ts", oldPath: null, lines: [1], addedLines: [1], deletedLines: [] };
  const result = await extractAxTypescriptHover(run, {
    project, mergeRequest, headSha, baseSha, ...settings, fullFileMaxLines: 1_000, targets: [...targets, small],
  }, { ...runnerPaths, extractor });
  expect(result.head.files["current.ts"]?.tokens).toEqual([{ line: 2, hover: "changed" }]);
  expect(result.head.files["small.ts"]?.tokens).toEqual([
    { line: 1, hover: "small changed" }, { line: 2, hover: "small unchanged", refs: [{ id: "retained" }] },
  ]);
  expect(result.head.symbols?.retained?.name).toBe("Retained");
  expect(result.head.snippets?.large).toBeUndefined();
  expect(result.base?.files?.["current.ts"]?.tokens).toEqual([{ line: 2, hover: "deleted" }]);
  expect(result.head.files["small.ts"]?.unchangedTruncated).toBeUndefined();
  expect(result.head.files["current.ts"]?.unchangedTruncated).toBeUndefined();
  expect(result.head.unchangedOmitted).toEqual([{ path: "current.ts", reason: "结果超过 AX 传输上限" }]);
  const outcome = await run.mock.results[0]!.value;
  expect(outcome.files.get("hover-result.json")?.byteLength).toBeLessThanOrEqual(8 * 1024 * 1024);
});

it.each(["preview", "deletion", "deletion-with-preview"] as const)("keeps changed hover and reports coverage when a %s overflows", async oversized => {
  const { run, headSha, baseSha, root } = await fixture();
  const extractor = path.join(root, "diff-overflow-extractor.mjs");
  await writeFile(extractor, `
    export const AX_BUNDLED_EXTRACTOR_VERSION = 1;
    export const AX_HOVER_DIAGNOSTIC_METADATA_VERSION = 2;
    export function extract() {
      const scenario = "${oversized}";
      const preview = scenario !== "deletion";
      const body = size => "x".repeat(Math.floor(size * 1024 * 1024));
      const newer = scenario === "deletion-with-preview" ? body(7.7) : "changed";
      const snippet = scenario === "deletion-with-preview" ? body(0.1) : body(8);
      const older = scenario === "deletion-with-preview" ? body(0.4) : preview ? "deleted" : body(8);
      return {
        typescript: { version: "fixture", from: "bundled" },
        head: {
          full: true, diagnostics: [], unindexed: [],
          files: {
            "current.ts": { tokens: [{ line: 2, hover: newer,
              ...(preview ? { def: { path: "current.ts", line: 2, col: 1, snippet: "large" } } : {}) }] },
            "small.ts": { tokens: [{ line: 1, hover: "small changed" }, { line: 2, hover: "small unchanged" }] },
          },
          ...(preview ? { snippets: { large: { start: 1, lines: [snippet] } } } : {}),
        },
        base: { diagnostics: [], failed: [], files: {
          "current.ts": { tokens: [{ line: 2, hover: older }] },
        } },
      };
    }
  `);
  const small = { fileId: "f2", path: "small.ts", oldPath: null, lines: [1], addedLines: [1], deletedLines: [] };
  const plan = { targets: [...targets, small], skipped: [] };
  const result = await extractAxTypescriptHover(run, {
    project, mergeRequest, headSha, baseSha, ...settings, fullFileMaxLines: 1_000, targets: plan.targets,
  }, { ...runnerPaths, extractor });
  const outcome = await run.mock.results[0]!.value;
  expect(outcome.files.get("hover-result.json")?.byteLength).toBeLessThanOrEqual(8 * 1024 * 1024);
  const changed = result.head.files["current.ts"]?.tokens[0];
  if (oversized === "deletion-with-preview") {
    expect(changed?.hover?.length).toBe(Math.floor(7.7 * 1024 * 1024));
    expect(changed?.def?.snippet).toBe("large");
    expect(result.head.snippets?.large?.lines[0]?.length).toBe(Math.floor(0.1 * 1024 * 1024));
  } else expect(changed?.hover).toBe("changed");
  expect(result.head.files["small.ts"]?.tokens.map(token => token.hover)).toEqual(["small changed", "small unchanged"]);
  if (oversized === "preview") {
    expect(result.head.files["current.ts"]?.tokens[0]?.def).toEqual({ path: "current.ts", line: 2, col: 1 });
    expect(result.head.snippets).toBeUndefined();
    expect(result.base?.files?.["current.ts"]?.tokens[0]?.hover).toBe("deleted");
  } else {
    expect(result.base?.files?.["current.ts"]).toBeUndefined();
    const index = buildHoverIndex({ diff: { baseSha, startSha: baseSha, headSha, files: [], truncated: false },
      plan, result, maxTokensPerFile: 50, maxIndexBytes: 8 * 1024 * 1024 });
    expect(index.oldSide).toEqual({ status: "unavailable", reason: "结果超过 AX 传输上限" });
  }
});

it.each(["head", "base"] as const)("preserves comparable small-file hovers when %s diagnostics exceed the wire budget", async side => {
  const { run, headSha, baseSha, root } = await fixture();
  const extractor = path.join(root, "diagnostics-overflow-extractor.mjs");
  await writeFile(extractor, `
    export const AX_BUNDLED_EXTRACTOR_VERSION = 1;
    export const AX_HOVER_DIAGNOSTIC_METADATA_VERSION = 2;
    export function extract() {
      const largeSide = "${side}", huge = " ".repeat(8 * 1024 * 1024);
      const missing = "Cannot find module '@prisma/client'.";
      const diagnostic = (path, line, message) => ({ path, line, message, severity: "error", code: "TS2322" });
      return {
        typescript: { version: "fixture", from: "bundled" },
        head: {
          full: true, unindexed: [],
          files: {
            "current.ts": { tokens: [{ line: 2, hover: "large file hover" }] },
            "small.ts": { tokens: [{ line: 1, hover: "small file hover" }] },
          },
          diagnostics: [
            { ...diagnostic("current.ts", 9, largeSide === "head" ? missing + huge : missing), code: "TS2307" },
            diagnostic("current.ts", 2, "large file new"),
            diagnostic("small.ts", 9, "duplicate type at line 9"),
            diagnostic("small.ts", 1, "duplicate type at line 1"),
            { ...diagnostic("small.ts", 1, "independent implicit any"), code: "TS7006" },
          ],
        },
        base: { failed: [], diagnostics: [
          { ...diagnostic("current.ts", 9, largeSide === "base" ? missing + huge : missing), code: "TS2307" },
          diagnostic("small.ts", 13, "duplicate type at line 13"),
        ] },
      };
    }
  `);
  const small = { fileId: "f2", path: "small.ts", oldPath: "small.ts", lines: [1], addedLines: [1], deletedLines: [1] };
  const plan = { targets: [...targets, small], skipped: [] };
  const result = await extractAxTypescriptHover(run, {
    project, mergeRequest, headSha, baseSha, ...settings, targets: plan.targets,
  }, { ...runnerPaths, extractor });
  const outcome = await run.mock.results[0]!.value;
  expect(outcome.files.get("hover-result.json")?.byteLength).toBeLessThanOrEqual(8 * 1024 * 1024);
  expect(result.head.files["small.ts"]?.tokens[0]?.hover).toBe("small file hover");
  expect(result.head.files["current.ts"]?.tokens[0]?.hover).toBe("large file hover");
  expect(result.head.notes).toEqual(["结果超过 AX 传输上限，省略了 2 条诊断（1 个文件）"]);
  expect(result.head.unresolvedPackages).toEqual(["@prisma/client"]);
  const added = newDiagnostics(result.base!.diagnostics, result.head.diagnostics);
  expect(added.map(entry => [entry.path, entry.line, entry.message])).toEqual([
    ["small.ts", 1, "duplicate type at line 1"],
    ["small.ts", 1, "independent implicit any"],
    ["current.ts", 2, "large file new"],
  ]);
  const index = buildHoverIndex({ diff: { baseSha, startSha: baseSha, headSha, files: [], truncated: false },
    plan, result, maxTokensPerFile: 50, maxIndexBytes: 8 * 1024 * 1024 });
  expect(index.status).toBe("partial");
  expect(index.files.f2?.diagnostics.map(entry => entry.message)).toEqual(["duplicate type at line 1", "independent implicit any"]);
});

it("reports a failed extraction when the base object is missing", async () => {
  const { run, headSha } = await fixture();
  await expect(extractAxTypescriptHover(run, { project, mergeRequest, headSha, baseSha: "b".repeat(40), ...settings }, runnerPaths))
    .rejects.toThrow("did not return its result");
  expect(run).toHaveBeenCalledOnce();
});


it("refuses an old runner before invoking its extractor", async () => {
  const { run, headSha, baseSha, root, scratch } = await fixture();
  const extractor = path.join(root, "old.mjs");
  await writeFile(extractor, 'export function extract() { writeFileSync("old-extractor-called", "fixture"); }\n'
    + 'import { writeFileSync } from "node:fs";\n');
  await expect(extractAxTypescriptHover(run, { project, mergeRequest, headSha, baseSha, ...settings },
    { ...runnerPaths, extractor })).rejects.toBeInstanceOf(AxHoverExtractorUnavailableError);
  await expect(readFile(path.join(scratch, "old-extractor-called"))).rejects.toMatchObject({ code: "ENOENT" });
});


it("identifies an AX image without the extractor file", async () => {
  const { run, headSha, baseSha, root } = await fixture();
  await expect(extractAxTypescriptHover(run, { project, mergeRequest, headSha, baseSha, ...settings },
    { ...runnerPaths, extractor: path.join(root, "absent.mjs") }))
    .rejects.toBeInstanceOf(AxHoverExtractorUnavailableError);
});
