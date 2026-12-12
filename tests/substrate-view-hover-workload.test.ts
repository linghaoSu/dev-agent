import { describe, expect, it } from "vitest";

import { bundledHoverSnapshotRequest } from "../apps/server/src/modules/review-view/hover-bundled.ts";
import { parseSubstrateViewHoverInput } from "../apps/server/src/modules/review-view/hover-workload-contract.ts";
import type { SubstrateViewHoverInput } from "../apps/server/src/ports/review-view-hover.ts";

const origin = "https://git.example.test";
const input: SubstrateViewHoverInput = {
  runId: "hover-fixture",
  repositoryUrl: `${origin}/project/repo.git`,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  targets: [{ fileId: "f", path: "src/new.ts", oldPath: "src/old.ts", lines: [10, 11], addedLines: [11], deletedLines: [9] }],
  maxTokensPerFile: 300,
  fullFileMaxLines: 0,
  budgetMs: 30_000,
};

describe("native bundled TypeScript hover workload input", () => {
  it("uses the ordinary two-side extractor contract for a pinned renamed file", () => {
    const prepared = parseSubstrateViewHoverInput(input, origin);
    expect(prepared).toEqual(input);
    expect(bundledHoverSnapshotRequest(prepared!)).toEqual({
      head: { sha: input.headSha, files: [{ path: "src/new.ts", lines: [10, 11], added: [11] }] },
      base: { sha: input.baseSha, files: [{ path: "src/old.ts", as: "src/new.ts", lines: [9] }] },
      maxTokensPerFile: 300, fullMaxLines: 0, budgetMs: 30_000,
    });
  });

  it("carries bounded reference work into the native snapshot, never caller-provided exclusions", () => {
    const limits = { budgetMs: 60_000, maxSymbols: 17, maxPerSymbol: 20, maxPackages: 5 };
    const parsed = parseSubstrateViewHoverInput({ ...input, references: { ...limits, skip: ["x"] } }, origin);
    expect(bundledHoverSnapshotRequest(parsed!).references).toEqual({ ...limits, budgetMs: input.budgetMs });
    expect(bundledHoverSnapshotRequest(input)).not.toHaveProperty("references");
    for (const bad of [null, {}, { ...limits, maxPackages: -1 }, { ...limits, maxSymbols: 0.5 }]) {
      expect(parseSubstrateViewHoverInput({ ...input, references: bad }, origin)).toBeUndefined();
    }
  });

  it.each([
    { repositoryUrl: "https://other.example.test/project/repo.git" },
    { baseSha: "main" },
    { targets: [{ ...input.targets[0], path: "../outside.ts" }] },
    { targets: [{ ...input.targets[0], oldPath: "src/previous.vue" }] },
    { targets: [{ ...input.targets[0], lines: [11, 10] }] },
    { budgetMs: 300_001 },
  ])("refuses out-of-scope input before touching the checkout %j", invalid => {
    expect(parseSubstrateViewHoverInput({ ...input, ...invalid }, origin)).toBeUndefined();
  });
});
