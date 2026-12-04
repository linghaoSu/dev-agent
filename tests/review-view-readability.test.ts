import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { DiffFile, DiffSnapshot, Evidence, NormalizedReviewView, RichText, ValidationIssue } from "../packages/shared/src/index.ts";

import { mergeReviewViewGroups, planReviewViewGroups, type ReviewViewGroupOutcome } from "../apps/server/src/modules/review-view/batch.ts";
import {
  normalizeReviewView,
  type EvidenceCheck,
  type ReviewViewContext,
  type ReviewViewVerifier,
} from "../apps/server/src/modules/review-view/normalize.ts";
import {
  checkSplitRationale,
  cleanProcessText,
  convertRichTextRefs,
  convertTextRefs,
  reviewViewCoverage,
  reviewViewCodeSize,
  reviewViewLayout,
  truncationWarnings,
  withReadabilityDefaults,
  withoutProcessSentences,
  type IssueSink,
} from "../apps/server/src/modules/review-view/readability.ts";

/**
 * docs/design/review-view-design.md §15 (R1, server): layout (§15.1.1),
 * V13 / V14 (§15.1.4), V15 (§15.1.6), V17 (§15.1.3), V2.files and coverage
 * (§15.2.4) — on small hand-made answers, then on a synthetic answers of
 * the compact sample and the ordered sample (tests/fixtures/review-view-readability).
 */

function sink(): IssueSink & { repairs: ValidationIssue[]; warnings: ValidationIssue[] } {
  const repairs: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  return {
    repairs,
    warnings,
    repair: (rule, path, message) => repairs.push({ rule, path, message }),
    warn: (rule, path, message) => warnings.push({ rule, path, message }),
  };
}

const rules = (issues: ValidationIssue[]): string[] => issues.map((issue) => issue.rule);

function verifier(unverified: string[] = []): ReviewViewVerifier {
  const check = (evidence: Evidence): Promise<EvidenceCheck> =>
    Promise.resolve(unverified.includes(evidence.id) ? { verified: false, note: "测试" } : { verified: true });
  return { source: check, doc: check, history: check, ticket: check, graph: check, finding: check };
}

function contextFor(diff: DiffSnapshot, findings: ReviewViewContext["findings"] = []): ReviewViewContext {
  return { generation: 1, lifecycle: { status: "OPEN", generation: 1, headSha: diff.headSha }, findings };
}

function file(fileId: string, path: string, hunks: DiffFile["hunks"], extra: Partial<DiffFile> = {}): DiffFile {
  return {
    fileId, oldPath: path, newPath: path, change: "modified", binary: false, generated: false,
    additions: hunks.length, deletions: 0, truncated: false, oldLineCount: 20, newLineCount: 21, hunks, ...extra,
  };
}

function hunk(hunkId: string, line: number, trivia?: "whitespace" | "format" | "moved"): DiffFile["hunks"][number] {
  return {
    hunkId, oldStart: line, oldLines: 1, newStart: line, newLines: 2, header: "",
    ...(trivia ? { trivia } : {}),
    lines: [
      { kind: "context", oldLine: line, newLine: line, text: `line ${line}` },
      { kind: "add", newLine: line + 1, text: `added ${line + 1}` },
    ],
  };
}

/** Three files: a.ts (two hunks), b.ts (a whitespace-only hunk), logo.png (binary, no hunks). */
function smallDiff(): DiffSnapshot {
  return {
    baseSha: "b".repeat(40), startSha: "s".repeat(40), headSha: "h".repeat(40), truncated: false,
    files: [
      file("f1", "src/a.ts", [hunk("f1.h1", 1), hunk("f1.h2", 10)]),
      file("f2", "src/b.ts", [hunk("f2.h1", 1, "whitespace")]),
      file("f3", "img/logo.png", [], { binary: true, additions: 0, oldLineCount: null, newLineCount: null }),
    ],
  };
}

function unit(unitId: string, hunkIds: string[], extra: Record<string, unknown> = {}) {
  return {
    unitId, title: `单元 ${unitId}`, selfAssessment: { level: "clean", reason: "看过了，没发现问题。", evidenceIds: [] }, hunkIds,
    // Cites the gap e2, so V6.orphan keeps out of every test that does not drop it on purpose.
    narrative: {
      facts: [] as RichText,
      briefed: [{ text: "为什么。" }] as RichText,
      explained: [{ text: "没有测试。", evidenceId: "e2" }] as RichText,
      guided: [] as RichText,
    },
    keyLines: [], blastRadius: [], conflicts: [], suggestion: { verdict: "approve", items: [] },
    ...extra,
  };
}

