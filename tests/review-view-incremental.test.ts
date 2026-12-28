import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { DiffHunk, DiffSnapshot, NormalizedReviewView, ReviewViewResponse } from "../packages/shared/src/index.ts";

import {
  hunkFingerprint,
  matchFindings,
  parseLineMapping,
  planIncrementalReviewView,
  codeHunkInfos,
  matchHunks,
  type IncrementalBaseline,
  type IncrementalDecision,
  type IncrementalFinding,
  type IncrementalPlan,
  type LineMapper,
} from "../apps/server/src/modules/review-view/incremental.ts";
import { normalizeReviewView } from "../apps/server/src/modules/review-view/normalize.ts";

/**
 * review-view-design §16.3, the pure half: hunk fingerprints, the line map
 * between two heads, and which baseline groups and units carry over.
 *
 * The baseline is the multi-group sample: g1「目录服务端」(u1 on
 * revoke.ts f3.h1; u2 on f3.h2 + url.ts + repo.ts), g2「目录界面」(u1 on
 * SharePage f5.h1 + api.ts + useShareLink.ts; u2 on SharePage f5.h2) and the
 * generated g3.
 */

const sample = JSON.parse(readFileSync(
  new URL("../apps/web/src/views/review/fixtures/sample-review-view-multi-group.json", import.meta.url),
  "utf8",
)) as ReviewViewResponse;
const BASE_HEAD = sample.diff!.headSha;
const NEW_HEAD = "f".repeat(40);
const BUDGET = { maxChangedLines: 1500, maxFiles: 40 };

function baseline(patch: (view: NormalizedReviewView) => void = () => undefined, findings: IncrementalFinding[] = []): IncrementalBaseline {
  const view = structuredClone(sample.content!);
  patch(view);
  return { viewId: "view-1", headSha: BASE_HEAD, schemaVersion: 1, diff: structuredClone(sample.diff!), view, findings };
}

/** The sample diff on a new head, after `mutate`; hunk ids are renumbered per file like the server does. */
function newDiff(mutate: (diff: DiffSnapshot) => void = () => undefined): DiffSnapshot {
  const diff = structuredClone(sample.diff!);
  diff.headSha = NEW_HEAD;
  mutate(diff);
  diff.files.forEach((file, fileIndex) => {
    file.fileId = `f${fileIndex + 1}`;
    file.hunks.forEach((hunk, hunkIndex) => {
      hunk.hunkId = `${file.fileId}.h${hunkIndex + 1}`;
    });
  });
  return diff;
}

function file(diff: DiffSnapshot, path: string) {
  return diff.files.find((candidate) => (candidate.newPath ?? candidate.oldPath) === path)!;
}

/** Shifts a hunk and its line numbers down by `by` new-side lines. */
function shift(hunk: DiffHunk, by: number): void {
  hunk.newStart += by;
  for (const line of hunk.lines ?? []) {
    if (line.newLine !== undefined) line.newLine += by;
  }
}

function addedHunk(newStart: number, texts: string[]): DiffHunk {
  return {
    hunkId: "new",
    oldStart: newStart - 1,
    oldLines: 0,
    newStart,
    newLines: texts.length,
    header: "",
    lines: texts.map((text, index) => ({ kind: "add" as const, newLine: newStart + index, text })),
  };
}

const identity: LineMapper = { mapLine: (path, line) => ({ path, line }), mapPath: (path) => path };

function plan(input: Partial<Parameters<typeof planIncrementalReviewView>[0]> & { diff: DiffSnapshot }): IncrementalDecision {
  return planIncrementalReviewView({
    baseline: baseline(),
    findings: [],
    lineMapper: identity,
    budget: BUDGET,
    maxChangedRatio: 0.5,
    schemaVersion: 1,
    ...input,
  });
}

function incremental(decision: IncrementalDecision): IncrementalPlan {
  if (decision.kind !== "incremental") throw new Error(`expected incremental, got full: ${decision.reason}`);
  return decision.plan;
}

