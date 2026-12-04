import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { DiffFile, ReviewViewResponse, VerifiedEvidence } from "../packages/shared/src/index.ts";

import {
  adoptPayload,
  adoptSubmitState,
  annotationLabel,
  closedBanner,
  decisionProgress,
  dockState,
  evidenceSourceUrl,
  fileSegments,
  findingLinks,
  assessmentOf,
  needsAttention,
  hunkAnnotations,
  indexReview,
  initialDrafts,
  primaryAction,
  projectPathOf,
  readViewerState,
  regenerateState,
  resolveDepth,
  resolveUnit,
  reviewViewStatusLabel,
  splitPairs,
  staleBanner,
  trailingUnchangedLines,
  unitEvidenceIds,
  unitFiles,
  viewedEditable,
  viewedProgress,
  fileSourceUrl,
  hasReviewViewEntry,
  viewerStorageKey,
  writeViewerState,
} from "../apps/web/src/views/review/model.ts";

/** The design sample doubles as the B1 fixture and the console's dev fixture. */
function sample(): ReviewViewResponse {
  const raw = readFileSync(new URL("../apps/web/src/views/review/fixtures/sample-review-view.json", import.meta.url), "utf8");
  return JSON.parse(raw) as ReviewViewResponse;
}

function ready() {
  const response = sample();
  const content = response.content!;
  const diff = response.diff!;
  const index = indexReview(diff, content);
  const unit = (id: string) => content.units.find((candidate) => candidate.unitId === id)!;
  const file = (id: string) => diff.files.find((candidate) => candidate.fileId === id)!;
  return { response, content, diff, index, unit, file };
}

function makeFile(overrides: Partial<DiffFile>): DiffFile {
  return {
    fileId: "f9",
    oldPath: "a.ts",
    newPath: "a.ts",
    change: "modified",
    binary: false,
    generated: false,
    additions: 0,
    deletions: 0,
    hunks: [],
    truncated: false,
    oldLineCount: null,
    newLineCount: null,
    ...overrides,
  };
}

describe("review view: sidebar groups and decision progress", () => {
  it("tags every unit with the agent's self-assessment, 未自评 or 生成 (§18.12)", () => {
    const { content } = ready();
    expect(content.units.map((unit) => [unit.unitId, assessmentOf(unit), needsAttention(unit)])).toEqual([
      ["u1", "concern", true],
      ["u2", "concern", true],
      ["u3", "defect", true],
      ["u4", "clean", false],
      ["u5", "clean", false],
      ["u6", "generated", false],
    ]);
    // An old view: no self-assessment; its human tier still asks for attention, agentic does not, both are read.
    const old = { ...content.units[0]!, tier: "agentic" as const, selfAssessment: undefined };
    expect([assessmentOf(old), needsAttention(old)]).toEqual(["unassessed", false]);
    expect(needsAttention({ ...old, tier: "human" })).toBe(true);
  });

  it("counts every non-generated unit towards 审阅进度, clean and old agentic ones too, ignoring unknown ids", () => {
    const { content } = ready();
    expect(decisionProgress(content.units, [])).toEqual({ decided: 0, total: 5 });
    expect(decisionProgress(content.units, ["u1", "u3", "u5", "u6", "gone"])).toEqual({ decided: 3, total: 5 });
    const old = content.units.map((unit) => (unit.tier === "static" ? unit : { ...unit, tier: "agentic" as const, selfAssessment: undefined }));
    expect(decisionProgress(old, ["u5"])).toEqual({ decided: 1, total: 5 });
  });

  it("opens the requested unit, else the first defect, else the first unit a person reads", () => {
    const { content } = ready();
    expect(resolveUnit(content.units, "u6")?.unitId).toBe("u6");
    expect(resolveUnit(content.units, "nope")?.unitId).toBe("u3");
    expect(resolveUnit(content.units, null)?.unitId).toBe("u3");
    const noDefect = content.units.filter((unit) => unit.selfAssessment?.level !== "defect");
    expect(resolveUnit(noDefect, null)?.unitId).toBe("u1");
    expect(resolveUnit(content.units.filter((unit) => unit.tier === "static"), null)?.unitId).toBe("u6");
    expect(resolveDepth("guided")).toBe("guided");
    expect(resolveDepth("bogus")).toBe("explained");
    expect(resolveDepth(null)).toBe("explained");
  });
});