function answer(extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    batch: { title: "改动", summary: "改动了 a 与 b。" },
    readingOrder: ["u1", "u2"],
    units: [unit("u1", ["f1.h1", "f1.h2"], { role: "core" }), unit("u2", ["f2.h1"], { role: "mechanical" })],
    evidence: [
      { id: "e1", kind: "source", label: "a", path: "src/a.ts", startLine: 2, endLine: 2 },
      { id: "e2", kind: "gap", label: "无测试", description: "没有测试。" },
      { id: "e3", kind: "source", label: "a2", path: "src/a.ts", startLine: 11, endLine: 11 },
    ],
    ...extra,
  };
}

async function normalize(raw: unknown, diff = smallDiff(), unverified: string[] = []) {
  return normalizeReviewView(raw, diff, contextFor(diff), verifier(unverified));
}

describe("§15.1.1 layout, counted on real changed lines (§18.2.8)", () => {
  const limits = { smallMaxChangedLines: 400, smallMaxHunks: 24 };
  /**
   * `changedLines` added lines in `hunks` hunks of a.ts; the first `trivia`
   * of them sit in a whitespace-only hunk (its deleted twins included).
   */
  const sized = (changedLines: number, hunks: number, generated = 0, trivia = 0): DiffSnapshot => {
    const hunkList = Array.from({ length: hunks }, (_, index) => hunk(`f1.h${index + 1}`, index * 10 + 1));
    if (trivia > 0) {
      hunkList[0] = {
        ...hunkList[0]!,
        trivia: "whitespace",
        lines: Array.from({ length: trivia }, (_, index) => index % 2 === 0
          ? { kind: "del" as const, oldLine: index + 1, text: `  x${index}` }
          : { kind: "add" as const, newLine: index + 1, text: `    x${index - 1}` }),
      };
    }
    return {
      baseSha: "b", startSha: "s", headSha: "h", truncated: false,
      files: [
        file("f1", "src/a.ts", hunkList, { additions: changedLines }),
        file("f2", "catalog.generated.yaml", [hunk("f2.h1", 1)], { generated: true, additions: generated }),
      ],
    };
  };

  /**
   * Twenty-six layout cases cover
   * non-generated lines, of them explained by §13.3 / §13.9 marks, hunks,
   * whether the diff is batched, and the expected layout.
   */
  const layoutCases: Array<[string, number, number, number, boolean, "diff" | "units"]> = [
    ["layout-1", 24, 20, 2, false, "diff"], ["layout-2", 28, 22, 3, false, "diff"], ["layout-3", 29, 22, 6, false, "diff"],
    ["layout-4", 40, 0, 5, false, "diff"], ["layout-5", 57, 0, 10, false, "diff"], ["layout-6", 64, 0, 5, false, "diff"],
    ["layout-7", 83, 69, 5, false, "diff"], ["layout-8", 124, 0, 8, false, "diff"], ["layout-9", 206, 206, 2, false, "diff"],
    ["layout-10", 214, 0, 4, false, "diff"], ["layout-11", 290, 0, 47, false, "units"], ["layout-12", 312, 0, 17, false, "diff"],
    ["layout-13", 502, 0, 70, false, "units"], ["layout-14", 691, 0, 33, false, "units"], ["layout-15", 1055, 0, 266, true, "units"],
    ["layout-16", 1065, 358, 39, false, "units"], ["layout-17", 1258, 0, 16, false, "units"], ["layout-18", 1310, 92, 56, false, "units"],
    ["layout-19", 1620, 0, 74, true, "units"], ["layout-20", 1853, 24, 135, true, "units"], ["layout-21", 1970, 6, 67, true, "units"],
    ["layout-22", 2070, 0, 45, true, "units"], ["layout-23", 2823, 12, 79, true, "units"], ["layout-24", 2979, 34, 96, true, "units"],
    ["layout-25", 4141, 0, 111, true, "units"], ["layout-26", 10667, 3902, 464, true, "units"],
  ];

  it.each(layoutCases)("%s (%i lines, %i of them trivia, %i hunks, batched %s) is laid out as %s", (_name, lines, trivia, hunks, batched, layout) => {
    const diff = sized(lines, hunks, 0, trivia);
    expect(reviewViewLayout(diff, limits, batched)).toBe(layout);
    // The same as before §18.2: no MR changes layout.
    expect(reviewViewLayout(diff, { ...limits, countTrivia: true }, batched)).toBe(layout);
  });

  it("lays out eleven cases diff-first", () => {
    expect(layoutCases.filter(([, lines, trivia, hunks, batched]) => reviewViewLayout(sized(lines, hunks, 0, trivia), limits, batched) === "diff")).toHaveLength(11);
  });

  it("subtracts trivia lines: whole whitespace / format / moved hunks, and reindented or moved lines elsewhere", () => {
    const diff = sized(500, 3, 0, 120);
    // A partly moved line and a reindented pair in an ordinary hunk count as trivia too; the wrapper does not.
    diff.files[0]!.hunks[1]!.lines = [
      { kind: "del", oldLine: 30, text: "a", moved: { hunkId: "f1.h3", line: 40, side: "new" } },
      { kind: "del", oldLine: 31, text: "  b", reindent: true, reindentPair: 31 },
      { kind: "add", newLine: 31, text: "    b", reindent: true, reindentPair: 31 },
      { kind: "add", newLine: 32, text: "if (x) {" },
    ];
    expect(reviewViewCodeSize(diff)).toEqual({ changedLines: 500 - 123, triviaLines: 123, hunks: 3 });
    expect(reviewViewLayout(diff, limits, false)).toBe("diff");
    expect(reviewViewLayout(diff, { ...limits, countTrivia: true }, false)).toBe("units");
  });

  it("a formatting-only MR within one round is diff-first when its hunks are few, and stays units when they are many", () => {
    expect(reviewViewLayout(sized(1200, 20, 0, 1200), limits, false)).toBe("diff");
    // The hunk condition is unchanged (§18.2.8): a formatter run over many files keeps its hunk count.
    expect(reviewViewLayout(sized(1200, 60, 0, 1200), limits, false)).toBe("units");
  });

  it("never counts below zero, ignores generated files, and is always units when batched or switched off", () => {
    expect(reviewViewCodeSize(sized(10, 1, 0, 30)).changedLines).toBe(0);
    expect(reviewViewLayout(sized(100, 3, 5000), limits, false)).toBe("diff");
    expect(reviewViewLayout(sized(100, 3), limits, true)).toBe("units");
    expect(reviewViewLayout(sized(100, 3), { smallMaxChangedLines: 0, smallMaxHunks: 24 }, false)).toBe("units");
    expect(reviewViewLayout(sized(100, 3), { smallMaxChangedLines: 400, smallMaxHunks: 0 }, false)).toBe("units");
    expect(reviewViewLayout(sized(400, 24), limits, false)).toBe("diff");
    expect(reviewViewLayout(sized(401, 24), limits, false)).toBe("units");
  });
});

