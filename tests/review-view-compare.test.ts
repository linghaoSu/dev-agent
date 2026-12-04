import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  coverage,
  jaccard,
  markMatchedPrevious,
  rangeDiff,
  reviewViewVersions,
  structuralDiff,
  type ComparableView,
  type LineSignature,
} from "../apps/server/src/modules/review-view/compare.ts";
import type { ReviewViewRecord } from "../apps/server/src/store.ts";
import type {
  DiffFile,
  DiffSnapshot,
  NormalizedReviewView,
  NormalizedUnit,
} from "../packages/shared/src/index.ts";

/**
 * review-view-design §15.3.1 / §15.3.4: unit pairing, the structural
 * difference and the range-diff, on hand-built views and on the two
 * production versions of the ordered sample.
 */

interface FileSpec {
  path: string;
  hunks: Array<{ add?: string[]; del?: string[] }>;
  change?: DiffFile["change"];
  oldPath?: string | null;
}

function snapshot(headSha: string, files: FileSpec[]): DiffSnapshot {
  return {
    baseSha: "base",
    startSha: "base",
    headSha,
    truncated: false,
    files: files.map((spec, fileIndex) => {
      const fileId = `f${fileIndex + 1}`;
      let line = 1;
      return {
        fileId,
        oldPath: spec.oldPath === undefined ? spec.path : spec.oldPath,
        newPath: spec.path,
        change: spec.change ?? "modified",
        binary: false,
        generated: false,
        additions: spec.hunks.reduce((sum, hunk) => sum + (hunk.add?.length ?? 0), 0),
        deletions: spec.hunks.reduce((sum, hunk) => sum + (hunk.del?.length ?? 0), 0),
        truncated: false,
        oldLineCount: 100,
        newLineCount: 100,
        hunks: spec.hunks.map((hunk, hunkIndex) => {
          const lines = [
            ...(hunk.del ?? []).map((text) => ({ kind: "del" as const, oldLine: line++, text })),
            ...(hunk.add ?? []).map((text) => ({ kind: "add" as const, newLine: line++, text })),
            { kind: "context" as const, oldLine: line, newLine: line++, text: "  // unchanged" },
          ];
          return {
            hunkId: `${fileId}.h${hunkIndex + 1}`,
            oldStart: 1,
            oldLines: (hunk.del?.length ?? 0) + 1,
            newStart: 1,
            newLines: (hunk.add?.length ?? 0) + 1,
            header: "",
            lines,
          };
        }),
      };
    }),
  };
}

function unit(unitId: string, hunkIds: string[], patch: Partial<NormalizedUnit> = {}): NormalizedUnit {
  return {
    unitId,
    groupId: unitId.split(".")[0] ?? "g1",
    title: `单元 ${unitId}`,
    tier: "agentic",
    tierReason: "",
    hunkIds,
    hunkCount: hunkIds.length,
    narrative: { facts: [], briefed: [], explained: [], guided: [] },
    keyLines: [],
    blastRadius: [],
    conflicts: [],
    suggestion: { verdict: "approve", items: [], findingIndexes: [] },
    ...patch,
  };
}

function content(units: NormalizedUnit[]): NormalizedReviewView {
  return {
    schemaVersion: 1,
    batch: { title: "标题", summary: "摘要" },
    groups: [{ groupId: "g1", title: "标题", summary: "", unitIds: units.map((item) => item.unitId), hunkCount: 0, status: "ok" }],
    units,
    evidence: [],
  };
}

function version(id: string, diff: DiffSnapshot, units: NormalizedUnit[]): ComparableView {
  return { id, headSha: diff.headSha, diff, view: content(units) };
}