describe("review view: dock and capability-driven controls", () => {
  it("makes 批准 primary only when the unit's verdict is approve", () => {
    const { unit } = ready();
    expect(primaryAction(unit("u1"))).toBe("adopt"); // needs_decision
    expect(primaryAction(unit("u3"))).toBe("adopt"); // request_changes
    expect(primaryAction(unit("u4"))).toBe("approve");
    expect(primaryAction(unit("u6"))).toBe("approve");
  });

  it("enables approve from capabilities alone", () => {
    const { response, unit } = ready();
    expect(dockState(response, unit("u3")).approve.enabled).toBe(true);
    response.capabilities = { ...response.capabilities, approve: false };
    expect(dockState(response, unit("u3")).approve).toEqual({ enabled: false, reason: "需要 GitLab 写权限" });
  });

  it("lets a READY view open the adopt panel even before P3 turns adopt on, but never a stale or read-only one", () => {
    const { response, unit } = ready();
    response.capabilities = { ...response.capabilities, approve: false, adopt: false };
    expect(dockState(response, unit("u3")).openAdopt.enabled).toBe(true);

    response.view.status = "SUPERSEDED";
    const stale = dockState(response, unit("u3"));
    expect(stale.openAdopt.enabled).toBe(false);
    expect(stale.blockedReason).toBe("视图对应的提交已过期，不能执行审查动作");

    response.view.status = "CLOSED";
    response.readOnly = true;
    const closed = dockState(response, unit("u3"));
    expect(closed.openAdopt.enabled).toBe(false);
    expect(closed.approve.enabled).toBe(false);
    expect(closed.blockedReason).toBe("MR 已结束，此视图只读");
  });

  it("disables adopt submission with 即将开放 while capabilities.adopt is false", () => {
    const { response } = ready();
    expect(adoptSubmitState(response, 3)).toEqual({ enabled: true });
    expect(adoptSubmitState(response, 0)).toEqual({ enabled: false, reason: "至少选择一条建议" });

    response.capabilities = { ...response.capabilities, adopt: false };
    expect(adoptSubmitState(response, 3)).toEqual({ enabled: false, reason: "即将开放" });
    response.view.status = "SUPERSEDED";
    expect(adoptSubmitState(response, 3).reason).toBe("视图对应的提交已过期，不能执行审查动作");
    response.readOnly = true;
    expect(adoptSubmitState(response, 3).reason).toBe("MR 已结束，此视图只读");
  });

  it("gates regenerate and 已看 on the server's answer, not on status", () => {
    const { response } = ready();
    expect(regenerateState(response).enabled).toBe(true);
    response.capabilities = { ...response.capabilities, regenerate: false };
    expect(regenerateState(response).enabled).toBe(false);
    // FAILED with regenerate on stays enabled; the status alone never decides.
    response.view.status = "FAILED";
    response.capabilities = { ...response.capabilities, regenerate: true };
    expect(regenerateState(response).enabled).toBe(true);

    expect(viewedEditable(response)).toBe(true);
    response.readOnly = true;
    expect(viewedEditable(response)).toBe(false);
  });
});