describe("V13 evidence ids written into the text", () => {
  const ids = new Set(["e3", "e4", "e12", "e14", "e16", "e17"]);

  it("turns the sentence before a parenthesis into the claim, extra ids into cites", () => {
    const issues = sink();
    const out = convertRichTextRefs(
      [{ text: "中文和英文分别提供提示（e3、e4）；类型同步增加（e9）。其余不变。" }],
      ids,
      "units[0].narrative.explained",
      issues,
    );
    expect(out).toEqual([
      { text: "中文和英文分别提供提示", evidenceId: "e3", cites: ["e4"] },
      { text: "；类型同步增加。其余不变。" },
    ]);
    expect(rules(issues.repairs)).toEqual(["V13.inline_ref", "V13.inline_ref_dangling"]);
  });

  it("keeps the comma before the next claim out of the underline", () => {
    const out = convertRichTextRefs([{ text: "测试未启动（e16），实际页面也未对照（e17）。" }], ids, "p", sink());
    expect(out).toEqual([
      { text: "测试未启动", evidenceId: "e16" },
      { text: "，" },
      { text: "实际页面也未对照", evidenceId: "e17" },
      { text: "。" },
    ]);
  });

  it("reads 「见 / 参见 / 详见」 with the comma before it", () => {
    const out = convertRichTextRefs([{ text: "编号优先采用 URL，见 e14。列表映射见 e3、e4，详情参见 e12。" }], ids, "p", sink());
    expect(out).toEqual([
      { text: "编号优先采用 URL", evidenceId: "e14" },
      { text: "。" },
      { text: "列表映射", evidenceId: "e3", cites: ["e4"] },
      { text: "，" },
      { text: "详情", evidenceId: "e12" },
      { text: "。" },
    ]);
  });

  it("gives a segment that already is a claim the ids as cites", () => {
    const out = convertRichTextRefs([{ text: "按钮会隐藏（e3、e4）", evidenceId: "e3" }], ids, "p", sink());
    expect(out).toEqual([{ text: "按钮会隐藏", evidenceId: "e3", cites: ["e4"] }]);
  });

  it("leaves e2e, bare ids and look-alike words alone", () => {
    const issues = sink();
    const text = "补了 e2e 测试，e3 是变量名，意见 e4 不算，(e2e) 也不算。";
    expect(convertRichTextRefs([{ text }], ids, "p", issues)).toEqual([{ text }]);
    expect(issues.repairs).toEqual([]);
  });

  it("resolves a group-prefixed id the agent wrote itself", () => {
    expect(convertRichTextRefs([{ text: "守卫检查（g1.e14）。" }], ids, "p", sink())).toEqual([
      { text: "守卫检查", evidenceId: "e14" },
      { text: "。" },
    ]);
  });

  it("strips plain fields, merging ids into evidenceIds where the field has them", () => {
    const evidenceIds = ["e3"];
    const issues = sink();
    expect(convertTextRefs("按钮会隐藏（e4、e99）。", ids, "units[0].suggestion.items[0].text", issues, evidenceIds)).toBe("按钮会隐藏。");
    expect(evidenceIds).toEqual(["e3", "e4"]);
    expect(convertTextRefs("档位理由（e3）", ids, "units[0].tierReason", issues)).toBe("档位理由");
    expect(rules(issues.repairs)).toEqual(["V13.inline_ref", "V13.inline_ref_dangling", "V13.inline_ref"]);
  });

  it("saves a gap that is only cited in the text from V6.orphan", async () => {
    const raw = answer();
    raw.units[0]!.narrative.explained = [{ text: "没有测试（e2）。" }];
    const result = await normalize(raw);
    expect(result.content!.evidence.map((item) => item.id)).toContain("e2");
    expect(result.content!.units[0]!.narrative.explained[0]).toEqual({ text: "没有测试", evidenceId: "e2" });
    expect(rules(result.validation.repairs)).toEqual(["V13.inline_ref"]);
  });
});