describe("hunk fingerprints (§16.3)", () => {
  const hunk = (newStart: number, lines: Array<[kind: "add" | "del" | "context", text: string]>): DiffHunk => ({
    hunkId: "f1.h1", oldStart: newStart, oldLines: 0, newStart, newLines: 0, header: "",
    lines: lines.map(([kind, text], index) => ({ kind, text, newLine: newStart + index, oldLine: newStart + index })),
  });

  it("ignores line numbers, context lines and trailing whitespace", () => {
    const original = hunk(10, [["context", "a"], ["del", "b"], ["add", "c"]]);
    expect(hunkFingerprint("x.ts", hunk(42, [["context", "other"], ["del", "b  "], ["add", "c\t"]]))).toBe(hunkFingerprint("x.ts", original));
  });

  it("changes when a changed line, its kind or the path changes", () => {
    const original = hunkFingerprint("x.ts", hunk(10, [["del", "b"], ["add", "c"]]));
    expect(hunkFingerprint("x.ts", hunk(10, [["del", "b"], ["add", "c2"]]))).not.toBe(original);
    expect(hunkFingerprint("x.ts", hunk(10, [["add", "b"], ["add", "c"]]))).not.toBe(original);
    expect(hunkFingerprint("y.ts", hunk(10, [["del", "b"], ["add", "c"]]))).not.toBe(original);
    // Leading whitespace is content: indentation changes are real changes.
    expect(hunkFingerprint("x.ts", hunk(10, [["del", "b"], ["add", "  c"]]))).not.toBe(original);
  });

  it("pairs a repeated snippet only as often as it appears on both sides", () => {
    const repeated = (diff: DiffSnapshot) => {
      const target = file(diff, "src/ui/catalog/CatalogPage.tsx");
      target.hunks.push(structuredClone(target.hunks[0]!));
    };
    const old = newDiff(repeated);
    const current = newDiff();
    const matched = matchHunks(codeHunkInfos(old), codeHunkInfos(current));
    // f5.h1 and its copy share a fingerprint; the new head has it once.
    expect([...matched.entries()].filter(([, to]) => to === "f5.h1")).toHaveLength(1);
    expect(matched.size).toBe(codeHunkInfos(current).length);
  });
});

describe("line mapping between heads (§16.3)", () => {
  const mapper = parseLineMapping([
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1..2 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -2,0 +3,2 @@",
    "+one",
    "+two",
    "@@ -10,2 +12 @@",
    "-x",
    "-y",
    "+z",
    "diff --git a/old.ts b/new.ts",
    "similarity index 90%",
    "rename from old.ts",
    "rename to new.ts",
    "--- a/old.ts",
    "+++ b/new.ts",
    "@@ -5 +5 @@",
    "-a",
    "+b",
    "diff --git a/gone.ts b/gone.ts",
    "deleted file mode 100644",
    "--- a/gone.ts",
    "+++ /dev/null",
    "@@ -1,3 +0,0 @@",
    "-a",
    "diff --git a/moved.ts b/renamed.ts",
    "similarity index 100%",
    "rename from moved.ts",
    "rename to renamed.ts",
    "",
  ].join("\n"));

  it("shifts lines below an insertion and keeps lines above it", () => {
    expect(mapper.mapLine("src/a.ts", 1)).toEqual({ path: "src/a.ts", line: 1 });
    expect(mapper.mapLine("src/a.ts", 2)).toEqual({ path: "src/a.ts", line: 2 });
    expect(mapper.mapLine("src/a.ts", 3)).toEqual({ path: "src/a.ts", line: 5 });
    expect(mapper.mapLine("src/a.ts", 9)).toEqual({ path: "src/a.ts", line: 11 });
  });

  it("has no counterpart for a changed line, and nets out a replacement below it", () => {
    expect(mapper.mapLine("src/a.ts", 10)).toBeUndefined();
    expect(mapper.mapLine("src/a.ts", 11)).toBeUndefined();
    // +2 from the insertion, -1 from replacing two lines with one.
    expect(mapper.mapLine("src/a.ts", 12)).toEqual({ path: "src/a.ts", line: 13 });
  });

  it("follows renames and drops deleted files", () => {
    expect(mapper.mapLine("old.ts", 4)).toEqual({ path: "new.ts", line: 4 });
    expect(mapper.mapLine("old.ts", 5)).toBeUndefined();
    expect(mapper.mapLine("moved.ts", 7)).toEqual({ path: "renamed.ts", line: 7 });
    expect(mapper.mapPath("gone.ts")).toBeUndefined();
    expect(mapper.mapLine("gone.ts", 1)).toBeUndefined();
    expect(mapper.mapLine("untouched.ts", 99)).toEqual({ path: "untouched.ts", line: 99 });
  });
});