describe("review view: unchanged-line bars", () => {
  it("derives the tail from newLineCount minus the last hunk's end", () => {
    const { file } = ready();
    // f1.h1 covers new lines 24–42 of 69.
    expect(trailingUnchangedLines(file("f1"))).toBe(27);
    // f4.h2 ends at line 36, the file's last line.
    expect(trailingUnchangedLines(file("f4"))).toBe(0);
    expect(trailingUnchangedLines(makeFile({ hunks: file("f1").hunks, newLineCount: null }))).toBeNull();
  });

  it("puts bars before, between and after the unit's hunks", () => {
    const { file } = ready();
    const f1 = file("f1");
    expect(fileSegments(f1, new Set(["f1.h1"])).map((segment) => (segment.kind === "hunk" ? segment.hunk.hunkId : segment))).toEqual([
      { kind: "unchanged", count: 23, start: 1, end: 23 },
      "f1.h1",
      { kind: "unchanged", count: 27, start: 43, end: 69 },
    ]);
    const f4 = file("f4");
    expect(fileSegments(f4, new Set(["f4.h1", "f4.h2"])).map((segment) => (segment.kind === "hunk" ? segment.hunk.hunkId : segment))).toEqual([
      { kind: "unchanged", count: 11, start: 1, end: 11 },
      "f4.h1",
      { kind: "unchanged", count: 15, start: 17, end: 31 },
      "f4.h2",
    ]);
  });

  it("never counts another unit's hunk as unchanged lines", () => {
    const { file } = ready();
    const segments = fileSegments(file("f4"), new Set(["f4.h2"]));
    expect(segments.map((segment) => segment.kind)).toEqual(["other-unit", "unchanged", "hunk"]);
    expect(segments[1]).toEqual({ kind: "unchanged", count: 15, start: 17, end: 31 });
  });

  it("numbers a deleted file on its old side and an added file has no leading bar", () => {
    const deleted = makeFile({
      change: "deleted",
      newPath: null,
      oldLineCount: 10,
      hunks: [{ hunkId: "f9.h1", oldStart: 4, oldLines: 3, newStart: 0, newLines: 0, header: "", lines: [] }],
    });
    expect(fileSegments(deleted, new Set(["f9.h1"])).map((segment) => segment.kind)).toEqual(["unchanged", "hunk", "unchanged"]);
    expect(trailingUnchangedLines(deleted)).toBe(4);

    const added = makeFile({
      change: "added",
      oldPath: null,
      newLineCount: 3,
      hunks: [{ hunkId: "f9.h1", oldStart: 0, oldLines: 0, newStart: 1, newLines: 3, header: "", lines: [] }],
    });
    expect(fileSegments(added, new Set(["f9.h1"])).map((segment) => segment.kind)).toEqual(["hunk"]);
    expect(fileSegments({ ...added, newLineCount: null }, new Set(["f9.h1"])).map((segment) => segment.kind)).toEqual(["hunk"]);
  });

  it("ends a file of unknown length with a bar of unknown size (§18.9.2)", () => {
    const { file } = ready();
    const segments = fileSegments(makeFile({ hunks: file("f1").hunks, newLineCount: null }), new Set(["f1.h1"]));
    expect(segments[segments.length - 1]).toEqual({ kind: "unchanged", count: null, start: 43, end: null });
  });
});