describe("V14 process sentences", () => {
  const content = (batch: { title: string; summary: string }, intent?: string): NormalizedReviewView => ({
    schemaVersion: 1, batch, groups: [], units: [], evidence: [], ...(intent !== undefined ? { intent } : {}),
  });

  it("drops process sentences and falls back to the review's summary when too little is left", () => {
    const { content: out, repairs } = cleanProcessText(
      content({
        title: "本地化 404 页面审查视图",
        summary: "本轮检查了文件，未修改代码。",
      }),
      "新增中英文 404 页面。",
      400,
    );
    expect(out.batch).toEqual({ title: "本地化 404 页面", summary: "新增中英文 404 页面。" });
    expect(rules(repairs)).toEqual(["V14.title_process", "V14.summary_process"]);
  });

  it("keeps what is left when it still says enough", () => {
    expect(withoutProcessSentences(
      "目录入口增加了调用方权限检查，并在权限不足时停止加载操作，同时向调用页面返回明确的提示。按模块分为五轮；覆盖全部 66 个文件、266 个变更块，每组均在预算内。",
    )).toEqual({ text: "目录入口增加了调用方权限检查，并在权限不足时停止加载操作，同时向调用页面返回明确的提示。", removed: true });
    const { content: out, repairs } = cleanProcessText(
      content({ title: "权限控制", summary: "目录入口增加了调用方权限检查，并在权限不足时停止加载操作，同时向调用页面返回明确的提示。按模块分为五轮。" }),
      "别的",
      400,
    );
    expect(out.batch.summary).toBe("目录入口增加了调用方权限检查，并在权限不足时停止加载操作，同时向调用页面返回明确的提示。");
    expect(rules(repairs)).toEqual(["V14.summary_process"]);
  });

  it("leaves a clean summary untouched however short, and drops an intent that was only process", () => {
    const clean = cleanProcessText(content({ title: "修复", summary: "修了一处空指针。" }, "未修改文件或推送。"), "x", 400);
    expect(clean.content.batch).toEqual({ title: "修复", summary: "修了一处空指针。" });
    expect(clean.content.intent).toBeUndefined();
    expect(rules(clean.repairs)).toEqual(["V14.intent_process"]);
  });
});