const lines = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix} ${index + 1};`);

function sig(entries: Array<[string, number]>): LineSignature {
  return new Map(entries);
}

describe("similarity (§15.3.1)", () => {
  it("is Jaccard over multisets, and coverage is the share of one side the other holds", () => {
    const left = sig([["a", 2], ["b", 1]]);
    const right = sig([["a", 1], ["c", 1]]);
    // intersection a×1 = 1; union a×2 + b + c = 4.
    expect(jaccard(left, right)).toBe(0.25);
    expect(coverage(left, right)).toBeCloseTo(1 / 3);
    expect(coverage(right, left)).toBe(0.5);
    expect(jaccard(new Map(), new Map())).toBe(0);
    expect(coverage(new Map(), left)).toBe(0);
  });
});

describe("markMatchedPrevious (§15.3.1)", () => {
  const baselineDiff = snapshot("old", [
    { path: "src/auth.ts", hunks: [{ add: lines("auth", 10) }] },
    { path: "src/nav.ts", hunks: [{ add: lines("nav", 10) }] },
    { path: "src/gone.ts", hunks: [{ add: lines("gone", 4) }] },
  ]);
  const baseline = version("view-old", baselineDiff, [
    unit("g1.u1", ["f1.h1"]),
    unit("g1.u2", ["f2.h1"]),
    unit("g1.u3", ["f3.h1"]),
  ]);

  it("pairs re-organized units by changed lines, never by hunk id, and leaves carried and new units alone", () => {
    // New head: hunk ids shifted (a new file first), auth unchanged, nav half rewritten.
    const diff = snapshot("new", [
      { path: "src/brand-new.ts", hunks: [{ add: lines("fresh", 6) }] },
      { path: "src/auth.ts", hunks: [{ add: lines("auth", 10) }] },
      { path: "src/nav.ts", hunks: [{ add: [...lines("nav", 5), ...lines("menu", 5)] }] },
    ]);
    const carried = { viewId: "view-old", headSha: "old", unitId: "g1.u1" };
    const marked = markMatchedPrevious(content([
      unit("g1.u1", ["f1.h1"]),
      unit("g1.u2", ["f2.h1"], { carriedFrom: carried }),
      unit("g1.u3", ["f3.h1"], { matchedPrevious: { viewId: "forged", headSha: "x", unitId: "g9.u9", similarity: 1 } }),
    ]), diff, baseline);

    expect(marked.units[0]!.matchedPrevious).toBeUndefined();
    // Carried units keep their carriedFrom and get no matchedPrevious.
    expect(marked.units[1]!.carriedFrom).toEqual(carried);
    expect(marked.units[1]!.matchedPrevious).toBeUndefined();
    // nav: 5 shared of 15 in the union → 1/3 ≥ 0.3; whatever was there before is replaced.
    expect(marked.units[2]!.matchedPrevious).toEqual({ viewId: "view-old", headSha: "old", unitId: "g1.u2", similarity: 0.333 });
  });

  it("matches at exactly 0.3 and not just below", () => {
    // 3 shared lines, 10 in the union → 0.3.
    const at = snapshot("new", [{ path: "src/nav.ts", hunks: [{ add: [...lines("nav", 3)] }] }]);
    const atBaseline = version("b", snapshot("old", [{ path: "src/nav.ts", hunks: [{ add: lines("nav", 10) }] }]), [unit("g1.u1", ["f1.h1"])]);
    expect(markMatchedPrevious(content([unit("g1.u1", ["f1.h1"])]), at, atBaseline).units[0]!.matchedPrevious?.similarity).toBe(0.3);

    // 3 shared, 11 in the union → 0.27.
    const below = snapshot("new", [{ path: "src/nav.ts", hunks: [{ add: [...lines("nav", 3), "extra();"] }] }]);
    expect(markMatchedPrevious(content([unit("g1.u1", ["f1.h1"])]), below, atBaseline).units[0]!.matchedPrevious).toBeUndefined();
  });

  it("collapses whitespace but keeps the path and the side in the signature", () => {
    const reindented = snapshot("new", [{ path: "src/auth.ts", hunks: [{ add: lines("auth", 10).map((text) => `    ${text.replace(" ", "   ")}`) }] }]);
    expect(markMatchedPrevious(content([unit("u", ["f1.h1"])]), reindented, baseline).units[0]!.matchedPrevious?.unitId).toBe("g1.u1");

    const moved = snapshot("new", [{ path: "src/other.ts", hunks: [{ add: lines("auth", 10) }] }]);
    expect(markMatchedPrevious(content([unit("u", ["f1.h1"])]), moved, baseline).units[0]!.matchedPrevious).toBeUndefined();

    const deleted = snapshot("new", [{ path: "src/auth.ts", hunks: [{ del: lines("auth", 10) }] }]);
    expect(markMatchedPrevious(content([unit("u", ["f1.h1"])]), deleted, baseline).units[0]!.matchedPrevious).toBeUndefined();
  });
});

describe("structuralDiff (§15.3.4)", () => {
  const v1Diff = snapshot("h1", [
    { path: "a.ts", hunks: [{ add: lines("a", 10) }] },
    { path: "b.ts", hunks: [{ add: lines("b", 10) }] },
    { path: "c.ts", hunks: [{ add: lines("c", 10) }] },
    { path: "d.ts", hunks: [{ add: lines("d", 10) }] },
    { path: "e.ts", hunks: [{ add: lines("e", 10) }] },
  ]);
  const v1 = version("v1", v1Diff, [
    unit("g1.u1", ["f1.h1"], { tier: "agentic" }),
    unit("g1.u2", ["f2.h1"]),
    unit("g1.u3", ["f3.h1", "f4.h1"]),
    unit("g1.u4", ["f5.h1"]),
  ]);

  it("lists added, removed, merged and changed units, splits and merges", () => {
    const v2Diff = snapshot("h2", [
      { path: "a.ts", hunks: [{ add: lines("a", 10) }] },
      { path: "b.ts", hunks: [{ add: lines("b", 10) }] },
      { path: "c.ts", hunks: [{ add: lines("c", 10) }] },
      { path: "d.ts", hunks: [{ add: lines("d", 10) }] },
      { path: "f.ts", hunks: [{ add: lines("f", 10) }] },
    ]);
    const v2 = version("v2", v2Diff, [
      // a + b merged into one unit; a's share dominates nothing alone: pairs with the first best.
      unit("g1.u1", ["f1.h1", "f2.h1"], { tier: "human", title: "合并后的单元", selfAssessment: { level: "concern", reason: "合并后多了一处分支。", evidenceIds: [] } }),
      // c and d split out of the old g1.u3.
      unit("g1.u2", ["f3.h1"]),
      unit("g1.u3", ["f4.h1"]),
      // f is new; e is gone.
      unit("g1.u4", ["f5.h1"]),
    ]);
    const diff = structuralDiff(v1, v2);
    expect(diff.matchSource).toBe("computed");
    const byTo = new Map(diff.units.filter((row) => row.to).map((row) => [row.to!.unitId, row]));
    expect(byTo.get("g1.u1")).toMatchObject({ kind: "changed", from: { unitId: "g1.u1" }, similarity: 0.5, via: "computed" });
    expect(byTo.get("g1.u1")!.changes).toEqual(expect.arrayContaining([
      { field: "title", before: "单元 g1.u1", after: "合并后的单元" },
      // §18.12.4: an old agentic unit against a new human one is no tier change; the self-assessment is.
      { field: "selfAssessment", before: "", after: "concern" },
    ]));
    expect(byTo.get("g1.u1")!.changes!.map((change) => change.field)).not.toContain("tier");
    expect(byTo.get("g1.u2")).toMatchObject({ kind: "changed", from: { unitId: "g1.u3" }, similarity: 0.5 });
    expect(byTo.get("g1.u3")).toMatchObject({ from: { unitId: "g1.u3" }, similarity: 0.5 });
    expect(byTo.get("g1.u4")).toMatchObject({ kind: "added" });
    const byFrom = new Map(diff.units.filter((row) => !row.to).map((row) => [row.from!.unitId, row]));
    expect(byFrom.get("g1.u2")).toMatchObject({ kind: "merged", into: ["g1.u1"] });
    expect(byFrom.get("g1.u4")).toMatchObject({ kind: "removed" });
    expect(diff.splits).toEqual([{ fromUnitId: "g1.u3", toUnitIds: ["g1.u2", "g1.u3"] }]);
    expect(diff.merges).toEqual([{ toUnitId: "g1.u1", fromUnitIds: ["g1.u1", "g1.u2"] }]);
    expect(diff.counts).toEqual({ unchanged: 1, changed: 2, added: 1, removed: 1, merged: 1 });
  });

  it("reuses the newer view's own pairing when it points at the older view, and recomputes across a version in between", () => {
    const shared = snapshot("h", [
      { path: "a.ts", hunks: [{ add: lines("a", 10) }] },
      { path: "b.ts", hunks: [{ add: lines("b", 10) }] },
    ]);
    const version1 = version("v1", shared, [unit("g1.u1", ["f1.h1"]), unit("g1.u2", ["f2.h1"])]);
    // Version 2 swapped the unit ids; version 3 was paired against version 2 when it was normalized.
    const version2 = version("v2", shared, [unit("g1.u1", ["f2.h1"]), unit("g1.u2", ["f1.h1"])]);
    const version3 = version("v3", shared, [
      unit("g1.u1", ["f1.h1"], { matchedPrevious: { viewId: "v2", headSha: "h", unitId: "g1.u2", similarity: 1 } }),
      unit("g1.u2", ["f2.h1"], { carriedFrom: { viewId: "v2", headSha: "h", unitId: "g1.u1" } }),
    ]);

    const twoToThree = structuralDiff(version2, version3);
    expect(twoToThree.matchSource).toBe("stored");
    expect(twoToThree.units.map((row) => [row.to?.unitId, row.from?.unitId, row.via])).toEqual([
      ["g1.u1", "g1.u2", "matched"],
      ["g1.u2", "g1.u1", "carried"],
    ]);

    // 1 → 3 must not chain through version 2's ids: computed against version 1 itself.
    const oneToThree = structuralDiff(version1, version3);
    expect(oneToThree.matchSource).toBe("computed");
    expect(oneToThree.units.map((row) => [row.to?.unitId, row.from?.unitId, row.via])).toEqual([
      ["g1.u1", "g1.u1", "computed"],
      ["g1.u2", "g1.u2", "computed"],
    ]);
    expect(oneToThree.counts.unchanged).toBe(2);
  });
});

describe("rangeDiff (§15.3.4)", () => {
  it("compares the two patches file by file: lines added, lines taken back, files entering and leaving the MR", () => {
    const from = snapshot("h1", [
      { path: "keep.ts", hunks: [{ add: ["same();"] }] },
      { path: "edit.ts", hunks: [{ add: ["one();", "two();"], del: ["old();"] }] },
      { path: "dropped.ts", hunks: [{ add: ["dropped();"] }] },
    ]);
    const to = snapshot("h2", [
      { path: "added.ts", hunks: [{ add: ["added();"] }], change: "added", oldPath: null },
      { path: "edit.ts", hunks: [{ add: ["one();", "three();"], del: ["old();", "older();"] }] },
      { path: "keep.ts", hunks: [{ add: ["same();"] }] },
    ]);
    const result = rangeDiff(from, to);
    expect(result.unchangedFiles).toBe(1);
    expect(result.files.map((file) => [file.path, file.status, file.addedLines, file.revertedLines])).toEqual([
      ["added.ts", "added_to_mr", 1, 0],
      ["dropped.ts", "removed_from_mr", 0, 1],
      ["edit.ts", "changed", 2, 1],
    ]);
    const edit = result.files.find((file) => file.path === "edit.ts")!;
    expect(edit.added).toEqual([{ kind: "del", text: "older();", count: 1 }, { kind: "add", text: "three();", count: 1 }]);
    expect(edit.reverted).toEqual([{ kind: "add", text: "two();", count: 1 }]);
    expect(edit).toMatchObject({ fromFileId: "f2", toFileId: "f2" });
  });
});

describe("rangeDiff with incomplete snapshots (§15.3.4, !185 review)", () => {
  const withFile = (headSha: string, patch: Partial<DiffFile>, add: string[] = []) => {
    const diff = snapshot(headSha, [{ path: "logo.png", hunks: add.length ? [{ add }] : [] }]);
    diff.files[0] = { ...diff.files[0]!, ...patch };
    return diff;
  };

  it("never counts a binary file both versions touch as unchanged", () => {
    const result = rangeDiff(withFile("h1", { binary: true }), withFile("h2", { binary: true }));
    expect(result.unchangedFiles).toBe(0);
    expect(result.files).toEqual([expect.objectContaining({ path: "logo.png", status: "undetermined", binary: true, addedLines: 0, revertedLines: 0 })]);
  });

  it("keeps a truncated file: changed when its kept lines or its counts differ, undetermined otherwise", () => {
    const kept = ["a();", "b();"];
    const same = rangeDiff(
      withFile("h1", { truncated: true, additions: 900 }, kept),
      withFile("h2", { truncated: true, additions: 900 }, kept),
    );
    expect(same.unchangedFiles).toBe(0);
    expect(same.files[0]).toMatchObject({ status: "undetermined", truncated: true });
    const grown = rangeDiff(
      withFile("h1", { truncated: true, additions: 900 }, kept),
      withFile("h2", { truncated: true, additions: 950 }, kept),
    );
    expect(grown.files[0]).toMatchObject({ status: "changed", truncated: true, addedLines: 0, revertedLines: 0 });
  });
});

describe("reviewViewVersions (§15.3.3)", () => {
  it("numbers the versions of a generation by creation, oldest first, the newest current", () => {
    const row = (id: string, createdAt: string, patch: Partial<ReviewViewRecord> = {}): ReviewViewRecord => ({
      id,
      projectId: 1,
      mergeRequestIid: 2,
      generation: 1,
      headSha: `head-${id}`,
      baseSha: "b",
      startSha: "b",
      reviewTaskId: "r",
      status: "READY",
      schemaVersion: 1,
      createdAt,
      updatedAt: createdAt,
      ...patch,
    });
    const versions = reviewViewVersions([
      row("c", "2026-11-03T00:00:00.000Z", { status: "GENERATING" }),
      row("a", "2026-11-01T00:00:00.000Z", { status: "SUPERSEDED", readyAt: "2026-11-01T01:00:00.000Z", stats: { units: 30, humanUnits: 0, hunks: 1, changedLines: 1, evidence: 0, unverified: 0 } }),
      row("b", "2026-11-02T00:00:00.000Z"),
    ]);
    expect(versions.map((entry) => [entry.id, entry.version, entry.status, entry.units, entry.current])).toEqual([
      ["a", 1, "SUPERSEDED", 30, false],
      ["b", 2, "READY", null, false],
      ["c", 3, "GENERATING", null, true],
    ]);
    expect(versions[0]!.readyAt).toBe("2026-11-01T01:00:00.000Z");
  });
});

describe("the ordered sample, two production versions (§15.3.1, §15.3.4, §15.6)", () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/review-view-compare/sample-versions.json", import.meta.url), "utf8")) as {
    versions: Array<{ id: string; headSha: string; diff: DiffSnapshot; view: NormalizedReviewView }>;
  };
  const [older, newer] = fixture.versions.map((entry) => ({ id: entry.id, headSha: entry.headSha, diff: entry.diff, view: entry.view })) as [ComparableView, ComparableView];

  it("pairs 20 of the 22 new units; the two new ones are RouterNav's lock and the AppIndex entry", () => {
    expect(older.view.units).toHaveLength(30);
    expect(newer.view.units).toHaveLength(22);
    const marked = markMatchedPrevious(newer.view, newer.diff, older);
    const matched = marked.units.filter((item) => item.matchedPrevious);
    expect(matched).toHaveLength(20);
    expect(marked.units.filter((item) => !item.matchedPrevious).map((item) => item.unitId)).toEqual(["g1.u5", "g1.u6"]);
    expect(matched.every((item) => item.matchedPrevious!.viewId === older.id && item.matchedPrevious!.similarity >= 0.3)).toBe(true);
    expect(marked.units.find((item) => item.unitId === "g1.u1")?.matchedPrevious).toMatchObject({ unitId: "g1.u1", similarity: 0.453 });
  });

  it("finds the merge into the new g1.u1 and exactly one old unit without a successor", () => {
    const diff = structuralDiff(older, newer);
    expect(diff.merges.find((merge) => merge.toUnitId === "g1.u1")?.fromUnitIds).toEqual(["g1.u1", "g1.u4", "g2.u1"]);
    expect(diff.units.filter((row) => row.kind === "removed").map((row) => row.from?.unitId)).toEqual(["g3.u3"]);
    expect(diff.counts.added).toBe(2);
    expect(diff.counts.unchanged + diff.counts.changed).toBe(20);
  });

  it("range-diff: 7 of 66 files changed, RouterNav.vue entered the MR, AppIndex.vue +19 −17", () => {
    expect(newer.diff.files).toHaveLength(66);
    const result = rangeDiff(older.diff, newer.diff);
    expect(result.files).toHaveLength(7);
    expect(result.files.filter((file) => file.status === "added_to_mr").map((file) => file.path)).toEqual(["src/demo/part-7.vue"]);
    expect(result.files.find((file) => file.path === "src/demo/part-6.vue")).toMatchObject({ addedLines: 19, revertedLines: 17 });
    // The other five each move 1–6 lines either way.
    expect(result.files.filter((file) => file.status === "changed").map((file) => [file.path, file.addedLines, file.revertedLines])).toEqual([
      ["src/demo/part-1.vue", 1, 6],
      ["src/demo/part-2.ts", 3, 0],
      ["src/demo/part-3.vue", 5, 3],
      ["src/demo/part-4.vue", 1, 4],
      ["src/demo/part-5.ts", 3, 0],
      ["src/demo/part-6.vue", 19, 17],
    ]);
  });
});