describe("review view: evidence anchors in the diff", () => {
  it("maps anchored evidence (source, graph, and doc / gap via `at`) onto new-side lines", () => {
    const { content, index, unit, file } = ready();
    const f1 = file("f1");
    const notes = hunkAnnotations(f1.hunks[0]!, f1, unit("u3"), content, index);
    const ids = (line: number) => (notes.get(line) ?? []).map((note) => (note.kind === "evidence" ? note.evidence.id : note.conflict.conflictId));
    expect(ids(29)).toEqual(["e8", "e10"]);
    expect(ids(34)).toEqual(["e9"]);
    // e11 (doc) and e12 (graph) carry no anchor: unit-level only.
    expect([...notes.values()].flat().some((note) => note.kind === "evidence" && ["e11", "e12"].includes(note.evidence.id))).toBe(false);
  });

  it("puts a conflict on its anchor line next to the evidence anchored there", () => {
    const { content, index, unit, file } = ready();
    const f3 = file("f3");
    const notes = hunkAnnotations(f3.hunks[0]!, f3, unit("u1"), content, index);
    expect(notes.get(23)?.map((note) => note.kind)).toEqual(["conflict"]);
    // e7 is graph evidence cited by u2 whose first caller lands in u1's hunk.
    expect(notes.get(21)?.map((note) => (note.kind === "evidence" ? note.evidence.id : ""))).toEqual(["e1", "e7"]);
  });

  it("hides uncited evidence even when it has an anchor (V6.orphan)", () => {
    const { content, unit, file, diff } = ready();
    const orphan: VerifiedEvidence = {
      id: "e99",
      kind: "source",
      label: "Source line 30",
      path: "src/demo/part-373.go",
      startLine: 30,
      verification: "verified",
      anchor: { hunkId: "f1.h1", newLine: 30 },
    };
    const withOrphan = { ...content, evidence: [...content.evidence, orphan] };
    const index = indexReview(diff, withOrphan);
    expect(index.citedEvidenceIds.has("e99")).toBe(false);
    const f1 = file("f1");
    expect(hunkAnnotations(f1.hunks[0]!, f1, unit("u3"), withOrphan, index).get(30)).toBeUndefined();
  });

  it("collects every evidence id a unit cites", () => {
    const { unit } = ready();
    expect(unitEvidenceIds(unit("u1")).sort()).toEqual(["e1", "e1b", "e2", "e3", "e4", "e5"]);
  });

  it("labels annotations by kind", () => {
    const { index } = ready();
    expect(annotationLabel(index.evidenceById.get("e1")!)).toBe("Source");
    expect(annotationLabel(index.evidenceById.get("e7")!)).toBe("Graph 3 callers");
    expect(annotationLabel(index.evidenceById.get("e10")!)).toBe("Gap");
  });
});

describe("review view: diff layout and 已看", () => {
  it("pairs dels with adds by position for the side-by-side view", () => {
    const { file } = ready();
    const pairs = splitPairs(file("f3").hunks[0]!.lines!);
    // 2 context, 2 del vs 4 add → 4 rows, 2 context.
    expect(pairs).toHaveLength(8);
    expect(pairs[2]!.map((line) => line?.kind)).toEqual(["del", "add"]);
    expect(pairs[4]!.map((line) => line?.kind)).toEqual([undefined, "add"]);
    expect(pairs[6]![0]).toBe(pairs[6]![1]);
  });

  it("never counts generated files towards N/M 已看", () => {
    const { index, unit } = ready();
    expect(viewedProgress(unit("u6"), index, new Set(["f8.h1"]))).toEqual({ seen: 0, total: 0 });
    expect(viewedProgress(unit("u2"), index, new Set(["f4.h1"]))).toEqual({ seen: 1, total: 2 });
  });

  it("groups a unit's hunks by file in the order the unit cites the files", () => {
    const { index, unit } = ready();
    expect(unitFiles(unit("u1"), index).map((entry) => entry.file.fileId)).toEqual(["f3", "f2", "f7"]);
  });
});

describe("review view: batch adoption", () => {
  it("selects every item of every non-approve unit by default", () => {
    const { content } = ready();
    const drafts = initialDrafts(content.units);
    expect(drafts.map((draft) => draft.itemId)).toEqual(["u1.s1", "u1.s2", "u2.s1", "u3.s1", "u3.s2"]);
    expect(drafts.every((draft) => draft.selected)).toBe(true);
  });

  it("submits edited text, drops unselected or blank items and a blank summary", () => {
    const { content } = ready();
    const drafts = initialDrafts(content.units).map((draft) =>
      draft.itemId === "u1.s1" ? { ...draft, text: "  改写后的建议  " } : draft.itemId === "u1.s2" ? { ...draft, selected: false } : draft.itemId === "u2.s1" ? { ...draft, text: "   " } : draft,
    );
    expect(adoptPayload(drafts, "  ")).toEqual({
      items: [
        { itemId: "u1.s1", text: "改写后的建议" },
        { itemId: "u3.s1", text: content.units[2]!.suggestion.items[0]!.text },
        { itemId: "u3.s2", text: content.units[2]!.suggestion.items[1]!.text },
      ],
    });
    expect(adoptPayload(drafts, " 先修 u3 ").summary).toBe("先修 u3");
  });

  it("links each item to its own findings' discussions", () => {
    const { response, unit } = ready();
    const [first, second] = unit("u1").suggestion.items;
    expect(findingLinks(first!, response.findingDiscussions).map((link) => link.findingIndex)).toEqual([0]);
    expect(findingLinks(second!, response.findingDiscussions)).toEqual([]);
  });
});