describe("V17 reading order, role and dependencies", () => {
  it("keeps a valid order and roles, and appends the synthetic units", async () => {
    const raw = answer({ readingOrder: ["u2", "u1"] });
    raw.units[0]!.hunkIds = ["f1.h1"]; // f1.h2 is left out: it goes to 「未归类变更」
    const result = await normalize(raw);
    expect(result.content!.readingOrder).toEqual(["u2", "u1", "u3"]);
    expect(result.content!.units.map((item) => [item.unitId, item.role])).toEqual([["u1", "core"], ["u2", "mechanical"], ["u3", "core"]]);
  });

  it("falls back to role order when the order is no permutation, or missing", async () => {
    for (const readingOrder of [["u2", "u2"], ["u1"], ["u1", "u2", "u9"], undefined]) {
      const result = await normalize(answer({ readingOrder, units: [unit("u1", ["f2.h1"]), unit("u2", ["f1.h1", "f1.h2"], { role: "core" })] }));
      expect(result.content!.readingOrder, JSON.stringify(readingOrder)).toEqual(["u2", "u1"]);
      expect(rules(result.validation.repairs)).toContain("V17.order");
    }
  });

  it("drops units V2 removed from the order without calling it invalid", async () => {
    const raw = answer({ readingOrder: ["u1", "u3", "u2"] });
    raw.units.push(unit("u3", ["f9.h9"], { role: "core" }));
    const result = await normalize(raw);
    expect(result.content!.readingOrder).toEqual(["u1", "u2"]);
    expect(rules(result.validation.repairs)).toEqual(["V2.unknown_hunk", "V2.empty_unit"]);
  });

  it("infers a missing role and marks trivia-only units mechanical", async () => {
    const result = await normalize(answer({ units: [unit("u1", ["f1.h1", "f1.h2"]), unit("u2", ["f2.h1"], { role: "core" })] }));
    expect(result.content!.units.map((item) => item.role)).toEqual(["core", "mechanical"]);
    expect(rules(result.validation.repairs)).toEqual(["V17.role", "V17.mechanical"]);
  });

  it("raises a mechanical unit a human must look at to wiring", async () => {
    for (const extra of [
      { suggestion: { verdict: "needs_decision", items: [] } },
      { selfAssessment: { level: "concern", reason: "拿不准。", evidenceIds: [] } },
      { suggestion: { verdict: "request_changes", items: [{ text: "改", evidenceIds: [] }] } },
    ]) {
      const result = await normalize(answer({ units: [unit("u1", ["f1.h1", "f1.h2"], { role: "core" }), unit("u2", ["f2.h1"], { role: "mechanical", ...extra })] }));
      expect(result.content!.units[1]!.role).toBe("wiring");
      expect(rules(result.validation.repairs)).toContain("V17.not_mechanical");
    }
  });

  it("removes unknown, self and forward dependencies", async () => {
    const result = await normalize(answer({
      readingOrder: ["u1", "u2"],
      units: [
        unit("u1", ["f1.h1", "f1.h2"], { role: "core", dependsOn: ["u2", "u1", "u7"] }),
        unit("u2", ["f2.h1"], { role: "mechanical", dependsOn: ["u1"] }),
      ],
    }));
    expect(result.content!.units[0]!.dependsOn).toBeUndefined();
    expect(result.content!.units[1]!.dependsOn).toEqual(["u1"]);
    expect(rules(result.validation.repairs)).toEqual(["V17.deps", "V17.deps", "V17.cycle"]);
  });
});

describe("V15 trace and risks", () => {
  const trace = { input: "切换工作空间", steps: [{ before: "旧", after: "新", diverges: true }, { before: "a", after: "b" }], evidenceId: "e1" };

  it("keeps a trace pinned by verified source evidence inside the unit, and backed risks up to two", async () => {
    const raw = answer();
    Object.assign(raw.units[0]!, {
      trace,
      pseudocode: "a\nb",
      // A unit with risk tags is not clean (V19.contradiction); say so up front.
      selfAssessment: { level: "concern", reason: "两处风险需要人看。", evidenceIds: [] },
      risks: [
        { kind: "race", note: "竞态", evidenceIds: ["e1"] },
        { kind: "perf", note: "无证据", evidenceIds: ["e2"] },
        { kind: "subtle", note: "隐蔽", evidenceIds: ["e3"] },
        { kind: "breaking", note: "第三个", evidenceIds: ["e3"] },
      ],
    });
    const result = await normalize(raw);
    const [first] = result.content!.units;
    expect(first!.trace).toEqual(trace);
    expect(first!.pseudocode).toBe("a\nb");
    expect(first!.risks!.map((risk) => risk.kind)).toEqual(["race", "subtle"]);
    expect(rules(result.validation.repairs)).toEqual(["V15.risk", "V15.risk_limit"]);
  });

  it("removes a trace that is unverified, outside the unit, or does not diverge exactly once", async () => {
    const cases: Array<[Record<string, unknown>, string[]]> = [
      [trace, ["e1"]],
      [{ ...trace, steps: [{ before: "a", after: "b" }] }, []],
      [{ ...trace, evidenceId: "e2" }, []],
    ];
    for (const [value, unverified] of cases) {
      const raw = answer();
      Object.assign(raw.units[0]!, { trace: value });
      const result = await normalize(raw, smallDiff(), unverified);
      expect(result.content!.units[0]!.trace).toBeUndefined();
      expect(rules(result.validation.repairs)).toContain("V15.trace");
    }
    const outside = answer();
    Object.assign(outside.units[1]!, { trace });
    const result = await normalize(outside);
    expect(result.content!.units[1]!.trace).toBeUndefined();
  });

  it("cuts pseudocode past 15 lines", async () => {
    const raw = answer();
    Object.assign(raw.units[0]!, { pseudocode: Array.from({ length: 20 }, (_, index) => `step ${index}`).join("\n") });
    const result = await normalize(raw);
    expect(result.content!.units[0]!.pseudocode!.split("\n")).toHaveLength(16);
    expect(rules(result.validation.repairs)).toContain("V15.pseudocode");
  });

  it("warns about a missing split rationale beyond three units", () => {
    const units = ["u1", "u2", "u3", "u4"].map((unitId) => ({ unitId })) as NormalizedReviewView["units"];
    expect(rules(checkSplitRationale({ units }))).toEqual(["V15.rationale"]);
    expect(checkSplitRationale({ units, splitRationale: "按业务域拆。" })).toEqual([]);
    expect(checkSplitRationale({ units: units.slice(0, 3) })).toEqual([]);
  });
});

