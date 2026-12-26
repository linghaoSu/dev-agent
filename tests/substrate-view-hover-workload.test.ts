import { describe, expect, it } from "vitest";

import { bundledHoverSnapshotRequest } from "../apps/server/src/modules/review-view/hover-bundled.ts";
import { vueHoverSnapshots } from "../docker/substrate-vue-hover/snapshots.ts";
import { parseSubstrateViewHoverInput, parseSubstrateViewHoverResult, supportsNativeVueWorkspace } from "../apps/server/src/modules/review-view/hover-workload-contract.ts";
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

describe("native Vue snapshot boundaries", () => {
  const renamed = (path: string, oldPath: string | null) => ({
    ...input, targets: [{ ...input.targets[0]!, path, oldPath, deletedLines: oldPath ? [4, 8] : [] }],
  });

  it("keeps only a fixed side and reason on Vue dependency receipts and accepts older workers", () => {
    const vue = renamed("src/New.vue", "src/Old.vue");
    const status = "workspace-dependencies-required";
    const receipt = { headSha: vue.headSha, baseSha: vue.baseSha, status };
    expect(parseSubstrateViewHoverResult(receipt, vue)).toEqual({ status });
    for (const vueFailure of ["head-offline-miss", "base-space"]) {
      expect(parseSubstrateViewHoverResult({ ...receipt, vueFailure, stderr: "private path" }, vue)).toEqual({ status, vueFailure });
    }
    expect(parseSubstrateViewHoverResult({ ...receipt, vueFailure: "base-private path" }, vue)).toBeUndefined();
    expect(parseSubstrateViewHoverResult({ ...receipt, vueFailure: "head-space" }, input)).toBeUndefined();
    expect(parseSubstrateViewHoverResult({ ...receipt, status: "failed", vueFailure: "head-space" }, vue)).toBeUndefined();
  });

  it.each([
    ["src/App.vue", "src/App.vue"], ["src/New.ts", "src/Old.vue"], ["src/New.vue", "src/Old.ts"],
  ])("preserves the old file for %s from %s only in the Vue lane", (path, oldPath) => {
    const request = renamed(path, oldPath);
    expect(parseSubstrateViewHoverInput(request, origin)).toBeUndefined();
    const parsed = parseSubstrateViewHoverInput(request, origin, supportsNativeVueWorkspace)!;
    expect(vueHoverSnapshots(parsed, "/workspace")).toMatchObject({
      head: { dir: "/workspace/head", files: [{ path }] },
      base: { dir: "/workspace/base", files: [{ path: oldPath, as: path, lines: [4, 8] }] },
    });
    if (oldPath.endsWith(".vue")) expect(bundledHoverSnapshotRequest(parsed)).not.toHaveProperty("base");
  });

  it("does not request an old snapshot for an addition", () => {
    const parsed = parseSubstrateViewHoverInput(renamed("src/New.vue", null), origin, supportsNativeVueWorkspace)!;
    expect(vueHoverSnapshots(parsed, "/workspace")).not.toHaveProperty("base");
  });

  it.each(["../old.vue", "/old.vue", ".git/old.vue", "src/old.js", "src/old.go", "src/old.d.ts"])(
    "rejects invalid old path %s before materialization", oldPath => {
      expect(parseSubstrateViewHoverInput(renamed("src/New.vue", oldPath), origin, supportsNativeVueWorkspace)).toBeUndefined();
    });
});