describe("review view: banners and links", () => {
  it("shows a newer-view banner while it generates and once it is ready", () => {
    const { response } = ready();
    expect(staleBanner(response)).toBeNull();
    response.newer = { id: "next", status: "GENERATING" };
    expect(staleBanner(response)).toEqual({ kind: "generating" });
    response.newer = { id: "next", status: "READY" };
    expect(staleBanner(response)).toEqual({ kind: "ready", id: "next" });
  });

  it("reads the CLOSED banner from readOnly, closedAt and expiresAt", () => {
    const { response } = ready();
    expect(closedBanner(response)).toBeNull();
    response.readOnly = true;
    response.view.closedAt = "2026-11-05T02:23:00.000Z";
    response.expiresAt = "2026-12-05T02:23:00.000Z";
    response.mergeRequest.state = "merged";
    expect(closedBanner(response)).toEqual({ verb: "合并", closedAt: "2026-11-05T02:23:00.000Z", expiresAt: "2026-12-05T02:23:00.000Z" });
    response.mergeRequest.state = "closed";
    expect(closedBanner(response)?.verb).toBe("关闭");
  });

  it("builds GitLab links from the MR web URL", () => {
    const { response, index } = ready();
    const project = "https://gitlab.example.com/acme/docs-app";
    expect(projectPathOf(response.mergeRequest.webUrl)).toBe("demo/synthetic");
    const headSha = response.view.headSha;
    expect(evidenceSourceUrl(index.evidenceById.get("e1")!, project, headSha, undefined)).toBe(`${project}/-/blob/${headSha}/src/demo/part-375.ts#L21`);
    expect(evidenceSourceUrl(index.evidenceById.get("e2")!, project, headSha, undefined)).toBe(`${project}/-/issues/212`);
    expect(evidenceSourceUrl(index.evidenceById.get("e5")!, project, headSha, response.findingDiscussions)).toBe(response.findingDiscussions![0]!.noteUrl);
    expect(evidenceSourceUrl(index.evidenceById.get("e10")!, project, headSha, undefined)).toBeNull();
  });

  it("labels each status on the task detail entry", () => {
    expect(reviewViewStatusLabel("READY")).toBe("就绪");
    expect(reviewViewStatusLabel("CLOSED")).toBe("只读");
  });
});

describe("review view: 已看 in localStorage (P1)", () => {
  function memoryStorage() {
    const data = new Map<string, string>();
    return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), data };
  }

  it("round-trips per view and seeds from the server only when nothing is stored", () => {
    const storage = memoryStorage();
    const seed = { viewedHunkIds: ["f1.h1"], decidedUnitIds: [], fold: { "f1.h1": "open" as const } };
    expect(readViewerState(storage, "v1", seed)).toEqual(seed);
    writeViewerState(storage, "v1", { viewedHunkIds: ["f3.h1"], decidedUnitIds: ["u1"], fold: { "file:f3": "closed" } });
    expect(readViewerState(storage, "v1", seed)).toEqual({ viewedHunkIds: ["f3.h1"], decidedUnitIds: ["u1"], fold: { "file:f3": "closed" } });
    expect(readViewerState(storage, "v2")).toEqual({ viewedHunkIds: [], decidedUnitIds: [], fold: {} });
  });

  it("lets the server's copy win for a signed-in viewer (§15.1.7), this browser's otherwise", () => {
    const storage = memoryStorage();
    writeViewerState(storage, "v1", { viewedHunkIds: ["local"], decidedUnitIds: [], fold: {} });
    const seed = { viewedHunkIds: ["server"], decidedUnitIds: [], fold: { "server.h1": "closed" as const } };
    expect(readViewerState(storage, "v1", seed, true)).toEqual(seed);
    expect(readViewerState(storage, "v1", seed, false).viewedHunkIds).toEqual(["local"]);
    // Signed in but nothing on the server yet: this browser's copy carries over.
    expect(readViewerState(storage, "v1", undefined, true).viewedHunkIds).toEqual(["local"]);
  });

  it("survives a corrupted entry", () => {
    const storage = memoryStorage();
    storage.setItem(viewerStorageKey("v1"), "{not json");
    expect(readViewerState(storage, "v1")).toEqual({ viewedHunkIds: [], decidedUnitIds: [], fold: {} });
    storage.setItem(viewerStorageKey("v1"), JSON.stringify({ viewedHunkIds: ["a", 3], decidedUnitIds: "u1", fold: { a: "open", b: "half", c: 1 } }));
    expect(readViewerState(storage, "v1")).toEqual({ viewedHunkIds: ["a"], decidedUnitIds: [], fold: { a: "open" } });
  });
});