describe("V2.files and coverage", () => {
  it("accepts hunkless non-generated files once, and covers the rest as unassigned", async () => {
    const raw = answer();
    Object.assign(raw.units[0]!, { fileIds: ["f3", "f1", "f9"] });
    Object.assign(raw.units[1]!, { fileIds: ["f3"] });
    const result = await normalize(raw);
    expect(result.content!.units.map((item) => item.fileIds)).toEqual([["f3"], undefined]);
    expect(rules(result.validation.repairs)).toEqual(["V2.files", "V2.files", "V2.files"]);
    expect(reviewViewCoverage(result.content!.units, smallDiff()).unassignedFiles).toEqual([]);
    expect(reviewViewCoverage([], smallDiff()).unassignedFiles).toEqual([{ fileId: "f3", path: "img/logo.png", reason: "binary" }]);
  });

  it("counts the cut tail of a truncated file and warns", () => {
    const diff = smallDiff();
    diff.files[0]!.truncated = true;
    diff.files[0]!.additions = 120;
    const coverage = reviewViewCoverage([{ unitId: "u1", hunkIds: ["f1.h1", "f1.h2"] }] as NormalizedReviewView["units"], diff);
    expect(coverage.truncatedFiles).toEqual([{ fileId: "f1", path: "src/a.ts", omittedLines: 118, unitIds: ["u1"] }]);
    expect(rules(truncationWarnings(coverage))).toEqual(["V2.truncated"]);
  });

  it("keeps the agent's own cites and drops dangling ones", async () => {
    const raw = answer();
    raw.units[0]!.narrative.briefed = [{ text: "行为有变化", evidenceId: "e1", cites: ["e2", "e9", "e1"] }];
    raw.units[0]!.narrative.explained = [];
    const result = await normalize(raw);
    expect(result.content!.units[0]!.narrative.briefed).toEqual([{ text: "行为有变化", evidenceId: "e1", cites: ["e2"] }]);
    // The gap e2 is cited only through cites, and survives V6.orphan.
    expect(result.content!.evidence.map((item) => item.id)).toContain("e2");
    expect(rules(result.validation.repairs)).toEqual(["V6.dangling"]);
  });

  it("does not let the read path's backfill leave a unit that needs a human collapsed", () => {
    const diff = smallDiff();
    const stored = {
      schemaVersion: 1, batch: { title: "t", summary: "s" }, groups: [], evidence: [],
      units: [
        { unitId: "u1", tier: "human", hunkIds: ["f2.h1"], suggestion: { verdict: "needs_decision", findingIndexes: [] } },
        { unitId: "u2", tier: "agentic", hunkIds: ["f2.h1"], suggestion: { verdict: "request_changes", findingIndexes: [] } },
      ],
    } as unknown as NormalizedReviewView;
    expect(withReadabilityDefaults(stored, diff).units.map((item) => item.role)).toEqual(["wiring", "wiring"]);
  });

  it("fills in order, roles and coverage for a view stored before §15", () => {
    const diff = smallDiff();
    const stored = {
      schemaVersion: 1, batch: { title: "t", summary: "s" }, groups: [], evidence: [],
      units: [
        { unitId: "u1", tier: "static", hunkIds: ["f2.h1"], synthetic: true, suggestion: { verdict: "approve", findingIndexes: [] } },
        { unitId: "u2", tier: "agentic", hunkIds: ["f2.h1"], suggestion: { verdict: "approve", findingIndexes: [] } },
        { unitId: "u3", tier: "agentic", hunkIds: ["f1.h1"], suggestion: { verdict: "approve", findingIndexes: [] } },
      ],
    } as unknown as NormalizedReviewView;
    const filled = withReadabilityDefaults(stored, diff);
    expect(filled.readingOrder).toEqual(["u3", "u2", "u1"]);
    expect(filled.units.map((item) => item.role)).toEqual(["mechanical", "mechanical", "core"]);
    expect(filled.coverage!.unassignedFiles.map((item) => item.fileId)).toEqual(["f3"]);
  });
});

