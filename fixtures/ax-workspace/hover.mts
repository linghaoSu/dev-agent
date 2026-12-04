import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { AxHoverExtractorUnavailableError, extractAxTypescriptHover } from "../../apps/server/src/modules/review-view/hover-ax.ts";
import { buildHoverIndex } from "../../apps/server/src/modules/review-view/hover-index.ts";
import type { ScopedAxToolRun } from "../../apps/server/src/ports/container-exec.ts";

export async function checkPinnedHover(repo: string, input: Omit<Parameters<typeof extractAxTypescriptHover>[1],
  "targets" | "maxTokensPerFile" | "fullFileMaxLines" | "budgetMs" | "timeoutMs">, root: string) {
  const target = { fileId: "f1", path: "current.ts", oldPath: "previous.ts", lines: [2], addedLines: [2], deletedLines: [2] };
  async function run(request: ScopedAxToolRun) {
    assert.equal(request.commit, input.headSha);
    assert.deepEqual(request.checkout?.additionalCommits, [input.baseSha]);
    const scratch = mkdtempSync(path.join(root, "extract-"));
    for (const [name, value] of Object.entries(request.inputFiles ?? {})) writeFileSync(path.join(scratch, name), value);
    const remaining = request.deadlineAt! - Date.now();
    const child = spawnSync(process.execPath, [...request.command.slice(1), repo, String(remaining)], {
      cwd: scratch, timeout: remaining, encoding: "utf8",
    });
    if (child.error) throw child.error;
    const files = new Map<string, Buffer>();
    if (child.status === 0) for (const name of request.outputFiles ?? []) files.set(name, readFileSync(path.join(scratch, name)));
    return { exitCode: child.status, timedOut: false, stdout: child.stdout, stderr: child.stderr, files };
  }
  const settings = { ...input, targets: [target], maxTokensPerFile: 25, fullFileMaxLines: 0, budgetMs: 20_000, timeoutMs: 35_000 };
  const runner = { extractor: "/fixture/ci-agent-hover-ts.mjs", fallbackTypescript: "/fixture" };
  const result = await extractAxTypescriptHover(run, settings, runner);
  assert.deepEqual(result.typescript, { from: "bundled", version: "5.9.3" });
  const index = buildHoverIndex({
    diff: { headSha: input.headSha, baseSha: input.baseSha, startSha: input.baseSha, truncated: false, files: [{
      fileId: target.fileId, oldPath: target.oldPath, newPath: target.path, change: "renamed",
      binary: false, generated: false, additions: 2, deletions: 2, hunks: [], truncated: false, oldLineCount: 2, newLineCount: 2,
    }] },
    plan: { targets: [target], skipped: [] }, result, maxTokensPerFile: 25, maxIndexBytes: 128 * 1024,
  });
  assert.equal(index.headSha, input.headSha);
  assert.equal(index.baseSha, input.baseSha);
  const file = index.files.f1;
  const current = file?.tokens.find(token => token.line === 2 && token.hover?.includes("headDefinition"))?.def;
  const previous = file?.oldTokens?.find(token => token.line === 2 && token.hover?.includes("baseDefinition"))?.def;
  assert.ok(current && previous, "Both displayed revisions must have a definition");
  assert.deepEqual([current.fileId, current.path, current.line, current.side], ["f1", "current.ts", 1, undefined]);
  assert.deepEqual([previous.fileId, previous.path, previous.line, previous.side], ["f1", "previous.ts", 1, "base"]);
  await assert.rejects(extractAxTypescriptHover(run, settings, { ...runner, extractor: "/fixture/extractor-missing.mjs" }),
    AxHoverExtractorUnavailableError);
  return { headPath: current.path, basePath: previous.path, unavailable: true };
}