describe("planning an incremental recompute (§16.3)", () => {
  it("carries every group whole when only line numbers moved", () => {
    // Two lines inserted above everything in SharePage.tsx: f5's hunks move down, and the insertion is a new hunk.
    const diff = newDiff((draft) => {
      const target = file(draft, "src/ui/catalog/CatalogPage.tsx");
      target.hunks.forEach((hunk) => shift(hunk, 2));
      target.hunks.unshift(addedHunk(1, ["import { a } from \"./a\";", "import { b } from \"./b\";"]));
    });
    const lineMapper = parseLineMapping([
      "--- a/src/ui/catalog/CatalogPage.tsx",
      "+++ b/src/ui/catalog/CatalogPage.tsx",
      "@@ -0,0 +1,2 @@",
      "+import { a } from \"./a\";",
      "+import { b } from \"./b\";",
    ].join("\n"));
    const result = incremental(plan({ diff, lineMapper }));

    expect(result.groups.map((group) => [group.baselineGroupId, group.carriedUnits.map((unit) => unit.carriedFrom.unitId), group.rerunHunkIds])).toEqual([
      ["g1", ["g1.u1", "g1.u2"], []],
      // The inserted hunk is in SharePage.tsx, which g2 holds: it is that group's only rerun.
      ["g2", ["g2.u1", "g2.u2"], ["f5.h1"]],
    ]);
    expect(result).toMatchObject({ totalHunks: 9, carriedHunks: 8, carriedUnits: 4, unassignedHunkIds: [] });

    const g2 = result.groups[1]!.carriedAnswer!;
    const u1 = g2.units.find((unit) => unit.unitId === "k.u1")!;
    // Hunk ids are the new head's; the key line and the source evidence moved down with the code.
    expect(u1.hunkIds).toEqual(["f5.h2", "f6.h1", "f7.h1"]);
    expect(u1.keyLines[0]).toMatchObject({ path: "src/ui/catalog/CatalogPage.tsx", line: 18 });
    expect(g2.evidence.find((item) => item.id === "k.e1")).toMatchObject({ kind: "source", startLine: 17, endLine: 18 });
    // api.ts is untouched between the heads: its evidence keeps its lines.
    expect(g2.evidence.find((item) => item.id === "k.e2")).toMatchObject({ kind: "source", path: "src/ui/catalog/catalog-api.ts", startLine: 4, endLine: 6 });
    expect(u1.narrative.facts.some((segment) => segment.evidenceId === "k.e1")).toBe(true);
  });

  it("carries the §15 fields: cites, dependencies, risks and the group's reading order survive normalization", async () => {
    const diff = newDiff();
    const result = incremental(plan({
      diff,
      baseline: baseline((view) => {
        const u1 = view.units.find((unit) => unit.unitId === "g2.u1")!;
        u1.narrative.facts = [{ text: "SharePage 区分两种状态", evidenceId: "g2.e1", cites: ["g2.e2"] }];
        u1.risks = [{ kind: "subtle", note: "旧链接", evidenceIds: ["g2.e2"] }];
        u1.fileIds = ["f9"];
        const u2 = view.units.find((unit) => unit.unitId === "g2.u2")!;
        u2.dependsOn = ["g2.u1"];
        view.readingOrder = ["g1.u1", "g1.u2", "g2.u2", "g2.u1", "g3.u1"];
      }),
    }));
    const answer = result.groups[1]!.carriedAnswer!;
    expect(answer.readingOrder).toEqual(["k.u2", "k.u1"]);
    const u1 = answer.units.find((unit) => unit.unitId === "k.u1")!;
    expect(u1.narrative.facts[0]).toEqual({ text: "SharePage 区分两种状态", evidenceId: "k.e1", cites: ["k.e2"] });
    expect(u1.risks).toEqual([{ kind: "subtle", note: "旧链接", evidenceIds: ["k.e2"] }]);
    // File ids are the baseline snapshot's numbering: never carried.
    expect(u1.fileIds).toBeUndefined();
    expect(answer.units.find((unit) => unit.unitId === "k.u2")!.dependsOn).toEqual(["k.u1"]);

    const check = async () => ({ verified: true });
    const verifier = { source: check, doc: check, history: check, ticket: check, graph: check, finding: check };
    const normalized = await normalizeReviewView(answer, diff, {
      generation: 1, lifecycle: { status: "OPEN", generation: 1, headSha: diff.headSha }, findings: [],
    }, verifier, { hunkScope: new Set(answer.units.flatMap((unit) => unit.hunkIds)), carried: true });
    const carried = normalized.content!.units.find((unit) => unit.unitId === "k.u1")!;
    expect(carried.narrative.facts[0]!.cites).toEqual(["k.e2"]);
    expect(normalized.content!.readingOrder).toEqual(["k.u2", "k.u1"]);
  });

  it("carries a baseline group's dependsOn (§18.13.2), by baseline group ids", () => {
    const diff = newDiff();
    const result = incremental(plan({
      diff,
      baseline: baseline((view) => {
        view.groups[1]!.dependsOn = ["g1"];
      }),
    }));
    expect(result.groups.map((group) => [group.baselineGroupId, group.dependsOn])).toContainEqual(["g2", ["g1"]]);
    expect(result.groups.find((group) => group.baselineGroupId === "g1")!.dependsOn).toBeUndefined();
  });

  it("carries the self-assessment with its own evidence and the server's adjustment (§18.12)", async () => {
    const diff = newDiff();
    const result = incremental(plan({
      diff,
      baseline: baseline((view) => {
        const u1 = view.units.find((unit) => unit.unitId === "g2.u1")!;
        // g2.e1 is cited by nothing else: only the self-assessment keeps it alive.
        u1.selfAssessment = {
          level: "concern",
          reason: "看过了，没问题。",
          evidenceIds: ["g2.e1"],
          adjusted: { from: "clean", reasons: ["建议是「要修改」"] },
        };
      }),
    }));
    const answer = result.groups[1]!.carriedAnswer!;
    expect(answer.evidence.map((item) => item.id)).toContain("k.e1");
    expect(answer.units.find((unit) => unit.unitId === "k.u1")!.selfAssessment).toMatchObject({ evidenceIds: ["k.e1"] });

    const check = async () => ({ verified: true });
    const verifier = { source: check, doc: check, history: check, ticket: check, graph: check, finding: check };
    const normalized = await normalizeReviewView(answer, diff, {
      generation: 1, lifecycle: { status: "OPEN", generation: 1, headSha: diff.headSha }, findings: [],
    }, verifier, { hunkScope: new Set(answer.units.flatMap((unit) => unit.hunkIds)), carried: true });
    expect(normalized.validation.repairs.filter((issue) => issue.rule.startsWith("V19"))).toEqual([]);
    expect(normalized.content!.units.find((unit) => unit.unitId === "k.u1")!.selfAssessment).toEqual({
      level: "concern",
      reason: "看过了，没问题。",
      evidenceIds: ["k.e1"],
      adjusted: { from: "clean", reasons: ["建议是「要修改」"] },
    });
  });

  it("keeps carried units of a view made before §18.12「未自评」: no agent looked at them again", async () => {
    const diff = newDiff();
    const result = incremental(plan({
      diff,
      baseline: baseline((view) => {
        for (const unit of view.units) delete unit.selfAssessment;
      }),
    }));
    const answer = result.groups[1]!.carriedAnswer!;
    const check = async () => ({ verified: true });
    const verifier = { source: check, doc: check, history: check, ticket: check, graph: check, finding: check };
    const normalized = await normalizeReviewView(answer, diff, {
      generation: 1, lifecycle: { status: "OPEN", generation: 1, headSha: diff.headSha }, findings: [],
    }, verifier, { hunkScope: new Set(answer.units.flatMap((unit) => unit.hunkIds)), carried: true });
    expect(normalized.validation.repairs.map((issue) => issue.rule)).not.toContain("V19.missing");
    expect(normalized.content!.units.every((unit) => unit.selfAssessment === undefined)).toBe(true);
  });

  it("reruns only the unit whose hunk changed, and keeps the rest of its group", () => {
    // One changed line in revoke.ts f3.h2 (g1.u2) differs.
    const diff = newDiff((draft) => {
      const hunk = file(draft, "src/service/catalog/catalog-edit.ts").hunks[1]!;
      const changed = hunk.lines!.find((line) => line.kind !== "context")!;
      changed.text = `${changed.text} // changed`;
    });
    const result = incremental(plan({ diff }));

    expect(result.groups.map((group) => [group.baselineGroupId, group.carriedUnits.map((unit) => unit.carriedFrom.unitId), group.rerunHunkIds])).toEqual([
      // u2's other hunks did not change, but a unit is carried only whole.
      ["g1", ["g1.u1"], ["f2.h1", "f3.h2", "f4.h1"]],
      ["g2", ["g2.u1", "g2.u2"], []],
    ]);
    expect(result.groups[0]!.hunkIds).toEqual(["f2.h1", "f3.h1", "f3.h2", "f4.h1"]);
  });

  it("files a new hunk with its file's group, else its directory's, else leaves it to a small plan", () => {
    const diff = newDiff((draft) => {
      draft.files.push(
        { ...structuredClone(file(draft, "src/service/catalog/catalog-read.ts")), newPath: "src/service/catalog/catalog-audit.ts", hunks: [addedHunk(1, ["export const audit = 1;"])] },
        { ...structuredClone(file(draft, "src/service/catalog/catalog-read.ts")), newPath: "docs/revoke.md", hunks: [addedHunk(1, ["# 撤销"])] },
      );
      draft.files.sort((left, right) => (left.newPath ?? "").localeCompare(right.newPath ?? ""));
    });
    const result = incremental(plan({ diff, maxChangedRatio: 0.9 }));
    const audit = codeHunkInfos(diff).find((hunk) => hunk.path === "src/service/catalog/catalog-audit.ts")!.hunkId;
    const docs = codeHunkInfos(diff).find((hunk) => hunk.path === "docs/revoke.md")!.hunkId;

    expect(result.groups[0]!.rerunHunkIds).toEqual([audit]);
    expect(result.unassignedHunkIds).toEqual([docs]);
  });

  it("does not file a new hunk into a group whose rerun would exceed one round's budget", () => {
    const diff = newDiff((draft) => {
      draft.files.push({ ...structuredClone(file(draft, "src/service/catalog/catalog-read.ts")), newPath: "src/service/catalog/catalog-large.ts", hunks: [addedHunk(1, Array.from({ length: 30 }, (_, index) => `line ${index}`))] });
    });
    const result = incremental(plan({ diff, budget: { maxChangedLines: 20, maxFiles: 40 }, maxChangedRatio: 0.9 }));
    expect(result.groups[0]!.rerunHunkIds).toEqual([]);
    expect(result.unassignedHunkIds).toHaveLength(1);
  });

  it("reruns a unit whose evidence points at a line that changed between the heads", () => {
    // g1.e1 cites revoke.ts 14–15; line 15 changed outside any MR hunk.
    const lineMapper = parseLineMapping(["--- a/src/service/catalog/catalog-edit.ts", "+++ b/src/service/catalog/catalog-edit.ts", "@@ -15 +15 @@", "-x", "+y"].join("\n"));
    const result = incremental(plan({ diff: newDiff(), lineMapper }));
    expect(result.groups[0]!.carriedUnits.map((unit) => unit.carriedFrom.unitId)).toEqual(["g1.u2"]);
    expect(result.groups[0]!.rerunHunkIds).toEqual(["f3.h1"]);
  });

  it("reruns a unit when a line inside a cited range was replaced, even with the same line count", () => {
    // g2.e1 cites SharePage.tsx 15–16; line 16 is replaced one for one, so both ends still map at the same distance.
    const inside = parseLineMapping(["--- a/src/ui/catalog/CatalogPage.tsx", "+++ b/src/ui/catalog/CatalogPage.tsx", "@@ -16 +16 @@", "-x", "+y"].join("\n"));
    expect(incremental(plan({ diff: newDiff(), lineMapper: inside })).groups[1]!.carriedUnits.map((unit) => unit.carriedFrom.unitId)).toEqual(["g2.u2"]);
    // The same for a flow anchor, here over 14–17 with line 15 replaced.
    const withFlow = baseline((view) => {
      const unit = view.units.find((candidate) => candidate.unitId === "g1.u1")!;
      unit.flow = { subject: "撤销", anchor: { path: "src/service/catalog/catalog-edit.ts", startLine: 12, endLine: 16 }, before: [], after: [] };
    });
    const flowInside = parseLineMapping(["--- a/src/service/catalog/catalog-edit.ts", "+++ b/src/service/catalog/catalog-edit.ts", "@@ -13 +13 @@", "-x", "+y"].join("\n"));
    expect(incremental(plan({ diff: newDiff(), baseline: withFlow, lineMapper: flowInside })).groups[0]!.carriedUnits.map((unit) => unit.carriedFrom.unitId))
      .toEqual(["g1.u2"]);
  });

  it("maps carried finding references to this review's indexes", () => {
    const withFindings = baseline((view) => {
      view.evidence.push(
        { id: "g1.e8", kind: "finding", label: "Review 发现 #1", findingIndex: 0, verification: "verified" },
      );
      const unit = view.units.find((candidate) => candidate.unitId === "g1.u1")!;
      unit.narrative.facts.push({ text: "沿用的发现", evidenceId: "g1.e8" });
      unit.suggestion.items[0]!.findingIndexes = [0];
    }, [
      { category: "issue", severity: "high", title: "撤销未鉴权", location: { path: "src/service/catalog/catalog-edit.ts", line: 13 } },
    ]);
    // This review raised the first finding again, as its second.
    const findings: IncrementalFinding[] = [
      { category: "suggestion", severity: "low", title: "别处", location: { path: "src/ui/catalog/catalog-api.ts", line: 99 } },
      { category: "issue", severity: "high", title: "撤销未鉴权", location: { path: "src/service/catalog/catalog-edit.ts", line: 13 } },
    ];
    const result = incremental(plan({ diff: newDiff(), baseline: withFindings, findings }));
    const answer = result.groups[0]!.carriedAnswer!;
    const unit = answer.units.find((candidate) => candidate.unitId === "k.u1")!;

    expect(answer.evidence.find((item) => item.id === "k.e8")).toMatchObject({ kind: "finding", findingIndex: 1 });
    expect(unit.narrative.facts.at(-1)).toEqual({ text: "沿用的发现", evidenceId: "k.e8" });
    expect(unit.suggestion.items[0]!.findingIndexes).toEqual([1]);
  });

  it.each(["evidence", "suggestion"])("recomputes an unchanged unit when its %s refers to a retired finding", (link) => {
    const previous = baseline((view) => {
      const unit = view.units.find((candidate) => candidate.unitId === "g1.u1")!;
      if (link === "evidence") {
        view.evidence.push({ id: "g1.e8", kind: "finding", label: "Review 发现 #1", findingIndex: 0, verification: "verified" });
        unit.narrative.facts.push({ text: "需要修改命名", evidenceId: "g1.e8" });
      } else {
        unit.suggestion.items[0]!.findingIndexes = [0];
      }
    }, [{ category: "suggestion", severity: "low", title: "命名" }]);
    const result = incremental(plan({ diff: newDiff(), baseline: previous, findings: [] }));
    expect(result.groups[0]!.rerunHunkIds).toEqual(["f3.h1"]);
    expect(result.groups[0]!.carriedUnits.map((unit) => unit.carriedFrom.unitId)).toEqual(["g1.u2"]);
    expect(result.groups[1]!.rerunHunkIds).toEqual([]);
  });

  it("reruns a unit the review raised a new finding on", () => {
    const findings: IncrementalFinding[] = [
      { category: "issue", severity: "high", title: "新问题", location: { path: "src/ui/catalog/CatalogPage.tsx", line: 54 } },
    ];
    const result = incremental(plan({ diff: newDiff(), findings }));
    expect(result.groups[1]!.carriedUnits.map((unit) => unit.carriedFrom.unitId)).toEqual(["g2.u1"]);
    expect(result.groups[1]!.rerunHunkIds).toEqual(["f5.h2"]);
  });

  it("never carries the server's synthetic units", () => {
    const failed = baseline((view) => {
      const unit = view.units.find((candidate) => candidate.unitId === "g2.u2")!;
      unit.synthetic = true;
    });
    const result = incremental(plan({ diff: newDiff(), baseline: failed }));
    expect(result.groups[1]!.rerunHunkIds).toEqual(["f5.h2"]);
  });
});