describe("§13.2 merge carries the §15 fields", () => {
  it("prefixes reading order, dependencies, cites, risks and traces, and takes intent from the plan", async () => {
    const diff = smallDiff();
    const plan = planReviewViewGroups(
      JSON.stringify({
        intent: "改了 a 与 b。",
        splitRationale: "按文件拆。",
        groups: [{ title: "a", fileIds: ["f1"] }, { title: "b", fileIds: ["f2"] }],
      }),
      diff,
      { maxChangedLines: 1000, maxFiles: 10 },
    );
    expect(plan).toMatchObject({ intent: "改了 a 与 b。", splitRationale: "按文件拆。" });
    const first = answer({ readingOrder: ["u1"], units: [unit("u1", ["f1.h1", "f1.h2"], { role: "core" })] });
    Object.assign(first.units[0]!, {
      narrative: { facts: [], briefed: [{ text: "见下（e1、e3）。" }], explained: [], guided: [] },
      risks: [{ kind: "race", note: "竞态", evidenceIds: ["e1"] }],
      trace: { input: "x", steps: [{ before: "a", after: "b", diverges: true }], evidenceId: "e1" },
    });
    const second = answer({
      readingOrder: ["u2", "u1"],
      units: [unit("u1", ["f2.h1"], { role: "mechanical", dependsOn: ["u2"] }), unit("u2", ["f2.h1"], { role: "core" })],
    });
    second.units[1]!.hunkIds = [];
    second.readingOrder = ["u1"];
    delete (second.units[0] as Record<string, unknown>)["dependsOn"];
    const outcomes: ReviewViewGroupOutcome[] = [];
    for (const [index, raw] of [first, second].entries()) {
      const group = plan.groups[index]!;
      const result = await normalizeReviewView(raw, diff, contextFor(diff), verifier(), { hunkScope: new Set(group.hunkIds) });
      outcomes.push({ group, result });
    }
    const merged = mergeReviewViewGroups({ diff, plan, outcomes, batch: { title: "t", summary: "s" } });
    const content = merged.content!;
    expect(content.intent).toBe("改了 a 与 b。");
    expect(content.splitRationale).toBe("按文件拆。");
    expect(content.readingOrder).toEqual(["g1.u1", "g2.u1"]);
    const [g1] = content.units;
    expect(g1!.narrative.briefed).toEqual([{ text: "见下", evidenceId: "g1.e1", cites: ["g1.e3"] }, { text: "。" }]);
    expect(g1!.risks).toEqual([{ kind: "race", note: "竞态", evidenceIds: ["g1.e1"] }]);
    expect(g1!.trace!.evidenceId).toBe("g1.e1");
  });
});

// ---------------------------------------------------------------------------
// Production answers
// ---------------------------------------------------------------------------

interface Fixture {
  diff: DiffSnapshot;
  review: { changeSummary?: string; findings: ReviewViewContext["findings"] };
}
const fixture = <T>(name: string): T & Fixture =>
  JSON.parse(readFileSync(new URL(`./fixtures/review-view-readability/${name}`, import.meta.url), "utf8")) as T & Fixture;