describe("review view: the sample fixture stays out of production", () => {
  const reviewDir = new URL("../apps/web/src/views/review/", import.meta.url);

  it("is only ever loaded through a dynamic import behind import.meta.env.DEV", () => {
    const page = readFileSync(new URL("ReviewViewPage.tsx", reviewDir), "utf8");
    expect(page).toMatch(/if \(import\.meta\.env\.DEV && id\.startsWith\("sample"\)\) \{\s*const \{ devReviewView, devBackend \} = await import\("\.\/dev-fixture\.ts"\);/);
    expect(page).not.toMatch(/^import[^;]*dev-fixture/m);
  });

  it("is not imported statically from anywhere in the web app", () => {
    const sources = (dir: URL): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? sources(new URL(`${entry.name}/`, dir)) : /\.tsx?$/.test(entry.name) ? [readFileSync(new URL(entry.name, dir), "utf8")] : [],
      );
    const offenders = sources(new URL("../apps/web/src/", import.meta.url)).filter((source) => /^import[^;]*dev-fixture/m.test(source));
    expect(offenders).toEqual([]);
  });
});

describe("fileSourceUrl", () => {
  const base = { fileId: "f1", binary: false, generated: false, additions: 0, deletions: 3, hunks: [], truncated: false, oldLineCount: 3, newLineCount: null };
  const project = "https://gitlab.example.com/acme/app";

  it("links a deleted file to its old path at baseSha, which still has it", () => {
    const deleted: DiffFile = { ...base, oldPath: "src/old.ts", newPath: null, change: "deleted" };
    expect(fileSourceUrl(project, deleted, "base1", "head1")).toBe(`${project}/-/blob/base1/src/old.ts`);
  });

  it("links every other file to its new path at headSha", () => {
    const renamed: DiffFile = { ...base, oldPath: "src/a.ts", newPath: "src/b.ts", change: "renamed", newLineCount: 3 };
    expect(fileSourceUrl(project, renamed, "base1", "head1")).toBe(`${project}/-/blob/head1/src/b.ts`);
  });
});

describe("hasReviewViewEntry", () => {
  const mergeRequest = { iid: 64 };

  it("shows the entry on automatic reviews, which carry no slash command", () => {
    expect(hasReviewViewEntry({ trigger: "MR_ASSIGNED_REVIEW", mergeRequest })).toBe(true);
    expect(hasReviewViewEntry({ trigger: "MR_UPDATED_REVIEW", mergeRequest })).toBe(true);
  });

  it("shows it on /review and on the view task itself", () => {
    expect(hasReviewViewEntry({ trigger: "SLASH_REVIEW", mergeRequest })).toBe(true);
    expect(hasReviewViewEntry({ trigger: "MR_REVIEW_VIEW", mergeRequest })).toBe(true);
  });

  it("hides it on non-review tasks and on tasks without an MR", () => {
    expect(hasReviewViewEntry({ trigger: "SLASH_FIX", mergeRequest })).toBe(false);
    expect(hasReviewViewEntry({ trigger: "MR_ASSIGNED_REVIEW" })).toBe(false);
  });
});