describe("falling back to a full recompute (§16.3)", () => {
  it("when the baseline's schema version differs", () => {
    expect(plan({ diff: newDiff(), baseline: { ...baseline(), schemaVersion: 2 } })).toMatchObject({ kind: "full" });
  });

  it("when more hunks need organizing than the ratio allows", () => {
    // Every hunk of g2 changes: 4 of 8 code hunks.
    const diff = newDiff((draft) => {
      for (const path of ["src/ui/catalog/CatalogPage.tsx", "src/ui/catalog/catalog-api.ts", "src/ui/catalog/catalog-state.ts"]) {
        for (const hunk of file(draft, path).hunks) {
          const added = hunk.lines!.find((line) => line.kind === "add")!;
          added.text = `${added.text} // v2`;
        }
      }
    });
    const full = plan({ diff, maxChangedRatio: 0.4 });
    expect(full).toMatchObject({ kind: "full" });
    expect((full as { reason: string }).reason).toContain("50%（4/8）");
    // The threshold itself still counts as incremental.
    expect(plan({ diff, maxChangedRatio: 0.5 }).kind).toBe("incremental");
  });

  it("when no unit can be carried", () => {
    const diff = newDiff((draft) => {
      for (const target of draft.files.filter((candidate) => !candidate.generated)) {
        for (const hunk of target.hunks) {
          const changed = hunk.lines!.find((line) => line.kind !== "context")!;
          changed.text = `${changed.text} // v2`;
        }
      }
    });
    expect(plan({ diff, maxChangedRatio: 1 })).toEqual({ kind: "full", reason: "上一版视图没有任何单元可以沿用" });
  });
});

describe("matching findings (§16.3)", () => {
  it("matches by category, severity, title and file, each new finding once", () => {
    const finding = (title: string, path = "a.ts"): IncrementalFinding => ({ category: "issue", severity: "high", title, location: { path, line: 1 } });
    expect([...matchFindings(
      [finding("x"), finding("x"), finding("y", "b.ts"), finding("z")],
      [finding("z"), finding("x"), finding("y", "c.ts")],
    ).entries()]).toEqual([[0, 1], [3, 0]]);
  });
});