describe("the compact sample, a synthetic agent answer", () => {
  const mr = fixture<{ answer: string; production: { repairs: string[] } }>("sample-small.json");

  it("turns all 14 written-in ids into citations, keeping the gap e16 production deleted", async () => {
    const result = await normalizeReviewView(mr.answer, mr.diff, contextFor(mr.diff, mr.review.findings), verifier());
    expect(mr.production.repairs).toEqual(["V6.orphan"]);
    expect(result.status).toBe("READY");
    const content = result.content!;
    const inline = result.validation.repairs.filter((issue) => issue.rule.startsWith("V13."));
    expect(rules(inline)).toEqual(Array(inline.length).fill("V13.inline_ref"));
    expect(inline).toHaveLength(14); // one per parenthesis, and every id they name exists
    expect(rules(result.validation.repairs)).not.toContain("V6.orphan");
    expect(content.evidence.map((item) => item.id)).toContain("e16");
    const texts = JSON.stringify(content.units.map((item) => item.narrative));
    expect(texts).not.toMatch(/[（(]e\d+/);
    const u4 = content.units.find((item) => item.unitId === "u4")!;
    expect(u4.narrative.explained).toContainEqual({ text: "新增了未覆盖的错误回退分支", evidenceId: "e16" });
  });

  it("gets the diff layout, a cleaned title and the review's summary, and the PNG as unassigned", async () => {
    const limits = { smallMaxChangedLines: 400, smallMaxHunks: 24 };
    expect(reviewViewLayout(mr.diff, limits, false)).toBe("diff");
    const result = await normalizeReviewView(mr.answer, mr.diff, contextFor(mr.diff, mr.review.findings), verifier());
    const cleaned = cleanProcessText(result.content!, mr.review.changeSummary, 400);
    expect(cleaned.content.batch).toEqual({ title: "目录错误页", summary: mr.review.changeSummary });
    expect(reviewViewCoverage(cleaned.content.units, mr.diff)).toEqual({
      unassignedFiles: [{ fileId: "f1", path: "src/demo/part-114.png", reason: "binary" }],
      truncatedFiles: [],
    });
    // The answer predates §15: the server fills in roles and an order (by role), and says so.
    expect(rules(result.validation.repairs).filter((rule) => rule.startsWith("V17."))).toEqual([
      "V17.role", "V17.role", "V17.role", "V17.role", "V17.role", "V17.order",
    ]);
    expect(result.content!.readingOrder).toHaveLength(5);
  });
});

describe("the ordered sample, the plan and five group answers", () => {
  const mr = fixture<{ rounds: Array<{ label: string; answer: string }>; production: { units: number; groups: string[] } }>("sample-batch.json");

  it("resolves every 「见 eN」 against its own group, then prefixes it", async () => {
    expect(reviewViewLayout(mr.diff, { smallMaxChangedLines: 400, smallMaxHunks: 24 }, false)).toBe("units");
    const budget = { maxChangedLines: 1500, maxFiles: 40 };
    const [planRound, ...groupRounds] = mr.rounds;
    const plan = planReviewViewGroups(planRound!.answer, mr.diff, budget);
    expect(plan.groups.map((group) => group.title)).toEqual(mr.production.groups);
    const outcomes: ReviewViewGroupOutcome[] = [];
    let inlineIds = 0;
    for (const [index, round] of groupRounds.entries()) {
      const group = plan.groups[index]!;
      const result = await normalizeReviewView(round.answer, mr.diff, contextFor(mr.diff, mr.review.findings), verifier(), {
        hunkScope: new Set(group.hunkIds),
      });
      expect(result.status).toBe("READY");
      inlineIds += result.validation.repairs
        .filter((issue) => issue.rule === "V13.inline_ref")
        .reduce((sum, issue) => sum + issue.message.match(/e\d+/g)!.length, 0);
      expect(rules(result.validation.repairs)).not.toContain("V13.inline_ref_dangling");
      outcomes.push({ group, result });
    }
    expect(inlineIds).toBe(30);
    const merged = mergeReviewViewGroups({ diff: mr.diff, plan, outcomes, batch: plan.batch! });
    const content = merged.content!;
    expect(content.units).toHaveLength(mr.production.units);
    expect(JSON.stringify(content.units.map((item) => item.narrative))).not.toMatch(/见\s*e\d+/);
    const u4 = content.units.find((item) => item.unitId === "g1.u4")!;
    expect(u4.narrative.explained[0]).toEqual({ text: "目录查询会校验调用方权限", evidenceId: "g1.e14" });
    // Group by group, each in its (here: role-derived) order.
    expect(content.readingOrder).toHaveLength(content.units.length);
    expect(content.readingOrder!.map((id) => id.split(".")[0])).toEqual(content.units.map((item) => item.groupId));
    const cleaned = cleanProcessText(content, mr.review.changeSummary, 400);
    expect(cleaned.content.batch.summary).toBe("目录入口增加了调用方权限检查，并在权限不足时停止加载操作，同时向调用页面返回明确的提示。");
  });
});
